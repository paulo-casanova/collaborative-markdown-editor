import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  renderCellContent,
  TableBlockWidget,
} from '../../src/components/editor/codemirror/livePreviewWidgets';
import { buildLivePreviewDecorations } from '../../src/components/editor/codemirror/livePreviewPlugin';

interface MockNode {
  tagName: string;
  className: string;
  innerHTML: string;
  _textContent: string;
  textContent: string;
  children: MockNode[];
  childNodes: MockNode[];
  attributes: Record<string, string>;
  dataset: Record<string, string>;
  style: Record<string, string>;
  title: string;
  type?: string;
  disabled?: boolean;
  href?: string;
  target?: string;
  rel?: string;
  src?: string;
  alt?: string;
  appendChild(child: MockNode): MockNode;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(_evt: string, _fn: any): void;
  querySelector(_sel: string): MockNode | null;
  querySelectorAll(_sel: string): MockNode[];
}

function makeMockNode(tag?: string, text?: string): MockNode {
  const node: MockNode = {
    tagName: tag ? tag.toUpperCase() : '#TEXT',
    className: '',
    innerHTML: '',
    _textContent: text ?? '',
    get textContent(): string {
      if (this.tagName === '#TEXT') return this._textContent;
      if (this.children.length > 0) {
        return this.children.map((c) => c.textContent).join('');
      }
      return this._textContent;
    },
    set textContent(val: string) {
      this._textContent = val;
      if (this.tagName !== '#TEXT') {
        this.children.length = 0;
      }
    },
    children: [],
    get childNodes() {
      return this.children;
    },
    attributes: {},
    dataset: {},
    style: {},
    title: '',
    appendChild(child: MockNode) {
      if (child.tagName === '#FRAGMENT') {
        for (const c of child.children) {
          this.children.push(c);
        }
      } else {
        this.children.push(child);
      }
      return child;
    },
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
      if (name === 'class') this.className = value;
    },
    getAttribute(name: string) {
      return this.attributes[name] ?? null;
    },
    addEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  return node;
}

function findNodes(root: MockNode, predicate: (n: MockNode) => boolean): MockNode[] {
  const results: MockNode[] = [];
  const walk = (n: MockNode) => {
    if (predicate(n)) results.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return results;
}

function hasClass(n: MockNode, cls: string): boolean {
  return n.className.split(/\s+/).includes(cls);
}

function createMockView(docText: string): EditorView {
  const state = EditorState.create({ doc: docText });
  return { state } as unknown as EditorView;
}

describe('KaTeX rendering inside tables in editor live preview', () => {
  let originalDocument: any;

  beforeEach(() => {
    originalDocument = (globalThis as any).document;
    (globalThis as any).document = {
      createElement: (tag: string) => makeMockNode(tag),
      createElementNS: (_ns: string, tag: string) => makeMockNode(tag),
      createTextNode: (text: string) => makeMockNode(undefined, text),
      createDocumentFragment: () => makeMockNode('#FRAGMENT'),
    };
  });

  afterEach(() => {
    (globalThis as any).document = originalDocument;
  });

  it('renders inline KaTeX formulas ($...$) inside table cells', () => {
    const view = createMockView('');
    const container = makeMockNode('div');

    renderCellContent(container as any, 'Energy $E = mc^2$ and $x_1 + x_2$', view);

    const mathSpans = findNodes(container, (n) => hasClass(n, 'inline-math-cell'));
    expect(mathSpans.length).toBe(2);
    expect(findNodes(mathSpans[0], (n) => hasClass(n, 'katex')).length).toBeGreaterThan(0);
    expect(findNodes(mathSpans[1], (n) => hasClass(n, 'katex')).length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain('$E = mc^2$');
    expect(container.textContent).not.toContain('$x_1 + x_2$');
  });

  it('renders single-character and nested-in-bold KaTeX formulas', () => {
    const view = createMockView('');
    const container = makeMockNode('div');

    renderCellContent(container as any, '$x$ and **$a^2 + b^2 = c^2$**', view);

    const mathSpans = findNodes(container, (n) => hasClass(n, 'inline-math-cell'));
    expect(mathSpans.length).toBe(2);
    expect(findNodes(mathSpans[0], (n) => hasClass(n, 'katex')).length).toBeGreaterThan(0);
    const strongs = findNodes(container, (n) => n.tagName === 'STRONG');
    expect(strongs.length).toBe(1);
    expect(findNodes(strongs[0], (n) => hasClass(n, 'katex')).length).toBeGreaterThan(0);
  });

  it('renders display KaTeX formulas ($$...$$) inside table cells', () => {
    const view = createMockView('');
    const container = makeMockNode('div');

    renderCellContent(container as any, '$$\\frac{1}{2} mv^2$$', view);

    const mathSpans = findNodes(
      container,
      (n) => hasClass(n, 'inline-math-cell') && hasClass(n, 'katex-display-inline')
    );
    expect(mathSpans.length).toBe(1);
    expect(findNodes(mathSpans[0], (n) => hasClass(n, 'katex-display')).length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain('$$');
  });

  it('does not render KaTeX inside inline code or for spaced currency', () => {
    const view = createMockView('');
    const container = makeMockNode('div');

    renderCellContent(container as any, '`$E = mc^2$` costs $5 and $10', view);

    expect(findNodes(container, (n) => hasClass(n, 'inline-math-cell')).length).toBe(0);
    const codes = findNodes(container, (n) => n.tagName === 'CODE');
    expect(codes.length).toBe(1);
    expect(codes[0].textContent).toBe('$E = mc^2$');
    expect(container.textContent).toContain('$5 and $10');
  });

  it('renders KaTeX alongside linked images, pills, and formatting in the same cell', () => {
    const view = createMockView('');
    const container = makeMockNode('div');

    renderCellContent(
      container as any,
      '[![badge](https://example.com/b.svg)](https://example.com) $\\alpha + \\beta$ [pill:green|OK] **bold**',
      view
    );

    expect(findNodes(container, (n) => n.tagName === 'IMG').length).toBe(1);
    const mathSpans = findNodes(container, (n) => hasClass(n, 'inline-math-cell'));
    expect(mathSpans.length).toBe(1);
    expect(findNodes(mathSpans[0], (n) => hasClass(n, 'katex')).length).toBeGreaterThan(0);
    expect(findNodes(container, (n) => hasClass(n, 'cme-pill')).length).toBe(1);
    const strongs = findNodes(container, (n) => n.tagName === 'STRONG');
    expect(strongs.length).toBe(1);
    expect(strongs[0].textContent).toBe('bold');
  });

  it('renders KaTeX in both table headers and data cells via TableBlockWidget', () => {
    const tableMd = [
      '| Symbol | Formula $f(x)$ | Display |',
      '| :--- | :---: | ---: |',
      '| Area | $\\pi r^2$ | $$\\int_0^1 x\\,dx$$ |',
    ].join('\n');

    const view = createMockView(tableMd);
    const widget = new TableBlockWidget(tableMd, 0, tableMd.length, undefined, true);
    const dom = widget.toDOM(view) as unknown as MockNode;

    const theads = findNodes(dom, (n) => n.tagName === 'THEAD');
    expect(theads.length).toBe(1);
    expect(findNodes(theads[0], (n) => hasClass(n, 'katex')).length).toBe(1);

    const tbodies = findNodes(dom, (n) => n.tagName === 'TBODY');
    expect(tbodies.length).toBe(1);
    expect(findNodes(tbodies[0], (n) => hasClass(n, 'inline-math-cell')).length).toBe(2);
    expect(findNodes(tbodies[0], (n) => hasClass(n, 'katex')).length).toBe(2);
    expect(findNodes(tbodies[0], (n) => hasClass(n, 'katex-display')).length).toBe(1);
  });

  it('builds TableBlockWidget decoration when table cells contain inline $...$ or display $$...$$ math', () => {
    const docText = [
      'Intro paragraph.',
      '',
      '| Quantity | Inline | Display |',
      '| --- | --- | --- |',
      '| Energy | $E = mc^2$ | $$E = \\sqrt{(pc)^2 + (m_0 c^2)^2}$$ |',
      '',
      'Outro paragraph with $$a + b$$ inline.',
    ].join('\n');

    const state = EditorState.create({
      doc: docText,
      selection: { anchor: 0 },
    });

    const decos = buildLivePreviewDecorations(state, false, undefined, true);
    const widgets: any[] = [];
    const iter = decos.iter();
    while (iter.value) {
      if (iter.value.spec.widget) {
        widgets.push({
          from: iter.from,
          to: iter.to,
          widget: iter.value.spec.widget,
        });
      }
      iter.next();
    }

    // Table must be rendered as a TableBlockWidget (not blocked by $$...$$ inside it)
    const tableWidgets = widgets.filter((w) => w.widget instanceof TableBlockWidget);
    expect(tableWidgets.length).toBe(1);

    // The inline $$a + b$$ outside the table must still be rendered as an InlineMathWidget
    const nonTableWidgets = widgets.filter((w) => !(w.widget instanceof TableBlockWidget));
    expect(nonTableWidgets.length).toBe(1);
    expect(nonTableWidgets[0].widget.latex).toBe('a + b');
  });
});
