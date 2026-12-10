#!/usr/bin/env python3
"""
CME TikZ Renderer Sidecar Service.

Stateless, sandboxed HTTP service that compiles TikZ/LaTeX snippets into
vector SVGs using pdflatex (DVI mode) + dvisvgm --no-fonts.

Endpoints:
  GET  /health -> JSON readiness & capability status
  POST /render -> JSON {"source": "..."} -> 200 image/svg+xml or 4xx/5xx JSON error
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

RENDERER_VERSION = "v1"

# Pre-baked libraries loaded in the optional precompiled .fmt format
PRELOADED_PACKAGES = frozenset({
    "tikz",
    "pgf",
    "amsmath",
    "amssymb",
    "amsfonts",
    "xcolor",
})

PRELOADED_TIKZ_LIBRARIES = frozenset({
    "arrows",
    "arrows.meta",
    "backgrounds",
    "calc",
    "decorations.markings",
    "decorations.pathmorphing",
    "decorations.pathreplacing",
    "fit",
    "matrix",
    "patterns",
    "positioning",
    "shapes",
    "shapes.arrows",
    "shapes.geometric",
    "shapes.misc",
    "shapes.multipart",
    "shapes.symbols",
})

# Safe allowlist for user-specified \usepackage{...}
ALLOWED_PACKAGES = frozenset({
    "amsmath",
    "amssymb",
    "amsfonts",
    "array",
    "bm",
    "booktabs",
    "calc",
    "cancel",
    "chemfig",
    "circuitikz",
    "etoolbox",
    "forest",
    "helvet",
    "ifthen",
    "lmodern",
    "mathtools",
    "multirow",
    "pgf",
    "pgfplots",
    "quantikz",
    "sansmath",
    "siunitx",
    "soul",
    "standalone",
    "tikz",
    "tikz-3dplot",
    "tikz-cd",
    "ulem",
    "xcolor",
    "xstring",
})

# Safe TikZ/PGF library identifier pattern
LIB_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
# Safe package option pattern (no backslashes, braces, or control chars)
PKG_OPT_RE = re.compile(r"^[A-Za-z0-9.,=_ \t/+:-]*$")

# Forbidden TeX primitives (defense-in-depth alongside --no-shell-escape & openin_any=p)
# Note: TeX control sequences consist of ASCII letters only, so (?![A-Za-z]) accurately
# terminates a command even when immediately followed by a digit (e.g. \openin1, \write18).
FORBIDDEN_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\\write\s*18(?![0-9])"), r"\write18 is forbidden"),
    (re.compile(r"\\immediate\s*\\write(?![A-Za-z])"), r"\immediate\write is forbidden"),
    (re.compile(r"\\ShellEscape(?![A-Za-z])"), r"\ShellEscape is forbidden"),
    (re.compile(r"\\directlua(?![A-Za-z])"), r"\directlua is forbidden"),
    (re.compile(r"\\latelua(?![A-Za-z])"), r"\latelua is forbidden"),
    (re.compile(r"\\luaexec(?![A-Za-z])"), r"\luaexec is forbidden"),
    (re.compile(r"\\openin(?![A-Za-z])"), r"\openin is forbidden"),
    (re.compile(r"\\openout(?![A-Za-z])"), r"\openout is forbidden"),
    (re.compile(r"\\newwrite(?![A-Za-z])"), r"\newwrite is forbidden"),
    (re.compile(r"\\newread(?![A-Za-z])"), r"\newread is forbidden"),
    (re.compile(r"\\input(?![A-Za-z])"), r"\input is forbidden"),
    (re.compile(r"\\include(?![A-Za-z])"), r"\include is forbidden"),
    (re.compile(r"\\verbatiminput(?![A-Za-z])"), r"\verbatiminput is forbidden"),
    (re.compile(r"\\lstinputlisting(?![A-Za-z])"), r"\lstinputlisting is forbidden"),
    (re.compile(r"\\includegraphics(?![A-Za-z])"), r"\includegraphics is forbidden"),
    (re.compile(r"\\pdfmdfivesum(?![A-Za-z])"), r"\pdfmdfivesum is forbidden"),
    (re.compile(r"\\pdffilesize(?![A-Za-z])"), r"\pdffilesize is forbidden"),
    (re.compile(r"\\pdffilemoddate(?![A-Za-z])"), r"\pdffilemoddate is forbidden"),
    (re.compile(r"\\pdffiledump(?![A-Za-z])"), r"\pdffiledump is forbidden"),
    (re.compile(r"\\catcode(?![A-Za-z])"), r"\catcode is forbidden"),
    (re.compile(r"\\@@input(?![A-Za-z])"), r"\@@input is forbidden"),
]

USE_TIKZ_LIB_RE = re.compile(r"\\usetikzlibrary\s*\{([^}]*)\}")
USE_PGF_LIB_RE = re.compile(r"\\usepgflibrary\s*\{([^}]*)\}")
USE_PKG_RE = re.compile(r"\\usepackage(?:\s*\[([^\]]*)\])?\s*\{([^}]*)\}")
PGFPLOTS_SET_RE = re.compile(r"^\s*\\pgfplotsset\s*\{.*\}\s*(?:%.*)?$")
DOC_CLASS_RE = re.compile(r"^\s*\\documentclass(?:\s*\[[^\]]*\])?\s*\{[^}]*\}\s*(?:%.*)?$")
PAGESTYLE_RE = re.compile(r"^\s*\\pagestyle\s*\{[^}]*\}\s*(?:%.*)?$")
BEGIN_DOC_RE = re.compile(r"^\s*\\begin\s*\{document\}\s*(?:%.*)?$")
END_DOC_RE = re.compile(r"^\s*\\end\s*\{document\}\s*(?:%.*)?$")

DRAWING_ENV_RE = re.compile(
    r"\\begin\s*\{(?:tikzpicture|tikzcd|circuitikz|forest|pgfpicture|axis|tikzpicture\*)\}"
)

logging.basicConfig(
    level=os.environ.get("TIKZ_LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger("cme-tikz-renderer")


class ValidationError(Exception):
    """Raised when TikZ source fails validation or security checks."""


class CompilationError(Exception):
    """Raised when LaTeX or dvisvgm fails to compile the diagram."""

    def __init__(self, message: str, details: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.details = details


class CompileTimeoutError(Exception):
    """Raised when compilation exceeds the configured timeout."""


def strip_tex_comments(line: str) -> str:
    """Strip unescaped % comments from a single TeX line."""
    escaped = False
    for idx, ch in enumerate(line):
        if ch == "\\" and not escaped:
            escaped = True
            continue
        if ch == "%" and not escaped:
            return line[:idx]
        escaped = False
    return line


def validate_source_security(source: str, max_bytes: int) -> None:
    """Validate input size and reject forbidden TeX primitives."""
    if not source or not source.strip():
        raise ValidationError("TikZ source is empty")

    encoded = source.encode("utf-8")
    if len(encoded) > max_bytes:
        raise ValidationError(
            f"TikZ source exceeds maximum allowed size ({len(encoded)} > {max_bytes} bytes)"
        )

    if "\x00" in source:
        raise ValidationError("TikZ source contains null bytes")

    # Strip comments line-by-line before scanning for forbidden commands
    uncommented = "\n".join(strip_tex_comments(line) for line in source.splitlines())
    for pattern, reason in FORBIDDEN_PATTERNS:
        if pattern.search(uncommented):
            raise ValidationError(f"Disallowed LaTeX command: {reason}")


def parse_and_build_tex(
    source: str,
    use_fmt: bool = False,
    fmt_name: str = "cme_tikz",
) -> tuple[str, bool, int]:
    """
    Parse user TikZ source, hoist valid preamble directives, and build a
    complete TeX document ready for pdflatex -output-format=dvi.

    Returns:
        (tex_document, can_use_precompiled_fmt, body_line_offset)
    """
    raw_lines = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    extra_packages: list[tuple[str, str]] = []  # (options, pkg_name)
    tikz_libs: list[str] = []
    pgf_libs: list[str] = []
    pgfplots_sets: list[str] = []
    body_lines: list[str] = []

    in_document = False
    saw_begin_doc = any(BEGIN_DOC_RE.match(l) for l in raw_lines)

    for line in raw_lines:
        if DOC_CLASS_RE.match(line) or PAGESTYLE_RE.match(line):
            continue
        if BEGIN_DOC_RE.match(line):
            in_document = True
            continue
        if END_DOC_RE.match(line):
            in_document = False
            continue

        code_part = strip_tex_comments(line)

        if USE_TIKZ_LIB_RE.search(code_part):
            for m_tikz in USE_TIKZ_LIB_RE.finditer(code_part):
                libs = [s.strip() for s in m_tikz.group(1).split(",") if s.strip()]
                for lib in libs:
                    if not LIB_NAME_RE.match(lib):
                        raise ValidationError(f"Invalid TikZ library name: {lib!r}")
                    if lib not in tikz_libs:
                        tikz_libs.append(lib)
            code_part = USE_TIKZ_LIB_RE.sub("", code_part)

        if USE_PGF_LIB_RE.search(code_part):
            for m_pgf in USE_PGF_LIB_RE.finditer(code_part):
                libs = [s.strip() for s in m_pgf.group(1).split(",") if s.strip()]
                for lib in libs:
                    if not LIB_NAME_RE.match(lib):
                        raise ValidationError(f"Invalid PGF library name: {lib!r}")
                    if lib not in pgf_libs:
                        pgf_libs.append(lib)
            code_part = USE_PGF_LIB_RE.sub("", code_part)

        if USE_PKG_RE.search(code_part):
            for m_pkg in USE_PKG_RE.finditer(code_part):
                opts = (m_pkg.group(1) or "").strip()
                if opts and not PKG_OPT_RE.match(opts):
                    raise ValidationError(f"Invalid characters in \\usepackage options: {opts!r}")
                pkgs = [p.strip() for p in m_pkg.group(2).split(",") if p.strip()]
                for pkg in pkgs:
                    if pkg not in ALLOWED_PACKAGES:
                        raise ValidationError(
                            f"LaTeX package {pkg!r} is not in the allowed packages list"
                        )
                    if pkg == "standalone":
                        continue
                    extra_packages.append((opts, pkg))
            code_part = USE_PKG_RE.sub("", code_part)

        if code_part != strip_tex_comments(line):
            # Directives were extracted from this line; keep any remaining non-empty drawing code
            if not code_part.strip():
                continue
            line = code_part

        if PGFPLOTS_SET_RE.match(line):
            pgfplots_sets.append(line.strip())
            continue

        if saw_begin_doc and not in_document:
            # Allow simple preamble settings like \tikzset, \definecolor, \newcommand
            stripped = line.strip()
            if stripped and not stripped.startswith("%"):
                body_lines.append(line)
            continue

        body_lines.append(line)

    body_text = "\n".join(body_lines).strip()
    if not body_text:
        raise ValidationError("TikZ block contains no drawing body")

    # Auto-wrap bare drawing commands if no explicit environment was given
    auto_wrapped = False
    if not DRAWING_ENV_RE.search(body_text):
        body_text = "\\begin{tikzpicture}\n" + body_text + "\n\\end{tikzpicture}"
        auto_wrapped = True

    # Determine whether we can use the fast precompiled .fmt format
    needs_extra_pkg = any(
        (pkg not in PRELOADED_PACKAGES) or bool(opts) for opts, pkg in extra_packages
    )
    can_use_fmt = use_fmt and (not needs_extra_pkg) and (not pgfplots_sets)

    header_lines: list[str] = []
    if can_use_fmt:
        # Format already loaded article + pgfsys-dvisvgm + tikz + amsmath + preloaded libs
        remaining_tikz_libs = [l for l in tikz_libs if l not in PRELOADED_TIKZ_LIBRARIES]
        if remaining_tikz_libs:
            header_lines.append(f"\\usetikzlibrary{{{','.join(remaining_tikz_libs)}}}")
        if pgf_libs:
            header_lines.append(f"\\usepgflibrary{{{','.join(pgf_libs)}}}")
        header_lines.append("\\begin{document}")
    else:
        header_lines.extend([
            "\\documentclass{article}",
            "\\def\\pgfsysdriver{pgfsys-dvisvgm.def}",
            "\\usepackage{amsmath,amssymb,xcolor}",
            "\\usepackage{tikz}",
            "\\pagestyle{empty}",
            "\\pdfpagewidth=200cm",
            "\\pdfpageheight=200cm",
            "\\textwidth=200cm",
            "\\textheight=200cm",
            "\\hoffset=-1in",
            "\\voffset=-1in",
        ])
        seen_pkgs: set[tuple[str, str]] = set()
        for opts, pkg in extra_packages:
            if pkg in ("tikz", "amsmath", "amssymb", "xcolor") and not opts:
                continue
            key = (opts, pkg)
            if key in seen_pkgs:
                continue
            seen_pkgs.add(key)
            if opts:
                header_lines.append(f"\\usepackage[{opts}]{{{pkg}}}")
            else:
                header_lines.append(f"\\usepackage{{{pkg}}}")

        if tikz_libs:
            header_lines.append(f"\\usetikzlibrary{{{','.join(tikz_libs)}}}")
        if pgf_libs:
            header_lines.append(f"\\usepgflibrary{{{','.join(pgf_libs)}}}")
        for ps in pgfplots_sets:
            header_lines.append(ps)
        header_lines.append("\\begin{document}")

    body_line_offset = len(header_lines) + (1 if auto_wrapped else 0)
    full_tex = "\n".join(header_lines) + "\n" + body_text + "\n\\end{document}\n"
    return full_tex, can_use_fmt, body_line_offset


def extract_latex_error(log_text: str, body_line_offset: int) -> tuple[str, str]:
    """Extract concise human-readable error message and relevant log lines."""
    lines = log_text.splitlines()
    error_headline = ""
    context_lines: list[str] = []

    for idx, line in enumerate(lines):
        if line.startswith("! "):
            if not error_headline:
                error_headline = line[2:].strip()
            snippet = lines[idx : min(idx + 6, len(lines))]
            for s in snippet:
                # Adjust l.<num> line numbers relative to user's snippet when possible
                m_ln = re.match(r"^l\.(\d+)(.*)$", s)
                if m_ln:
                    raw_ln = int(m_ln.group(1))
                    rel_ln = max(1, raw_ln - body_line_offset)
                    context_lines.append(f"line {rel_ln}{m_ln.group(2)}")
                else:
                    context_lines.append(s)
            break

    if not error_headline:
        # Fallback: take last non-empty lines
        tail = [l for l in lines if l.strip()][-8:]
        error_headline = "LaTeX compilation failed"
        context_lines = tail

    return error_headline, "\n".join(context_lines).strip()


def sanitize_svg(svg_text: str) -> str:
    """Defense-in-depth SVG check to ensure valid XML/SVG and no scripts."""
    stripped = svg_text.strip()
    if "<svg" not in stripped:
        raise CompilationError("dvisvgm did not produce valid SVG output")
    # Strip any <script> blocks just in case
    cleaned = re.sub(r"<script\b[^>]*>.*?</script>", "", stripped, flags=re.IGNORECASE | re.DOTALL)
    cleaned = re.sub(r"\son[a-z]+\s*=\s*(['\"]).*?\1", "", cleaned, flags=re.IGNORECASE)
    return cleaned


class TikzCompiler:
    """Thread-safe bounded-concurrency TikZ -> SVG compiler."""

    def __init__(
        self,
        pdflatex_bin: str = "pdflatex",
        dvisvgm_bin: str = "dvisvgm",
        timeout_seconds: float = 12.0,
        max_concurrent: int = 2,
        max_source_bytes: int = 65536,
        fmt_dir: str = "",
        fmt_name: str = "cme_tikz",
        bbox_margin: str = "4pt",
    ) -> None:
        self.pdflatex_bin = pdflatex_bin
        self.dvisvgm_bin = dvisvgm_bin
        self.timeout_seconds = timeout_seconds
        self.max_concurrent = max(1, max_concurrent)
        self.max_source_bytes = max_source_bytes
        self.fmt_dir = fmt_dir
        self.fmt_name = fmt_name
        self.bbox_margin = bbox_margin

        self._semaphore = threading.Semaphore(self.max_concurrent)
        self._active_lock = threading.Lock()
        self._active_jobs = 0

        self.has_pdflatex = shutil.which(self.pdflatex_bin) is not None
        self.has_dvisvgm = shutil.which(self.dvisvgm_bin) is not None
        self.has_fmt = bool(
            self.fmt_dir and Path(self.fmt_dir, f"{self.fmt_name}.fmt").is_file()
        )
        self.has_tikz = self._probe_tikz_installed()

    def _probe_tikz_installed(self) -> bool:
        if not self.has_pdflatex:
            return False
        kpsewhich = shutil.which("kpsewhich")
        if not kpsewhich:
            return True
        try:
            res = subprocess.run(
                [kpsewhich, "tikz.sty"],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=3,
                check=False,
            )
            return res.returncode == 0 and bool(res.stdout.strip())
        except Exception:
            return False

    @property
    def active_jobs(self) -> int:
        with self._active_lock:
            return self._active_jobs

    def health_info(self) -> dict[str, Any]:
        ready = self.has_pdflatex and self.has_dvisvgm and self.has_tikz
        return {
            "status": "ok" if ready else "degraded",
            "version": RENDERER_VERSION,
            "engine": "pdflatex+dvisvgm",
            "has_pdflatex": self.has_pdflatex,
            "has_dvisvgm": self.has_dvisvgm,
            "has_tikz": self.has_tikz,
            "has_precompiled_fmt": self.has_fmt,
            "max_concurrent": self.max_concurrent,
            "active_jobs": self.active_jobs,
        }

    def _run_subprocess(
        self,
        cmd: list[str],
        cwd: str,
        env: dict[str, str],
        timeout: float,
    ) -> subprocess.CompletedProcess[str]:
        proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
            start_new_session=True,
        )
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
            return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                proc.communicate(timeout=2)
            except Exception:
                pass
            raise CompileTimeoutError(
                f"TikZ compilation timed out after {self.timeout_seconds:.1f}s"
            )

    def render(self, source: str) -> str:
        validate_source_security(source, self.max_source_bytes)

        if not self.has_pdflatex or not self.has_dvisvgm:
            raise CompilationError(
                "TeX toolchain unavailable",
                "pdflatex and dvisvgm must be installed in the renderer container",
            )

        tex_doc, use_fmt, body_line_offset = parse_and_build_tex(
            source, use_fmt=self.has_fmt, fmt_name=self.fmt_name
        )

        with self._semaphore:
            with self._active_lock:
                self._active_jobs += 1
            try:
                return self._compile_in_sandbox(tex_doc, use_fmt, body_line_offset)
            finally:
                with self._active_lock:
                    self._active_jobs -= 1

    def _compile_in_sandbox(
        self,
        tex_doc: str,
        use_fmt: bool,
        body_line_offset: int,
    ) -> str:
        start_time = time.monotonic()
        with tempfile.TemporaryDirectory(prefix="cme-tikz-") as tmpdir:
            tex_path = Path(tmpdir) / "diagram.tex"
            dvi_path = Path(tmpdir) / "diagram.dvi"
            svg_path = Path(tmpdir) / "diagram.svg"
            log_path = Path(tmpdir) / "diagram.log"

            tex_path.write_text(tex_doc, encoding="utf-8")

            env = {
                "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
                "HOME": tmpdir,
                "TEXMFVAR": os.path.join(tmpdir, "texmf-var"),
                "TEXMFCACHE": os.path.join(tmpdir, "texmf-cache"),
                "openin_any": "p",
                "openout_any": "p",
                "shell_escape": "f",
            }
            if use_fmt and self.fmt_dir:
                env["TEXFORMATS"] = f"{self.fmt_dir}:"

            latex_cmd = [
                self.pdflatex_bin,
                "-output-format=dvi",
                "-interaction=nonstopmode",
                "-halt-on-error",
                "-no-shell-escape",
                "-no-file-line-error",
            ]
            if use_fmt:
                latex_cmd.append(f"-fmt={self.fmt_name}")
            latex_cmd.append("diagram.tex")

            res = self._run_subprocess(latex_cmd, tmpdir, env, self.timeout_seconds)
            if res.returncode != 0 or not dvi_path.is_file():
                log_text = ""
                if log_path.is_file():
                    log_text = log_path.read_text(encoding="utf-8", errors="replace")
                else:
                    log_text = (res.stdout or "") + "\n" + (res.stderr or "")
                headline, details = extract_latex_error(log_text, body_line_offset)
                raise CompilationError(headline, details)

            elapsed = time.monotonic() - start_time
            remaining = max(2.0, self.timeout_seconds - elapsed)

            dvisvgm_cmd = [
                self.dvisvgm_bin,
                "--no-fonts",
                "--exact-bbox",
                f"--bbox={self.bbox_margin}",
                "--verbosity=0",
                "diagram.dvi",
                "-o",
                "diagram.svg",
            ]
            svg_res = self._run_subprocess(dvisvgm_cmd, tmpdir, env, remaining)
            if svg_res.returncode != 0 or not svg_path.is_file():
                err = (svg_res.stderr or svg_res.stdout or "dvisvgm failed").strip()
                raise CompilationError("SVG conversion failed", err)

            svg_text = svg_path.read_text(encoding="utf-8", errors="replace")
            return sanitize_svg(svg_text)


def make_handler_class(compiler: TikzCompiler) -> type[BaseHTTPRequestHandler]:
    class TikzRequestHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            logger.info("%s - " + fmt, self.address_string(), *args)

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _send_svg(self, svg_text: str) -> None:
            body = svg_text.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "image/svg+xml; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Renderer-Version", RENDERER_VERSION)
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path == "/health" or self.path == "/healthz":
                info = compiler.health_info()
                status = 200 if info["status"] == "ok" else 503
                self._send_json(status, info)
                return
            self._send_json(404, {"error": "Not Found"})

        def do_POST(self) -> None:
            if self.path != "/render":
                self._send_json(404, {"error": "Not Found"})
                return

            try:
                content_length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"error": "Invalid Content-Length header"})
                return

            max_body = compiler.max_source_bytes + 4096
            if content_length <= 0:
                self._send_json(400, {"error": "Empty request body"})
                return
            if content_length > max_body:
                self._send_json(413, {"error": "Request payload too large"})
                return

            raw = self.rfile.read(content_length)
            try:
                payload = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                self._send_json(400, {"error": f"Invalid JSON payload: {exc}"})
                return

            if not isinstance(payload, dict) or not isinstance(payload.get("source"), str):
                self._send_json(400, {"error": "Missing required string field 'source'"})
                return

            source = payload["source"]
            try:
                t0 = time.monotonic()
                svg = compiler.render(source)
                dt_ms = (time.monotonic() - t0) * 1000.0
                logger.info("Rendered TikZ diagram (%d bytes SVG) in %.1f ms", len(svg), dt_ms)
                self._send_svg(svg)
            except ValidationError as exc:
                self._send_json(422, {"error": str(exc), "details": str(exc)})
            except CompilationError as exc:
                self._send_json(422, {"error": exc.message, "details": exc.details})
            except CompileTimeoutError as exc:
                self._send_json(504, {"error": str(exc), "details": str(exc)})
            except Exception as exc:
                logger.exception("Unexpected error rendering TikZ")
                self._send_json(500, {"error": f"Internal renderer error: {exc}"})

    return TikzRequestHandler


def main() -> None:
    bind = os.environ.get("TIKZ_BIND", "0.0.0.0")
    port = int(os.environ.get("TIKZ_PORT", "8090"))
    timeout_s = float(os.environ.get("TIKZ_TIMEOUT_SECONDS", "12"))
    max_concurrent = int(os.environ.get("TIKZ_MAX_CONCURRENT", "2"))
    max_source_bytes = int(os.environ.get("TIKZ_MAX_SOURCE_BYTES", "65536"))
    fmt_dir = os.environ.get("TIKZ_FMT_DIR", "/opt/tikz-renderer/fmt")
    fmt_name = os.environ.get("TIKZ_FMT_NAME", "cme_tikz")

    compiler = TikzCompiler(
        timeout_seconds=timeout_s,
        max_concurrent=max_concurrent,
        max_source_bytes=max_source_bytes,
        fmt_dir=fmt_dir,
        fmt_name=fmt_name,
    )

    server = ThreadingHTTPServer((bind, port), make_handler_class(compiler))
    logger.info(
        "CME TikZ renderer listening on %s:%d (health=%s)",
        bind,
        port,
        json.dumps(compiler.health_info()),
    )

    def _handle_sigterm(signum: int, _frame: Any) -> None:
        logger.info("Received signal %d, shutting down...", signum)
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_sigterm)
    signal.signal(signal.SIGINT, _handle_sigterm)

    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
