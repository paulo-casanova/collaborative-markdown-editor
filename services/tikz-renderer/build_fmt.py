#!/usr/bin/env python3
"""
Pre-compiles a fast LaTeX format (.fmt) containing article + pgfsys-dvisvgm +
tikz + amsmath + common TikZ libraries so typical TikZ renders take ~200-400ms.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

from server import PRELOADED_TIKZ_LIBRARIES


def build_format(out_dir: str, fmt_name: str = "cme_tikz") -> None:
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)

    libs = ",".join(sorted(PRELOADED_TIKZ_LIBRARIES))
    ini_tex = f"""\\documentclass{{article}}
\\def\\pgfsysdriver{{pgfsys-dvisvgm.def}}
\\usepackage{{amsmath,amssymb,xcolor}}
\\usepackage{{tikz}}
\\usetikzlibrary{{{libs}}}
\\pagestyle{{empty}}
\\pdfpagewidth=200cm
\\pdfpageheight=200cm
\\textwidth=200cm
\\textheight=200cm
\\hoffset=-1in
\\voffset=-1in
\\dump
"""

    with tempfile.TemporaryDirectory(prefix="cme-tikz-fmt-") as tmpdir:
        ini_file = Path(tmpdir) / f"{fmt_name}.tex"
        ini_file.write_text(ini_tex, encoding="utf-8")

        cmd = [
            "pdflatex",
            "-ini",
            "-output-format=dvi",
            "-interaction=nonstopmode",
            f"-jobname={fmt_name}",
            f"&pdflatex {ini_file.name}",
        ]
        res = subprocess.run(
            cmd,
            cwd=tmpdir,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            check=False,
        )
        fmt_file = Path(tmpdir) / f"{fmt_name}.fmt"
        if res.returncode != 0 or not fmt_file.is_file():
            print(res.stdout, file=sys.stderr)
            raise SystemExit(f"Failed to build {fmt_name}.fmt (exit={res.returncode})")

        target = out_path / f"{fmt_name}.fmt"
        target.write_bytes(fmt_file.read_bytes())
        print(f"Built precompiled format: {target} ({target.stat().st_size} bytes)")


if __name__ == "__main__":
    target_dir = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("TIKZ_FMT_DIR", "/opt/tikz-renderer/fmt")
    name = sys.argv[2] if len(sys.argv) > 2 else os.environ.get("TIKZ_FMT_NAME", "cme_tikz")
    build_format(target_dir, name)
