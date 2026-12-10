import { describe, it, expect } from 'vitest';
import { EditorState, Prec, Text } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import {
  computeOrderedListRenumberingChanges,
  indentListCommand,
  outdentListCommand,
  continueListCommand,
  LIST_ITEM_REGEX,
  EMPTY_LIST_ITEM_REGEX,
} from '../../src/components/editor/CollaborativeEditor';
import {
  toAlpha,
  toRoman,
  ListMarkerWidget,
  BulletMarkerWidget,
  getBulletChar,
} from '../../src/components/editor/codemirror/livePreviewWidgets';
import { buildLivePreviewDecorations } from '../../src/components/editor/codemirror/livePreviewPlugin';
import { renderMarkdown } from '../../src/pages/ReaderPage';
import { parseMarkdownToHtml } from '../../src/utils/markdownToHtml';

describe('Nested List Indentation, Outdentation, and Marker Formatting', () => {
  function createView(docText: string, selAnchor: number, selHead: number = selAnchor) {
    let state = EditorState.create({
      doc: docText,
      selection: { anchor: selAnchor, head: selHead },
    });
    const view = {
      get state() {
        return state;
      },
      dispatch(tr: any) {
        state = state.update(tr).state;
      },
    } as unknown as EditorView;
    return {
      view,
      get state() {
        return state;
      },
      get doc() {
        return state.doc.toString();
      },
      get cursor() {
        return state.selection.main.head;
      },
    };
  }

  describe('toAlpha and toRoman numbering conversions', () => {
    it('converts integers to lower-alpha characters', () => {
      expect(toAlpha(1)).toBe('a');
      expect(toAlpha(2)).toBe('b');
      expect(toAlpha(3)).toBe('c');
      expect(toAlpha(26)).toBe('z');
      expect(toAlpha(27)).toBe('aa');
    });

    it('converts integers to lower-roman numerals', () => {
      expect(toRoman(1)).toBe('i');
      expect(toRoman(2)).toBe('ii');
      expect(toRoman(3)).toBe('iii');
      expect(toRoman(4)).toBe('iv');
      expect(toRoman(5)).toBe('v');
      expect(toRoman(9)).toBe('ix');
      expect(toRoman(10)).toBe('x');
      expect(toRoman(14)).toBe('xiv');
    });
  });

  describe('computeOrderedListRenumberingChanges across multiple levels', () => {
    it('renumbers nested lists at level 1 starting at 1', () => {
      const doc = Text.of([
        '1. Parent 1',
        '  3. Child 1',
        '  5. Child 2',
        '4. Parent 2',
      ]);
      const changes = computeOrderedListRenumberingChanges(doc);
      expect(changes.length).toBe(3);
      expect(changes[0].insert).toBe('1'); // Child 1
      expect(changes[1].insert).toBe('2'); // Child 2
      expect(changes[2].insert).toBe('2'); // Parent 2
    });

    it('renumbers multiple levels of nesting cleanly', () => {
      const doc = Text.of([
        '1. Top 1',
        '  1. Sub 1',
        '    4. SubSub 1',
        '    5. SubSub 2',
        '  2. Sub 2',
        '2. Top 2',
      ]);
      const changes = computeOrderedListRenumberingChanges(doc);
      expect(changes.length).toBe(2);
      expect(changes[0].insert).toBe('1'); // SubSub 1
      expect(changes[1].insert).toBe('2'); // SubSub 2
    });
  });

  describe('indentListCommand (Tab)', () => {
    it('indents an ordered list item by 2 spaces and renumbers atomically', () => {
      // "1. First\n2. Second\n3. Third"
      // Cursor on line 2: '2. Second' (pos 14 is right after 'Second')
      const ctx = createView('1. First\n2. Second\n3. Third', 14);
      const handled = indentListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. First\n  1. Second\n2. Third');
      expect(ctx.cursor).toBe(16);
    });

    it('indents multi-line selections of list items', () => {
      // Select lines 2 and 3
      const text = '1. First\n2. Second\n3. Third\n4. Fourth';
      const from = 9; // start of line 2
      const to = text.length; // end of line 4
      const ctx = createView(text, from, to);
      const handled = indentListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. First\n  1. Second\n  2. Third\n  3. Fourth');
    });

    it('returns false when cursor is on a non-list line', () => {
      const ctx = createView('Hello world', 5);
      const handled = indentListCommand(ctx.view);
      expect(handled).toBe(false);
      expect(ctx.doc).toBe('Hello world');
    });
  });

  describe('outdentListCommand (Shift-Tab)', () => {
    it('outdents an indented list item by 2 spaces and updates parent numbering', () => {
      const ctx = createView('1. First\n  1. Second\n2. Third', 16);
      const handled = outdentListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. First\n2. Second\n3. Third');
      expect(ctx.cursor).toBe(14);
    });

    it('outdents an unindented list item with text by unwrapping marker and renumbering', () => {
      const ctx = createView('1. First\n2. Second\n3. Third', 14);
      const handled = outdentListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. First\nSecond\n1. Third');
    });

    it('outdents an unindented empty list item by deleting the marker completely', () => {
      const ctx = createView('1. First\n2. ', 12);
      const handled = outdentListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. First\n');
    });

    it('returns false when cursor is on a non-list line', () => {
      const ctx = createView('Some paragraph', 4);
      const handled = outdentListCommand(ctx.view);
      expect(handled).toBe(false);
      expect(ctx.doc).toBe('Some paragraph');
    });
  });

  describe('continueListCommand (Enter on list items)', () => {
    it('continues a level 1 numbered list on Enter', () => {
      const ctx = createView('1. Item 1', 9);
      const handled = continueListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. Item 1\n2. ');
      expect(ctx.cursor).toBe(13);
    });

    it('continues a level 2 numbered list on Enter', () => {
      const text = '1. Item 1\n  1. Item 2';
      const ctx = createView(text, text.length);
      const handled = continueListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. Item 1\n  1. Item 2\n  2. ');
    });

    it('continues a level 3 numbered list on Enter with next number added', () => {
      const text = '1. Item 1\n  1. Item 2\n    1. Item 3';
      const ctx = createView(text, text.length);
      const handled = continueListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. Item 1\n  1. Item 2\n    1. Item 3\n    2. ');
      expect(ctx.cursor).toBe(text.length + '\n    2. '.length);
    });

    it('continues a level 3 task list on Enter with unchecked box', () => {
      const text = '1. Item 1\n  1. Item 2\n    1. [x] Item 3';
      const ctx = createView(text, text.length);
      const handled = continueListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. Item 1\n  1. Item 2\n    1. [x] Item 3\n    2. [ ] ');
    });

    it('continues an unordered list on Enter with identical bullet', () => {
      const text = '1. Item 1\n  1. Item 2\n    - Sub item';
      const ctx = createView(text, text.length);
      const handled = continueListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. Item 1\n  1. Item 2\n    - Sub item\n    - ');
    });

    it('renumbers subsequent items when Enter is pressed in between items', () => {
      const text = '1. Item 1\n  1. Item 2\n    1. Item 3\n    2. Item 4';
      const enterPos = '1. Item 1\n  1. Item 2\n    1. Item 3'.length;
      const ctx = createView(text, enterPos);
      const handled = continueListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe('1. Item 1\n  1. Item 2\n    1. Item 3\n    2. \n    3. Item 4');
    });

    it('returns false when cursor is on a non-list line', () => {
      const ctx = createView('Just text', 9);
      const handled = continueListCommand(ctx.view);
      expect(handled).toBe(false);
      expect(ctx.doc).toBe('Just text');
    });

    it('handles Enter on Level 3 ordered list item using the exact enter sequence', () => {
      const docText = '1. Hello\n2. List\n  1. Sub\n  2. Sub2\n    1. Deep nested';
      const ctx = createView(docText, docText.length);

      // Verify continueListCommand directly
      const handled = continueListCommand(ctx.view);
      expect(handled).toBe(true);
      expect(ctx.doc).toBe(
        '1. Hello\n2. List\n  1. Sub\n  2. Sub2\n    1. Deep nested\n    2. '
      );
      expect(ctx.cursor).toBe(docText.length + '\n    2. '.length);
    });
  });

  describe('Live Preview Hierarchical Markers', () => {
    it('decorates level 1 nested ordered lists with lower-alpha markers when cursor is not on line', () => {
      const md = '1. First parent\n  1. First child\n  2. Second child\n2. Second parent';
      // Place cursor at pos 0 (on line 1)
      const state = EditorState.create({
        doc: md,
        selection: { anchor: 0 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      // Find widgets created for markers
      const widgets: any[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof ListMarkerWidget) {
          widgets.push(iter.value.spec.widget);
        }
        iter.next();
      }

      expect(widgets.length).toBe(2);
      expect(widgets[0].marker).toBe('a.');
      expect(widgets[1].marker).toBe('b.');
    });

    it('decorates level 2 nested ordered lists with lower-roman markers', () => {
      const md = '1. Parent\n  1. Child\n    1. Grandchild 1\n    2. Grandchild 2';
      const state = EditorState.create({
        doc: md,
        selection: { anchor: 0 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const widgets: any[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof ListMarkerWidget) {
          widgets.push(iter.value.spec.widget);
        }
        iter.next();
      }

      expect(widgets.length).toBe(3);
      expect(widgets[0].marker).toBe('a.');
      expect(widgets[1].marker).toBe('i.');
      expect(widgets[2].marker).toBe('ii.');
    });

    it('reveals raw markdown marker when cursor is on that line', () => {
      const md = '1. Parent\n  1. Child';
      // Cursor on line 2 (pos 15: '  1. Child')
      const state = EditorState.create({
        doc: md,
        selection: { anchor: 15 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const widgets: any[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof ListMarkerWidget) {
          widgets.push(iter.value.spec.widget);
        }
        iter.next();
      }

      // Because cursor is on line 2, line 2 should reveal raw '  1.' and NOT have ListMarkerWidget
      expect(widgets.length).toBe(0);
    });

    it('resets level 1 sub-numbering under subsequent top-level items (1. a. b. c. 2. a. b.)', () => {
      const md = [
        '1. First parent',
        '  1. Child A',
        '  2. Child B',
        '  3. Child C',
        '2. Second parent',
        '  1. Child D',
        '  2. Child E',
      ].join('\n');
      const state = EditorState.create({
        doc: md,
        selection: { anchor: 0 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const markers: string[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof ListMarkerWidget) {
          markers.push(iter.value.spec.widget.marker);
        }
        iter.next();
      }

      expect(markers).toEqual(['a.', 'b.', 'c.', 'a.', 'b.']);
    });

    it('resets level 2 sub-numbering when returning to an indented level 1 parent', () => {
      const md = [
        '1. Top',
        '  1. Sub A',
        '    1. Deep 1',
        '    2. Deep 2',
        '    3. Deep 3',
        '  2. Sub B',
        '    1. Deep 4',
        '    2. Deep 5',
      ].join('\n');
      const state = EditorState.create({
        doc: md,
        selection: { anchor: 0 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const markers: string[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof ListMarkerWidget) {
          markers.push(iter.value.spec.widget.marker);
        }
        iter.next();
      }

      expect(markers).toEqual(['a.', 'i.', 'ii.', 'iii.', 'b.', 'i.', 'ii.']);
    });

    it('resets nested ordered sub-numbering inside an unordered list', () => {
      const md = [
        '- Outer bullet',
        '  1. Sub A',
        '    1. Deep 1',
        '    2. Deep 2',
        '  2. Sub B',
        '    1. Deep 3',
      ].join('\n');
      const state = EditorState.create({
        doc: md,
        selection: { anchor: 0 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const markers: string[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof ListMarkerWidget) {
          markers.push(iter.value.spec.widget.marker);
        }
        iter.next();
      }

      expect(markers).toEqual(['a.', 'i.', 'ii.', 'b.', 'i.']);
    });
  });

  describe('ReaderPage Markdown Rendering of Nested Lists', () => {
    it('renders level 0 with decimal and level 1 with lower-alpha in Reader mode', () => {
      const md = '1. First item\n  1. First nested\n  2. Second nested\n2. Second item';
      const elements = renderMarkdown(md) as any[];

      const listItems = elements.filter((el) => el.type === 'li');
      expect(listItems.length).toBe(4);

      // Level 0
      expect(listItems[0].props['data-level']).toBe(0);
      expect(listItems[0].props.style.listStyleType).toBe('decimal');

      // Level 1
      expect(listItems[1].props['data-level']).toBe(1);
      expect(listItems[1].props.style.listStyleType).toBe('lower-alpha');

      expect(listItems[2].props['data-level']).toBe(1);
      expect(listItems[2].props.style.listStyleType).toBe('lower-alpha');

      // Back to level 0
      expect(listItems[3].props['data-level']).toBe(0);
      expect(listItems[3].props.style.listStyleType).toBe('decimal');
    });

    it('renders level 2 with lower-roman in Reader mode', () => {
      const md = '1. Parent\n  1. Child\n    1. Grandchild';
      const elements = renderMarkdown(md) as any[];

      const listItems = elements.filter((el) => el.type === 'li');
      expect(listItems.length).toBe(3);

      expect(listItems[2].props['data-level']).toBe(2);
      expect(listItems[2].props.style.listStyleType).toBe('lower-roman');
    });

    it('renders unordered lists with disc (L1), circle (L2), square (L3) and cycles in Reader mode', () => {
      const md = '- Root L1\n  - Nested L2\n    - Deep L3\n      - Cycling L4';
      const elements = renderMarkdown(md) as any[];

      const listItems = elements.filter(
        (el) => el.type === 'li' && el.props['data-list-type'] === 'unordered'
      );
      expect(listItems.length).toBe(4);

      // Level 0 (L1): disc
      expect(listItems[0].props['data-level']).toBe(0);
      expect(listItems[0].props.style.listStyleType).toBe('disc');

      // Level 1 (L2): circle
      expect(listItems[1].props['data-level']).toBe(1);
      expect(listItems[1].props.style.listStyleType).toBe('circle');

      // Level 2 (L3): square
      expect(listItems[2].props['data-level']).toBe(2);
      expect(listItems[2].props.style.listStyleType).toBe('square');

      // Level 3 (L4): disc (cycles back)
      expect(listItems[3].props['data-level']).toBe(3);
      expect(listItems[3].props.style.listStyleType).toBe('disc');
    });

    it('sets explicit CSS counterSet and resets nested ordered numbering under each parent in Reader mode', () => {
      const md = [
        '1. First',
        '  1. Sub A',
        '  2. Sub B',
        '  3. Sub C',
        '2. Second',
        '  1. Sub D',
        '  2. Sub E',
        '    1. Deep i',
        '    2. Deep ii',
        '  3. Sub F',
        '    1. Deep i again',
      ].join('\n');
      const elements = renderMarkdown(md) as any[];
      const listItems = elements.filter((el) => el.type === 'li');

      expect(listItems.map((el) => el.props.value)).toEqual([1, 1, 2, 3, 2, 1, 2, 1, 2, 3, 1]);
      expect(listItems.map((el) => el.props.style.counterSet)).toEqual([
        'list-item 1',
        'list-item 1',
        'list-item 2',
        'list-item 3',
        'list-item 2',
        'list-item 1',
        'list-item 2',
        'list-item 1',
        'list-item 2',
        'list-item 3',
        'list-item 1',
      ]);
      expect(listItems.map((el) => el.props.style.listStyleType)).toEqual([
        'decimal',
        'lower-alpha',
        'lower-alpha',
        'lower-alpha',
        'decimal',
        'lower-alpha',
        'lower-alpha',
        'lower-roman',
        'lower-roman',
        'lower-alpha',
        'lower-roman',
      ]);
    });
  });

  describe('parseMarkdownToHtml Nested Ordered Lists', () => {
    it('resets nested ordered list counters across levels instead of incrementing flatly', () => {
      const md = [
        '1. One',
        '  1. Sub A',
        '  2. Sub B',
        '  3. Sub C',
        '2. Two',
        '  1. Sub D',
        '  2. Sub E',
        '    1. Deep i',
        '    2. Deep ii',
        '  3. Sub F',
        '    1. Deep i again',
      ].join('\n');

      const html = parseMarkdownToHtml(md);
      const liMatches = Array.from(
        html.matchAll(/<li value="(\d+)" style="([^"]+)"><p>([^<]+)<\/p><\/li>/g)
      );

      expect(liMatches.length).toBe(11);
      expect(liMatches.map((m) => Number(m[1]))).toEqual([1, 1, 2, 3, 2, 1, 2, 1, 2, 3, 1]);
      expect(liMatches.map((m) => m[3])).toEqual([
        'One',
        'Sub A',
        'Sub B',
        'Sub C',
        'Two',
        'Sub D',
        'Sub E',
        'Deep i',
        'Deep ii',
        'Sub F',
        'Deep i again',
      ]);
      expect(liMatches[0][2]).toContain('list-style-type: decimal');
      expect(liMatches[0][2]).toContain('counter-set: list-item 1');
      expect(liMatches[1][2]).toContain('list-style-type: lower-alpha');
      expect(liMatches[1][2]).toContain('counter-set: list-item 1');
      expect(liMatches[4][2]).toContain('list-style-type: decimal');
      expect(liMatches[4][2]).toContain('counter-set: list-item 2');
      expect(liMatches[5][2]).toContain('list-style-type: lower-alpha');
      expect(liMatches[5][2]).toContain('counter-set: list-item 1');
      expect(liMatches[7][2]).toContain('list-style-type: lower-roman');
      expect(liMatches[7][2]).toContain('counter-set: list-item 1');
      expect(liMatches[10][2]).toContain('list-style-type: lower-roman');
      expect(liMatches[10][2]).toContain('counter-set: list-item 1');
    });

    it('resets nested ordered lists under sibling unordered list items', () => {
      const md = [
        '- Bullet 1',
        '  1. Sub A',
        '  2. Sub B',
        '- Bullet 2',
        '  1. Sub C',
      ].join('\n');

      const html = parseMarkdownToHtml(md);
      const olLiMatches = Array.from(
        html.matchAll(/<li value="(\d+)" style="([^"]+)"><p>([^<]+)<\/p><\/li>/g)
      );

      expect(olLiMatches.length).toBe(3);
      expect(olLiMatches.map((m) => Number(m[1]))).toEqual([1, 2, 1]);
      expect(olLiMatches.map((m) => m[3])).toEqual(['Sub A', 'Sub B', 'Sub C']);
    });
  });

  describe('3-Level Bullet Markers (Disc •, Circle ◦, Square ▪)', () => {
    it('getBulletChar returns bullet for L1 (0), circle for L2 (1), filled square for L3 (2)', () => {
      // Level 0 (L1): Standard bullet
      expect(getBulletChar(0)).toBe('•');
      // Level 1 (L2): Hollow circle
      expect(getBulletChar(1)).toBe('◦');
      // Level 2 (L3): Filled square
      expect(getBulletChar(2)).toBe('▪');

      // Cycles for deeper levels
      expect(getBulletChar(3)).toBe('•');
      expect(getBulletChar(4)).toBe('◦');
      expect(getBulletChar(5)).toBe('▪');
    });

    it('BulletMarkerWidget initializes with bullet and level and tests equality correctly', () => {
      const widget = new BulletMarkerWidget('•', 0);
      expect(widget.bullet).toBe('•');
      expect(widget.level).toBe(0);
      expect(widget.eq(new BulletMarkerWidget('•', 0))).toBe(true);
      expect(widget.eq(new BulletMarkerWidget('◦', 1))).toBe(false);
      expect(widget.eq(new BulletMarkerWidget('•', 1))).toBe(false);
    });

    it('decorates L1, L2, and L3 unordered lists with •, ◦, and ▪ in Live Preview', () => {
      const md = '- Item 1\n  - Item 2\n    - Item 3\n      - Item 4';
      // Put cursor at pos 0 (line 1), but wait, let's put cursor at pos 2 (after marker on line 1) or in a separate line
      const state = EditorState.create({
        doc: md + '\n\nExtra line',
        selection: { anchor: md.length + 2 }, // Cursor on extra line
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const widgets: BulletMarkerWidget[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof BulletMarkerWidget) {
          widgets.push(iter.value.spec.widget);
        }
        iter.next();
      }

      expect(widgets.length).toBe(4);
      expect(widgets[0].bullet).toBe('•');
      expect(widgets[0].level).toBe(0);

      expect(widgets[1].bullet).toBe('◦');
      expect(widgets[1].level).toBe(1);

      expect(widgets[2].bullet).toBe('▪');
      expect(widgets[2].level).toBe(2);

      expect(widgets[3].bullet).toBe('•');
      expect(widgets[3].level).toBe(3);
    });

    it('decorates alternative markdown bullet markers (* and +) with hierarchical bullets', () => {
      const md = '* Asterisk L1\n  + Plus L2\n    * Asterisk L3';
      const state = EditorState.create({
        doc: md + '\n\n',
        selection: { anchor: md.length + 1 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const widgets: BulletMarkerWidget[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof BulletMarkerWidget) {
          widgets.push(iter.value.spec.widget);
        }
        iter.next();
      }

      expect(widgets.length).toBe(3);
      expect(widgets[0].bullet).toBe('•');
      expect(widgets[1].bullet).toBe('◦');
      expect(widgets[2].bullet).toBe('▪');
    });

    it('reveals raw markdown bullet marker when cursor is on that line', () => {
      const md = '- Line 1\n  - Line 2';
      // Cursor on line 2 (pos 12 is '  - Line 2')
      const state = EditorState.create({
        doc: md,
        selection: { anchor: 12 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const widgets: BulletMarkerWidget[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof BulletMarkerWidget) {
          widgets.push(iter.value.spec.widget);
        }
        iter.next();
      }

      // Line 1 is decorated with •; Line 2 has cursor, so raw marker is shown (no widget)
      expect(widgets.length).toBe(1);
      expect(widgets[0].bullet).toBe('•');
    });

    it('does not replace markers of task lists with bullet widgets', () => {
      const md = '- [ ] Task 1\n  - [x] Task 2';
      const state = EditorState.create({
        doc: md + '\n\n',
        selection: { anchor: md.length + 1 },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const bulletWidgets: BulletMarkerWidget[] = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof BulletMarkerWidget) {
          bulletWidgets.push(iter.value.spec.widget);
        }
        iter.next();
      }

      expect(bulletWidgets.length).toBe(0);
    });
  });

  describe('Lists inside Blockquotes and Callouts (> [!WARNING], > [!NOTE], > ...)', () => {
    it('renders ordered and nested sub-numbered lists inside a callout in Reader mode', () => {
      const md = [
        '> [!WARNING] Important Steps',
        '> Verify the following:',
        '> 1. First step',
        '>   1. Sub-step A',
        '>   2. Sub-step B',
        '> 2. Second step',
        '>   1. Sub-step C',
      ].join('\n');

      const elements = renderMarkdown(md) as any[];
      expect(elements.length).toBe(1);
      const callout = elements[0];
      expect(callout.props['data-callout']).toBe('warning');

      // Second child of callout div is .cme-callout-content
      const contentDiv = callout.props.children[1];
      const children = contentDiv.props.children as any[];
      expect(children.length).toBe(6); // 1 intro <p> + 5 <li> items
      expect(children[0].type).toBe('p');

      const listItems = children.slice(1);
      expect(listItems.every((el) => el.type === 'li')).toBe(true);
      expect(listItems.map((el) => el.props['data-level'])).toEqual([0, 1, 1, 0, 1]);
      expect(listItems.map((el) => el.props.value)).toEqual([1, 1, 2, 2, 1]);
      expect(listItems.map((el) => el.props.style.listStyleType)).toEqual([
        'decimal',
        'lower-alpha',
        'lower-alpha',
        'decimal',
        'lower-alpha',
      ]);
      expect(listItems.map((el) => el.props.style.counterSet)).toEqual([
        'list-item 1',
        'list-item 1',
        'list-item 2',
        'list-item 2',
        'list-item 1',
      ]);
    });

    it('renders ordered and unordered lists inside a regular blockquote in Reader mode', () => {
      const md = [
        '> 1. Quoted first',
        '> 2. Quoted second',
        '>   - Quoted bullet',
      ].join('\n');

      const elements = renderMarkdown(md) as any[];
      expect(elements.length).toBe(1);
      const bq = elements[0];
      expect(bq.type).toBe('blockquote');
      const items = bq.props.children as any[];
      expect(items.length).toBe(3);
      expect(items[0].type).toBe('li');
      expect(items[0].props['data-list-type']).toBe('ordered');
      expect(items[0].props.value).toBe(1);
      expect(items[1].type).toBe('li');
      expect(items[1].props.value).toBe(2);
      expect(items[2].type).toBe('li');
      expect(items[2].props['data-list-type']).toBe('unordered');
      expect(items[2].props['data-level']).toBe(1);
    });

    it('renders ordered and nested sub-numbered lists inside callouts and blockquotes in parseMarkdownToHtml', () => {
      const md = [
        '> [!NOTE]',
        '> Steps to follow:',
        '> 1. First',
        '>   1. Sub A',
        '>   2. Sub B',
        '> 2. Second',
        '>   1. Sub C',
      ].join('\n');

      const html = parseMarkdownToHtml(md);
      expect(html).toContain('<div class="cme-callout cme-callout-note" data-callout="note">');
      expect(html).toContain('<p>Steps to follow:</p><ol>');

      const liMatches = Array.from(
        html.matchAll(/<li value="(\d+)" style="([^"]+)"><p>([^<]+)<\/p><\/li>/g)
      );
      expect(liMatches.length).toBe(5);
      expect(liMatches.map((m) => Number(m[1]))).toEqual([1, 1, 2, 2, 1]);
      expect(liMatches.map((m) => m[3])).toEqual(['First', 'Sub A', 'Sub B', 'Second', 'Sub C']);
      expect(liMatches[1][2]).toContain('list-style-type: lower-alpha');
      expect(liMatches[4][2]).toContain('list-style-type: lower-alpha');
      expect(liMatches[4][2]).toContain('counter-set: list-item 1');
    });

    it('decorates nested ordered lists inside callouts in Live Preview without eating indentation', () => {
      const md = [
        '> [!WARNING]',
        '> 1. First',
        '>   1. Sub A',
        '>   2. Sub B',
        '> 2. Second',
        '>   1. Sub C',
        '',
        'Cursor line',
      ].join('\n');

      const state = EditorState.create({
        doc: md,
        selection: { anchor: md.length },
      });
      const decos = buildLivePreviewDecorations(state, false, '', true);

      const listMarkers: string[] = [];
      const replacedRanges: Array<{ from: number; to: number; text: string }> = [];
      const iter = decos.iter();
      while (iter.value) {
        if (iter.value.spec?.widget instanceof ListMarkerWidget) {
          listMarkers.push(iter.value.spec.widget.marker);
        } else if (!iter.value.spec?.widget && iter.value.spec?.class === undefined && iter.from < iter.to) {
          replacedRanges.push({
            from: iter.from,
            to: iter.to,
            text: md.slice(iter.from, iter.to),
          });
        }
        iter.next();
      }

      // Sub-items get a., b., and reset to a. under 2.
      expect(listMarkers).toEqual(['a.', 'b.', 'a.']);
      // Quote marker replacements should only hide '> ' (2 chars), preserving '  ' list indentation
      const subALineStart = md.indexOf('>   1. Sub A');
      const subAQuoteReplace = replacedRanges.find((r) => r.from === subALineStart);
      expect(subAQuoteReplace?.text).toBe('> ');
    });

    it('supports Enter continuation, Tab indent, Shift-Tab outdent, and auto-renumbering inside blockquotes', () => {
      const initial = '> [!NOTE]\n> 1. First\n> 2. Second';
      const ctx = createView(initial, initial.length);

      // Press Enter at end of '> 2. Second'
      expect(continueListCommand(ctx.view)).toBe(true);
      expect(ctx.doc).toBe('> [!NOTE]\n> 1. First\n> 2. Second\n> 3. ');

      // Indent '> 3. ' into a sub-item -> becomes '>   1. '
      expect(indentListCommand(ctx.view)).toBe(true);
      expect(ctx.doc).toBe('> [!NOTE]\n> 1. First\n> 2. Second\n>   1. ');

      // Outdent '>   1. ' back -> becomes '> 3. '
      expect(outdentListCommand(ctx.view)).toBe(true);
      expect(ctx.doc).toBe('> [!NOTE]\n> 1. First\n> 2. Second\n> 3. ');
    });
  });
});
