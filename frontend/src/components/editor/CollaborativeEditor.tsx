import React, { useEffect, useRef, useState, useMemo } from 'react';
import { EditorView, ViewPlugin, keymap, lineNumbers } from '@codemirror/view';
import { Annotation, Compartment, EditorState, Extension, Prec, Text } from '@codemirror/state';
import {
  search,
  searchKeymap,
  highlightSelectionMatches,
  openSearchPanel,
} from '@codemirror/search';
import { markdown, insertNewlineContinueMarkup, deleteMarkupBackward } from '@codemirror/lang-markdown';
import {
  defaultKeymap,
  historyKeymap,
  indentWithTab,
  indentMore,
  indentLess,
  insertNewlineAndIndent,
  insertNewline,
} from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';

import {
  createLivePreviewPlugin,
  forceLivePreviewRebuild,
} from './codemirror/livePreviewPlugin';
import {
  createInlineReviewPlugin,
  forceReviewRebuild,
} from './codemirror/inlineReviewPlugin';
import { cmeEditorTheme } from './codemirror/theme';
import { createMentionAutocompleteExtension } from './codemirror/mentionAutocomplete';
import { CodeMirrorEditorAdapter } from './codemirror/editorAdapter';
import { EditorToolbar } from './EditorToolbar';
import { CmeCollabProvider } from '../../api/collabProvider';
import { FloatingReviewMenu } from './FloatingReviewMenu';
import { NewSuggestionModal } from '../review/NewSuggestionModal';
import { NewCommentModal } from '../review/NewCommentModal';
import { normalizeContentToMarkdown } from '../../utils/htmlToMarkdown';
import { useThemeStore } from '../../stores/themeStore';
import { useUIStore } from '../../stores/uiStore';
import { useReviewStore } from '../../stores/reviewStore';
import { subscribeLinkValidation } from '../../utils/linkValidator';

const autoRenumberAnnotation = Annotation.define<boolean>();

export function getOrderedListLevel(
  indentStr: string,
  activeListIndents: number[],
  counters: Map<number, number>
): number {
  const spaces = indentStr.replace(/\t/g, '  ').length;
  if (spaces === 0) {
    activeListIndents.length = 1;
    activeListIndents[0] = 0;
    for (const k of Array.from(counters.keys())) {
      if (k > 0) counters.delete(k);
    }
    return 0;
  }
  if (spaces > activeListIndents[activeListIndents.length - 1]) {
    activeListIndents.push(spaces);
    return activeListIndents.length - 1;
  }
  while (
    activeListIndents.length > 1 &&
    activeListIndents[activeListIndents.length - 1] > spaces
  ) {
    activeListIndents.pop();
  }
  if (spaces > activeListIndents[activeListIndents.length - 1]) {
    activeListIndents.push(spaces);
    return activeListIndents.length - 1;
  }
  return activeListIndents.length - 1;
}

function splitQuotePrefix(text: string): { quotePrefix: string; rest: string } {
  const m = /^(\s*>[ \t]?)(.*)$/.exec(text);
  if (m) {
    return { quotePrefix: m[1], rest: m[2] };
  }
  return { quotePrefix: '', rest: text };
}

/**
 * Computes minimal changes to keep contiguous ordered lists sequentially numbered (1., 2., 3., ...)
 * across multiple indentation levels when items are added, removed, or reordered,
 * including ordered lists inside blockquotes and callouts.
 */
export function computeOrderedListRenumberingChanges(
  doc: Text
): Array<{ from: number; to: number; insert: string }> {
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  const activeListIndents = [0];
  const counters = new Map<number, number>();
  let inCodeFence = false;
  let wasInQuote = false;

  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    const { quotePrefix, rest } = splitQuotePrefix(line.text);
    const inQuote = quotePrefix.length > 0;

    if (inQuote !== wasInQuote) {
      counters.clear();
      activeListIndents.length = 1;
      activeListIndents[0] = 0;
      wasInQuote = inQuote;
    }

    if (/^\s*```/.test(rest)) {
      inCodeFence = !inCodeFence;
      counters.clear();
      activeListIndents.length = 1;
      activeListIndents[0] = 0;
      continue;
    }
    if (inCodeFence) continue;

    const olMatch = /^(\s*)(\d+)([.)])(?:\s+(.*))?$/.exec(rest);
    if (olMatch) {
      const level = getOrderedListLevel(olMatch[1], activeListIndents, counters);
      const numStr = olMatch[2];

      for (const k of Array.from(counters.keys())) {
        if (k > level) {
          counters.delete(k);
        }
      }
      const expected = (counters.get(level) || 0) + 1;
      counters.set(level, expected);

      const expectedStr = String(expected);
      if (numStr !== expectedStr) {
        changes.push({
          from: line.from + quotePrefix.length + olMatch[1].length,
          to: line.from + quotePrefix.length + olMatch[1].length + numStr.length,
          insert: expectedStr,
        });
      }
      continue;
    }

    // Check if nested unordered list or indented continuation line
    const ulOrContMatch = /^(\s+)(?:[-*+]\s+|\S)/.exec(rest);
    if (ulOrContMatch && counters.size > 0) {
      const spaces = ulOrContMatch[1].replace(/\t/g, '  ').length;
      for (let k = activeListIndents.length - 1; k >= 0; k--) {
        if (activeListIndents[k] >= spaces) {
          counters.delete(k);
        }
      }
      continue;
    }

    // Any other line breaks the ordered list sequence
    counters.clear();
    activeListIndents.length = 1;
    activeListIndents[0] = 0;
  }

  return changes;
}

export const LIST_ITEM_REGEX = /^(\s*)(\d+[.)]|[-*+]|\d+[.)]\s+\[[ xX]\]|[-*+]\s+\[[ xX]\])(\s+.*|\s*)$/;
export const EMPTY_LIST_ITEM_REGEX = /^(\s*)(\d+[.)]|[-*+]|\d+[.)]\s+\[[ xX]\]|[-*+]\s+\[[ xX]\])\s*$/;

export function indentListCommand(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  const startLine = state.doc.lineAt(sel.from);
  const endLine = state.doc.lineAt(sel.to);

  let hasList = false;
  for (let l = startLine.number; l <= endLine.number; l++) {
    const { rest } = splitQuotePrefix(state.doc.line(l).text);
    if (LIST_ITEM_REGEX.test(rest)) {
      hasList = true;
      break;
    }
  }
  if (!hasList) return false;

  const indentChanges: Array<{ from: number; to: number; insert: string }> = [];
  for (let l = startLine.number; l <= endLine.number; l++) {
    const line = state.doc.line(l);
    const { quotePrefix, rest } = splitQuotePrefix(line.text);
    if (LIST_ITEM_REGEX.test(rest)) {
      const insertPos = line.from + quotePrefix.length;
      indentChanges.push({ from: insertPos, to: insertPos, insert: '  ' });
    }
  }

  if (indentChanges.length === 0) return false;

  const intermediateTr = state.update({ changes: indentChanges });
  const renumberChanges = computeOrderedListRenumberingChanges(intermediateTr.state.doc);

  if (renumberChanges.length > 0) {
    const finalChanges = state
      .changes(indentChanges)
      .compose(intermediateTr.state.changes(renumberChanges));
    view.dispatch({
      changes: finalChanges,
      selection: sel.map(finalChanges),
      userEvent: 'input.indent',
      annotations: autoRenumberAnnotation.of(true),
    });
  } else {
    view.dispatch({
      changes: indentChanges,
      selection: sel.map(intermediateTr.changes),
      userEvent: 'input.indent',
      annotations: autoRenumberAnnotation.of(true),
    });
  }
  return true;
}

export function outdentListCommand(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  const startLine = state.doc.lineAt(sel.from);
  const endLine = state.doc.lineAt(sel.to);

  let hasList = false;
  for (let l = startLine.number; l <= endLine.number; l++) {
    const { rest } = splitQuotePrefix(state.doc.line(l).text);
    if (LIST_ITEM_REGEX.test(rest)) {
      hasList = true;
      break;
    }
  }
  if (!hasList) return false;

  const dedentChanges: Array<{ from: number; to: number; insert: string }> = [];
  for (let l = startLine.number; l <= endLine.number; l++) {
    const line = state.doc.line(l);
    const { quotePrefix, rest } = splitQuotePrefix(line.text);
    const match = LIST_ITEM_REGEX.exec(rest);
    if (!match) continue;

    const basePos = line.from + quotePrefix.length;
    const leadingSpaces = match[1];
    if (leadingSpaces.length >= 2) {
      dedentChanges.push({ from: basePos, to: basePos + 2, insert: '' });
    } else if (leadingSpaces.length === 1) {
      dedentChanges.push({ from: basePos, to: basePos + 1, insert: '' });
    } else {
      const fullMarkerMatch = /^(\s*(\d+[.)]|[-*+]|\d+[.)]\s+\[[ xX]\]|[-*+]\s+\[[ xX]\])\s*)(.*)$/.exec(
        rest
      );
      if (fullMarkerMatch) {
        const markerWithSpaceLen = fullMarkerMatch[1].length;
        dedentChanges.push({
          from: basePos,
          to: basePos + markerWithSpaceLen,
          insert: '',
        });
      }
    }
  }

  if (dedentChanges.length === 0) return false;

  const intermediateTr = state.update({ changes: dedentChanges });
  const renumberChanges = computeOrderedListRenumberingChanges(intermediateTr.state.doc);

  if (renumberChanges.length > 0) {
    const finalChanges = state
      .changes(dedentChanges)
      .compose(intermediateTr.state.changes(renumberChanges));
    view.dispatch({
      changes: finalChanges,
      selection: sel.map(finalChanges),
      userEvent: 'delete.dedent',
      annotations: autoRenumberAnnotation.of(true),
    });
  } else {
    view.dispatch({
      changes: dedentChanges,
      selection: sel.map(intermediateTr.changes),
      userEvent: 'delete.dedent',
      annotations: autoRenumberAnnotation.of(true),
    });
  }
  return true;
}

export function isInsideCodeBlock(state: EditorState, pos: number): boolean {
  try {
    const tree = syntaxTree(state);
    let node: any = tree.resolveInner(pos, -1);
    while (node) {
      if (
        node.name === 'FencedCode' ||
        node.name === 'CodeBlock' ||
        node.name === 'CodeText' ||
        node.name === 'InlineCode'
      ) {
        return true;
      }
      node = node.parent;
    }
  } catch {
    // Fallback if syntax tree is not available
  }
  return false;
}

export const LIST_LINE_REGEX = /^(\s*)(?:(\d+)([.)])|([-*+]))(\s+\[[ xX]\])?(\s+.*)$/;

export function continueListCommand(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty) return false;

  if (isInsideCodeBlock(state, sel.head)) {
    return false;
  }

  const line = state.doc.lineAt(sel.head);
  const { quotePrefix, rest } = splitQuotePrefix(line.text);
  const match = LIST_LINE_REGEX.exec(rest);
  if (!match) return false;

  const indentStr = match[1];
  const markerLen =
    quotePrefix.length +
    indentStr.length +
    (match[2] ? match[2].length + match[3].length : match[4].length) +
    (match[5] ? match[5].length : 0);

  // If cursor is before or within the marker itself, do not continue list
  if (sel.head < line.from + markerLen) {
    return false;
  }

  let nextPrefix: string;
  if (match[2]) {
    const num = parseInt(match[2], 10);
    const nextNum = isNaN(num) ? 1 : num + 1;
    const delimiter = match[3];
    const taskBox = match[5] ? ' [ ] ' : ' ';
    nextPrefix = `${quotePrefix}${indentStr}${nextNum}${delimiter}${taskBox}`;
  } else {
    const bullet = match[4];
    const taskBox = match[5] ? ' [ ] ' : ' ';
    nextPrefix = `${quotePrefix}${indentStr}${bullet}${taskBox}`;
  }

  const restOfLine = line.text.slice(sel.head - line.from);
  const insertFrom = sel.head;
  const insertTo = restOfLine.trim() === '' ? line.to : sel.head;

  const insertText = '\n' + nextPrefix;
  const insertChanges = [{ from: insertFrom, to: insertTo, insert: insertText }];
  const intermediateTr = state.update({ changes: insertChanges });
  const renumberChanges = computeOrderedListRenumberingChanges(intermediateTr.state.doc);

  const nextCursorPos = insertFrom + insertText.length;

  if (renumberChanges.length > 0) {
    const finalChanges = state
      .changes(insertChanges)
      .compose(intermediateTr.state.changes(renumberChanges));
    view.dispatch({
      changes: finalChanges,
      selection: { anchor: nextCursorPos },
      userEvent: 'input',
      scrollIntoView: true,
      annotations: autoRenumberAnnotation.of(true),
    });
  } else {
    view.dispatch({
      changes: insertChanges,
      selection: { anchor: nextCursorPos },
      userEvent: 'input',
      scrollIntoView: true,
      annotations: autoRenumberAnnotation.of(true),
    });
  }
  return true;
}

/**
 * Computes minimal changes to number or renumber markdown headings (1., 1.1., 2., ...)
 * or strip numbers when automatic header numbering is disabled.
 */
export function computeHeaderNumberingChanges(
  doc: Text,
  enableNumbering: boolean
): Array<{ from: number; to: number; insert: string }> {
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  const counters = [0, 0, 0, 0, 0, 0];
  let inCodeFence = false;

  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    const text = line.text;

    if (/^\s*```/.test(text)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const hMatch = /^(#{1,6}\s+)(\d+(?:\.\d+)*\.?\s+)?(.*)$/.exec(text);
    if (hMatch) {
      const hashesAndSpace = hMatch[1];
      const existingNumPrefix = hMatch[2] || '';
      const restTitle = hMatch[3];
      if (!restTitle.trim()) continue;

      const level = hashesAndSpace.trim().length;
      counters[level - 1] += 1;
      for (let k = level; k < 6; k++) {
        counters[k] = 0;
      }

      let startIdx = 0;
      while (startIdx < level - 1 && counters[startIdx] === 0) {
        startIdx++;
      }
      const numParts: number[] = [];
      for (let k = startIdx; k < level; k++) {
        numParts.push(counters[k] || 1);
      }
      const expectedPrefix =
        numParts.length === 1 ? `${numParts[0]}. ` : `${numParts.join('.')}. `;

      if (enableNumbering) {
        if (existingNumPrefix !== expectedPrefix) {
          const from = line.from + hashesAndSpace.length;
          const to = from + existingNumPrefix.length;
          changes.push({ from, to, insert: expectedPrefix });
        }
      } else {
        if (existingNumPrefix.length > 0) {
          const from = line.from + hashesAndSpace.length;
          const to = from + existingNumPrefix.length;
          changes.push({ from, to, insert: '' });
        }
      }
    }
  }

  return changes;
}

interface CollaborativeEditorProps {
  initialContent?: string;
  provider?: CmeCollabProvider | null;
  user?: {
    name: string;
    color: string;
  };
  onChange?: (content: string) => void;
  onCursorLineChange?: (line: number) => void;
  editable?: boolean;
  canComment?: boolean;
  onEditorReady?: (editor: any) => void;
  autoFocus?: boolean | 'start' | 'end' | 'all';
  documentId?: string;
  documentTitle?: string;
  documentPath?: string;
  onToggleNumberHeaders?: () => void;
}

const remoteCursorClassPlugin = ViewPlugin.fromClass(
  class {
    private observer: MutationObserver | null = null;
    constructor(view: EditorView) {
      const applyCursorClasses = () => {
        const carets = view.dom.querySelectorAll('.cm-ySelectionCaret');
        carets.forEach((caret) => {
          if (!caret.classList.contains('collaboration-cursor__caret')) {
            caret.classList.add('collaboration-cursor__caret');
          }
          const info = caret.querySelector('.cm-ySelectionInfo');
          if (info) {
            if (!info.classList.contains('collaboration-cursor__label')) {
              info.classList.add('collaboration-cursor__label');
            }
            (info as HTMLElement).style.opacity = '1';
            (info as HTMLElement).style.visibility = 'visible';
          }
        });
      };

      this.observer = new MutationObserver(() => {
        applyCursorClasses();
      });

      this.observer.observe(view.dom, { childList: true, subtree: true });
      applyCursorClasses();
    }

    destroy() {
      this.observer?.disconnect();
      this.observer = null;
    }
  }
);

export const CollaborativeEditor: React.FC<CollaborativeEditorProps> = ({
  initialContent = '',
  provider,
  user,
  onChange,
  onCursorLineChange,
  editable = true,
  canComment = true,
  onEditorReady,
  autoFocus = false,
  documentId,
  documentTitle,
  documentPath,
  onToggleNumberHeaders,
}) => {
  const { resolvedTheme } = useThemeStore();
  const { numberHeaders, lineNumbers: showLineNumbers } = useUIStore();
  const isDark = resolvedTheme === 'dark';
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const adapterRef = useRef<CodeMirrorEditorAdapter | null>(null);
  const lineNumbersCompartmentRef = useRef<Compartment>(new Compartment());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCursorLineChangeRef = useRef(onCursorLineChange);
  onCursorLineChangeRef.current = onCursorLineChange;
  const prevNumberHeadersRef = useRef<boolean>(numberHeaders);
  const [editor, setEditor] = useState<CodeMirrorEditorAdapter | null>(null);

  const rawInitialText = useMemo(() => {
    return normalizeContentToMarkdown(initialContent);
  }, [initialContent]);

  // Synchronize user profile updates with collaboration awareness
  useEffect(() => {
    if (provider) {
      const profile = user || {
        name: 'Collaborator',
        color: '#3b82f6',
      };
      provider.awareness.setLocalStateField('user', profile);
    }
  }, [user, provider]);

  // Subscribe to link validation updates (e.g. when workspace tree finishes loading)
  useEffect(() => {
    return subscribeLinkValidation(() => {
      const view = adapterRef.current?.getView?.();
      if (view) {
        view.dispatch({ effects: forceLivePreviewRebuild.of(true) });
      }
    });
  }, []);

  // Subscribe to review store updates (only rebuild decorations when inline review data/visibility changes)
  useEffect(() => {
    return useReviewStore.subscribe((state, prev) => {
      if (
        state.comments === prev.comments &&
        state.suggestions === prev.suggestions &&
        state.showInTextReviews === prev.showInTextReviews
      ) {
        return;
      }
      const view = adapterRef.current?.getView?.();
      if (view) {
        view.dispatch({ effects: forceReviewRebuild.of(true) });
      }
    });
  }, []);

  // When numberHeaders is toggled, update headings and refresh live preview
  useEffect(() => {
    const view = adapterRef.current?.getView?.();
    if (!view) return;

    const wasEnabled = prevNumberHeadersRef.current;
    prevNumberHeadersRef.current = numberHeaders;

    if (editable && (numberHeaders || wasEnabled !== numberHeaders)) {
      const changes = computeHeaderNumberingChanges(view.state.doc, numberHeaders);
      if (changes.length > 0) {
        view.dispatch({
          changes,
          annotations: autoRenumberAnnotation.of(true),
          effects: forceLivePreviewRebuild.of(true),
        });
        return;
      }
    }

    view.dispatch({ effects: forceLivePreviewRebuild.of(true) });
  }, [numberHeaders, editable]);

  // Reconfigure line numbers dynamically without re-mounting editor
  useEffect(() => {
    const view = adapterRef.current?.getView?.();
    if (!view) return;
    view.dispatch({
      effects: lineNumbersCompartmentRef.current.reconfigure(showLineNumbers ? lineNumbers() : []),
    });
  }, [showLineNumbers]);

  // Global shortcut to open Find in document (Ctrl+F / Cmd+F)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        const view = adapterRef.current?.getView?.();
        if (view) {
          e.preventDefault();
          view.focus();
          openSearchPanel(view);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Mount CodeMirror 6 EditorView
  useEffect(() => {
    if (!editorContainerRef.current) return;

    const customKeymap = keymap.of([
      {
        key: 'Mod-b',
        run: () => {
          adapterRef.current?.wrapSelection('**');
          return true;
        },
      },
      {
        key: 'Mod-i',
        run: () => {
          adapterRef.current?.wrapSelection('*');
          return true;
        },
      },
      {
        key: 'Enter',
        run: (view) => {
          const sel = view.state.selection.main;
          if (sel.empty) {
            const line = view.state.doc.lineAt(sel.head);
            const emptyMatch = EMPTY_LIST_ITEM_REGEX.exec(splitQuotePrefix(line.text).rest);
            if (emptyMatch && sel.head === line.to) {
              return outdentListCommand(view);
            }
            if (continueListCommand(view)) {
              return true;
            }
          }
          if (insertNewlineContinueMarkup(view)) {
            return true;
          }
          return insertNewlineAndIndent(view);
        },
        shift: insertNewline,
      },
      {
        key: 'Backspace',
        run: (view) => {
          const sel = view.state.selection.main;
          if (sel.empty) {
            const line = view.state.doc.lineAt(sel.head);
            const match = EMPTY_LIST_ITEM_REGEX.exec(splitQuotePrefix(line.text).rest);
            if (match && sel.head === line.to) {
              return outdentListCommand(view);
            }
          }
          return deleteMarkupBackward(view);
        },
      },
      {
        key: 'Tab',
        run: (view) => {
          return indentListCommand(view) || indentMore(view);
        },
        shift: (view) => {
          return outdentListCommand(view) || indentLess(view);
        },
      },
      {
        key: 'Mod-Enter',
        run: (view) => {
          const end = view.state.doc.length;
          view.dispatch({
            changes: { from: end, insert: '\n' },
            selection: { anchor: end + 1 },
            scrollIntoView: true,
          });
          return true;
        },
      },
      {
        key: 'ArrowDown',
        run: (view) => {
          const sel = view.state.selection.main;
          if (sel.empty && sel.head === view.state.doc.length) {
            const lastLine = view.state.doc.lineAt(view.state.doc.length);
            if (lastLine.length > 0) {
              view.dispatch({
                changes: { from: view.state.doc.length, insert: '\n' },
                selection: { anchor: view.state.doc.length + 1 },
                scrollIntoView: true,
              });
              return true;
            }
          }
          return false;
        },
      },
      {
        key: 'Mod-f',
        run: openSearchPanel,
        scope: 'editor',
      },
      ...searchKeymap,
      ...(provider ? yUndoManagerKeymap : historyKeymap),
      // Exclude Shift-Mod-k (deleteLine) so Ctrl+Shift+K / Cmd+Shift+K (Title Search) never deletes the active line
      ...defaultKeymap.filter((binding) => binding.key !== 'Shift-Mod-k'),
      indentWithTab,
    ]);

    const extensions: Extension[] = [
      lineNumbersCompartmentRef.current.of(showLineNumbers ? lineNumbers() : []),
      markdown({ addKeymap: false }),
      search({ top: true }),
      highlightSelectionMatches(),
      createMentionAutocompleteExtension(),
      createLivePreviewPlugin(isDark, documentPath, editable),
      createInlineReviewPlugin(provider, isDark, canComment),
      cmeEditorTheme,
      remoteCursorClassPlugin,
      EditorView.lineWrapping,
      Prec.highest(customKeymap),
      EditorView.contentAttributes.of({
        class:
          'tiptap ProseMirror prose prose-sm md:prose-base dark:prose-invert max-w-none focus:outline-none min-h-[450px] p-6 text-cme-text-base leading-relaxed cursor-text',
        tabindex: '0',
        role: 'textbox',
      }),
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) {
          adapterRef.current?.notifySelectionUpdate();
          if (onCursorLineChangeRef.current) {
            const headPos = update.state.selection.main.head;
            const lineNum = update.state.doc.lineAt(headPos).number;
            onCursorLineChangeRef.current(lineNum);
          }
        }
        if (update.docChanged) {
          if (onChangeRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }

          // Automatically renumber ordered lists (and headers when enabled) on local edits
          const isAutoRenumber = update.transactions.some((tr) =>
            Boolean(tr.annotation(autoRenumberAnnotation))
          );
          const isLocalEdit = update.transactions.some((tr) =>
            tr.isUserEvent('input') ||
            tr.isUserEvent('delete') ||
            tr.isUserEvent('move') ||
            !tr.annotation(autoRenumberAnnotation)
          );

          if (!isAutoRenumber && isLocalEdit && editable) {
            const listChanges = computeOrderedListRenumberingChanges(update.state.doc);
            const headerChanges = useUIStore.getState().numberHeaders
              ? computeHeaderNumberingChanges(update.state.doc, true)
              : [];
            const combined = [...listChanges, ...headerChanges].sort((a, b) => a.from - b.from);
            if (combined.length > 0) {
              queueMicrotask(() => {
                if (!adapterRef.current) return;
                const currentView = adapterRef.current.getView();
                const freshList = computeOrderedListRenumberingChanges(currentView.state.doc);
                const freshHeaders = useUIStore.getState().numberHeaders
                  ? computeHeaderNumberingChanges(currentView.state.doc, true)
                  : [];
                const freshCombined = [...freshList, ...freshHeaders].sort(
                  (a, b) => a.from - b.from
                );
                if (freshCombined.length > 0) {
                  currentView.dispatch({
                    changes: freshCombined,
                    annotations: autoRenumberAnnotation.of(true),
                  });
                }
              });
            }
          }
        }
        if (provider && (update.selectionSet || update.docChanged)) {
          const ytext = provider.ydoc.getText('content');
          const sel = update.state.selection.main;
          if (sel) {
            const anchor = Y.createRelativePositionFromTypeIndex(ytext, sel.anchor);
            const head = Y.createRelativePositionFromTypeIndex(ytext, sel.head);
            provider.awareness.setLocalStateField('cursor', {
              anchor,
              head,
            });
          }
        }
      }),
    ];

    if (!editable) {
      extensions.push(EditorView.editable.of(false));
    }

    let initialDoc = '';
    if (!provider) {
      initialDoc = rawInitialText;
    } else {
      const ytext = provider.ydoc.getText('content');
      initialDoc = ytext.toString();
      extensions.push(yCollab(ytext, provider.awareness));
    }

    const state = EditorState.create({
      doc: initialDoc,
      extensions,
    });

    const view = new EditorView({
      state,
      parent: editorContainerRef.current,
    });

    const adapter = new CodeMirrorEditorAdapter(view);
    adapterRef.current = adapter;
    (view.dom as any).__tiptapEditor = adapter;
    (view.contentDOM as any).__tiptapEditor = adapter;

    if (autoFocus) {
      const pos = autoFocus === 'start' ? 0 : view.state.doc.length;
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    }

    if (onCursorLineChangeRef.current) {
      const headPos = view.state.selection.main.head;
      onCursorLineChangeRef.current(view.state.doc.lineAt(headPos).number);
    }

    setEditor(adapter);

    if (onEditorReady) {
      onEditorReady(adapter);
    }

    return () => {
      adapter.destroy();
      setEditor(null);
      adapterRef.current = null;
      if (onEditorReady) {
        onEditorReady(null);
      }
    };
  }, [provider, editable, isDark, canComment]);

  return (
    <div className="collaborative-editor-root rounded-xl border border-cme-border-base bg-cme-bg-surface overflow-hidden shadow-sm flex flex-col flex-1 h-full min-h-0 relative">
      {editable && (
        <EditorToolbar
          editor={editor as any}
          provider={provider}
          onToggleNumberHeaders={onToggleNumberHeaders}
          documentId={documentId}
          documentTitle={documentTitle}
          documentPath={documentPath}
        />
      )}
      <div
        className="editor-content-viewport flex-1 overflow-hidden cursor-text"
        onClick={(e) => {
          if (e.target === e.currentTarget && adapterRef.current) {
            const view = adapterRef.current.getView();
            view.dispatch({
              selection: { anchor: view.state.doc.length },
              effects: EditorView.scrollIntoView(view.state.doc.length, { y: 'nearest' }),
            });
            view.focus();
          }
        }}
      >
        <div ref={editorContainerRef} className="h-full" />
      </div>

      {/* Floating Selection Menu */}
      {(editable || canComment) && (
        <FloatingReviewMenu
          editor={editor as any}
          provider={provider}
          documentId={documentId}
          documentTitle={documentTitle}
          documentPath={documentPath}
        />
      )}

      {/* New Suggestion / Comment Modals */}
      <NewSuggestionModal />
      <NewCommentModal />
    </div>
  );
};
