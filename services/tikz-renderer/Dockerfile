# ==============================================================================
# CME TikZ Renderer Sidecar - Sandboxed TeX Live + dvisvgm HTTP Service
# ==============================================================================
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    texlive-latex-base \
    texlive-latex-recommended \
    texlive-pictures \
    texlive-latex-extra \
    texlive-science \
    texlive-fonts-recommended \
    texlive-binaries \
    && rm -rf /var/lib/apt/lists/*

# Enforce paranoid TeX file access & disable shell escape globally
RUN mkdir -p /etc/texmf/texmf.d && \
    printf "shell_escape = f\nopenin_any = p\nopenout_any = p\n" > /etc/texmf/texmf.d/99-cme-sandbox.cnf && \
    update-texmf || true

WORKDIR /opt/tikz-renderer
COPY server.py build_fmt.py /opt/tikz-renderer/

# Pre-compile fast TikZ format (.fmt) at image build time
RUN python3 /opt/tikz-renderer/build_fmt.py /opt/tikz-renderer/fmt cme_tikz

# Run as unprivileged non-root user (compatible with readOnlyRootFilesystem + /tmp emptyDir)
RUN useradd --system --no-create-home --uid 10001 tikz && \
    chown -R tikz:tikz /opt/tikz-renderer

USER tikz

ENV TIKZ_BIND=0.0.0.0 \
    TIKZ_PORT=8090 \
    TIKZ_TIMEOUT_SECONDS=12 \
    TIKZ_MAX_CONCURRENT=2 \
    TIKZ_FMT_DIR=/opt/tikz-renderer/fmt \
    TIKZ_FMT_NAME=cme_tikz

EXPOSE 8090

HEALTHCHECK --interval=10s --timeout=5s --retries=3 --start-period=5s \
    CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/health', timeout=3)"

CMD ["python3", "/opt/tikz-renderer/server.py"]
