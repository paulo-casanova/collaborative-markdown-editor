import { WidgetType, EditorView } from '@codemirror/view';
import { StateEffect } from '@codemirror/state';
import katex from 'katex';
import { renderMermaidSvg, getCachedMermaidSvg } from '../utils/mermaidRenderer';
import {
  renderTikzDiagram,
  getCachedTikzResult,
  TikzRenderError,
  TikzThemeMode,
} from '../utils/tikzRenderer';
import { parseGanttMarkdown } from '../../../utils/ganttParser';
import { renderVegaGantt, copyGanttAsPng } from '../utils/vegaGanttTemplate';
import hljs from 'highlight.js';

try {
  hljs.registerAliases(['udiff'], { languageName: 'diff' });
} catch {
  // ignore
}
import { findHeadingPosition, slugify } from '../../navigation/DocumentOutline';
import {
  isExternalUrl,
  stripHeadingNumberPrefix,
  validateLinkTarget,
  extractDocumentHeadings,
  matchesHeadingTarget,
} from '../../../utils/linkValidator';
import { findWorkspacePath, getWorkspaceFileUrl, isMarkdownPath } from '../../../api/documents';
import {
  parseCodeFenceHeader,
  extractSnippetFromText,
  fetchSnippetSource,
  getSnippetState,
  setSnippetState,
} from '../../../utils/snippetSync';
import { resolvePillStyle, parsePillSyntax } from '../../../utils/pillUtils';
import { type CalloutType, getCalloutSvgIcon } from '../../../utils/calloutUtils';
import { parseImageDimensionAndAlt, parseImageTarget } from '../../../utils/imageDimensions';
import {
  parseMarkdownTable,
  formatMarkdownTable,
  updateCell,
  addRow,
  deleteRow,
  addColumn,
  deleteColumn,
  setColumnAlignment,
  moveColumn,
  moveRow,
  TableData,
} from '../../../utils/tableUtils';

export const setRawTablePos = StateEffect.define<number | null>();

function getCodeBlockRange(
  view: EditorView,
  dom: HTMLElement,
  fallbackFrom: number,
  fallbackTo: number
): { from: number; to: number } {
  try {
    const pos = view.posAtDOM(dom);
    if (typeof pos === 'number' && pos >= 0 && pos <= view.state.doc.length) {
      const doc = view.state.doc;
      const startLine = doc.lineAt(pos);
      const match = startLine.text.match(/^(\s*)(`{3,}|~{3,})/);
      if (match) {
        const fence = match[2];
        const fenceLen = fence.length;
        const fenceChar = fence[0];
        for (let ln = startLine.number + 1; ln <= doc.lines; ln++) {
          const line = doc.line(ln);
          const closeMatch = line.text.match(/^(\s*)(`{3,}|~{3,})\s*$/);
          if (closeMatch && closeMatch[2][0] === fenceChar && closeMatch[2].length >= fenceLen) {
            return { from: startLine.from, to: line.to };
          }
        }
        return { from: startLine.from, to: doc.length };
      }
    }
  } catch {
    // DOM detached or pos lookup failed
  }
  return { from: fallbackFrom, to: fallbackTo };
}

function getMathBlockRange(
  view: EditorView,
  dom: HTMLElement,
  fallbackFrom: number,
  fallbackTo: number
): { from: number; to: number } {
  try {
    const pos = view.posAtDOM(dom);
    if (typeof pos === 'number' && pos >= 0 && pos <= view.state.doc.length) {
      const doc = view.state.doc;
      const startLine = doc.lineAt(pos);
      if (startLine.text.trim().startsWith('$$')) {
        if (
          startLine.text.trim().endsWith('$$') &&
          startLine.text.trim().length > 2 &&
          startLine.text.trim().slice(2).includes('$$')
        ) {
          return { from: startLine.from, to: startLine.to };
        }
        for (let ln = startLine.number + 1; ln <= doc.lines; ln++) {
          const line = doc.line(ln);
          if (line.text.trim().endsWith('$$')) {
            return { from: startLine.from, to: line.to };
          }
        }
        return { from: startLine.from, to: doc.length };
      }
    }
  } catch {
    // DOM detached or pos lookup failed
  }
  return { from: fallbackFrom, to: fallbackTo };
}

function getTableBlockRange(
  view: EditorView,
  dom: HTMLElement,
  fallbackFrom: number,
  fallbackTo: number
): { from: number; to: number } {
  try {
    const pos = view.posAtDOM(dom);
    if (typeof pos === 'number' && pos >= 0 && pos <= view.state.doc.length) {
      const doc = view.state.doc;
      const startLine = doc.lineAt(pos);
      let endLineNum = startLine.number;
      for (let ln = startLine.number; ln <= doc.lines; ln++) {
        const line = doc.line(ln);
        if (!line.text.trim().startsWith('|') && !line.text.includes('|')) {
          break;
        }
        endLineNum = ln;
      }
      return { from: startLine.from, to: doc.line(endLineNum).to };
    }
  } catch {}
  return { from: fallbackFrom, to: fallbackTo };
}

export class MathBlockWidget extends WidgetType {
  constructor(
    public latex: string,
    public from: number,
    public to: number
  ) {
    super();
  }

  eq(other: MathBlockWidget): boolean {
    return this.latex === other.latex;
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement('div');
    container.className = 'math-block-node py-2 my-0 select-none';

    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-cme-border-base bg-cme-bg-surface overflow-hidden shadow-sm';

    // Header
    const header = document.createElement('div');
    header.className =
      'flex items-center justify-between px-3.5 py-1.5 border-b border-cme-border-base bg-cme-bg-subtle text-xs';
    header.innerHTML = `
      <div class="flex items-center gap-2">
        <span class="font-semibold text-[11px] text-cme-text-muted">KaTeX Math Formula</span>
      </div>
      <div class="flex items-center gap-1">
        <button type="button" class="edit-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base transition-colors">Edit LaTeX</button>
      </div>
    `;
    card.appendChild(header);

    // Formula display container
    const body = document.createElement('div');
    body.className =
      'p-4 flex flex-col items-center justify-center overflow-x-auto min-h-[60px] cursor-pointer hover:bg-cme-bg-subtle/40 transition-colors';
    const formulaDiv = document.createElement('div');
    formulaDiv.className = 'katex-formula py-1';
    try {
      katex.render(this.latex, formulaDiv, { displayMode: true, throwOnError: false });
    } catch {
      formulaDiv.textContent = this.latex;
    }
    body.appendChild(formulaDiv);

    // Edit container (for e2e tests and inline editing)
    const editContainer = document.createElement('div');
    editContainer.className =
      'edit-container hidden p-3 border-t border-cme-border-base bg-cme-bg-subtle space-y-2';
    const textarea = document.createElement('textarea');
    textarea.className =
      'w-full px-3 py-2 text-xs font-mono rounded border border-cme-border-base bg-cme-bg-surface text-cme-text-base focus:outline-none focus:ring-1 focus:ring-cme-primary';
    textarea.value = this.latex;
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className =
      'apply-btn px-3 py-1 rounded text-xs font-medium bg-cme-primary text-white hover:bg-cme-primary/90 transition-colors';
    applyBtn.textContent = 'Apply Math';

    editContainer.appendChild(textarea);
    editContainer.appendChild(applyBtn);
    card.appendChild(body);
    card.appendChild(editContainer);
    container.appendChild(card);

    const editBtn = header.querySelector('.edit-btn') as HTMLButtonElement;
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      editContainer.classList.toggle('hidden');
      if (!editContainer.classList.contains('hidden')) {
        textarea.focus();
      }
    });

    applyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const newLatex = textarea.value.trim();
      const range = getMathBlockRange(view, container, this.from, this.to);
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: `$$\n${newLatex}\n$$` },
      });
    });

    card.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement)?.tagName !== 'TEXTAREA') {
        e.stopPropagation();
      }
    });

    body.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const range = getMathBlockRange(view, container, this.from, this.to);
      const targetPos = Math.min(range.from + 2, range.to);
      view.dispatch({
        selection: { anchor: targetPos },
        effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
      });
      view.focus();
      requestAnimationFrame(() => {
        if (view?.dom?.isConnected) {
          view.dispatch({
            effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
          });
        }
      });
    });

    return container;
  }
}

export class MermaidBlockWidget extends WidgetType {
  constructor(
    public source: string,
    public from: number,
    public to: number,
    public isDark: boolean = false
  ) {
    super();
  }

  eq(other: MermaidBlockWidget): boolean {
    return (
      this.source === other.source &&
      this.isDark === other.isDark
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement('div');
    container.className = 'mermaid-block-node py-2 my-0 select-none';

    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-cme-border-base bg-cme-bg-surface overflow-hidden shadow-sm';

    let zoom = 1;

    // Header bar with Zoom controls, Edit Source button, etc.
    const header = document.createElement('div');
    header.className =
      'flex items-center justify-between px-3.5 py-1.5 border-b border-cme-border-base bg-cme-bg-subtle text-xs';
    header.innerHTML = `
      <div class="flex items-center gap-2">
        <span class="font-semibold text-[11px] text-cme-text-muted">Mermaid Diagram</span>
      </div>
      <div class="flex items-center gap-1">
        <button type="button" title="Zoom In" class="zoom-in-btn px-1.5 py-0.5 rounded text-[11px] border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover">+</button>
        <button type="button" title="Reset Zoom" class="zoom-reset-btn px-1.5 py-0.5 rounded text-[11px] border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover">Reset</button>
        <span class="zoom-text px-1 text-[11px] font-mono text-cme-text-muted">100%</span>
        <button type="button" class="edit-source-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base">Edit Source</button>
      </div>
    `;
    card.appendChild(header);

    // SVG container
    const svgWrapper = document.createElement('div');
    svgWrapper.className =
      'mermaid-svg-container p-4 flex items-center justify-center overflow-x-auto min-h-[100px] cursor-pointer';
    card.appendChild(svgWrapper);

    // Source editor drawer (for interactive toggles and e2e tests)
    const drawer = document.createElement('div');
    drawer.className =
      'source-drawer hidden p-3 border-t border-cme-border-base bg-cme-bg-subtle space-y-2';
    const textarea = document.createElement('textarea');
    textarea.className =
      'w-full px-3 py-2 text-xs font-mono rounded border border-cme-border-base bg-cme-bg-surface text-cme-text-base min-h-[80px] focus:outline-none focus:ring-1 focus:ring-cme-primary';
    textarea.value = this.source;
    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className =
      'preview-btn px-3 py-1 rounded text-xs font-medium bg-cme-primary text-white hover:bg-cme-primary/90 transition-colors';
    previewBtn.textContent = 'Preview';
    drawer.appendChild(textarea);
    drawer.appendChild(previewBtn);
    card.appendChild(drawer);
    container.appendChild(card);

    const zoomText = header.querySelector('.zoom-text') as HTMLSpanElement;
    const zoomInBtn = header.querySelector('.zoom-in-btn') as HTMLButtonElement;
    const resetZoomBtn = header.querySelector('.zoom-reset-btn') as HTMLButtonElement;
    const editSourceBtn = header.querySelector('.edit-source-btn') as HTMLButtonElement;

    const updateZoom = (z: number) => {
      zoom = z;
      zoomText.textContent = `${Math.round(zoom * 100)}%`;
      const svg = svgWrapper.querySelector('svg');
      if (svg) svg.style.transform = `scale(${zoom})`;
    };

    zoomInBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      updateZoom(zoom + 0.15);
    });

    resetZoomBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      updateZoom(1);
    });

    editSourceBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      drawer.classList.remove('hidden');
      svgWrapper.classList.add('hidden');
    });

    previewBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const newSource = textarea.value.trim();
      drawer.classList.add('hidden');
      svgWrapper.classList.remove('hidden');
      if (newSource !== this.source) {
        const range = getCodeBlockRange(view, container, this.from, this.to);
        view.dispatch({
          changes: { from: range.from, to: range.to, insert: `\`\`\`mermaid\n${newSource}\n\`\`\`` },
        });
      }
    });

    // Intercept mousedown on card so CodeMirror does not trigger text selection / scrolling
    card.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement)?.tagName !== 'TEXTAREA') {
        e.stopPropagation();
      }
    });

    // Clicking the diagram collapses the preview widget and switches to live source editing
    const activateSourceEditing = (e?: MouseEvent) => {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      const range = getCodeBlockRange(view, container, this.from, this.to);
      const doc = view.state.doc;
      const firstLine = doc.lineAt(range.from);
      // Place cursor right after the opening fence (start of first line inside mermaid block)
      const targetPos = Math.min(firstLine.to + 1, range.to);

      view.dispatch({
        selection: { anchor: targetPos },
        effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
      });
      view.focus();

      requestAnimationFrame(() => {
        if (view?.dom?.isConnected) {
          view.dispatch({
            effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
          });
        }
      });
    };

    svgWrapper.addEventListener('click', (e) => {
      activateSourceEditing(e);
    });

    // Check cache first for synchronous render without blinking
    const cachedSvg = getCachedMermaidSvg(this.source, this.isDark);
    if (cachedSvg) {
      svgWrapper.innerHTML = cachedSvg;
    } else {
      // Render Mermaid async
      renderMermaidSvg(this.source, this.isDark)
        .then((svg) => {
          svgWrapper.innerHTML = svg;
        })
        .catch((err) => {
          svgWrapper.innerHTML = `<div class="text-xs text-rose-500 font-mono p-2">Mermaid render error: ${err.message || 'Syntax error'}</div>`;
        });
    }

    return container;
  }
}

export class TikzBlockWidget extends WidgetType {
  constructor(
    public source: string,
    public rawInfo: string,
    public themeMode: TikzThemeMode,
    public from: number,
    public to: number,
    public isDark: boolean = false
  ) {
    super();
  }

  eq(other: TikzBlockWidget): boolean {
    return (
      this.source === other.source &&
      this.themeMode === other.themeMode &&
      this.isDark === other.isDark
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement('div');
    container.className = 'tikz-block-node py-2 my-0 select-none';

    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-cme-border-base bg-cme-bg-surface overflow-hidden shadow-sm';

    let zoom = 1;

    const header = document.createElement('div');
    header.className =
      'flex items-center justify-between px-3.5 py-1.5 border-b border-cme-border-base bg-cme-bg-subtle text-xs';
    header.innerHTML = `
      <div class="flex items-center gap-2">
        <span class="font-semibold text-[11px] text-cme-text-muted">TikZ Diagram</span>
        ${this.themeMode === 'paper' ? '<span class="px-1.5 py-0.5 rounded text-[10px] bg-cme-bg-surface border border-cme-border-base text-cme-text-muted">paper</span>' : ''}
      </div>
      <div class="flex items-center gap-1">
        <button type="button" title="Zoom In" class="zoom-in-btn px-1.5 py-0.5 rounded text-[11px] border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover">+</button>
        <button type="button" title="Reset Zoom" class="zoom-reset-btn px-1.5 py-0.5 rounded text-[11px] border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover">Reset</button>
        <span class="zoom-text px-1 text-[11px] font-mono text-cme-text-muted">100%</span>
        <button type="button" class="edit-source-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base">Edit Source</button>
      </div>
    `;
    card.appendChild(header);

    const svgWrapper = document.createElement('div');
    svgWrapper.className =
      'tikz-svg-container p-4 flex items-center justify-center overflow-x-auto min-h-[100px] cursor-pointer' +
      (this.themeMode === 'paper' ? ' bg-white' : '');
    card.appendChild(svgWrapper);

    const drawer = document.createElement('div');
    drawer.className =
      'source-drawer hidden p-3 border-t border-cme-border-base bg-cme-bg-subtle space-y-2';
    const textarea = document.createElement('textarea');
    textarea.className =
      'w-full px-3 py-2 text-xs font-mono rounded border border-cme-border-base bg-cme-bg-surface text-cme-text-base min-h-[100px] focus:outline-none focus:ring-1 focus:ring-cme-primary';
    textarea.value = this.source;
    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className =
      'preview-btn px-3 py-1 rounded text-xs font-medium bg-cme-primary text-white hover:bg-cme-primary/90 transition-colors';
    previewBtn.textContent = 'Render Preview';
    drawer.appendChild(textarea);
    drawer.appendChild(previewBtn);
    card.appendChild(drawer);
    container.appendChild(card);

    const zoomText = header.querySelector('.zoom-text') as HTMLSpanElement;
    const zoomInBtn = header.querySelector('.zoom-in-btn') as HTMLButtonElement;
    const resetZoomBtn = header.querySelector('.zoom-reset-btn') as HTMLButtonElement;
    const editSourceBtn = header.querySelector('.edit-source-btn') as HTMLButtonElement;

    const updateZoom = (z: number) => {
      zoom = z;
      zoomText.textContent = `${Math.round(zoom * 100)}%`;
      const img = svgWrapper.querySelector('img');
      if (img) {
        img.style.transform = `scale(${zoom})`;
        img.style.transformOrigin = 'center center';
      }
    };

    zoomInBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      updateZoom(zoom + 0.15);
    });

    resetZoomBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      updateZoom(1);
    });

    editSourceBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      drawer.classList.remove('hidden');
      svgWrapper.classList.add('hidden');
    });

    previewBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const newSource = textarea.value.trim();
      drawer.classList.add('hidden');
      svgWrapper.classList.remove('hidden');
      if (newSource !== this.source) {
        const range = getCodeBlockRange(view, container, this.from, this.to);
        const fenceInfo = this.rawInfo || 'tikz';
        view.dispatch({
          changes: { from: range.from, to: range.to, insert: `\`\`\`${fenceInfo}\n${newSource}\n\`\`\`` },
        });
      }
    });

    card.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement)?.tagName !== 'TEXTAREA') {
        e.stopPropagation();
      }
    });

    const activateSourceEditing = (e?: MouseEvent) => {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      const range = getCodeBlockRange(view, container, this.from, this.to);
      const doc = view.state.doc;
      const firstLine = doc.lineAt(range.from);
      const targetPos = Math.min(firstLine.to + 1, range.to);

      view.dispatch({
        selection: { anchor: targetPos },
        effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
      });
      view.focus();
    };

    svgWrapper.addEventListener('click', (e) => {
      activateSourceEditing(e);
    });

    const mountImage = (url: string) => {
      svgWrapper.innerHTML = '';
      const img = document.createElement('img');
      img.src = url;
      img.alt = 'TikZ diagram';
      img.className =
        'max-w-full h-auto block select-none' +
        (this.themeMode === 'invert' ? ' dark:invert dark:hue-rotate-180' : '');
      img.draggable = false;
      if (zoom !== 1) {
        img.style.transform = `scale(${zoom})`;
        img.style.transformOrigin = 'center center';
      }
      svgWrapper.appendChild(img);
    };

    const cached = getCachedTikzResult(this.source);
    if (cached) {
      mountImage(cached.url);
    } else {
      svgWrapper.innerHTML =
        '<div class="text-xs text-cme-text-muted font-mono animate-pulse">Compiling TikZ diagram...</div>';
      renderTikzDiagram(this.source)
        .then((res) => {
          mountImage(res.url);
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : 'TikZ render error';
          const details = err instanceof TikzRenderError && err.details ? err.details : '';
          svgWrapper.innerHTML = '';
          const errBox = document.createElement('div');
          errBox.className = 'w-full text-xs text-rose-500 font-mono p-2 space-y-1';
          const title = document.createElement('div');
          title.className = 'font-semibold';
          title.textContent = `TikZ render error: ${msg}`;
          errBox.appendChild(title);
          if (details && details !== msg) {
            const pre = document.createElement('pre');
            pre.className = 'text-[11px] whitespace-pre-wrap opacity-85 bg-rose-500/5 p-2 rounded border border-rose-500/20 overflow-x-auto';
            pre.textContent = details;
            errBox.appendChild(pre);
          }
          svgWrapper.appendChild(errBox);
        });
    }

    return container;
  }
}

export class GanttBlockWidget extends WidgetType {
  constructor(
    public source: string,
    public from: number,
    public to: number,
    public isDark: boolean = false
  ) {
    super();
  }

  eq(other: GanttBlockWidget): boolean {
    return (
      this.source === other.source &&
      this.isDark === other.isDark
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement('div');
    container.className = 'gantt-block-node py-2 my-0 select-none';

    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-cme-border-base bg-transparent overflow-hidden';

    const model = parseGanttMarkdown(this.source);
    let activeVegaResult: any = null;

    // Header bar
    const header = document.createElement('div');
    header.className =
      'flex items-center justify-between px-3.5 py-1.5 border-b border-cme-border-base bg-transparent text-xs';
    header.innerHTML = `
      <div class="flex items-center gap-2">
        <span class="font-semibold text-[11px] text-cme-text-muted">Gantt Chart</span>
        ${model.title ? `<span class="text-[11px] font-medium text-cme-text-base">${escapeHtml(model.title)}</span>` : ''}
      </div>
      <div class="flex items-center gap-1.5">
        <button type="button" class="copy-png-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base transition-colors flex items-center gap-1" title="Copy Gantt chart as PNG to clipboard">Copy PNG</button>
        <button type="button" class="edit-source-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base transition-colors">Edit Source</button>
      </div>
    `;
    card.appendChild(header);

    // Chart container
    const chartWrapper = document.createElement('div');
    chartWrapper.className =
      'gantt-chart-container p-3 flex items-start justify-start w-full overflow-hidden min-h-[100px] cursor-pointer bg-transparent';
    card.appendChild(chartWrapper);

    container.appendChild(card);

    const activateSourceEditing = (e?: MouseEvent) => {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      const range = getCodeBlockRange(view, container, this.from, this.to);
      const doc = view.state.doc;
      const firstLine = doc.lineAt(range.from);
      const targetPos = Math.min(firstLine.to + 1, range.to);

      view.dispatch({
        selection: { anchor: targetPos },
        effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
      });
      view.focus();

      requestAnimationFrame(() => {
        if (view?.dom?.isConnected) {
          view.dispatch({
            effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
          });
        }
      });
    };

    const editSourceBtn = header.querySelector('.edit-source-btn') as HTMLButtonElement;
    if (editSourceBtn) {
      editSourceBtn.addEventListener('click', (e) => {
        activateSourceEditing(e);
      });
    }

    const copyPngBtn = header.querySelector('.copy-png-btn') as HTMLButtonElement;
    if (copyPngBtn) {
      copyPngBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!activeVegaResult) return;
        try {
          copyPngBtn.disabled = true;
          const ok = await copyGanttAsPng(activeVegaResult, model.title || 'gantt-chart');
          if (ok) {
            const originalText = copyPngBtn.innerHTML;
            copyPngBtn.innerHTML = '<span class="text-emerald-500 font-semibold">Copied!</span>';
            setTimeout(() => {
              copyPngBtn.innerHTML = originalText;
              copyPngBtn.disabled = false;
            }, 2000);
          } else {
            copyPngBtn.disabled = false;
          }
        } catch (err) {
          console.error('Failed to copy PNG:', err);
          copyPngBtn.disabled = false;
        }
      });
    }

    chartWrapper.addEventListener('click', (e) => {
      if ((e.target as HTMLElement)?.closest('.vega-actions')) return;
      if ((e.target as HTMLElement)?.closest('.copy-png-btn')) return;
      activateSourceEditing(e);
    });

    if (model.errors.length > 0) {
      chartWrapper.innerHTML = `<div class="text-xs text-rose-500 font-mono p-2">Failed to render Gantt chart: ${model.errors.join('; ')}</div>`;
    } else {
      renderVegaGantt(chartWrapper, model, this.isDark)
        .then((res) => {
          activeVegaResult = res;
        })
        .catch((err) => {
          chartWrapper.innerHTML = `<div class="text-xs text-rose-500 font-mono p-2">Gantt render error: ${err?.message || 'Syntax error'}</div>`;
        });
    }

    return container;
  }
}

export class HeadingNumberWidget extends WidgetType {
  constructor(public numberPrefix: string) {
    super();
  }

  eq(other: HeadingNumberWidget): boolean {
    return this.numberPrefix === other.numberPrefix;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cme-heading-number font-mono text-cme-primary/85 mr-1.5 select-none';
    span.setAttribute('data-testid', 'heading-number-badge');
    span.textContent = `${this.numberPrefix} `;
    return span;
  }
}

export class ListMarkerWidget extends WidgetType {
  constructor(public marker: string) {
    super();
  }

  eq(other: ListMarkerWidget): boolean {
    return this.marker === other.marker;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cme-list-marker font-mono text-cme-primary/85 select-none font-medium';
    span.setAttribute('data-testid', 'list-marker-badge');
    span.textContent = this.marker;
    return span;
  }
}

export function getBulletChar(level: number): string {
  const mod = ((level % 3) + 3) % 3;
  if (mod === 1) return '◦';
  if (mod === 2) return '▪';
  return '•';
}

export class BulletMarkerWidget extends WidgetType {
  constructor(
    public bullet: string,
    public level: number = 0
  ) {
    super();
  }

  eq(other: BulletMarkerWidget): boolean {
    return this.bullet === other.bullet && this.level === other.level;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className =
      'cme-bullet-marker select-none font-medium text-cme-primary/85 inline-block text-center';
    span.setAttribute('data-testid', 'bullet-marker-badge');
    span.setAttribute('data-level', String(this.level));
    span.textContent = this.bullet;
    return span;
  }
}

export function toAlpha(n: number): string {
  let str = '';
  let val = n;
  while (val > 0) {
    const rem = (val - 1) % 26;
    str = String.fromCharCode(97 + rem) + str;
    val = Math.floor((val - 1) / 26);
  }
  return str || 'a';
}

export function toRoman(n: number): string {
  const lookup: [number, string][] = [
    [1000, 'm'],
    [900, 'cm'],
    [500, 'd'],
    [400, 'cd'],
    [100, 'c'],
    [90, 'xc'],
    [50, 'l'],
    [40, 'xl'],
    [10, 'x'],
    [9, 'ix'],
    [5, 'v'],
    [4, 'iv'],
    [1, 'i'],
  ];
  let roman = '';
  let val = n;
  for (const [v, char] of lookup) {
    while (val >= v) {
      roman += char;
      val -= v;
    }
  }
  return roman || 'i';
}

export class ImageEmbedWidget extends WidgetType {
  constructor(
    public alt: string,
    public src: string,
    public from: number,
    public to: number,
    public docPath?: string,
    public linkHref?: string
  ) {
    super();
  }

  eq(other: ImageEmbedWidget): boolean {
    return (
      this.alt === other.alt &&
      this.src === other.src &&
      this.docPath === other.docPath &&
      this.linkHref === other.linkHref
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const isLinked = Boolean(this.linkHref);
    const wrapper = document.createElement('span');
    wrapper.className = isLinked
      ? 'cme-image-embed inline-flex items-center my-0.5 mx-0.5 select-none max-w-full align-middle'
      : 'cme-image-embed inline-flex flex-col items-start gap-1 my-1 select-none max-w-full';

    const parsed = parseImageDimensionAndAlt(this.alt, this.src);
    const targetInfo = parseImageTarget(this.src);
    const cleanSrc = targetInfo.cleanSrc;
    const displayAlt = parsed.altText || targetInfo.title || cleanSrc;

    const resolvedUrl =
      isExternalUrl(cleanSrc) || cleanSrc.startsWith('data:') || cleanSrc.startsWith('blob:')
        ? (cleanSrc.includes(' ') ? encodeURI(cleanSrc) : cleanSrc)
        : getWorkspaceFileUrl(cleanSrc, this.docPath);

    const link = document.createElement('a');
    if (this.linkHref) {
      const cleanHref = this.linkHref.trim();
      if (isExternalUrl(cleanHref) || cleanHref.startsWith('mailto:')) {
        link.href = cleanHref;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = `${displayAlt} (Click to open ${cleanHref})`;
      } else {
        const hashIdx = cleanHref.indexOf('#');
        const targetDoc = hashIdx >= 0 ? cleanHref.slice(0, hashIdx).trim() : cleanHref.trim();
        const anchor = hashIdx >= 0 ? cleanHref.slice(hashIdx + 1).trim() : '';
        link.href = '#';
        link.title = `${displayAlt} (Click to open ${cleanHref})`;
        link.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          window.dispatchEvent(
            new CustomEvent('cme-open-wikilink', {
              detail: { target: targetDoc, anchor },
            })
          );
        };
      }
      link.className =
        'inline-block rounded overflow-hidden align-middle hover:opacity-80 transition-opacity max-w-full';
    } else {
      link.href = resolvedUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = `${displayAlt} (Click to open in new tab)`;
      link.className =
        'inline-block rounded-lg overflow-hidden border border-cme-border-base bg-cme-bg-surface shadow-sm hover:border-cme-primary transition-colors max-w-full';
    }

    const img = document.createElement('img');
    img.src = resolvedUrl;
    img.alt = displayAlt;
    img.className = 'max-w-full block align-middle';

    if (parsed.width) {
      if (parsed.width.endsWith('%')) {
        wrapper.style.width = parsed.width;
        link.style.width = '100%';
        img.style.width = '100%';
      } else {
        img.style.width = parsed.width;
      }
    }
    if (parsed.height) {
      img.style.height = parsed.height;
      img.style.objectFit = 'contain';
    } else {
      img.style.height = 'auto';
    }

    img.onerror = () => {
      wrapper.innerHTML = '';
      const badge = document.createElement('span');
      badge.className =
        'inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono rounded border border-rose-500/40 bg-rose-500/10 text-rose-500 shadow-sm select-none cursor-pointer hover:bg-rose-500/20 transition-colors';
      badge.innerHTML = `🖼⚠ Image not found: <span class="underline font-semibold">${cleanSrc}</span>`;
      badge.title = `Image file could not be loaded: ${cleanSrc} (Click to edit)`;
      badge.onclick = (e) => {
        e.stopPropagation();
        let clickPos = this.from + 2;
        try {
          const domPos = view.posAtDOM(wrapper);
          if (typeof domPos === 'number' && domPos >= 0) clickPos = domPos + 2;
        } catch {}
        view.dispatch({ selection: { anchor: clickPos } });
        view.focus();
      };
      wrapper.appendChild(badge);
    };

    link.appendChild(img);
    wrapper.appendChild(link);

    wrapper.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      let clickPos = this.from + 2;
      try {
        const domPos = view.posAtDOM(wrapper);
        if (typeof domPos === 'number' && domPos >= 0) clickPos = domPos + 2;
      } catch {}
      view.dispatch({ selection: { anchor: clickPos } });
      view.focus();
    });

    return wrapper;
  }
}

export class WikiLinkWidget extends WidgetType {
  constructor(
    public target: string,
    public label: string,
    public from: number,
    public to: number,
    public isValid: boolean = true,
    public isMarkdownLink: boolean = false,
    public invalidReason: string = '',
    public docPath?: string
  ) {
    super();
  }

  eq(other: WikiLinkWidget): boolean {
    return (
      this.target === other.target &&
      this.label === other.label &&
      this.isValid === other.isValid &&
      this.isMarkdownLink === other.isMarkdownLink &&
      this.docPath === other.docPath
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className = `${this.isMarkdownLink ? 'markdown-link-node' : 'wiki-link-node'} inline-block align-middle select-none relative my-0 mx-0.5`;
    if (!this.isValid) {
      span.setAttribute('data-broken-link', 'true');
    }

    const cleanTarget = this.target.trim();
    const external = isExternalUrl(cleanTarget);
    const hashIndex = cleanTarget.indexOf('#');
    const targetDoc = !external && hashIndex >= 0 ? cleanTarget.slice(0, hashIndex).trim() : cleanTarget;
    const rawAnchor = !external && hashIndex >= 0 ? cleanTarget.slice(hashIndex + 1).trim() : '';
    let isSameDoc = !external && (cleanTarget.startsWith('#') || targetDoc === '');
    let effectiveAnchor = rawAnchor;
    if (!external && !isSameDoc && targetDoc) {
      if (findHeadingPosition(view.state.doc, targetDoc)) {
        isSameDoc = true;
        effectiveAnchor = rawAnchor || targetDoc;
      }
    }
    const resolvedWorkspaceDoc = !external && !isSameDoc && targetDoc ? findWorkspacePath(targetDoc, this.docPath) : '';
    const effectiveTargetDoc = resolvedWorkspaceDoc || targetDoc;
    const strippedAnchor = stripHeadingNumberPrefix(effectiveAnchor);
    const anchorSlug = effectiveAnchor ? slugify(strippedAnchor || effectiveAnchor) : '';
    const isNonMarkdownAsset = !external && !isSameDoc && !isMarkdownPath(effectiveTargetDoc);

    const pill = document.createElement('span');
    if (this.isValid) {
      pill.className =
        'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-mono text-xs cursor-pointer border border-cme-primary/30 bg-cme-primary/5 text-cme-primary hover:bg-cme-primary/15 transition-colors';
    } else {
      pill.className =
        'broken-link-pill inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-mono text-xs cursor-pointer border border-rose-500/50 bg-rose-500/10 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 transition-colors';
    }

    const displayLabel =
      this.label || (isSameDoc ? (effectiveAnchor ? `#${effectiveAnchor}` : cleanTarget) : cleanTarget);

    const underlineClass = this.isValid
      ? 'decoration-cme-primary/40'
      : 'decoration-rose-500/60';
    const warningHtml = !this.isValid
      ? `<span class="broken-link-sign text-rose-600 dark:text-rose-400 font-bold" data-testid="broken-link-indicator" title="${escapeHtml(this.invalidReason || 'Target file or heading does not exist')}">⚠</span>`
      : '';

    pill.innerHTML = `${warningHtml}<span class="font-medium underline ${underlineClass} underline-offset-2">${escapeHtml(displayLabel)}</span><span class="open-icon opacity-70 hover:opacity-100 text-[10px] ml-0.5" title="${isSameDoc ? 'Jump to heading' : 'Open target'}">${isSameDoc ? '↓' : '↗'}</span>`;
    pill.title = !this.isValid
      ? `Broken link: ${this.invalidReason || cleanTarget}`
      : external
        ? `External link: ${cleanTarget} (Click to open)`
        : isSameDoc
          ? `Heading link: ${cleanTarget} (Click to jump to heading)`
          : `Link: ${cleanTarget} (Click to open)`;
    span.appendChild(pill);

    // Popover
    const popover = document.createElement('div');
    popover.className =
      'hidden absolute left-0 bottom-full mb-1.5 w-64 p-3 bg-cme-bg-surface border border-cme-border-base rounded-xl shadow-xl z-50 text-xs space-y-2';
    if (isSameDoc) {
      popover.innerHTML = `
        <div class="space-y-1">
          <label class="font-semibold text-cme-text-muted text-[10px]">Target Heading:</label>
          <input type="text" readonly class="w-full px-2 py-1 text-xs font-mono rounded border border-cme-border-base bg-cme-bg-subtle text-cme-text-base focus:outline-none" value="#${escapeHtml(effectiveAnchor || rawAnchor)}" />
        </div>
        <div class="flex items-center justify-between pt-1 border-t border-cme-border-base">
          <button type="button" class="jump-btn px-2 py-1 rounded text-xs font-medium bg-cme-primary text-white hover:bg-cme-primary/90 transition-colors">Jump to Heading</button>
        </div>
      `;
    } else {
      popover.innerHTML = `
        <div class="space-y-1">
          <label class="font-semibold text-cme-text-muted text-[10px]">Target:</label>
          <input type="text" class="w-full px-2 py-1 text-xs font-mono rounded border border-cme-border-base bg-cme-bg-subtle text-cme-text-base focus:outline-none focus:ring-1 focus:ring-cme-primary" placeholder="e.g. guides/intro.md" value="${escapeHtml(this.target)}" />
        </div>
        <div class="flex items-center justify-between pt-1 border-t border-cme-border-base">
          <button type="button" class="open-btn px-2 py-1 rounded text-xs font-medium bg-cme-primary text-white hover:bg-cme-primary/90 transition-colors">Open File</button>
        </div>
      `;
    }
    span.appendChild(popover);

    const jumpToHeading = () => {
      const headingRef = effectiveAnchor || rawAnchor;
      const pos = findHeadingPosition(view.state.doc, headingRef);
      if (pos) {
        view.dispatch({
          selection: { anchor: pos.from },
          effects: EditorView.scrollIntoView(pos.from, { y: 'start', yMargin: 40 }),
        });
        view.focus();
        requestAnimationFrame(() => {
          if (view?.dom?.isConnected) {
            view.dispatch({
              effects: EditorView.scrollIntoView(pos.from, { y: 'start', yMargin: 40 }),
            });
          }
        });
        popover.classList.add('hidden');
        return true;
      }
      return false;
    };

    const navigateToTarget = () => {
      if (external) {
        window.open(cleanTarget, '_blank', 'noopener,noreferrer');
        popover.classList.add('hidden');
        return;
      }
      if (isNonMarkdownAsset) {
        window.open(getWorkspaceFileUrl(effectiveTargetDoc, this.docPath), '_blank', 'noopener,noreferrer');
        popover.classList.add('hidden');
        return;
      }
      if (isSameDoc) {
        jumpToHeading();
        return;
      }
      let handled = false;
      const onHandled = () => {
        handled = true;
      };
      window.addEventListener('cme-wikilink-handled', onHandled, { once: true });
      window.dispatchEvent(
        new CustomEvent('cme-open-wikilink', {
          detail: { target: effectiveTargetDoc, anchor: anchorSlug },
        })
      );
      setTimeout(() => {
        window.removeEventListener('cme-wikilink-handled', onHandled);
        if (!handled && typeof window !== 'undefined') {
          const hashPart = anchorSlug ? `#${anchorSlug}` : '';
          if (!window.location.search.includes(encodeURIComponent(effectiveTargetDoc))) {
            window.location.href = `/documents/by-path?path=${encodeURIComponent(effectiveTargetDoc)}${hashPart}`;
          }
        }
      }, 50);
    };

    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetEl = e.target as HTMLElement;
      if (external || isNonMarkdownAsset) {
        navigateToTarget();
        return;
      }
      if (isSameDoc) {
        const jumped = jumpToHeading();
        if (!jumped) {
          popover.classList.toggle('hidden');
        }
        return;
      }
      if (
        this.isMarkdownLink ||
        e.ctrlKey ||
        e.metaKey ||
        targetEl.classList.contains('open-icon')
      ) {
        navigateToTarget();
        return;
      }
      popover.classList.toggle('hidden');
    });

    const openBtn = popover.querySelector('.open-btn') as HTMLButtonElement;
    openBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      navigateToTarget();
    });

    const jumpBtn = popover.querySelector('.jump-btn') as HTMLButtonElement;
    jumpBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      jumpToHeading();
    });

    return span;
  }
}

export class TaskCheckboxWidget extends WidgetType {
  constructor(
    public checked: boolean,
    public pos: number
  ) {
    super();
  }

  eq(other: TaskCheckboxWidget): boolean {
    return this.checked === other.checked;
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = this.checked;
    const isEditable = view.state.facet(EditorView.editable);
    if (!isEditable) {
      input.disabled = true;
      input.className =
        'mr-1.5 align-middle rounded border-cme-border-base text-cme-primary focus:ring-0 cursor-not-allowed opacity-70';
    } else {
      input.className =
        'mr-1.5 align-middle rounded border-cme-border-base text-cme-primary focus:ring-0 cursor-pointer';
      input.addEventListener('click', (e) => {
        e.stopPropagation();
        let clickPos = this.pos;
        try {
          const domPos = view.posAtDOM(input);
          if (typeof domPos === 'number' && domPos >= 0) clickPos = domPos;
        } catch {}
        const newBox = input.checked ? '[x]' : '[ ]';
        view.dispatch({
          changes: { from: clickPos, to: clickPos + 3, insert: newBox },
        });
      });
    }
    return input;
  }
}

export class DividerWidget extends WidgetType {
  constructor(public from: number = 0) {
    super();
  }

  eq(_other: DividerWidget): boolean {
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cme-divider-node py-3 my-0 flex items-center cursor-pointer';
    const hr = document.createElement('hr');
    hr.className = 'w-full border-t border-cme-border-base m-0 p-0 pointer-events-none';
    wrap.appendChild(hr);
    wrap.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });
    wrap.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      let clickPos = this.from;
      try {
        const domPos = view.posAtDOM(wrap);
        if (typeof domPos === 'number' && domPos >= 0) clickPos = domPos;
      } catch {}
      view.dispatch({
        selection: { anchor: clickPos },
        effects: EditorView.scrollIntoView(clickPos, { y: 'nearest', yMargin: 60 }),
      });
      view.focus();
    });
    return wrap;
  }
}

export class CodeBlockWidget extends WidgetType {
  constructor(
    public language: string,
    public code: string,
    public from: number,
    public to: number,
    public docPath?: string
  ) {
    super();
  }

  eq(other: CodeBlockWidget): boolean {
    return (
      this.language === other.language &&
      this.code === other.code &&
      this.docPath === other.docPath
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement('div');
    container.className = 'code-block-wrapper py-2 my-0 select-none';

    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-cme-border-base bg-cme-bg-subtle overflow-hidden shadow-sm';

    const header = document.createElement('div');
    header.className =
      'flex items-center justify-between px-3 py-1.5 border-b border-cme-border-base bg-cme-bg-surface/80 text-xs gap-2 min-w-0';

    const snippetInfo = parseCodeFenceHeader(this.language);
    const isSnippet = snippetInfo.isSnippet;
    const effectiveLang = (snippetInfo.language || '').toLowerCase().trim();

    if (isSnippet) {
      const sourceDisplay =
        snippetInfo.source.length > 36
          ? '...' + snippetInfo.source.slice(-33)
          : snippetInfo.source;

      const leftContainer = document.createElement('div');
      leftContainer.className = 'flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden';

      const langBadge = document.createElement('span');
      langBadge.className =
        'px-1.5 py-0.5 rounded bg-cme-bg-subtle font-mono text-[11px] font-semibold text-cme-text-base border border-cme-border-base uppercase shrink-0';
      langBadge.textContent = effectiveLang || 'code';
      leftContainer.appendChild(langBadge);

      const sourceLink = document.createElement('span');
      sourceLink.className =
        'font-mono text-[11px] text-cme-primary flex items-center gap-1 select-text shrink-0 truncate max-w-[200px]';
      sourceLink.title = `${snippetInfo.source} #${snippetInfo.marker}`;
      sourceLink.innerHTML = `🔗 ${escapeHtml(sourceDisplay)}<span class="text-cme-text-muted">#${escapeHtml(snippetInfo.marker)}</span>`;
      leftContainer.appendChild(sourceLink);

      const badge = document.createElement('span');
      badge.className = 'sync-status-badge min-w-0 truncate';
      leftContainer.appendChild(badge);

      header.appendChild(leftContainer);

      const rightContainer = document.createElement('div');
      rightContainer.className = 'flex items-center gap-1.5 shrink-0';

      const resyncBtn = document.createElement('button');
      resyncBtn.type = 'button';
      resyncBtn.className =
        'resync-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base transition-colors cursor-pointer';
      resyncBtn.setAttribute('data-testid', 'resync-snippet-btn');
      resyncBtn.title = 'Re-sync code snippet from source';
      resyncBtn.textContent = 'Sync';
      rightContainer.appendChild(resyncBtn);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className =
        'copy-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base transition-colors';
      copyBtn.textContent = 'Copy';
      rightContainer.appendChild(copyBtn);

      header.appendChild(rightContainer);

      const updateSyncBadge = (status?: string, error?: string) => {
        if (status === 'syncing') {
          badge.innerHTML = `<span class="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400 font-sans text-[11px] font-medium animate-pulse inline-flex items-center gap-1 shrink-0">⟳ Syncing...</span>`;
        } else if (status === 'failed') {
          const errDisplay = error ? escapeHtml(error) : 'Snippet sync failed';
          badge.innerHTML = `<span class="px-1.5 py-0.5 rounded bg-rose-500/10 text-rose-600 dark:text-rose-400 font-sans text-[11px] font-medium inline-flex items-center gap-1 border border-rose-500/30 truncate max-w-full" data-testid="snippet-sync-warning" title="${errDisplay}">⚠ ${errDisplay}</span>`;
        } else if (status === 'synced') {
          badge.innerHTML = `<span class="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-sans text-[11px] font-medium inline-flex items-center gap-1 shrink-0" data-testid="snippet-sync-success">✓ Synced</span>`;
        } else {
          badge.innerHTML = '';
        }
      };

      const triggerSync = (force: boolean = false) => {
        const cached = getSnippetState(snippetInfo.source, snippetInfo.marker);
        if (!force && cached) {
          updateSyncBadge(cached.status, cached.error);
          if (
            cached.status === 'synced' &&
            cached.code !== undefined &&
            cached.code.trim() !== this.code.trim()
          ) {
            const range = getCodeBlockRange(view, container, this.from, this.to);
            view.dispatch({
              changes: {
                from: range.from,
                to: range.to,
                insert: `\`\`\`${this.language}\n${cached.code}\n\`\`\``,
              },
            });
          }
          return;
        }

        updateSyncBadge('syncing');
        setSnippetState(snippetInfo.source, snippetInfo.marker, { status: 'syncing' });

        fetchSnippetSource(snippetInfo.source, this.docPath)
          .then((rawSource) => {
            const extracted = extractSnippetFromText(rawSource, snippetInfo.marker);
            if (extracted.error) {
              setSnippetState(snippetInfo.source, snippetInfo.marker, {
                status: 'failed',
                error: extracted.error,
              });
              updateSyncBadge('failed', extracted.error);
            } else {
              setSnippetState(snippetInfo.source, snippetInfo.marker, {
                status: 'synced',
                code: extracted.code,
              });
              updateSyncBadge('synced');
              if (extracted.code.trim() !== this.code.trim()) {
                const range = getCodeBlockRange(view, container, this.from, this.to);
                view.dispatch({
                  changes: {
                    from: range.from,
                    to: range.to,
                    insert: `\`\`\`${this.language}\n${extracted.code}\n\`\`\``,
                  },
                });
              }
            }
          })
          .catch((err) => {
            const errMsg = err?.message || 'Network error';
            setSnippetState(snippetInfo.source, snippetInfo.marker, {
              status: 'failed',
              error: errMsg,
            });
            updateSyncBadge('failed', errMsg);
          });
      };

      triggerSync(false);

      resyncBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        triggerSync(true);
      });
    } else {
      const knownLanguages = [
        { id: '', label: 'none' },
        { id: 'diff', label: 'Diff' },
        { id: 'typescript', label: 'TypeScript' },
        { id: 'javascript', label: 'JavaScript' },
        { id: 'python', label: 'Python' },
        { id: 'cpp', label: 'C++' },
        { id: 'c', label: 'C' },
        { id: 'rust', label: 'Rust' },
        { id: 'go', label: 'Go' },
        { id: 'html', label: 'HTML' },
        { id: 'css', label: 'CSS' },
        { id: 'json', label: 'JSON' },
        { id: 'yaml', label: 'YAML' },
        { id: 'markdown', label: 'Markdown' },
        { id: 'bash', label: 'Bash' },
        { id: 'sql', label: 'SQL' },
      ];

      let optionsHtml = '';
      let found = false;
      for (const item of knownLanguages) {
        const isSelected = item.id === effectiveLang;
        if (isSelected) found = true;
        optionsHtml += `<option value="${item.id}" ${isSelected ? 'selected' : ''}>${item.label}</option>`;
      }
      if (!found && effectiveLang) {
        optionsHtml += `<option value="${effectiveLang}" selected>${effectiveLang}</option>`;
      }

      header.innerHTML = `
        <div class="flex items-center gap-2">
          <select class="bg-transparent font-mono text-[11px] text-cme-text-muted hover:text-cme-text-base border-none focus:outline-none cursor-pointer" data-testid="code-block-lang-select">
            ${optionsHtml}
          </select>
        </div>
        <button type="button" class="copy-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base transition-colors">Copy</button>
      `;

      const select = header.querySelector('select') as HTMLSelectElement | null;
      if (select) {
        select.value = effectiveLang;

        select.addEventListener('change', (e) => {
          e.stopPropagation();
          const newLang = select.value;
          const langHeader = newLang ? newLang : '';
          const range = getCodeBlockRange(view, container, this.from, this.to);
          view.dispatch({
            changes: {
              from: range.from,
              to: range.to,
              insert: `\`\`\`${langHeader}\n${this.code}\n\`\`\``,
            },
          });
        });
      }
    }

    const copyBtn = header.querySelector('.copy-btn') as HTMLButtonElement | null;
    if (copyBtn) {
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        navigator.clipboard?.writeText?.(this.code);
        copyBtn.textContent = 'Copied!';
        setTimeout(() => (copyBtn.textContent = 'Copy'), 2000);
      });
    }

    // Body container: Flex with line numbers gutter and syntax-highlighted pre
    const body = document.createElement('div');
    body.className = 'flex p-4 overflow-x-auto cursor-pointer font-mono text-xs leading-6';

    const lines = this.code.split('\n');
    const lineCount = this.code.length === 0 ? 1 : lines.length;

    // Line numbers gutter
    const gutter = document.createElement('div');
    gutter.className =
      'line-numbers-gutter select-none text-right pr-3 pl-1 text-cme-text-subtle/50 font-mono text-xs leading-6 border-r border-cme-border-base/40 mr-3 flex-shrink-0';
    gutter.innerHTML = Array.from({ length: lineCount }, (_, i) => `<div>${i + 1}</div>`).join('');

    // Pre & Code with Syntax Highlighting
    const pre = document.createElement('pre');
    pre.className = 'font-mono text-xs text-cme-text-base leading-6 flex-1 overflow-x-auto whitespace-pre';
    const codeElem = document.createElement('code');
    codeElem.className = effectiveLang ? `hljs language-${effectiveLang}` : 'hljs';

    let highlighted = '';
    if (this.code.length > 0) {
      if (effectiveLang) {
        try {
          if (hljs.getLanguage(effectiveLang)) {
            highlighted = hljs.highlight(this.code, { language: effectiveLang, ignoreIllegals: true }).value;
          } else {
            highlighted = hljs.highlightAuto(this.code).value;
          }
        } catch {
          highlighted = escapeHtml(this.code);
        }
      } else {
        highlighted = escapeHtml(this.code);
      }
    }
    codeElem.innerHTML = highlighted || '\n';
    pre.appendChild(codeElem);

    body.appendChild(gutter);
    body.appendChild(pre);

    card.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });

    body.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const range = getCodeBlockRange(view, container, this.from, this.to);
      const firstLine = view.state.doc.lineAt(range.from);
      const targetPos = Math.min(firstLine.to + 1, range.to);
      view.dispatch({
        selection: { anchor: targetPos },
        effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
      });
      view.focus();
      requestAnimationFrame(() => {
        if (view?.dom?.isConnected) {
          view.dispatch({
            effects: EditorView.scrollIntoView(targetPos, { y: 'nearest', yMargin: 60 }),
          });
        }
      });
    });

    card.appendChild(header);
    card.appendChild(body);
    container.appendChild(card);
    return container;
  }
}

export class InlineMathWidget extends WidgetType {
  constructor(
    public latex: string,
    public from: number,
    public to: number
  ) {
    super();
  }

  eq(other: InlineMathWidget): boolean {
    return this.latex === other.latex;
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className =
      'inline-math-node cme-inline-math inline-flex items-center px-1 py-0.5 rounded hover:bg-cme-bg-subtle/80 cursor-pointer align-baseline';
    span.title = `$${this.latex}$ (Click to edit)`;

    try {
      katex.render(this.latex, span, {
        throwOnError: false,
        displayMode: false,
      });
    } catch {
      span.textContent = `$${this.latex}$`;
    }

    span.addEventListener('click', (e) => {
      e.stopPropagation();
      let clickPos = this.from + 1;
      try {
        const domPos = view.posAtDOM(span);
        if (typeof domPos === 'number' && domPos >= 0) clickPos = domPos + 1;
      } catch {}
      view.dispatch({ selection: { anchor: clickPos } });
      view.focus();
    });

    return span;
  }
}

interface PendingTableFocus {
  pos: number;
  row: number; // -1 for header, 0..N-1 for data rows
  col: number; // 0..M-1
}
let pendingTableFocus: PendingTableFocus | null = null;

const TABLE_ICONS = {
  table: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/></svg>`,
  plus: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`,
  trash: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>`,
  raw: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`,
  alignLeft: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="21" y1="6" x2="3" y2="6"></line><line x1="15" y1="12" x2="3" y2="12"></line><line x1="17" y1="18" x2="3" y2="18"></line></svg>`,
  alignCenter: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="6"></line><line x1="21" y1="12" x2="3" y2="12"></line><line x1="18" y1="18" x2="6" y2="18"></line></svg>`,
  alignRight: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="21" y1="6" x2="3" y2="6"></line><line x1="21" y1="12" x2="9" y2="12"></line><line x1="21" y1="18" x2="7" y2="18"></line></svg>`,
  chevronLeft: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"></polyline></svg>`,
  chevronRight: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`,
  chevronUp: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>`,
  chevronDown: `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`,
};

export class TableBlockWidget extends WidgetType {
  constructor(
    public rawText: string,
    public from: number,
    public to: number,
    public docPath?: string,
    public isEditable: boolean = true
  ) {
    super();
  }

  ignoreEvent(_event: Event): boolean {
    return true;
  }

  eq(other: TableBlockWidget): boolean {
    return (
      this.rawText === other.rawText &&
      this.docPath === other.docPath &&
      this.isEditable === other.isEditable
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement('div');
    container.className = 'cme-table-block-node relative my-4 group/table select-none';

    const tableData = parseMarkdownTable(this.rawText);
    if (!tableData) {
      container.textContent = this.rawText;
      return container;
    }

    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-cme-border-base bg-cme-bg-surface overflow-hidden shadow-sm transition-all';

    // 1. Top Header Bar
    const headerBar = document.createElement('div');
    headerBar.className =
      'cme-table-header flex items-center justify-between px-3.5 py-1.5 border-b border-cme-border-base bg-cme-bg-subtle text-xs';

    const leftInfo = document.createElement('div');
    leftInfo.className =
      'flex items-center gap-1.5 font-medium text-cme-text-muted text-[11px] select-none';
    leftInfo.innerHTML = `${TABLE_ICONS.table}<span>Table (${tableData.rows.length} rows × ${tableData.headers.length} cols)</span>`;
    headerBar.appendChild(leftInfo);

    const rightActions = document.createElement('div');
    rightActions.className = 'flex items-center gap-1.5';

    if (this.isEditable) {
      // Button: + Add Row
      const addRowBtn = document.createElement('button');
      addRowBtn.type = 'button';
      addRowBtn.className =
        'px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover flex items-center gap-1 transition-colors';
      addRowBtn.innerHTML = `${TABLE_ICONS.plus}<span>Row</span>`;
      addRowBtn.title = 'Add row at bottom';
      addRowBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const updated = addRow(tableData);
        dispatchTableChange(updated, { row: tableData.rows.length, col: 0 });
      });
      rightActions.appendChild(addRowBtn);

      // Button: + Add Col
      const addColBtn = document.createElement('button');
      addColBtn.type = 'button';
      addColBtn.className =
        'px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover flex items-center gap-1 transition-colors';
      addColBtn.innerHTML = `${TABLE_ICONS.plus}<span>Column</span>`;
      addColBtn.title = 'Add column to the right';
      addColBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const updated = addColumn(tableData);
        dispatchTableChange(updated, { row: -1, col: tableData.headers.length });
      });
      rightActions.appendChild(addColBtn);
    }

    // Button: </> Raw
    const rawBtn = document.createElement('button');
    rawBtn.type = 'button';
    rawBtn.className =
      'px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover flex items-center gap-1 transition-colors';
    rawBtn.innerHTML = `${TABLE_ICONS.raw}<span>Raw</span>`;
    rawBtn.title = 'Switch to raw Markdown mode';
    rawBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const range = getTableBlockRange(view, container, this.from, this.to);
      view.dispatch({
        effects: setRawTablePos.of(range.from),
        selection: { anchor: range.from },
      });
      view.focus();
    });
    rightActions.appendChild(rawBtn);

    headerBar.appendChild(rightActions);
    card.appendChild(headerBar);

    // 2. Scrollable Table Wrapper
    const tableWrapper = document.createElement('div');
    tableWrapper.className = 'overflow-x-auto';

    const table = document.createElement('table');
    table.className = 'w-full text-left text-sm border-collapse';

    const colCount = tableData.headers.length;
    const rowCount = tableData.rows.length;

    // Helper: commit updated table to CodeMirror
    const dispatchTableChange = (
      updatedData: TableData,
      nextFocus?: { row: number; col: number }
    ) => {
      const range = getTableBlockRange(view, container, this.from, this.to);
      if (nextFocus) {
        pendingTableFocus = { pos: range.from, row: nextFocus.row, col: nextFocus.col };
      }
      const newMarkdown = formatMarkdownTable(updatedData);
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: newMarkdown },
      });
    };

    // Helper: activate inline input for a cell
    const activateCellEditor = (
      cellElem: HTMLElement,
      rowIdx: number,
      colIdx: number
    ) => {
      if (cellElem.querySelector('input.cme-cell-input')) return;

      const rawVal = cellElem.dataset.raw || '';
      cellElem.innerHTML = '';

      const input = document.createElement('input');
      input.type = 'text';
      input.className =
        'cme-cell-input w-full px-1.5 py-0.5 text-xs font-mono font-normal rounded border border-cme-primary bg-cme-bg-surface text-cme-text-base focus:outline-none focus:ring-1 focus:ring-cme-primary shadow-sm';
      input.value = rawVal;
      input.style.textAlign = tableData.alignments[colIdx] || 'left';
      cellElem.appendChild(input);

      input.focus();
      input.select();

      let committed = false;
      const commit = (nextFocus?: { row: number; col: number }) => {
        if (committed) return;
        committed = true;
        const currentInputVal = input.value;
        if (currentInputVal !== rawVal || nextFocus) {
          let updated = updateCell(tableData, rowIdx, colIdx, currentInputVal);
          if (nextFocus && nextFocus.row >= updated.rows.length) {
            updated = addRow(updated);
          }
          dispatchTableChange(updated, nextFocus);
        } else {
          // Revert cell to rendered preview
          cellElem.innerHTML = '';
          cellElem.dataset.raw = rawVal;
          renderCellContent(cellElem, rawVal, view, this.docPath);
        }
      };

      input.addEventListener('blur', () => {
        commit();
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
          e.preventDefault();
          e.stopPropagation();
          if (e.shiftKey) {
            // Navigate back
            let prevRow = rowIdx;
            let prevCol = colIdx - 1;
            if (prevCol < 0) {
              if (rowIdx > 0) {
                prevRow = rowIdx - 1;
                prevCol = colCount - 1;
              } else if (rowIdx === 0) {
                prevRow = -1;
                prevCol = colCount - 1;
              } else {
                prevRow = -1;
                prevCol = 0;
              }
            }
            commit({ row: prevRow, col: prevCol });
          } else {
            // Navigate forward
            let nextRow = rowIdx;
            let nextCol = colIdx + 1;
            if (nextCol >= colCount) {
              nextCol = 0;
              nextRow = rowIdx === -1 ? 0 : rowIdx + 1;
            }
            commit({ row: nextRow, col: nextCol });
          }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          const nextRow = rowIdx === -1 ? 0 : rowIdx + 1;
          commit({ row: nextRow, col: colIdx });
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          committed = true;
          cellElem.innerHTML = '';
          cellElem.dataset.raw = rawVal;
          renderCellContent(cellElem, rawVal, view, this.docPath);
        }
      });
    };

    // Helper: attach click & mousedown listeners on cell
    const bindCellListeners = (
      cellElem: HTMLElement,
      rowIdx: number,
      colIdx: number
    ) => {
      cellElem.dataset.tableCell = `${rowIdx},${colIdx}`;
      cellElem.addEventListener('mousedown', (e) => {
        if ((e.target as HTMLElement).closest('a, button, input')) return;
        pendingTableFocus = { pos: this.from, row: rowIdx, col: colIdx };
      });
      cellElem.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('a, button, input')) return;
        e.stopPropagation();
        activateCellEditor(cellElem, rowIdx, colIdx);
      });
    };

    // 3. Table Header (thead)
    const thead = document.createElement('thead');
    thead.className =
      'bg-cme-bg-subtle/80 text-cme-text-base border-b border-cme-border-base font-semibold';
    const trHead = document.createElement('tr');

    // Leading empty TH for row action handles
    const thRowGrip = document.createElement('th');
    thRowGrip.className = `w-20 px-1 ${
      this.isEditable ? 'pt-7 pb-2' : 'py-2'
    } text-center text-xs border-r border-cme-border-base/40 text-cme-text-muted select-none align-bottom`;
    thRowGrip.innerHTML = '<span class="text-[10px] opacity-40">#</span>';
    trHead.appendChild(thRowGrip);

    tableData.headers.forEach((header, colIdx) => {
      const th = document.createElement('th');
      const align = tableData.alignments[colIdx] || 'left';
      th.className = `px-3 ${
        this.isEditable ? 'pt-7 pb-2 min-w-[130px]' : 'py-2'
      } text-xs font-semibold tracking-wider border-r border-cme-border-base/40 last:border-r-0 relative group/col whitespace-nowrap align-bottom`;
      th.style.textAlign = align;

      // Flex wrapper for content
      const colWrapper = document.createElement('div');
      colWrapper.className = 'flex items-center min-w-0';
      colWrapper.style.justifyContent =
        align === 'center' ? 'center' : align === 'right' ? 'flex-end' : 'flex-start';

      // Header text container (interactive cell)
      const contentSpan = document.createElement('div');
      contentSpan.className = this.isEditable
        ? 'flex-1 min-h-[1.25rem] cursor-text whitespace-nowrap'
        : 'flex-1 min-h-[1.25rem] select-text whitespace-nowrap';
      contentSpan.style.textAlign = align;
      contentSpan.dataset.raw = header;
      renderCellContent(contentSpan, header, view, this.docPath);
      if (this.isEditable) {
        bindCellListeners(contentSpan, -1, colIdx);
      }
      colWrapper.appendChild(contentSpan);
      th.appendChild(colWrapper);

      if (this.isEditable) {
        // Column controls (hover visible floating overlay with solid opaque background above title, lined up on left or right for last column)
        const colControls = document.createElement('div');
        const isRightmost = colIdx === colCount - 1 && colCount > 1;
        colControls.className =
          `cme-col-controls opacity-0 group-hover/col:opacity-100 pointer-events-none group-hover/col:pointer-events-auto absolute ${
            isRightmost ? 'right-2' : 'left-2'
          } top-1.5 flex items-center gap-0.5 bg-cme-bg-surface border border-cme-border-strong shadow-md rounded-lg px-1 py-0.5 transition-opacity z-20`;
        colControls.style.backgroundColor = 'var(--cme-bg-surface)';
        colControls.style.borderColor = 'var(--cme-border-strong)';

        // Move column left button
        const moveLeftBtn = document.createElement('button');
        moveLeftBtn.type = 'button';
        moveLeftBtn.className =
          'p-1 rounded hover:bg-cme-bg-hover text-cme-text-base hover:text-cme-primary transition-colors' +
          (colIdx === 0 ? ' opacity-20 cursor-not-allowed pointer-events-none' : '');
        moveLeftBtn.title = 'Move column left';
        moveLeftBtn.innerHTML = TABLE_ICONS.chevronLeft;
        if (colIdx === 0) {
          moveLeftBtn.disabled = true;
        } else {
          moveLeftBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const updated = moveColumn(tableData, colIdx, 'left');
            dispatchTableChange(updated, { row: -1, col: colIdx - 1 });
          });
        }
        colControls.appendChild(moveLeftBtn);

        // Move column right button
        const moveRightBtn = document.createElement('button');
        moveRightBtn.type = 'button';
        moveRightBtn.className =
          'p-1 rounded hover:bg-cme-bg-hover text-cme-text-base hover:text-cme-primary transition-colors' +
          (colIdx === colCount - 1 ? ' opacity-20 cursor-not-allowed pointer-events-none' : '');
        moveRightBtn.title = 'Move column right';
        moveRightBtn.innerHTML = TABLE_ICONS.chevronRight;
        if (colIdx === colCount - 1) {
          moveRightBtn.disabled = true;
        } else {
          moveRightBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const updated = moveColumn(tableData, colIdx, 'right');
            dispatchTableChange(updated, { row: -1, col: colIdx + 1 });
          });
        }
        colControls.appendChild(moveRightBtn);

        // Alignment cycle button
        const alignBtn = document.createElement('button');
        alignBtn.type = 'button';
        alignBtn.className =
          'p-1 rounded hover:bg-cme-bg-hover text-cme-text-base hover:text-cme-primary transition-colors';
        alignBtn.title = `Alignment: ${align} (click to cycle)`;
        alignBtn.innerHTML =
          align === 'center'
            ? TABLE_ICONS.alignCenter
            : align === 'right'
            ? TABLE_ICONS.alignRight
            : TABLE_ICONS.alignLeft;
        alignBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const nextAlign: 'left' | 'center' | 'right' =
            align === 'left' ? 'center' : align === 'center' ? 'right' : 'left';
          const updated = setColumnAlignment(tableData, colIdx, nextAlign);
          dispatchTableChange(updated);
        });
        colControls.appendChild(alignBtn);

        // Divider between reorder/align and insert/delete
        const divider = document.createElement('div');
        divider.className = 'h-3.5 w-[1px] bg-cme-border-base mx-0.5 flex-shrink-0';
        colControls.appendChild(divider);

        // Insert column left button (+)
        const insertColBtn = document.createElement('button');
        insertColBtn.type = 'button';
        insertColBtn.className =
          'p-1 rounded hover:bg-cme-bg-hover text-cme-text-base hover:text-cme-primary transition-colors';
        insertColBtn.title = 'Insert column left';
        insertColBtn.innerHTML = TABLE_ICONS.plus;
        insertColBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const updated = addColumn(tableData, colIdx);
          dispatchTableChange(updated, { row: -1, col: colIdx });
        });
        colControls.appendChild(insertColBtn);

        // Delete column button (✕)
        if (colCount > 1) {
          const delColBtn = document.createElement('button');
          delColBtn.type = 'button';
          delColBtn.className =
            'p-1 rounded hover:bg-rose-500/10 text-cme-text-base hover:text-rose-600 dark:hover:text-rose-400 transition-colors';
          delColBtn.title = 'Delete column';
          delColBtn.innerHTML = TABLE_ICONS.trash;
          delColBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const updated = deleteColumn(tableData, colIdx);
            dispatchTableChange(updated);
          });
          colControls.appendChild(delColBtn);
        }

        th.appendChild(colControls);
      }
      trHead.appendChild(th);
    });
    thead.appendChild(trHead);
    table.appendChild(thead);

    // 4. Table Body (tbody)
    const tbody = document.createElement('tbody');
    tbody.className = 'divide-y divide-cme-border-base/40 text-cme-text-base';

    for (let r = 0; r < rowCount; r++) {
      const rowCells = tableData.rows[r];
      const tr = document.createElement('tr');
      tr.className =
        (r % 2 === 1 ? 'bg-cme-bg-subtle/20 ' : '') +
        'hover:bg-cme-bg-hover/30 group/row transition-colors';

      // Leading action handle cell for row actions
      const tdRowGrip = document.createElement('td');
      tdRowGrip.className =
        'w-20 px-1 py-1 text-center text-xs border-r border-cme-border-base/40 align-middle select-none relative';

      // Default non-hovered view: row index number
      const rowNumSpan = document.createElement('span');
      rowNumSpan.className = this.isEditable
        ? 'group-hover/row:hidden text-[10px] text-cme-text-muted/60 font-mono'
        : 'text-[10px] text-cme-text-muted/60 font-mono';
      rowNumSpan.textContent = String(r + 1);
      tdRowGrip.appendChild(rowNumSpan);

      if (this.isEditable) {
        // Hovered controls container
        const rowControls = document.createElement('div');
        rowControls.className =
          'hidden group-hover/row:flex items-center justify-center gap-0.5 transition-opacity';

        // Move row up button
        const moveUpBtn = document.createElement('button');
        moveUpBtn.type = 'button';
        moveUpBtn.className =
          'p-0.5 rounded hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors' +
          (r === 0 ? ' opacity-20 cursor-not-allowed' : '');
        moveUpBtn.title = 'Move row up';
        moveUpBtn.innerHTML = TABLE_ICONS.chevronUp;
        if (r === 0) {
          moveUpBtn.disabled = true;
        } else {
          moveUpBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const updated = moveRow(tableData, r, 'up');
            dispatchTableChange(updated, { row: r - 1, col: 0 });
          });
        }
        rowControls.appendChild(moveUpBtn);

        // Move row down button
        const moveDownBtn = document.createElement('button');
        moveDownBtn.type = 'button';
        moveDownBtn.className =
          'p-0.5 rounded hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors' +
          (r === rowCount - 1 ? ' opacity-20 cursor-not-allowed' : '');
        moveDownBtn.title = 'Move row down';
        moveDownBtn.innerHTML = TABLE_ICONS.chevronDown;
        if (r === rowCount - 1) {
          moveDownBtn.disabled = true;
        } else {
          moveDownBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const updated = moveRow(tableData, r, 'down');
            dispatchTableChange(updated, { row: r + 1, col: 0 });
          });
        }
        rowControls.appendChild(moveDownBtn);

        // Insert row above button (+)
        const insertRowBtn = document.createElement('button');
        insertRowBtn.type = 'button';
        insertRowBtn.className =
          'p-0.5 rounded hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors';
        insertRowBtn.title = 'Insert row above';
        insertRowBtn.innerHTML = TABLE_ICONS.plus;
        insertRowBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const updated = addRow(tableData, r);
          dispatchTableChange(updated, { row: r, col: 0 });
        });
        rowControls.appendChild(insertRowBtn);

        // Delete row button (✕)
        const delRowBtn = document.createElement('button');
        delRowBtn.type = 'button';
        delRowBtn.className =
          'p-0.5 rounded hover:bg-rose-500/10 text-cme-text-muted hover:text-rose-500 transition-colors';
        delRowBtn.title = 'Delete row';
        delRowBtn.innerHTML = TABLE_ICONS.trash;
        delRowBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const updated = deleteRow(tableData, r);
          dispatchTableChange(updated);
        });
        rowControls.appendChild(delRowBtn);

        tdRowGrip.appendChild(rowControls);
      }
      tr.appendChild(tdRowGrip);

      // Data cells
      tableData.headers.forEach((_, colIdx) => {
        const td = document.createElement('td');
        const align = tableData.alignments[colIdx] || 'left';
        td.className =
          'px-3 py-2 text-xs border-r border-cme-border-base/40 last:border-r-0 min-h-[1.5rem]' +
          (this.isEditable ? ' cursor-text' : ' select-text');
        td.style.textAlign = align;
        const cellValue = rowCells[colIdx] || '';
        td.dataset.raw = cellValue;
        renderCellContent(td, cellValue, view, this.docPath);
        if (this.isEditable) {
          bindCellListeners(td, r, colIdx);
        }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableWrapper.appendChild(table);
    card.appendChild(tableWrapper);

    // 5. Bottom Add Row Bar
    if (this.isEditable) {
      const bottomBar = document.createElement('div');
      bottomBar.className =
        'w-full py-1.5 text-center text-xs text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-subtle/60 border-t border-cme-border-base transition-colors flex items-center justify-center gap-1.5 cursor-pointer select-none';
      bottomBar.innerHTML = `${TABLE_ICONS.plus}<span class="text-[11px] font-medium">Add Row</span>`;
      bottomBar.title = 'Add new row at the bottom';
      bottomBar.addEventListener('click', (e) => {
        e.stopPropagation();
        const updated = addRow(tableData);
        dispatchTableChange(updated, { row: rowCount, col: 0 });
      });
      card.appendChild(bottomBar);
    }

    container.appendChild(card);

    // 6. Handle pending focus on mount
    const currentRange = getTableBlockRange(view, container, this.from, this.to);
    if (this.isEditable && pendingTableFocus && (pendingTableFocus.pos === this.from || pendingTableFocus.pos === currentRange.from)) {
      const target = pendingTableFocus;
      pendingTableFocus = null;
      requestAnimationFrame(() => {
        const targetCell = container.querySelector(
          `[data-table-cell="${target.row},${target.col}"]`
        ) as HTMLElement;
        if (targetCell) {
          activateCellEditor(targetCell, target.row, target.col);
        }
      });
    }

    return container;
  }
}

function createTableCellLink(
  rawTarget: string,
  displayLabel: string,
  view: EditorView,
  docPath?: string
): HTMLElement {
  const docText = view.state.doc.toString();
  const targetInfo = parseImageTarget(rawTarget);
  const cleanTarget = targetInfo.cleanSrc;
  const external = isExternalUrl(cleanTarget);
  const hashIdx = cleanTarget.indexOf('#');
  const targetDoc = !external && hashIdx >= 0 ? cleanTarget.slice(0, hashIdx).trim() : cleanTarget;
  const rawAnchor = !external && hashIdx >= 0 ? cleanTarget.slice(hashIdx + 1).trim() : '';

  let isSameDoc = !external && (cleanTarget.startsWith('#') || targetDoc === '');
  let effectiveAnchor = rawAnchor;
  if (!external && !isSameDoc && targetDoc) {
    const headings = extractDocumentHeadings(docText);
    if (headings.some((h) => matchesHeadingTarget(h.rawText, targetDoc))) {
      isSameDoc = true;
      effectiveAnchor = rawAnchor || targetDoc;
    }
  }

  const resolvedWorkspaceDoc = !external && !isSameDoc && targetDoc ? findWorkspacePath(targetDoc, docPath) : '';
  const effectiveTargetDoc = resolvedWorkspaceDoc || targetDoc;

  const validation = validateLinkTarget(cleanTarget, docText, docPath);
  if (!validation.valid) {
    const broken = document.createElement('span');
    broken.className =
      'broken-link-span inline-flex items-center gap-1 font-mono text-xs px-1.5 py-0.5 rounded-md border border-rose-500/50 bg-rose-500/10 text-rose-600 dark:text-rose-400';
    broken.title = `Broken link: ${validation.reason || 'Target file or heading does not exist'}`;
    const sign = document.createElement('span');
    sign.className = 'broken-link-sign font-bold';
    sign.textContent = '⚠';
    const txt = document.createElement('span');
    txt.className = 'font-medium underline decoration-rose-500/60';
    txt.textContent = displayLabel;
    broken.appendChild(sign);
    broken.appendChild(txt);
    return broken;
  }

  const a = document.createElement('a');
  a.className =
    'text-cme-primary hover:underline font-medium inline-flex items-center gap-0.5 cursor-pointer';
  a.textContent = displayLabel;
  a.title = `${displayLabel} (${cleanTarget})`;

  if (external) {
    a.href = cleanTarget;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const extIcon = document.createElement('span');
    extIcon.className = 'text-[10px] opacity-70 ml-0.5';
    extIcon.textContent = '↗';
    a.appendChild(extIcon);
  } else {
    a.href = '#';
  }

  a.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();

    if (external) {
      window.open(cleanTarget, '_blank', 'noopener,noreferrer');
      return;
    }

    if (isSameDoc) {
      const headingRef = effectiveAnchor || rawAnchor || cleanTarget.replace(/^#/, '');
      const pos = findHeadingPosition(view.state.doc, headingRef);
      if (pos) {
        view.dispatch({
          selection: { anchor: pos.from },
          effects: EditorView.scrollIntoView(pos.from, { y: 'start', yMargin: 40 }),
        });
        view.focus();
      }
      return;
    }

    const isNonMarkdownAsset = !isMarkdownPath(effectiveTargetDoc);
    if (isNonMarkdownAsset) {
      window.open(getWorkspaceFileUrl(effectiveTargetDoc, docPath), '_blank', 'noopener,noreferrer');
      return;
    }

    const anchorSlug = effectiveAnchor ? slugify(effectiveAnchor) : '';
    let handled = false;
    const onHandled = () => {
      handled = true;
    };
    window.addEventListener('cme-wikilink-handled', onHandled, { once: true });
    window.dispatchEvent(
      new CustomEvent('cme-open-wikilink', {
        detail: { target: effectiveTargetDoc, anchor: anchorSlug },
      })
    );
    setTimeout(() => {
      window.removeEventListener('cme-wikilink-handled', onHandled);
      if (!handled && typeof window !== 'undefined') {
        const hashPart = anchorSlug ? `#${anchorSlug}` : '';
        if (!window.location.search.includes(encodeURIComponent(effectiveTargetDoc))) {
          window.location.href = `/documents/by-path?path=${encodeURIComponent(effectiveTargetDoc)}${hashPart}`;
        }
      }
    }, 50);
  });

  return a;
}

export function renderCellContent(
  container: HTMLElement,
  text: string,
  view: EditorView,
  docPath?: string
) {
  if (!text || !text.trim()) {
    container.innerHTML = '&nbsp;';
    return;
  }

  const tokenRegex =
    /((?<!`)(?:`+).*?(?:`+)(?!`)|(?<!!)\[!\[[^\]]*\]\([^)\n]+\)\]\([^)\n]+\)|(?<![\$\\])\$\$(?!\$)[^\$\n]+?(?<!\$)\$\$(?!\$)|(?<![\$\\])\$(?!\s|\$)[^\$\n]+?(?<!\s|\$)\$(?!\$)|(?<!!)\[(?:pill|status|priority):(?:[a-zA-Z0-9#_-]+\|)?[^\]\n]+\]|(?<!\!)\[\[[^\]]+\]\]|(?<!!)\[[^\][\n]+\]\([^)\n]+\)|~~[^~\n]+~~|\*\*\*+[^*\n]+\*\*\*+|___+[^_\n]+___+|\*\*(?!\s)(?:[^\*\n]|\*[^\*\n]+?\*)+?\*\*(?!\*)|(?<![a-zA-Z0-9_])__(?!\s)(?:[^_\n]|_[^_\n]+?_)+?__(?![a-zA-Z0-9_])|(?<!\*)\*(?!\s)(?:[^\*\n]|\*\*[^\*\n]+?\*\*)+?(?<!\s)\*(?!\*)|(?<![a-zA-Z0-9_])_(?!\s)(?:[^_\n]|__[^\n]+?__|\*\*[^\n]+?\*\*)+?(?<!\s)_(?![a-zA-Z0-9_]))/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];

    // 1. Display Math: $$formula$$
    if (token.startsWith('$$') && token.endsWith('$$') && token.length > 4) {
      const latex = token.slice(2, -2).trim();
      if (latex.length > 0) {
        const mathSpan = document.createElement('span');
        mathSpan.className = 'inline-math-cell katex-display-inline';
        try {
          katex.render(latex, mathSpan, { throwOnError: false, displayMode: true });
        } catch {
          mathSpan.textContent = token;
        }
        container.appendChild(mathSpan);
      } else {
        container.appendChild(document.createTextNode(token));
      }
    }
    // 1b. Inline Math: $inline$
    else if (token.startsWith('$') && token.endsWith('$') && token.length > 2) {
      const latex = token.slice(1, -1);
      const mathSpan = document.createElement('span');
      mathSpan.className = 'inline-math-cell';
      try {
        katex.render(latex, mathSpan, { throwOnError: false, displayMode: false });
      } catch {
        mathSpan.textContent = token;
      }
      container.appendChild(mathSpan);
    }
    // 2. Inline Code: `...` or ``...``
    else if (/^(?<!`)(`+)(.*?)\1(?!`)$/.test(token)) {
      const codeMatch = token.match(/^(?<!`)(`+)(.*?)\1(?!`)$/);
      const code = document.createElement('code');
      code.className =
        'px-1.5 py-0.5 rounded bg-cme-bg-subtle text-[11px] font-mono text-pink-600 dark:text-pink-400 border border-cme-border-base/40';
      code.textContent = codeMatch ? codeMatch[2] : token.slice(1, -1);
      container.appendChild(code);
    }
    // 2.5 Linked Image: [![alt](src)](href)
    else if (token.startsWith('[![') && token.includes('](') && token.endsWith(')')) {
      const lkMatch = token.match(/^\[!\[([^\]]*)\]\(([^)\n]+)\)\]\(([^)\n]+)\)$/);
      if (lkMatch) {
        const alt = lkMatch[1].trim();
        const rawSrc = lkMatch[2].trim();
        const rawHref = lkMatch[3].trim();
        const widget = new ImageEmbedWidget(alt, rawSrc, 0, 0, docPath, rawHref);
        container.appendChild(widget.toDOM(view));
      } else {
        container.appendChild(document.createTextNode(token));
      }
    }
    // 3. Custom Pills: [pill:...], [status:...], [priority:...]
    else if (token.startsWith('[') && token.endsWith(']') && (token.startsWith('[pill:') || token.startsWith('[status:') || token.startsWith('[priority:'))) {
      const parsed = parsePillSyntax(token);
      if (parsed) {
        const style = resolvePillStyle(parsed.color);
        const pillSpan = document.createElement('span');
        pillSpan.className = `cme-pill inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium border align-baseline select-none transition-colors my-0.5 mx-0.5 ${style.bgClass} ${style.textClass} ${style.borderClass}`;
        pillSpan.title = token;
        if (parsed.isCustomHex) {
          pillSpan.style.backgroundColor = `${parsed.color}20`;
          pillSpan.style.borderColor = `${parsed.color}40`;
          pillSpan.style.color = parsed.color;
        }
        const dot = document.createElement('span');
        dot.className = 'w-1.5 h-1.5 rounded-full flex-shrink-0';
        dot.style.backgroundColor = parsed.isCustomHex ? parsed.color : (style.dotColor || '#94a3b8');
        pillSpan.appendChild(dot);
        const labelSpan = document.createElement('span');
        labelSpan.textContent = parsed.label;
        pillSpan.appendChild(labelSpan);
        container.appendChild(pillSpan);
      } else {
        container.appendChild(document.createTextNode(token));
      }
    }
    // 4. WikiLinks: [[target|label]] or [[target]]
    else if (token.startsWith('[[') && token.endsWith(']]')) {
      const inner = token.slice(2, -2);
      const pipeIdx = inner.indexOf('|');
      const target = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
      const alias = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : '').trim();
      const displayLabel = alias || target;
      container.appendChild(createTableCellLink(target, displayLabel, view, docPath));
    }
    // 5. Markdown Links: [label](target)
    else if (token.startsWith('[') && token.includes('](') && token.endsWith(')')) {
      const linkMatch = token.match(/^\[([^\][\n]+)\]\(([^)\n]+)\)$/);
      if (linkMatch) {
        const label = linkMatch[1].trim();
        const rawTarget = linkMatch[2].trim();
        container.appendChild(createTableCellLink(rawTarget, label, view, docPath));
      } else {
        container.appendChild(document.createTextNode(token));
      }
    }
    // 6. Strikethrough: ~~...~~
    else if (token.startsWith('~~') && token.endsWith('~~') && token.length > 4) {
      const del = document.createElement('del');
      del.className = 'line-through text-cme-text-muted';
      renderCellContent(del, token.slice(2, -2), view, docPath);
      container.appendChild(del);
    }
    // 6.5 Bold Italic: ***...*** or ___...___
    else if (
      (token.startsWith('***') && token.endsWith('***') && token.length > 6) ||
      (token.startsWith('___') && token.endsWith('___') && token.length > 6)
    ) {
      const strong = document.createElement('strong');
      strong.className = 'font-bold font-black';
      const em = document.createElement('em');
      em.className = 'italic';
      renderCellContent(em, token.slice(3, -3), view, docPath);
      strong.appendChild(em);
      container.appendChild(strong);
    }
    // 7. Bold: **...** or __...__
    else if ((token.startsWith('**') && token.endsWith('**') && token.length > 4) ||
             (token.startsWith('__') && token.endsWith('__') && token.length > 4)) {
      const strong = document.createElement('strong');
      strong.className = 'font-bold font-black';
      renderCellContent(strong, token.slice(2, -2), view, docPath);
      container.appendChild(strong);
    }
    // 8. Italic: *...* or _..._
    else if ((token.startsWith('*') && token.endsWith('*') && token.length > 2) ||
             (token.startsWith('_') && token.endsWith('_') && token.length > 2)) {
      const em = document.createElement('em');
      em.className = 'italic';
      renderCellContent(em, token.slice(1, -1), view, docPath);
      container.appendChild(em);
    } else {
      container.appendChild(document.createTextNode(token));
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function escapeHtml(text: string): string {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

export class PillWidget extends WidgetType {
  constructor(
    public color: string,
    public label: string,
    public from: number,
    public to: number,
    public rawText: string
  ) {
    super();
  }

  eq(other: PillWidget): boolean {
    return (
      this.color === other.color &&
      this.label === other.label &&
      this.rawText === other.rawText
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    const style = resolvePillStyle(this.color);
    span.className = `cme-pill inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium border cursor-pointer align-baseline select-none transition-colors my-0.5 mx-0.5 ${style.bgClass} ${style.textClass} ${style.borderClass}`;
    span.title = `${this.rawText} (Click to edit)`;

    if (this.color.startsWith('#')) {
      span.style.backgroundColor = `${this.color}20`;
      span.style.borderColor = `${this.color}40`;
      span.style.color = this.color;
    }

    // Dot indicator
    const dot = document.createElement('span');
    dot.className = 'w-1.5 h-1.5 rounded-full flex-shrink-0';
    dot.style.backgroundColor = this.color.startsWith('#') ? this.color : (style.dotColor || '#94a3b8');
    span.appendChild(dot);

    // Label
    const textNode = document.createElement('span');
    textNode.textContent = this.label;
    span.appendChild(textNode);

    // Focus cursor inside pill text on click to reveal raw markdown
    span.addEventListener('click', (e) => {
      e.stopPropagation();
      let clickPos = this.from + 1;
      try {
        const domPos = view.posAtDOM(span);
        if (typeof domPos === 'number' && domPos >= 0) clickPos = domPos + 1;
      } catch {}
      view.dispatch({ selection: { anchor: clickPos } });
      view.focus();
    });

    return span;
  }
}

export class CalloutHeaderWidget extends WidgetType {
  constructor(
    public calloutType: CalloutType,
    public title: string,
    public from: number,
    public to: number
  ) {
    super();
  }

  eq(other: CalloutHeaderWidget): boolean {
    return (
      this.calloutType === other.calloutType &&
      this.title === other.title
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const banner = document.createElement('div');
    banner.className = `cme-live-callout-header cme-callout-${this.calloutType} select-none cursor-pointer`;
    banner.title = 'Click to edit callout';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'cme-callout-icon';
    iconSpan.innerHTML = getCalloutSvgIcon(this.calloutType);
    banner.appendChild(iconSpan);

    const titleSpan = document.createElement('span');
    titleSpan.className = 'cme-callout-title-text';
    titleSpan.textContent = this.title;
    banner.appendChild(titleSpan);

    banner.addEventListener('click', (e) => {
      e.stopPropagation();
      let clickPos = Math.min(this.to, this.from + 2);
      try {
        const domPos = view.posAtDOM(banner);
        if (typeof domPos === 'number' && domPos >= 0) clickPos = domPos + 2;
      } catch {}
      view.dispatch({ selection: { anchor: clickPos } });
      view.focus();
    });

    return banner;
  }
}


