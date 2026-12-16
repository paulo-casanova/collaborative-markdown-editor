import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  parseCodeFenceHeader,
  extractSnippetFromText,
  getSnippetCacheKey,
  setSnippetState,
  getSnippetState,
  fetchSnippetEndpoints,
  fetchSnippetSource,
  clearSnippetEndpointsCache,
  setSnippetEndpointsForTesting,
} from '../../src/utils/snippetSync';
import {
  InlineSuggestionWidget,
  InlineCommentThreadWidget,
  createInlineReviewPlugin,
} from '../../src/components/editor/codemirror/inlineReviewPlugin';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { CodeBlockWidget } from '../../src/components/editor/codemirror/livePreviewWidgets';
import { useReviewStore } from '../../src/stores/reviewStore';
import { SuggestionRecord, CommentRecord } from '../../src/review/types';

// Lightweight DOM mock for Node environment in unit tests
class MockDOMElement {
  public tagName: string;
  public className: string = '';
  public _innerHTML: string = '';
  public _textContent: string = '';
  public attributes: Record<string, string> = {};
  public children: MockDOMElement[] = [];
  public eventListeners: Record<string, ((e: any) => void)[]> = {};
  public disabled: boolean = false;
  public value: string = '';
  public style: Record<string, string> = {};

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get innerHTML(): string {
    const childHtml = this.children.map((c) => c.innerHTML).join('');
    if (this._innerHTML && childHtml) {
      return `${this._innerHTML}${childHtml}`;
    }
    return this._innerHTML || childHtml;
  }

  set innerHTML(val: string) {
    this._innerHTML = val;
    this._textContent = val.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  get textContent(): string {
    const childText = this.children.map((c) => c.textContent).filter(Boolean).join(' ');
    if (this._textContent && childText) {
      return `${this._textContent} ${childText}`;
    }
    return this._textContent || childText;
  }

  set textContent(val: string) {
    this._textContent = val;
    this._innerHTML = val;
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  appendChild(child: MockDOMElement) {
    this.children.push(child);
    return child;
  }

  addEventListener(event: string, cb: (e: any) => void) {
    this.eventListeners[event] = this.eventListeners[event] || [];
    this.eventListeners[event].push(cb);
  }

  click() {
    (this.eventListeners['click'] || []).forEach((cb) => cb({ stopPropagation: () => {} }));
  }

  querySelector(selector: string): MockDOMElement | null {
    const clean = selector.trim();
    if (clean.startsWith('[data-testid="') && clean.endsWith('"]')) {
      const targetId = clean.slice(14, -2);
      return this._find((el) => el.getAttribute('data-testid') === targetId);
    }
    if (clean.startsWith('.')) {
      const cls = clean.slice(1);
      return this._find((el) => el.className.split(' ').includes(cls));
    }
    if (/^[a-zA-Z0-9]+$/.test(clean)) {
      return this._find((el) => el.tagName === clean.toUpperCase());
    }
    return null;
  }

  private _find(predicate: (el: MockDOMElement) => boolean): MockDOMElement | null {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child._find(predicate);
      if (match) return match;
    }
    return null;
  }
}

if (typeof globalThis.document === 'undefined') {
  (globalThis as any).document = {
    createElement(tagName: string) {
      return new MockDOMElement(tagName);
    },
  };
}

describe('Step 8.4: Dynamic External Code Snippet Synchronization', () => {
  it('parses extended code fence headers into language, source, and marker', () => {
    const res1 = parseCodeFenceHeader('cpp|https://example.com/sample.cpp|main_loop');
    expect(res1.isSnippet).toBe(true);
    expect(res1.language).toBe('cpp');
    expect(res1.source).toBe('https://example.com/sample.cpp');
    expect(res1.marker).toBe('main_loop');

    const res2 = parseCodeFenceHeader('python|/src/utils/calc.py|calculate_tax');
    expect(res2.isSnippet).toBe(true);
    expect(res2.language).toBe('python');
    expect(res2.source).toBe('/src/utils/calc.py');
    expect(res2.marker).toBe('calculate_tax');

    const res3 = parseCodeFenceHeader('typescript');
    expect(res3.isSnippet).toBe(false);
    expect(res3.language).toBe('typescript');
    expect(res3.source).toBe('');
    expect(res3.marker).toBe('');
  });

  it('extracts snippet enclosed by exactly 2 lines matching [marker]', () => {
    const sourceCode = `
#include <iostream>

// [main_loop]
int count = 0;
while (count < 10) {
    std::cout << count << std::endl;
    count++;
}
// [main_loop]

int helper() { return 42; }
`;
    const res = extractSnippetFromText(sourceCode, 'main_loop');
    expect(res.error).toBeUndefined();
    expect(res.code).toContain('int count = 0;');
    expect(res.code).toContain('std::cout << count << std::endl;');
    expect(res.code).not.toContain('helper');
    expect(res.code).not.toContain('// [main_loop]');
  });

  it('extracts snippet enclosed by Doxygen / arbitrary comments containing [marker]', () => {
    const doxygenSource = `
//! [calc]
def add(a, b):
    return a + b
//! [calc]
`;
    const res = extractSnippetFromText(doxygenSource, 'calc');
    expect(res.error).toBeUndefined();
    expect(res.code).toContain('def add(a, b):');
    expect(res.code).toContain('return a + b');
  });

  it('returns clean error without throwing when marker is missing in source (0 matches)', () => {
    const sourceCode = `
int a = 1;
int b = 2;
`;
    const res = extractSnippetFromText(sourceCode, 'non_existent_marker');
    expect(res.error).toBe("Marker 'non_existent_marker' not found in source");
    expect(res.code).toBe('');
  });

  it('reports an error when marker appears only once (1 match)', () => {
    const sourceCode = `
// [single_marker]
const x = 10;
`;
    const res = extractSnippetFromText(sourceCode, 'single_marker');
    expect(res.error).toBe("Expected exactly 2 lines matching '[single_marker]', found 1");
    expect(res.code).toBe('');
  });

  it('reports an error when marker appears more than twice (3 matches)', () => {
    const sourceCode = `
// [triplicate]
line 1
// [triplicate]
line 2
// [triplicate]
`;
    const res = extractSnippetFromText(sourceCode, 'triplicate');
    expect(res.error).toBe("Expected exactly 2 lines matching '[triplicate]', found 3");
    expect(res.code).toBe('');
  });

  it('does not match [/marker] as [marker]', () => {
    const sourceCode = `
// [my_code]
const a = 1;
// [/my_code]
`;
    const res = extractSnippetFromText(sourceCode, 'my_code');
    // Only the first line matches [my_code], the second is [/my_code]
    expect(res.error).toBe("Expected exactly 2 lines matching '[my_code]', found 1");
    expect(res.code).toBe('');
  });

  it('caches snippet states and allows status updates', () => {
    const key = getSnippetCacheKey('https://example.com/foo.cpp', 'worker');
    expect(key).toBe('https://example.com/foo.cpp|worker');

    setSnippetState('https://example.com/foo.cpp', 'worker', {
      status: 'synced',
      code: 'int worker_id = 1;',
    });

    const state = getSnippetState('https://example.com/foo.cpp', 'worker');
    expect(state).toBeDefined();
    expect(state?.status).toBe('synced');
    expect(state?.code).toBe('int worker_id = 1;');
  });

  it('renders compact single-line header and displays actual error message on snippet sync failure', () => {
    setSnippetState('./src/calc.py', 'compute_tax', {
      status: 'failed',
      error: "Expected exactly 2 lines matching '[compute_tax]', found 1",
    });

    const widget = new CodeBlockWidget('python|./src/calc.py|compute_tax', '# old code', 0, 10, 'docs/test.md');
    const mockView = { dispatch: vi.fn(), focus: vi.fn() } as any;
    const dom = widget.toDOM(mockView);

    const card = dom.children[0];
    const header = card.children[0];
    expect(header).toBeDefined();
    // Header must not use flex-wrap which balloons the bar height
    expect(header.className).not.toContain('flex-wrap');
    expect(header.className).toContain('min-w-0');
    // Header must explicitly render the actual error message
    expect(header.innerHTML).toContain("⚠ Expected exactly 2 lines matching '[compute_tax]', found 1");
  });

  it('renders diff code blocks with syntax highlighting in CodeBlockWidget', () => {
    const diffCode = [
      '--- a/src/index.ts',
      '+++ b/src/index.ts',
      '@@ -10,3 +10,3 @@',
      '-const x = 1;',
      '+const x = 2;',
    ].join('\n');

    const widget = new CodeBlockWidget('diff', diffCode, 0, diffCode.length, 'file.md');
    const mockView = { dispatch: vi.fn(), focus: vi.fn(), state: { doc: { lineAt: () => ({ to: 10 }) } } } as any;
    const dom = widget.toDOM(mockView);
    expect(dom).toBeDefined();

    const card = dom.children[0];
    const header = card.children[0];
    expect(header.innerHTML).toContain('value="diff" selected>Diff</option>');

    const codeElem = dom.querySelector('code');
    expect(codeElem?.className).toContain('hljs language-diff');
    const innerHtml = codeElem?.innerHTML || '';
    expect(innerHtml).toContain('hljs-deletion');
    expect(innerHtml).toContain('-const x = 1;');
    expect(innerHtml).toContain('hljs-addition');
    expect(innerHtml).toContain('+const x = 2;');
    expect(innerHtml).toContain('hljs-meta');
    expect(innerHtml).toContain('@@ -10,3 +10,3 @@');
  });

  it('fetches and caches configured snippet endpoints', async () => {
    clearSnippetEndpointsCache();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ endpoints: ['mg', 'gh'], allowed_hosts: ['mygit.com'] }),
    } as any);

    try {
      const endpoints = await fetchSnippetEndpoints();
      expect(endpoints.has('mg')).toBe(true);
      expect(endpoints.has('gh')).toBe(true);
      expect(endpoints.has('other')).toBe(false);
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/v1/workspaces/snippet-endpoints', expect.any(Object));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('routes named snippet endpoints directly to snippet-proxy', async () => {
    setSnippetEndpointsForTesting(['mg', 'gh']);
    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.startsWith('/api/v1/workspaces/snippet-proxy')) {
        return Promise.resolve({
          ok: true,
          text: async () => '// [main]\nint code = 100;\n// [main]',
        });
      }
      return Promise.resolve({ ok: false, status: 404 });
    });
    globalThis.fetch = mockFetch as any;

    try {
      const content = await fetchSnippetSource('mg/services/auth.cpp');
      expect(content).toContain('int code = 100;');
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/v1/workspaces/snippet-proxy?url=mg%2Fservices%2Fauth.cpp',
        expect.any(Object)
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('routes local workspace files to files API when not a named endpoint', async () => {
    setSnippetEndpointsForTesting(['mg']);
    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.startsWith('/api/v1/workspaces/files')) {
        return Promise.resolve({
          ok: true,
          text: async () => '// [foo]\nint foo = 1;\n// [foo]',
        });
      }
      return Promise.resolve({ ok: false, status: 404 });
    });
    globalThis.fetch = mockFetch as any;

    try {
      const content = await fetchSnippetSource('src/main.cpp', 'docs/notes.md');
      expect(content).toContain('int foo = 1;');
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/v1/workspaces/files?path=docs%2Fsrc%2Fmain.cpp',
        expect.any(Object)
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Step 8.3: Inline Code-Diff Reviews & In-Document Discussions', () => {
  beforeEach(() => {
    useReviewStore.setState({
      documentId: 'doc-123',
      comments: [],
      suggestions: [],
      tasks: [],
    });
  });

  it('renders InlineSuggestionWidget as a unified diff block with Accept and Reject buttons', () => {
    const suggestion: SuggestionRecord = {
      id: 'sugg-1',
      document_id: 'doc-123',
      author: {
        id: 'u1',
        username: 'alice',
        display_name: 'Alice Casanova',
        avatar_color: '#3b82f6',
      },
      status: 'PENDING',
      original_text: 'old text that needs fix',
      suggested_text: 'new improved text',
      anchor: { offset: 10, length: 23, quote: { exact: 'old text that needs fix', prefix: '', suffix: '' } },
      created_at: new Date().toISOString(),
    };

    const widget = new InlineSuggestionWidget(suggestion, { start: 10, end: 33 });
    const mockView = {
      dispatch: vi.fn(),
    } as any;

    const dom = widget.toDOM(mockView);
    expect(dom).toBeDefined();
    expect(dom.getAttribute('data-testid')).toBe('inline-suggestion-widget');
    expect(dom.getAttribute('data-suggestion-id')).toBe('sugg-1');

    // Deletion row in red
    const deletion = dom.querySelector('.diff-deletion');
    expect(deletion).toBeDefined();
    expect(deletion?.textContent).toContain('old text that needs fix');

    // Addition row in green
    const addition = dom.querySelector('.diff-addition');
    expect(dom.className).toContain('select-text');
    expect(dom.className).not.toContain('select-none');
    expect(deletion?.innerHTML).toContain('select-text');
    expect(addition?.innerHTML).toContain('select-text');
    expect(addition).toBeDefined();
    expect(addition?.textContent).toContain('new improved text');

    // Accept & Reject buttons
    const acceptBtn = dom.querySelector('[data-testid="accept-suggestion-btn"]');
    const rejectBtn = dom.querySelector('[data-testid="reject-suggestion-btn"]');
    expect(acceptBtn).toBeDefined();
    expect(rejectBtn).toBeDefined();
  });

  it('applies suggestion to editor when Accept button is clicked', async () => {
    const acceptSpy = vi.spyOn(useReviewStore.getState(), 'acceptSuggestion').mockImplementation(
      async (_id, onLocalApply) => {
        onLocalApply?.();
        return {} as any;
      }
    );

    const suggestion: SuggestionRecord = {
      id: 'sugg-apply',
      document_id: 'doc-123',
      author: { id: 'u1', username: 'alice', display_name: 'Alice', avatar_color: '#3b82f6' },
      status: 'PENDING',
      original_text: 'hello',
      suggested_text: 'world',
      anchor: {},
      created_at: new Date().toISOString(),
    };

    const widget = new InlineSuggestionWidget(suggestion, { start: 5, end: 10 });
    const mockView = {
      dispatch: vi.fn(),
    } as any;

    const dom = widget.toDOM(mockView);
    const acceptBtn = dom.querySelector('[data-testid="accept-suggestion-btn"]') as any;
    expect(acceptBtn).not.toBeNull();

    acceptBtn.click();
    expect(acceptSpy).toHaveBeenCalledWith('sugg-apply', expect.any(Function));
    expect(mockView.dispatch).toHaveBeenCalledWith({
      changes: {
        from: 5,
        to: 10,
        insert: 'world',
      },
    });
  });

  it('renders InlineCommentThreadWidget with root comment, replies, resolve button, and inline reply form', () => {
    const comment: CommentRecord = {
      id: 'c-1',
      document_id: 'doc-123',
      parent_id: null,
      author: {
        id: 'u2',
        username: 'bob',
        display_name: 'Bob',
        avatar_color: '#ec4899',
      },
      content: '**Critical**: Please clarify this clause.',
      status: 'OPEN',
      anchor: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      replies: [
        {
          id: 'c-2',
          document_id: 'doc-123',
          parent_id: 'c-1',
          author: { id: 'u1', username: 'alice', display_name: 'Alice', avatar_color: '#3b82f6' },
          content: 'Updated with more details.',
          status: 'OPEN',
          anchor: {},
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    };

    const widget = new InlineCommentThreadWidget(comment, { start: 10, end: 20 });
    const mockView = { dispatch: vi.fn() } as any;

    const dom = widget.toDOM(mockView);
    expect(dom).toBeDefined();
    expect(dom.getAttribute('data-testid')).toBe('inline-comment-widget');
    expect(dom.getAttribute('data-comment-id')).toBe('c-1');

    // Author and content
    expect(dom.textContent).toContain('Bob');
    expect(dom.textContent).toContain('Critical');

    // Nested reply
    expect(dom.textContent).toContain('Alice');
    expect(dom.textContent).toContain('Updated with more details.');

    // Controls
    expect(dom.querySelector('[data-testid="edit-comment-btn"]')).not.toBeNull();
    expect(dom.querySelector('[data-testid="resolve-comment-btn"]')).not.toBeNull();
    expect(dom.querySelector('[data-testid="delete-comment-btn"]')).not.toBeNull();
    expect(dom.querySelector('[data-testid="inline-reply-input"]')).not.toBeNull();
    expect(dom.querySelector('[data-testid="inline-reply-submit-btn"]')).not.toBeNull();
    expect(dom.querySelector('[data-testid="inline-reply-edit-btn"]')).not.toBeNull();
  });

  it('supports updating comments and nested replies via COMMENT_UPDATED event in reviewStore', () => {
    useReviewStore.setState({
      documentId: 'doc-100',
      comments: [
        {
          id: 'c-10',
          document_id: 'doc-100',
          content: 'Initial text',
          status: 'OPEN',
          author: { id: 'u1', username: 'alice', display_name: 'Alice', avatar_color: '#3b82f6' },
          anchor: {},
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          replies: [
            {
              id: 'c-11',
              document_id: 'doc-100',
              parent_id: 'c-10',
              content: 'Initial reply',
              status: 'OPEN',
              author: { id: 'u2', username: 'bob', display_name: 'Bob', avatar_color: '#10b981' },
              anchor: {},
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
        },
      ],
    });

    // Root comment edit
    useReviewStore.getState().handleWebSocketReviewEvent({
      event: 'COMMENT_UPDATED',
      document_id: 'doc-100',
      comment: {
        id: 'c-10',
        content: 'Edited root text',
        status: 'OPEN',
      } as any,
    });

    const rootComment = useReviewStore.getState().comments.find((c) => c.id === 'c-10');
    expect(rootComment?.content).toBe('Edited root text');

    // Reply edit
    useReviewStore.getState().handleWebSocketReviewEvent({
      event: 'COMMENT_UPDATED',
      document_id: 'doc-100',
      comment: {
        id: 'c-11',
        content: 'Edited reply text',
        status: 'OPEN',
      } as any,
    });

    const updatedRoot = useReviewStore.getState().comments.find((c) => c.id === 'c-10');
    expect(updatedRoot?.replies?.[0].content).toBe('Edited reply text');
  });

  it('supports updating task details via TASK_UPDATED event in reviewStore', () => {
    useReviewStore.setState({
      documentId: 'doc-100',
      tasks: [
        {
          id: 't-10',
          document_id: 'doc-100',
          description: 'Original description',
          is_completed: false,
          created_at: new Date().toISOString(),
        },
      ],
    });

    useReviewStore.getState().handleWebSocketReviewEvent({
      event: 'TASK_UPDATED',
      document_id: 'doc-100',
      task: {
        id: 't-10',
        document_id: 'doc-100',
        description: 'Updated task description',
        due_date: '2026-12-31',
        is_completed: true,
      } as any,
    });

    const task = useReviewStore.getState().tasks.find((t) => t.id === 't-10');
    expect(task?.description).toBe('Updated task description');
    expect(task?.due_date).toBe('2026-12-31');
    expect(task?.is_completed).toBe(true);
  });

  it('toggles showInTextReviews state in useReviewStore to show/hide in-text reviews', () => {
    expect(useReviewStore.getState().showInTextReviews).toBe(true);

    useReviewStore.getState().toggleInTextReviews();
    expect(useReviewStore.getState().showInTextReviews).toBe(false);

    useReviewStore.getState().setShowInTextReviews(true);
    expect(useReviewStore.getState().showInTextReviews).toBe(true);
  });

  it('removes comment from store on COMMENT_ARCHIVED event', () => {
    useReviewStore.setState({
      documentId: 'doc-100',
      comments: [
        {
          id: 'c-20',
          document_id: 'doc-100',
          content: 'Comment to be archived',
          status: 'OPEN',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    });

    useReviewStore.getState().handleWebSocketReviewEvent({
      event: 'COMMENT_ARCHIVED',
      document_id: 'doc-100',
      comment_id: 'c-20',
    });

    const comment = useReviewStore.getState().comments.find((c) => c.id === 'c-20');
    expect(comment).toBeUndefined();
  });

  it('removes suggestion from store on SUGGESTION_ARCHIVED event', () => {
    useReviewStore.setState({
      documentId: 'doc-100',
      suggestions: [
        {
          id: 's-20',
          document_id: 'doc-100',
          original_text: 'before',
          suggested_text: 'after',
          status: 'PENDING',
          created_at: new Date().toISOString(),
        },
      ],
    });

    useReviewStore.getState().handleWebSocketReviewEvent({
      event: 'SUGGESTION_ARCHIVED',
      document_id: 'doc-100',
      suggestion_id: 's-20',
    });

    const suggestion = useReviewStore.getState().suggestions.find((s) => s.id === 's-20');
    expect(suggestion).toBeUndefined();
  });

  it('archiveComment and archiveSuggestion call review API and remove item from store', async () => {
    useReviewStore.setState({
      documentId: 'doc-100',
      comments: [
        {
          id: 'c-archive',
          document_id: 'doc-100',
          content: 'Pending archive comment',
          status: 'OPEN',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      suggestions: [
        {
          id: 's-archive',
          document_id: 'doc-100',
          original_text: 'old text',
          suggested_text: 'new text',
          status: 'PENDING',
          created_at: new Date().toISOString(),
        },
      ],
    });

    // Mock reviews API
    const reviewsApi = await import('../../src/api/reviews');
    vi.spyOn(reviewsApi, 'archiveComment').mockResolvedValue({
      id: 'c-archive',
      document_id: 'doc-100',
      content: 'Pending archive comment',
      status: 'ARCHIVED',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as any);

    vi.spyOn(reviewsApi, 'archiveSuggestion').mockResolvedValue({
      id: 's-archive',
      document_id: 'doc-100',
      original_text: 'old text',
      suggested_text: 'new text',
      status: 'ARCHIVED',
      created_at: new Date().toISOString(),
    } as any);

    const resComment = await useReviewStore.getState().archiveComment('c-archive');
    expect(resComment?.status).toBe('ARCHIVED');
    expect(useReviewStore.getState().comments.find((c) => c.id === 'c-archive')).toBeUndefined();

    const resSug = await useReviewStore.getState().archiveSuggestion('s-archive');
    expect(resSug?.status).toBe('ARCHIVED');
    expect(useReviewStore.getState().suggestions.find((s) => s.id === 's-archive')).toBeUndefined();
  });

  it('skips location resolution and inline decorations for RESOLVED comments in CodeMirror plugin', () => {
    useReviewStore.setState({
      documentId: 'doc-resolved-skip',
      showResolved: true,
      showInTextReviews: true,
      suggestions: [],
      comments: [
        {
          id: 'c-open-1',
          document_id: 'doc-resolved-skip',
          parent_id: null,
          author: { id: 'u1', username: 'alice', display_name: 'Alice', avatar_color: '#3b82f6' },
          content: 'Still open',
          status: 'OPEN',
          anchor: {
            type: 'dual',
            offset: 0,
            length: 11,
            quote: { exact: 'First line.', prefix: '', suffix: '\nSecond' },
          },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        {
          id: 'c-resolved-1',
          document_id: 'doc-resolved-skip',
          parent_id: null,
          author: { id: 'u2', username: 'bob', display_name: 'Bob', avatar_color: '#10b981' },
          content: 'Already resolved',
          status: 'RESOLVED',
          anchor: {
            type: 'dual',
            offset: 12,
            length: 12,
            quote: { exact: 'Second line.', prefix: 'First line.\n', suffix: '' },
          },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    });

    const state = EditorState.create({
      doc: 'First line.\nSecond line.',
      extensions: [createInlineReviewPlugin(null, false, true)],
    });

    const decoFacets = state.facet(EditorView.decorations);
    const widgetCommentIds: string[] = [];
    for (const source of decoFacets) {
      const set = typeof source === 'function' ? source({ state } as any) : source;
      if (set && typeof set.between === 'function') {
        set.between(0, state.doc.length, (_from: number, _to: number, value: any) => {
          const widget = value?.spec?.widget;
          if (widget instanceof InlineCommentThreadWidget) {
            widgetCommentIds.push(widget.comment.id);
          }
        });
      }
    }

    expect(widgetCommentIds).toEqual(['c-open-1']);
  });
});
