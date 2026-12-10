#!/usr/bin/env python3
"""Unit tests for the CME TikZ renderer sidecar."""

from __future__ import annotations

import json
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import server


class TikzParserAndSecurityTests(unittest.TestCase):
    def test_hoists_usetikzlibrary_and_wraps_body(self) -> None:
        src = r"""
        \usetikzlibrary{arrows.meta, positioning}
        \draw (0,0) -- (1,1);
        """
        tex, use_fmt, offset = server.parse_and_build_tex(src, use_fmt=False)
        self.assertFalse(use_fmt)
        self.assertIn(r"\usetikzlibrary{arrows.meta,positioning}", tex)
        self.assertIn(r"\begin{tikzpicture}", tex)
        self.assertIn(r"\draw (0,0) -- (1,1);", tex)
        self.assertGreater(offset, 0)

    def test_preserves_explicit_tikzpicture(self) -> None:
        src = r"""
        \usetikzlibrary{calc}
        \begin{tikzpicture}
          \node (a) {Hello};
        \end{tikzpicture}
        """
        tex, _, _ = server.parse_and_build_tex(src, use_fmt=False)
        self.assertEqual(tex.count(r"\begin{tikzpicture}"), 1)
        self.assertIn(r"\usetikzlibrary{calc}", tex)

    def test_fast_fmt_path_when_no_extra_packages(self) -> None:
        src = r"""
        \usetikzlibrary{arrows.meta, shapes.callouts}
        \begin{tikzpicture}
          \node {A};
        \end{tikzpicture}
        """
        tex, use_fmt, _ = server.parse_and_build_tex(src, use_fmt=True)
        self.assertTrue(use_fmt)
        # arrows.meta is preloaded; shapes.callouts is appended
        self.assertIn(r"\usetikzlibrary{shapes.callouts}", tex)
        self.assertNotIn("arrows.meta", tex)

    def test_disables_fmt_when_extra_package_requested(self) -> None:
        src = r"""
        \usepackage{pgfplots}
        \pgfplotsset{compat=1.18}
        \begin{tikzpicture}
          \begin{axis}\addplot {x^2};\end{axis}
        \end{tikzpicture}
        """
        tex, use_fmt, _ = server.parse_and_build_tex(src, use_fmt=True)
        self.assertFalse(use_fmt)
        self.assertIn(r"\usepackage{pgfplots}", tex)
        self.assertIn(r"\pgfplotsset{compat=1.18}", tex)

    def test_rejects_disallowed_package(self) -> None:
        with self.assertRaises(server.ValidationError):
            server.parse_and_build_tex(r"\usepackage{shellesc}\begin{tikzpicture}\end{tikzpicture}")

    def test_rejects_forbidden_primitives(self) -> None:
        for bad in [
            r"\write18{id}",
            r"\input{/etc/passwd}",
            r"\openin1=/etc/passwd",
            r"\directlua{os.execute('id')}",
            r"\includegraphics{foo.png}",
        ]:
            with self.assertRaises(server.ValidationError, msg=f"Should reject {bad}"):
                server.validate_source_security(bad, 65536)

    def test_allows_forbidden_words_inside_comments(self) -> None:
        src = "% \\input{example}\n\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}"
        server.validate_source_security(src, 65536)

    def test_extracts_latex_error_with_relative_line(self) -> None:
        log = "! Undefined control sequence.\nl.15 \\badcmd\n           {foo}\n"
        headline, details = server.extract_latex_error(log, body_line_offset=12)
        self.assertEqual(headline, "Undefined control sequence.")
        self.assertIn("line 3 \\badcmd", details)

    def test_sanitize_svg_strips_script(self) -> None:
        dirty = "<svg onclick='alert(1)'><script>evil()</script><path d='M0 0'/></svg>"
        clean = server.sanitize_svg(dirty)
        self.assertNotIn("<script", clean)
        self.assertNotIn("onclick", clean)
        self.assertIn("<path d='M0 0'/>", clean)


class FakeCompiler(server.TikzCompiler):
    def __init__(self) -> None:
        super().__init__(max_concurrent=2)
        self.has_pdflatex = True
        self.has_dvisvgm = True
        self.has_tikz = True

    def render(self, source: str) -> str:
        server.validate_source_security(source, self.max_source_bytes)
        if "SYNTAX_ERROR" in source:
            raise server.CompilationError("Undefined control sequence.", "line 2 \\bad")
        return "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'><circle r='4'/></svg>"


class TikzHttpServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.compiler = FakeCompiler()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler_class(self.compiler))
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def test_health_endpoint(self) -> None:
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health") as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(data["status"], "ok")
            self.assertEqual(data["version"], server.RENDERER_VERSION)

    def test_render_success(self) -> None:
        body = json.dumps({"source": r"\begin{tikzpicture}\draw (0,0)--(1,1);\end{tikzpicture}"}).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/render",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            self.assertIn("image/svg+xml", resp.headers["Content-Type"])
            svg = resp.read().decode("utf-8")
            self.assertIn("<svg", svg)

    def test_render_error_returns_422(self) -> None:
        body = json.dumps({"source": "SYNTAX_ERROR"}).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/render",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req)
        self.assertEqual(ctx.exception.code, 422)
        err = json.loads(ctx.exception.read().decode("utf-8"))
        self.assertEqual(err["error"], "Undefined control sequence.")


if __name__ == "__main__":
    unittest.main()
