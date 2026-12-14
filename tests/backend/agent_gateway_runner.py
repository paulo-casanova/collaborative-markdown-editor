#!/usr/bin/env python3
"""
Test script for Phase 2: Local Agent WebSocket Gateway and Dialog Event Stream.
Validates:
  1. Initial offline status (/api/v1/user/agent/status)
  2. Agent WebSocket connection (/api/v1/agents/ws) and 'agent_ack'
  3. Online status with agent name (/api/v1/user/agent/status)
  4. Dialog Event Stream connection (/ws/dialog/:dialog_id)
  5. Prompt dispatch via POST /api/v1/dialogs/:id/messages
  6. Agent receiving 'prompt_request' and Browser receiving 'user_message'
  7. Agent streaming 'token_stream', 'tool_activity', 'diff_proposal', 'prompt_complete'
  8. Browser receiving all streamed events in real-time
  9. Automatic persistence of assistant message in dialog history
 10. Agent ping/pong heartbeat
 11. Disconnect and transition back to offline status
 12. Rejection of invalid agent tokens
"""

import asyncio
import json
import urllib.request
import sys
import websockets

def http_get(url, token=None):
    headers = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req) as resp:
        return resp.status, json.loads(resp.read().decode())

def http_post(url, payload, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req) as resp:
        return resp.status, json.loads(resp.read().decode())

async def main():
    if len(sys.argv) < 5:
        print(f"Usage: {sys.argv[0]} <base_url> <agent_token> <session_token> <dialog_id>")
        sys.exit(1)

    base_url = sys.argv[1].rstrip("/")
    agent_token = sys.argv[2]
    session_token = sys.argv[3]
    dialog_id = sys.argv[4]

    ws_base = base_url.replace("http://", "ws://").replace("https://", "wss://")

    # Special mode for delegated auth verification
    if agent_token == "delegated_mode":
        print(f"[TEST AGENT GW] Running delegated auth tests against {base_url}...")
        # 1. Connect agent without any agent token, trusting proxy's X-Remote-User header
        agent_url = f"{ws_base}/api/v1/agents/ws?name=DelegatedProxyAgent"
        headers = {"X-Remote-User": "delegated_bob", "X-Remote-Email": "bob@example.com"}
        async with websockets.connect(agent_url, additional_headers=headers) as ws:
            ack_raw = await asyncio.wait_for(ws.recv(), timeout=3.0)
            ack = json.loads(ack_raw)
            assert ack.get("type") == "agent_ack"
            assert ack.get("status") == "connected"
            assert ack.get("agent_name") == "DelegatedProxyAgent"
            print("  - Successfully connected agent using delegated identity header without agent token.")

            # Check status via REST with delegated header
            req = urllib.request.Request(f"{base_url}/api/v1/user/agent/status", headers=headers, method="GET")
            with urllib.request.urlopen(req) as resp:
                status_data = json.loads(resp.read().decode())
                assert status_data["online"] is True
                assert status_data["agent_name"] == "DelegatedProxyAgent"
                print("  - Online status verified via delegated identity header.")

        # 2. Connection without identity header or agent token should be rejected with 401
        rejected = False
        try:
            async with websockets.connect(agent_url) as ws:
                pass
        except Exception as e:
            status = getattr(e, "status_code", None)
            if hasattr(e, "response") and getattr(e.response, "status_code", None) is not None:
                status = e.response.status_code
            if status == 401 or "401" in str(e):
                rejected = True
        assert rejected, "Agent gateway should reject connection when no identity header or token is provided"
        print("  - Unauthenticated connection rejected with 401.")
        return
    agent_ws_url = f"{ws_base}/api/v1/agents/ws?token={agent_token}&name=TestLocalAgent"
    dialog_ws_url = f"{ws_base}/ws/dialog/{dialog_id}?token={session_token}"

    print(f"[TEST AGENT GW] Starting agent gateway test suite against {base_url}...")

    # Step 1: Verify agent is initially offline
    print("\n[STEP 1] Checking agent status before connection...")
    status_code, status_data = http_get(f"{base_url}/api/v1/user/agent/status", token=session_token)
    assert status_code == 200, f"Expected 200, got {status_code}"
    assert status_data["online"] is False, f"Expected online=False, got {status_data}"
    print("  - Agent status verified: online = False")

    # Step 2: Connect Mock Agent
    print("\n[STEP 2] Connecting mock local agent to gateway...")
    async with websockets.connect(agent_ws_url) as agent_ws:
        ack_raw = await asyncio.wait_for(agent_ws.recv(), timeout=3.0)
        ack = json.loads(ack_raw)
        print(f"  - Received agent handshake: {ack}")
        assert ack.get("type") == "agent_ack"
        assert ack.get("status") == "connected"
        assert ack.get("agent_name") == "TestLocalAgent"

        # Step 2b: Agent advertises multiple models/providers via agent_capabilities
        print("\n[STEP 2b] Advertising multiple agent models via agent_capabilities...")
        await agent_ws.send(json.dumps({
            "type": "agent_capabilities",
            "default_model": "claude-sonnet",
            "models": [
                {"id": "claude-sonnet", "label": "Claude Sonnet", "provider": "anthropic"},
                {"id": "gemini-flash", "label": "Gemini Flash", "provider": "gemini", "description": "Fast"}
            ],
            "capabilities": ["git", "grep"]
        }))
        await asyncio.sleep(0.05)

        # Step 3: Verify agent is now online via REST including advertised models
        print("\n[STEP 3] Verifying agent online status via REST...")
        status_code, status_data = http_get(f"{base_url}/api/v1/user/agent/status", token=session_token)
        assert status_code == 200
        assert status_data["online"] is True
        assert status_data["agent_name"] == "TestLocalAgent"
        assert status_data.get("default_model") == "claude-sonnet"
        assert len(status_data.get("models", [])) == 2
        assert status_data["models"][1]["id"] == "gemini-flash"
        print(f"  - Agent status verified: online = True, name = {status_data['agent_name']}, models = {len(status_data['models'])}")

        # Step 4: Connect Browser UI to Dialog Stream
        print("\n[STEP 4] Connecting UI client to dialog stream...")
        async with websockets.connect(dialog_ws_url) as browser_ws:
            conn_raw = await asyncio.wait_for(browser_ws.recv(), timeout=3.0)
            conn_msg = json.loads(conn_raw)
            print(f"  - Received browser stream connection: {conn_msg}")
            assert conn_msg.get("type") == "connected"
            assert conn_msg.get("dialog_id") == dialog_id

            # Step 5: Post user message via REST
            print("\n[STEP 5] Posting user message via REST API...")
            prompt_content = "Can you analyze Section 2 and suggest edits?"
            status_code, msg_data = http_post(
                f"{base_url}/api/v1/dialogs/{dialog_id}/messages",
                {
                    "role": "user",
                    "content": prompt_content,
                    "model": "gemini-flash",
                    "context_snapshot": {
                        "document_id": "doc-test-123",
                        "selected_text": "Phase 2 implementation in progress."
                    }
                },
                token=session_token
            )
            assert status_code == 201
            assert msg_data["agent_dispatched"] is True
            print(f"  - Message created: id = {msg_data['id']}, agent_dispatched = True")

            # Step 6: Browser receives user_message broadcast and user-scoped dialog_status
            print("\n[STEP 6] Verifying browser receives user_message broadcast...")
            user_bcast_raw = await asyncio.wait_for(browser_ws.recv(), timeout=3.0)
            user_bcast = json.loads(user_bcast_raw)
            print(f"  - Browser received user event: {user_bcast.get('type')}")
            assert user_bcast.get("type") == "user_message"
            assert user_bcast.get("dialog_id") == dialog_id
            assert user_bcast["message"]["content"] == prompt_content

            status_bcast_raw = await asyncio.wait_for(browser_ws.recv(), timeout=3.0)
            status_bcast = json.loads(status_bcast_raw)
            print(f"  - Browser received dialog_status event: is_generating={status_bcast.get('is_generating')}")
            assert status_bcast.get("type") == "dialog_status"
            assert status_bcast.get("dialog_id") == dialog_id
            assert status_bcast.get("is_generating") is True
            assert status_bcast.get("generating_started_at") is not None

            # Step 7: Agent receives prompt_request
            print("\n[STEP 7] Verifying agent receives prompt_request...")
            prompt_req_raw = await asyncio.wait_for(agent_ws.recv(), timeout=3.0)
            prompt_req = json.loads(prompt_req_raw)
            print(f"  - Agent received prompt request: type={prompt_req.get('type')}, prompt='{prompt_req.get('prompt')}'")
            assert prompt_req.get("type") == "prompt_request"
            assert prompt_req.get("dialog_id") == dialog_id
            assert prompt_req.get("prompt") == prompt_content
            assert prompt_req.get("model") == "gemini-flash"
            assert prompt_req.get("context", {}).get("document_id") == "doc-test-123"

            # Step 8: Agent streams responses
            print("\n[STEP 8] Mock agent streaming token chunks, tool activity, and diff proposal...")
            await agent_ws.send(json.dumps({
                "type": "token_stream",
                "dialog_id": dialog_id,
                "delta": "Certainly! "
            }))
            await agent_ws.send(json.dumps({
                "type": "token_stream",
                "dialog_id": dialog_id,
                "delta": "Here is the summary."
            }))
            await agent_ws.send(json.dumps({
                "type": "tool_activity",
                "dialog_id": dialog_id,
                "tool": "git_grep",
                "status": "executing"
            }))
            # Verify mid-stream reconnect restores is_generating, streaming_content, and active_tool_activity
            await asyncio.sleep(0.05)
            async with websockets.connect(dialog_ws_url) as reconnect_ws:
                reconn_raw = await asyncio.wait_for(reconnect_ws.recv(), timeout=3.0)
                reconn_data = json.loads(reconn_raw)
                assert reconn_data.get("type") == "connected"
                assert reconn_data.get("is_generating") is True
                assert reconn_data.get("generating_started_at") is not None
                assert reconn_data.get("streaming_content") == "Certainly! Here is the summary."
                assert reconn_data.get("active_tool_activity", {}).get("tool") == "git_grep"
                assert dialog_id in reconn_data.get("pending_dialogs", {})
                print("  - Mid-stream reconnect restored running state, buffered stream, and tool activity.")

            await agent_ws.send(json.dumps({
                "type": "diff_proposal",
                "dialog_id": dialog_id,
                "document_id": "doc-test-123",
                "diff": "--- a/doc\n+++ b/doc\n@@ -1 +1 @@\n-old\n+new"
            }))
            await agent_ws.send(json.dumps({
                "type": "agent_action",
                "dialog_id": dialog_id,
                "document_id": "doc-test-123",
                "action": "direct_edit",
                "payload": {"diff": "--- a/doc\n+++ b/doc\n@@ -1 +1 @@\n-old\n+new"}
            }))
            await agent_ws.send(json.dumps({
                "type": "prompt_complete",
                "dialog_id": dialog_id,
                "content": "Certainly! Here is the summary.",
                "model": "gemini-flash"
            }))

            # Step 9: Verify browser receives all streamed frames in order
            print("\n[STEP 9] Verifying browser client receives all streamed frames...")
            frame1 = json.loads(await asyncio.wait_for(browser_ws.recv(), timeout=3.0))
            assert frame1.get("type") == "token_stream" and frame1.get("delta") == "Certainly! "

            frame2 = json.loads(await asyncio.wait_for(browser_ws.recv(), timeout=3.0))
            assert frame2.get("type") == "token_stream" and frame2.get("delta") == "Here is the summary."

            frame3 = json.loads(await asyncio.wait_for(browser_ws.recv(), timeout=3.0))
            assert frame3.get("type") == "tool_activity" and frame3.get("tool") == "git_grep"

            frame4 = json.loads(await asyncio.wait_for(browser_ws.recv(), timeout=3.0))
            assert frame4.get("type") == "diff_proposal" and "--- a/doc" in frame4.get("diff", "")

            frame4b = json.loads(await asyncio.wait_for(browser_ws.recv(), timeout=3.0))
            assert frame4b.get("type") == "agent_action" and frame4b.get("action") == "direct_edit"

            frame5 = json.loads(await asyncio.wait_for(browser_ws.recv(), timeout=3.0))
            assert frame5.get("type") == "prompt_complete"
            assert frame5.get("content") == "Certainly! Here is the summary."

            frame6 = json.loads(await asyncio.wait_for(browser_ws.recv(), timeout=3.0))
            assert frame6.get("type") == "dialog_activity"
            assert frame6.get("dialog_id") == dialog_id
            assert frame6.get("event") == "prompt_complete"
            assert frame6.get("is_generating") is False
            assert frame6.get("last_message_id") is not None
            assert frame6.get("last_message_role") == "assistant"
            print("  - All streamed frames and user-scoped dialog_activity verified.")

            # Step 10: Verify assistant message was saved to database
            print("\n[STEP 10] Verifying assistant message was persisted in database...")
            status_code, history_data = http_get(
                f"{base_url}/api/v1/dialogs/{dialog_id}/messages",
                token=session_token
            )
            assert status_code == 200
            assert len(history_data) == 2
            assert history_data[0]["role"] == "user"
            assert history_data[1]["role"] == "assistant"
            assert history_data[1]["content"] == "Certainly! Here is the summary."
            assert history_data[1].get("context_snapshot", {}).get("model") == "gemini-flash"
            print("  - Database persistence confirmed: user and assistant messages (with model metadata) present.")

            # Step 11: Agent Ping/Pong test
            print("\n[STEP 11] Testing Agent heartbeat ping/pong...")
            await agent_ws.send(json.dumps({"type": "ping"}))
            pong_raw = await asyncio.wait_for(agent_ws.recv(), timeout=3.0)
            pong = json.loads(pong_raw)
            assert pong.get("type") == "pong"
            print("  - Ping/pong heartbeat verified.")

        # Step 11b: Multi-dialog concurrent running, switch back, and cancel one while other continues
        print("\n[STEP 11b] Testing multiple concurrent running dialogs, switch-back, and cancel...")
        status_code, dlg2_data = http_post(
            f"{base_url}/api/v1/dialogs",
            {"title": "Second Concurrent Chat"},
            token=session_token
        )
        assert status_code == 201
        dialog2_id = dlg2_data["id"]

        # Start prompts on both dialog_id and dialog2_id concurrently
        s1, _ = http_post(
            f"{base_url}/api/v1/dialogs/{dialog_id}/messages",
            {"role": "user", "content": "Long task in dialog 1"},
            token=session_token
        )
        assert s1 == 201
        req1 = json.loads(await asyncio.wait_for(agent_ws.recv(), timeout=3.0))
        assert req1.get("type") == "prompt_request" and req1.get("dialog_id") == dialog_id

        s2, _ = http_post(
            f"{base_url}/api/v1/dialogs/{dialog2_id}/messages",
            {"role": "user", "content": "Long task in dialog 2"},
            token=session_token
        )
        assert s2 == 201
        req2 = json.loads(await asyncio.wait_for(agent_ws.recv(), timeout=3.0))
        assert req2.get("type") == "prompt_request" and req2.get("dialog_id") == dialog2_id

        # Verify GET /api/v1/dialogs reports BOTH dialogs as is_generating = True
        list_code, list_data = http_get(f"{base_url}/api/v1/dialogs", token=session_token)
        assert list_code == 200
        by_id = {d["id"]: d for d in list_data}
        assert by_id[dialog_id]["is_generating"] is True
        assert by_id[dialog_id]["generating_started_at"] is not None
        assert by_id[dialog2_id]["is_generating"] is True
        assert by_id[dialog2_id]["generating_started_at"] is not None

        # Simulate switching to dialog 2, then switching back to dialog 1 and canceling dialog 1
        dialog2_ws_url = f"{ws_base}/ws/dialog/{dialog2_id}?token={session_token}"
        async with websockets.connect(dialog2_ws_url) as ws2:
            c2 = json.loads(await asyncio.wait_for(ws2.recv(), timeout=3.0))
            assert c2.get("type") == "connected"
            assert c2.get("is_generating") is True
            assert dialog_id in c2.get("pending_dialogs", {})
            assert dialog2_id in c2.get("pending_dialogs", {})

        async with websockets.connect(dialog_ws_url) as ws1:
            c1 = json.loads(await asyncio.wait_for(ws1.recv(), timeout=3.0))
            assert c1.get("type") == "connected"
            assert c1.get("is_generating") is True
            assert dialog_id in c1.get("pending_dialogs", {})
            assert dialog2_id in c1.get("pending_dialogs", {})

            # Cancel dialog 1 via WS stop_prompt after switching back
            await ws1.send(json.dumps({"type": "stop_prompt", "dialog_id": dialog_id}))
            stop_agent_frame = json.loads(await asyncio.wait_for(agent_ws.recv(), timeout=3.0))
            assert stop_agent_frame.get("type") == "stop_prompt"
            assert stop_agent_frame.get("dialog_id") == dialog_id

            # Drain prompt_stopped + dialog_activity for dialog 1
            seen_types = set()
            for _ in range(2):
                ev = json.loads(await asyncio.wait_for(ws1.recv(), timeout=3.0))
                seen_types.add(ev.get("type"))
            assert "prompt_stopped" in seen_types and "dialog_activity" in seen_types

            # Verify dialog 1 is stopped while dialog 2 is STILL running
            list_code2, list_data2 = http_get(f"{base_url}/api/v1/dialogs", token=session_token)
            assert list_code2 == 200
            by_id2 = {d["id"]: d for d in list_data2}
            assert by_id2[dialog_id]["is_generating"] is False
            assert by_id2[dialog2_id]["is_generating"] is True

            # Now dialog 2 completes in the background while user is viewing dialog 1 -> ws1 gets dialog_activity
            await agent_ws.send(json.dumps({
                "type": "prompt_complete",
                "dialog_id": dialog2_id,
                "content": "Dialog 2 background answer"
            }))
            bg_ev = json.loads(await asyncio.wait_for(ws1.recv(), timeout=3.0))
            assert bg_ev.get("type") == "dialog_activity"
            assert bg_ev.get("dialog_id") == dialog2_id
            assert bg_ev.get("event") == "prompt_complete"
            assert bg_ev.get("is_generating") is False
            assert bg_ev.get("last_message_id") is not None
            assert bg_ev.get("last_message_role") == "assistant"
            print("  - Multi-dialog running, switch-back cancel, and background completion notification verified.")

            # Step 11c: Background agent_action & diff_proposal delivery on user topic + queued_events replay + ack
            print("\n[STEP 11c] Testing background agent_action & diff_proposal queueing, delivery, and ack...")
            await agent_ws.send(json.dumps({
                "type": "agent_action",
                "dialog_id": dialog2_id,
                "document_id": "doc-bg-2",
                "action": "add_suggestion",
                "payload": {"original_text": "foo", "suggested_text": "bar"}
            }))
            await agent_ws.send(json.dumps({
                "type": "agent_action",
                "dialog_id": dialog2_id,
                "document_id": "doc-bg-2",
                "action": "direct_edit",
                "payload": {"original_text": "old", "replacement_text": "new"}
            }))
            await agent_ws.send(json.dumps({
                "type": "diff_proposal",
                "dialog_id": dialog2_id,
                "document_id": "doc-bg-2",
                "diff": "--- a/doc2\n+++ b/doc2\n@@ -1 +1 @@\n-old\n+new"
            }))

            # ws1 (currently viewing dialog 1) receives all 3 background events for dialog 2 via user topic
            bg1 = json.loads(await asyncio.wait_for(ws1.recv(), timeout=3.0))
            bg2 = json.loads(await asyncio.wait_for(ws1.recv(), timeout=3.0))
            bg3 = json.loads(await asyncio.wait_for(ws1.recv(), timeout=3.0))
            assert bg1.get("type") == "agent_action" and bg1.get("dialog_id") == dialog2_id and bg1.get("action") == "add_suggestion"
            assert bg2.get("type") == "agent_action" and bg2.get("dialog_id") == dialog2_id and bg2.get("action") == "direct_edit"
            assert bg3.get("type") == "diff_proposal" and bg3.get("dialog_id") == dialog2_id
            assert bg1.get("id") and bg2.get("id") and bg3.get("id")

            # Simulate background add_suggestion executing immediately and sending ack_dialog_event
            await ws1.send(json.dumps({
                "type": "ack_dialog_event",
                "dialog_id": dialog2_id,
                "event_id": bg1["id"]
            }))
            await asyncio.sleep(0.05)

            # Simulate switching to dialog 2 (or reloading): connected.queued_events must replay unacked direct_edit + diff_proposal only
            async with websockets.connect(dialog2_ws_url) as ws2_replay:
                c2_replay = json.loads(await asyncio.wait_for(ws2_replay.recv(), timeout=3.0))
                assert c2_replay.get("type") == "connected"
                queued = c2_replay.get("queued_events", [])
                queued_ids = [q.get("id") for q in queued]
                assert bg1["id"] not in queued_ids, "Already-acked suggestion action should not replay"
                assert bg2["id"] in queued_ids, "Unacked direct_edit should replay on reconnect"
                assert bg3["id"] in queued_ids, "Unacked diff_proposal should replay on reconnect"

                # Ack remaining 2 events after applying
                for qid in (bg2["id"], bg3["id"]):
                    await ws2_replay.send(json.dumps({
                        "type": "ack_dialog_event",
                        "dialog_id": dialog2_id,
                        "event_id": qid
                    }))
                await asyncio.sleep(0.05)

            # Verify queued_events is now empty on next connect
            async with websockets.connect(dialog2_ws_url) as ws2_clean:
                c2_clean = json.loads(await asyncio.wait_for(ws2_clean.recv(), timeout=3.0))
                assert c2_clean.get("queued_events") == []
                print("  - Background action delivery, queued replay on reconnect, and ack cleanup verified.")

    # Step 12: Verify Agent status returns to offline after socket close
    print("\n[STEP 12] Verifying agent offline status after disconnect...")
    # Give the server event loop a brief moment to process the disconnect
    await asyncio.sleep(0.1)
    status_code, status_data = http_get(f"{base_url}/api/v1/user/agent/status", token=session_token)
    assert status_code == 200
    assert status_data["online"] is False
    print("  - Agent status verified: offline.")

    # Step 13: Attempt agent connection with invalid token
    print("\n[STEP 13] Verifying agent gateway rejects invalid token...")
    bad_ws_url = f"{ws_base}/api/v1/agents/ws?token=invalid_dummy_token"
    rejected = False
    try:
        async with websockets.connect(bad_ws_url) as bad_ws:
            pass
    except Exception as e:
        status = getattr(e, "status_code", None)
        if hasattr(e, "response") and getattr(e.response, "status_code", None) is not None:
            status = e.response.status_code
        if status == 401 or "401" in str(e):
            rejected = True

    assert rejected, "Agent gateway should reject connection with invalid token"
    print("  - Invalid token correctly rejected with HTTP 401.")

    # Step 14: Verify query string token takes precedence over Authorization header
    print("\n[STEP 14] Verifying agent token in query string is preferred over Authorization header...")
    query_override_url = f"{ws_base}/api/v1/agents/ws?token={agent_token}&name=ProxyClient"
    # Pass an invalid Bearer token in Authorization header simulating reverse-proxy auth
    headers = {"Authorization": "Bearer proxy_external_auth_token_not_cme"}
    async with websockets.connect(query_override_url, additional_headers=headers) as override_ws:
        ack_raw = await asyncio.wait_for(override_ws.recv(), timeout=3.0)
        ack = json.loads(ack_raw)
        assert ack.get("type") == "agent_ack"
        assert ack.get("status") == "connected"
        print("  - Successfully connected using query string token despite proxy Authorization header.")

    print("\n========================================================")
    print("=== ALL AGENT GATEWAY E2E TESTS PASSED (100% SUCCESS) ===")
    print("========================================================\n")

if __name__ == "__main__":
    asyncio.run(main())
