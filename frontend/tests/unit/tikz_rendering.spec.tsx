import React from 'react';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TikzBlock } from '../../src/pages/ReaderPage';
import { useThemeStore } from '../../src/stores/themeStore';
import { parseMarkdownToHtml } from '../../src/utils/markdownToHtml';
import {
  parseTikzFenceInfo,
  getTikzImageFilter,
  renderTikzDiagram,
  getCachedTikzResult,
  clearTikzCache,
  TikzRenderError,
} from '../../src/components/editor/utils/tikzRenderer';

describe('TikZ Rendering, Caching & Dark Mode Inversion', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearTikzCache();
    useThemeStore.setState({
      mode: 'light',
      resolvedTheme: 'light',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearTikzCache();
  });

  it('parses tikz fence info and optional theme=paper attribute', () => {
    expect(parseTikzFenceInfo('tikz')).toEqual({ isTikz: true, theme: 'invert' });
    expect(parseTikzFenceInfo('TIKZ')).toEqual({ isTikz: true, theme: 'invert' });
    expect(parseTikzFenceInfo('tikz theme=paper')).toEqual({ isTikz: true, theme: 'paper' });
    expect(parseTikzFenceInfo('tikz theme=light')).toEqual({ isTikz: true, theme: 'paper' });
    expect(parseTikzFenceInfo('mermaid')).toEqual({ isTikz: false, theme: 'invert' });
    expect(parseTikzFenceInfo('tikzish')).toEqual({ isTikz: false, theme: 'invert' });
  });

  it('applies CSS inversion filter in dark mode unless theme=paper is set', () => {
    expect(getTikzImageFilter(false, 'invert')).toBe('none');
    expect(getTikzImageFilter(true, 'invert')).toBe('invert(1) hue-rotate(180deg)');
    expect(getTikzImageFilter(true, 'paper')).toBe('none');
    expect(getTikzImageFilter(false, 'paper')).toBe('none');
  });

  it('deduplicates concurrent render requests and serves subsequent calls from L1 cache', async () => {
    const hash = 'a'.repeat(64);
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: true,
      status: 200,
      type: 'basic',
      redirected: false,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        hash,
        url: `/api/v1/tikz/${hash}.svg`,
        cached: false,
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const src = '\\usetikzlibrary{arrows.meta}\n\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}';

    // Two concurrent requests share one POST
    const [r1, r2] = await Promise.all([renderTikzDiagram(src), renderTikzDiagram(src)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1.url).toBe(`/api/v1/tikz/${hash}.svg`);
    expect(r2.url).toBe(`/api/v1/tikz/${hash}.svg`);

    // Third request hits L1 cache synchronously
    expect(getCachedTikzResult(src)?.url).toBe(`/api/v1/tikz/${hash}.svg`);
    const r3 = await renderTikzDiagram(src);
    expect(r3.url).toBe(`/api/v1/tikz/${hash}.svg`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws TikzRenderError with details on 422 compilation error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      type: 'basic',
      redirected: false,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        error: 'Undefined control sequence.',
        details: 'line 2 \\badmacro',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(renderTikzDiagram('\\badmacro')).rejects.toMatchObject({
      name: 'TikzRenderError',
      message: 'Undefined control sequence.',
      details: 'line 2 \\badmacro',
      status: 422,
    });
  });

  it('renders cached TikzBlock with dark-mode inversion by default and paper background when themeMode=paper', async () => {
    const hash = 'b'.repeat(64);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      type: 'basic',
      redirected: false,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        hash,
        url: `/api/v1/tikz/${hash}.svg`,
        cached: true,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const src = '\\begin{tikzpicture}\\node {Hi};\\end{tikzpicture}';
    await renderTikzDiagram(src);

    useThemeStore.setState({ mode: 'dark', resolvedTheme: 'dark' });

    const darkInvertHtml = renderToStaticMarkup(<TikzBlock source={src} themeMode="invert" />);
    expect(darkInvertHtml).toContain('data-testid="tikz-viewer"');
    expect(darkInvertHtml).toContain(`src="/api/v1/tikz/${hash}.svg"`);
    expect(darkInvertHtml).toContain('dark:invert dark:hue-rotate-180');

    const darkPaperHtml = renderToStaticMarkup(<TikzBlock source={src} themeMode="paper" />);
    expect(darkPaperHtml).toContain('bg-white');
    expect(darkPaperHtml).not.toContain('dark:invert');
  });

  it('emits tikz container div in parseMarkdownToHtml', () => {
    const html = parseMarkdownToHtml('```tikz\n\\draw (0,0)--(1,1);\n```');
    expect(html).toContain('<div class="tikz"');
  });
});
