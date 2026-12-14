#!/usr/bin/env python3
"""
Unit & integration tests for scripts/cme-agent:
  1. Truly parallel execution of multiple conversations on the same HTTP provider (proven via threading.Barrier(2)).
  2. Simultaneous multi-provider routing (OpenAI-compatible + Ollama + Command CLI with {model} substitution).
  3. Immediate cancellation of a stalled HTTP conversation without affecting a concurrent sibling conversation.
  4. Config file loading, --models spec parsing, and secret redaction in get_public_models().
"""

import asyncio
import importlib.machinery
import importlib.util
import json
import os
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def load_cme_agent_module():
    script_path = Path(__file__).resolve().parents[2] / "scripts" / "cme-agent"
    loader = importlib.machinery.SourceFileLoader("cme_agent_mod", str(script_path))
    spec = importlib.util.spec_from_loader("cme_agent_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class FakeWebSocket:
    def __init__(self):
        self.sent = []
        self._lock = asyncio.Lock()

    async def send(self, payload: str):
        async with self._lock:
            self.sent.append(json.loads(payload))


def start_mock_llm_server(barrier: threading.Barrier, stall_release: threading.Event):
    state = {
        "in_flight": 0,
        "max_concurrent": 0,
        "requests": [],
        "lock": threading.Lock(),
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8", errors="replace")
            body = json.loads(raw) if raw else {}

            with state["lock"]:
                state["in_flight"] += 1
                if state["in_flight"] > state["max_concurrent"]:
                    state["max_concurrent"] = state["in_flight"]
                state["requests"].append({"path": self.path, "body": body})

            try:
                if self.path == "/barrier/chat/completions":
                    # Both parallel conversations MUST arrive here simultaneously to pass the barrier.
                    # If the agent serialized HTTP calls on the event loop, this would deadlock/timeout!
                    barrier.wait(timeout=3.0)
                    model = body.get("model", "unknown")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    for part in [f"[{model}] ", "parallel-ok"]:
                        frame = {"choices": [{"delta": {"content": part}}]}
                        self.wfile.write(f"data: {json.dumps(frame)}\n\n".encode("utf-8"))
                        self.wfile.flush()
                        time.sleep(0.02)
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()

                elif self.path == "/v1/chat/completions":
                    model = body.get("model", "unknown")
                    time.sleep(0.15)
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    frame = {"choices": [{"delta": {"content": f"openai:{model}"}}]}
                    self.wfile.write(f"data: {json.dumps(frame)}\n\n".encode("utf-8"))
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()

                elif self.path == "/api/generate":
                    model = body.get("model", "unknown")
                    time.sleep(0.15)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.end_headers()
                    self.wfile.write((json.dumps({"response": f"ollama:{model}", "done": False}) + "\n").encode("utf-8"))
                    self.wfile.write((json.dumps({"response": "", "done": True}) + "\n").encode("utf-8"))
                    self.wfile.flush()

                elif self.path == "/stall/chat/completions":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    frame = {"choices": [{"delta": {"content": "starting..."}}]}
                    self.wfile.write(f"data: {json.dumps(frame)}\n\n".encode("utf-8"))
                    self.wfile.flush()
                    # Hold the connection open until test releases or client aborts
                    stall_release.wait(timeout=10.0)
                    try:
                        self.wfile.write(b"data: [DONE]\n\n")
                        self.wfile.flush()
                    except Exception:
                        pass
                else:
                    self.send_response(404)
                    self.end_headers()
            finally:
                with state["lock"]:
                    state["in_flight"] -= 1

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port, state


async def run_tests():
    mod = load_cme_agent_module()
    barrier = threading.Barrier(2)
    stall_release = threading.Event()
    server, port, srv_state = start_mock_llm_server(barrier, stall_release)
    base = f"http://127.0.0.1:{port}"

    try:
        # 1. Config loading, parse_model_spec, and secret redaction
        print("[TEST 1] Testing config loading, model specs, and secret redaction...")
        spec_a = mod.parse_model_spec("anthropic:claude-3-5-sonnet-20241022", "gemini")
        assert spec_a["provider"] == "anthropic" and spec_a["model"] == "claude-3-5-sonnet-20241022"
        spec_b = mod.parse_model_spec("gemini-2.5-flash", "gemini")
        assert spec_b["provider"] == "gemini" and spec_b["model"] == "gemini-2.5-flash"

        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(
                {
                    "default_model": "openai-fast",
                    "models": [
                        {
                            "id": "openai-fast",
                            "label": "OpenAI Fast",
                            "provider": "openai",
                            "model": "gpt-4o-mini",
                            "api_key": "super-secret-key",
                            "api_base": f"{base}/v1",
                        },
                        {
                            "id": "ollama-local",
                            "label": "Llama Local",
                            "provider": "ollama",
                            "model": "llama3.1",
                            "ollama_host": base,
                        },
                        {
                            "id": "cli-custom",
                            "label": "CLI Custom",
                            "provider": "command",
                            "model": "my-cli-model",
                            "command": "python3 -c \"import os; print('cli:' + os.environ['CME_AGENT_MODEL'])\" # {model}",
                        },
                    ],
                },
                tf,
            )
            cfg_path = tf.name

        try:
            loaded = mod.load_agent_config_file(cfg_path)
            assert loaded["default_model"] == "openai-fast"
            assert len(loaded["models"]) == 3
        finally:
            os.unlink(cfg_path)

        agent = mod.CMEAgentDaemon(
            server_url="http://localhost:18080",
            token="test-token",
            models=loaded["models"],
            default_model=loaded["default_model"],
        )
        public_models = agent.get_public_models()
        assert len(public_models) == 3
        assert agent.default_model_id == "openai-fast"
        for pm in public_models:
            assert "api_key" not in pm, "api_key must never leak in public model metadata"
            assert "command" not in pm, "raw shell command must never leak in public model metadata"
        print("  [PASS] Config loading and secret redaction verified.")

        # 2. Prove two conversations on the SAME HTTP provider run truly in parallel (Barrier(2))
        print("[TEST 2] Testing parallel execution of 2 conversations on the same HTTP provider (Barrier(2))...")
        barrier_agent = mod.CMEAgentDaemon(
            server_url="http://localhost:18080",
            token="test-token",
            models=[
                {
                    "id": "barrier-a",
                    "label": "Barrier A",
                    "provider": "openai",
                    "model": "model-a",
                    "api_key": "k",
                    "api_base": f"{base}/barrier",
                },
                {
                    "id": "barrier-b",
                    "label": "Barrier B",
                    "provider": "openai",
                    "model": "model-b",
                    "api_key": "k",
                    "api_base": f"{base}/barrier",
                },
            ],
            default_model="barrier-a",
        )
        ws_par = FakeWebSocket()
        await asyncio.gather(
            barrier_agent.handle_prompt_request(
                ws_par, {"dialog_id": "dlg-par-1", "prompt": "hi 1", "model": "barrier-a"}
            ),
            barrier_agent.handle_prompt_request(
                ws_par, {"dialog_id": "dlg-par-2", "prompt": "hi 2", "model": "barrier-b"}
            ),
        )
        assert srv_state["max_concurrent"] >= 2, f"Expected >=2 concurrent HTTP calls, got {srv_state['max_concurrent']}"
        completes = {e["dialog_id"]: e for e in ws_par.sent if e.get("type") == "prompt_complete"}
        assert completes["dlg-par-1"]["content"] == "[model-a] parallel-ok"
        assert completes["dlg-par-1"]["model"] == "barrier-a"
        assert completes["dlg-par-2"]["content"] == "[model-b] parallel-ok"
        assert completes["dlg-par-2"]["model"] == "barrier-b"
        print(f"  [PASS] Both HTTP conversations overlapped (max_concurrent={srv_state['max_concurrent']}).")

        # 3. Simultaneous multi-provider routing: OpenAI + Ollama + Command CLI in parallel
        print("[TEST 3] Testing concurrent multi-provider routing (OpenAI + Ollama + Command CLI)...")
        ws_multi = FakeWebSocket()
        t0 = time.monotonic()
        await asyncio.gather(
            agent.handle_prompt_request(
                ws_multi, {"dialog_id": "dlg-m1", "prompt": "test openai", "model": "openai-fast"}
            ),
            agent.handle_prompt_request(
                ws_multi, {"dialog_id": "dlg-m2", "prompt": "test ollama", "model": "ollama-local"}
            ),
            agent.handle_prompt_request(
                ws_multi, {"dialog_id": "dlg-m3", "prompt": "test cli", "model": "cli-custom"}
            ),
        )
        elapsed = time.monotonic() - t0
        multi_completes = {e["dialog_id"]: e for e in ws_multi.sent if e.get("type") == "prompt_complete"}
        assert multi_completes["dlg-m1"]["content"] == "openai:gpt-4o-mini"
        assert multi_completes["dlg-m1"]["context_snapshot"]["provider"] == "openai"
        assert multi_completes["dlg-m2"]["content"] == "ollama:llama3.1"
        assert multi_completes["dlg-m2"]["context_snapshot"]["provider"] == "ollama"
        assert "cli:my-cli-model" in multi_completes["dlg-m3"]["content"]
        assert multi_completes["dlg-m3"]["context_snapshot"]["provider"] == "command"
        print(f"  [PASS] All 3 providers completed concurrently in {elapsed:.2f}s.")

        # 4. Cancelling a stalled HTTP conversation immediately without blocking sibling conversation
        print("[TEST 4] Testing immediate cancellation of a stalled HTTP conversation...")
        cancel_agent = mod.CMEAgentDaemon(
            server_url="http://localhost:18080",
            token="test-token",
            models=[
                {
                    "id": "stalled",
                    "label": "Stalled",
                    "provider": "openai",
                    "model": "slow-model",
                    "api_key": "k",
                    "api_base": f"{base}/stall",
                },
                {
                    "id": "fast",
                    "label": "Fast",
                    "provider": "openai",
                    "model": "fast-model",
                    "api_key": "k",
                    "api_base": f"{base}/v1",
                },
            ],
            default_model="fast",
        )
        ws_cancel = FakeWebSocket()
        task_stalled = asyncio.create_task(
            cancel_agent.handle_prompt_request(
                ws_cancel, {"dialog_id": "dlg-stalled", "prompt": "hang", "model": "stalled"}
            )
        )
        cancel_agent.active_tasks["dlg-stalled"] = task_stalled
        task_fast = asyncio.create_task(
            cancel_agent.handle_prompt_request(
                ws_cancel, {"dialog_id": "dlg-fast", "prompt": "quick", "model": "fast"}
            )
        )
        cancel_agent.active_tasks["dlg-fast"] = task_fast

        # Wait until stalled dialog emits its initial chunk, then stop ONLY dlg-stalled
        await asyncio.sleep(0.08)
        stop_t0 = time.monotonic()
        await cancel_agent._stop_dialog_prompt(ws_cancel, "dlg-stalled")
        try:
            await asyncio.wait_for(task_stalled, timeout=1.0)
        except asyncio.CancelledError:
            pass
        cancel_elapsed = time.monotonic() - stop_t0
        assert cancel_elapsed < 1.0, f"Stalled HTTP request took too long to cancel: {cancel_elapsed:.2f}s"

        # Sibling fast conversation must complete unaffected
        await asyncio.wait_for(task_fast, timeout=2.0)
        fast_complete = [e for e in ws_cancel.sent if e.get("type") == "prompt_complete" and e.get("dialog_id") == "dlg-fast"]
        assert len(fast_complete) == 1
        assert fast_complete[0]["content"] == "openai:fast-model"
        stopped_evts = [e for e in ws_cancel.sent if e.get("type") == "prompt_stopped" and e.get("dialog_id") == "dlg-stalled"]
        assert len(stopped_evts) == 1
        print(f"  [PASS] Stalled HTTP conversation cancelled in {cancel_elapsed:.3f}s while sibling finished cleanly.")

        print("\n[PASS] All cme-agent multi-provider and parallel execution tests passed!")
    finally:
        stall_release.set()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    asyncio.run(run_tests())
