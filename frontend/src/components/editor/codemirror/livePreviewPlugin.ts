import {
  EditorView,
  Decoration,
  DecorationSet,
} from '@codemirror/view';
import {
  RangeSetBuilder,
  StateField,
  StateEffect,
  EditorState,
  Extension,
} from '@codemirror/state';
import {
  MathBlockWidget,
  MermaidBlockWidget,
  TikzBlockWidget,
  GanttBlockWidget,
  WikiLinkWidget,
  TaskCheckboxWidget,
  DividerWidget,
  CodeBlockWidget,
  InlineMathWidget,
  TableBlockWidget,
  HeadingNumberWidget,
  ListMarkerWidget,
  BulletMarkerWidget,
  getBulletChar,
  toAlpha,
  toRoman,
  ImageEmbedWidget,
  PillWidget,
  CalloutHeaderWidget,
  setRawTablePos,
} from './livePreviewWidgets';
export { setRawTablePos };
import { parseCalloutHeader } from '../../../utils/calloutUtils';
import { parsePillSyntax } from '../../../utils/pillUtils';
import { parseImageTarget } from '../../../utils/imageDimensions';
import { parseTikzFenceInfo } from '../utils/tikzRenderer';
import { slugify } from '../../navigation/DocumentOutline';
import {
  validateLinkTarget,
  stripHeadingNumberPrefix,
} from '../../../utils/linkValidator';
import { useUIStore } from '../../../stores/uiStore';

export const forceLivePreviewRebuild = StateEffect.define<boolean>();

export const rawTableField = StateField.define<number | null>({
  create() {
    return null;
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setRawTablePos)) {
        return effect.value;
      }
    }
    if (value !== null) {
      if (tr.docChanged) {
        value = tr.changes.mapPos(value);
      }
      if (tr.selection) {
        const head = tr.state.selection.main.head;
        const line = tr.state.doc.lineAt(head);
        const text = line.text.trim();
        // If cursor moves to a line that is not part of a table (|), exit raw table mode
        if (!text.includes('|')) {
          return null;
        }
      }
    }
    return value;
  },
});

interface DecoItem {
  from: number;
  to: number;
  deco: Decoration;
}

export function createLivePreviewPlugin(
  isDark: boolean = false,
  documentPath?: string,
  editable: boolean = true
): Extension {
  return [
    rawTableField,
    StateField.define<DecorationSet>({
      create(state) {
        return buildLivePreviewDecorations(state, isDark, documentPath, editable);
      },
      update(decorations, tr) {
        const forced = tr.effects.some(
          (e) => e.is(forceLivePreviewRebuild) || e.is(setRawTablePos)
        );
        if (tr.docChanged || tr.selection || forced) {
          return buildLivePreviewDecorations(tr.state, isDark, documentPath, editable);
        }
        return decorations.map(tr.changes);
      },
      provide: (f) => EditorView.decorations.from(f),
    }),
  ];
}

export function buildLivePreviewDecorations(
  state: EditorState,
  isDark: boolean = false,
  documentPath?: string,
  editable?: boolean
): DecorationSet {
  const isEditable = editable !== undefined ? editable : state.facet(EditorView.editable);
  const builder = new RangeSetBuilder<Decoration>();
  const doc = state.doc;
  const sel = state.selection.main;
  const cursorFrom = sel.from;
  const cursorTo = sel.to;

  const docText = doc.toString();
  const numberHeaders = useUIStore.getState().numberHeaders;
  const items: DecoItem[] = [];
  const headingSlugCounts: Record<string, number> = {};
  const headingCounters = [0, 0, 0, 0, 0, 0];

  // Track replaced ranges to prevent overlapping replacement decorations
  const replacedRanges: { from: number; to: number }[] = [];
  // Track multiline fenced code blocks (``` or ~~~) separately from inline code spans
  const fencedBlockRanges: { from: number; to: number }[] = [];
  // Track fenced code blocks & inline code spans so math/links/formatting inside code are never parsed
  const codeOrFenceRanges: { from: number; to: number }[] = [];
  // Track active linked image ranges currently focused/being edited by cursor so inner tokens are not partially replaced
  const activeLinkedImageRanges: { from: number; to: number }[] = [];

  const isOverlappingReplaced = (from: number, to: number) => {
    return replacedRanges.some((r) => Math.max(from, r.from) < Math.min(to, r.to));
  };

  const isInsideFencedBlock = (from: number, to: number) => {
    return fencedBlockRanges.some((r) => Math.max(from, r.from) < Math.min(to, r.to));
  };

  const isInsideCodeOrFence = (from: number, to: number) => {
    return codeOrFenceRanges.some((r) => Math.max(from, r.from) < Math.min(to, r.to));
  };

  const isInsideActiveLinkedImage = (from: number, to: number) => {
    return activeLinkedImageRanges.some((r) => Math.max(from, r.from) < Math.min(to, r.to));
  };

  const addReplace = (from: number, to: number, deco: Decoration) => {
    if (from >= to) return;
    if (!isOverlappingReplaced(from, to)) {
      replacedRanges.push({ from, to });
      items.push({ from, to, deco });
    }
  };

  // 1 & 2. Multiline Blocks: Fenced Code Blocks & Mermaid Diagrams (``` or ~~~)
  let curLineNum = 1;
  const totalDocLines = doc.lines;
  while (curLineNum <= totalDocLines) {
    const l = doc.line(curLineNum);
    const lineText = l.text;
    const fenceMatch = lineText.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[1];
      const fenceChar = fenceMarker[0];
      const fenceLen = fenceMarker.length;
      const rawInfo = fenceMatch[2].trim();

      // For backticks, CommonMark requires info string cannot contain backticks
      if (!(fenceChar === '`' && rawInfo.includes('`'))) {
        const blockStartFrom = l.from;
        let blockEndTo = -1;
        let endLineNum = -1;
        const codeLines: string[] = [];

        for (let j = curLineNum + 1; j <= totalDocLines; j++) {
          const nextLine = doc.line(j);
          const closeMatch = nextLine.text.match(/^[ \t]{0,3}(`{3,}|~{3,})\s*$/);
          if (
            closeMatch &&
            closeMatch[1][0] === fenceChar &&
            closeMatch[1].length >= fenceLen
          ) {
            blockEndTo = nextLine.to;
            endLineNum = j;
            break;
          } else {
            codeLines.push(nextLine.text);
          }
        }

        if (endLineNum !== -1) {
          const code = codeLines.join('\n');
          fencedBlockRanges.push({ from: blockStartFrom, to: blockEndTo });
          codeOrFenceRanges.push({ from: blockStartFrom, to: blockEndTo });

          const cursorInside = cursorTo >= blockStartFrom && cursorFrom <= blockEndTo;
          if (cursorInside) {
            for (let ln = curLineNum; ln <= endLineNum; ln++) {
              const lObj = doc.line(ln);
              items.push({
                from: lObj.from,
                to: lObj.from,
                deco: Decoration.line({ class: 'cme-mono-line' }),
              });
            }
          } else if (rawInfo.toLowerCase() === 'mermaid' || rawInfo.toLowerCase().startsWith('mermaid ')) {
            if (code.trim().length > 0) {
              addReplace(
                blockStartFrom,
                blockEndTo,
                Decoration.replace({
                  widget: new MermaidBlockWidget(code.trim(), blockStartFrom, blockEndTo, isDark),
                  block: true,
                })
              );
            }
          } else if (parseTikzFenceInfo(rawInfo).isTikz) {
            if (code.trim().length > 0) {
              const tikzInfo = parseTikzFenceInfo(rawInfo);
              addReplace(
                blockStartFrom,
                blockEndTo,
                Decoration.replace({
                  widget: new TikzBlockWidget(code.trim(), rawInfo.trim(), tikzInfo.theme, blockStartFrom, blockEndTo, isDark),
                  block: true,
                })
              );
            }
          } else if (
            rawInfo.toLowerCase() === 'gantt' ||
            rawInfo.toLowerCase() === 'hierarchical-gantt' ||
            rawInfo.toLowerCase().startsWith('gantt ')
          ) {
            if (code.trim().length > 0) {
              addReplace(
                blockStartFrom,
                blockEndTo,
                Decoration.replace({
                  widget: new GanttBlockWidget(code.trim(), blockStartFrom, blockEndTo, isDark),
                  block: true,
                })
              );
            }
          } else {
            // Regular fenced code block (supports empty code blocks!)
            addReplace(
              blockStartFrom,
              blockEndTo,
              Decoration.replace({
                widget: new CodeBlockWidget(rawInfo, code, blockStartFrom, blockEndTo, documentPath),
                block: true,
              })
            );
          }

          curLineNum = endLineNum + 1;
          continue;
        }
      }
    }
    curLineNum++;
  }

  // Pre-scan inline backtick code spans (`...`) on non-fenced lines so display math & links inside backticks are ignored
  const lineCount = doc.lines;
  for (let i = 1; i <= lineCount; i++) {
    const line = doc.line(i);
    if (isInsideCodeOrFence(line.from, line.to)) continue;
    const inlineBacktickRegex = /(?<!`)(`+)(.*?)\1(?!`)/g;
    let cMatch: RegExpExecArray | null;
    while ((cMatch = inlineBacktickRegex.exec(line.text)) !== null) {
      const cFrom = line.from + cMatch.index;
      const cTo = cFrom + cMatch[0].length;
      codeOrFenceRanges.push({ from: cFrom, to: cTo });
    }
  }

  // Helper to check if a range [from, to] is inside a blockquote line (> ...) or surrounded by quotes ("..." or '...')
  const isRangeInQuote = (from: number, to: number): boolean => {
    const startLine = doc.lineAt(from);
    const endLine = doc.lineAt(to);
    for (let l = startLine.number; l <= endLine.number; l++) {
      if (/^\s*>/.test(doc.line(l).text)) {
        return true;
      }
    }
    // Check if wrapped in "..." or '...' on the same line
    if (startLine.number === endLine.number) {
      const lineText = startLine.text;
      const relFrom = from - startLine.from;
      const relTo = to - startLine.from;
      const beforeChar = relFrom > 0 ? lineText[relFrom - 1] : '';
      const afterChar = relTo < lineText.length ? lineText[relTo] : '';
      if ((beforeChar === '"' && afterChar === '"') || (beforeChar === "'" && afterChar === "'")) {
        return true;
      }
      // Also check if inside an enclosing quoted segment on the line
      const prefix = lineText.slice(0, relFrom);
      const suffix = lineText.slice(relTo);
      const doubleQuotesBefore = (prefix.match(/"/g) || []).length;
      const doubleQuotesAfter = (suffix.match(/"/g) || []).length;
      if (doubleQuotesBefore % 2 === 1 && doubleQuotesAfter >= 1) {
        return true;
      }
    }
    return false;
  };

  // 3. Multiline Blocks: Display Math ($$...$$)
  // Full-line display math blocks are processed before tables; inline $$...$$ spans are
  // deferred until after tables so display math inside table cells does not prevent
  // TableBlockWidget from rendering the table.
  let match: RegExpExecArray | null;
  const mathRegex = /\$\$([\s\S]*?)\$\$/g;
  const deferredInlineDisplayMath: {
    from: number;
    to: number;
    latex: string;
    inQuote: boolean;
    sameLine: boolean;
  }[] = [];
  while ((match = mathRegex.exec(docText)) !== null) {
    const from = match.index;
    const to = from + match[0].length;
    const latex = match[1].trim();

    if (isInsideCodeOrFence(from, to)) {
      continue;
    }

    const startLine = doc.lineAt(from);
    const endLine = doc.lineAt(to);
    const isFullLines = from === startLine.from && to === endLine.to;
    const inQuote = isRangeInQuote(from, to);

    if (!isFullLines) {
      deferredInlineDisplayMath.push({
        from,
        to,
        latex,
        inQuote,
        sameLine: startLine.number === endLine.number,
      });
      continue;
    }

    // Math blocks inside quotes should not be formatted as KaTeX: show as monospace
    if (inQuote) {
      if (startLine.number === endLine.number) {
        items.push({
          from,
          to,
          deco: Decoration.mark({ class: 'cme-live-code font-mono' }),
        });
      }
      continue;
    }

    const cursorInside = cursorTo >= from && cursorFrom <= to;
    if (!cursorInside && latex.length > 0) {
      addReplace(
        from,
        to,
        Decoration.replace({
          widget: new MathBlockWidget(latex, from, to),
          block: true,
        })
      );
    }
  }

  // 3.5 Multiline Blocks: GFM Markdown Tables
  let tableScanIdx = 1;
  while (tableScanIdx <= lineCount) {
    const scanLine = doc.line(tableScanIdx);
    const scanText = scanLine.text.trim();
    if (
      scanText.includes('|') &&
      tableScanIdx < lineCount &&
      !isOverlappingReplaced(scanLine.from, scanLine.to) &&
      !isInsideFencedBlock(scanLine.from, scanLine.to)
    ) {
      const nextLine = doc.line(tableScanIdx + 1);
      const nextText = nextLine.text.trim();
      const isDelimiter = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?$/.test(nextText);
      if (isDelimiter) {
        const tableStartLine = scanLine;
        let tableEndLine = nextLine;
        let curIdx = tableScanIdx + 2;
        while (curIdx <= lineCount) {
          const curLine = doc.line(curIdx);
          const curText = curLine.text.trim();
          if (!curText.includes('|') || curText.length === 0) {
            break;
          }
          tableEndLine = curLine;
          curIdx++;
        }

        const tFrom = tableStartLine.from;
        const tTo = tableEndLine.to;
        const tableRaw = docText.slice(tFrom, tTo);
        const rawTablePos = state.field(rawTableField, false);
        const isExplicitRaw =
          rawTablePos !== null &&
          rawTablePos !== undefined &&
          rawTablePos >= tFrom &&
          rawTablePos <= tTo;

        if (!isExplicitRaw) {
          addReplace(
            tFrom,
            tTo,
            Decoration.replace({
              widget: new TableBlockWidget(tableRaw, tFrom, tTo, documentPath, isEditable),
              block: true,
            })
          );
        } else {
          for (let ln = tableScanIdx; ln < curIdx; ln++) {
            const lObj = doc.line(ln);
            items.push({
              from: lObj.from,
              to: lObj.from,
              deco: Decoration.line({ class: 'cme-mono-line' }),
            });
          }
        }

        tableScanIdx = curIdx;
        continue;
      }
    }
    tableScanIdx++;
  }

  // 3.6 Deferred inline $$...$$ spans outside replaced tables/blocks
  for (const dm of deferredInlineDisplayMath) {
    if (isOverlappingReplaced(dm.from, dm.to)) {
      continue;
    }
    if (dm.inQuote) {
      if (dm.sameLine) {
        items.push({
          from: dm.from,
          to: dm.to,
          deco: Decoration.mark({ class: 'cme-live-code font-mono' }),
        });
      }
      continue;
    }
    const cursorInside = cursorTo >= dm.from && cursorFrom <= dm.to;
    if (!cursorInside && dm.latex.length > 0) {
      addReplace(
        dm.from,
        dm.to,
        Decoration.replace({
          widget: new InlineMathWidget(dm.latex, dm.from, dm.to),
        })
      );
    }
  }

  const activeListIndents: number[] = [0];
  const olCounters = new Map<number, number>();
  let wasInBlockquote = false;

  const getListLevel = (indentStr: string): number => {
    const spaces = indentStr.replace(/\t/g, '  ').length;
    if (spaces === 0) {
      activeListIndents.length = 1;
      activeListIndents[0] = 0;
      for (const k of Array.from(olCounters.keys())) {
        if (k > 0) olCounters.delete(k);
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
    }
    const level = activeListIndents.length - 1;
    for (const k of Array.from(olCounters.keys())) {
      if (k > level) olCounters.delete(k);
    }
    return level;
  };

  // 4. Line-by-line inspection for headings, task lists, dividers, inline formatting
  for (let i = 1; i <= lineCount; i++) {
    const line = doc.line(i);
    const lineFrom = line.from;
    const lineTo = line.to;
    const lineText = line.text;

    // If line is part of an already replaced block or fenced code block, skip line-level decorations
    if (isOverlappingReplaced(lineFrom, lineTo) || isInsideCodeOrFence(lineFrom, lineTo)) {
      // Wait: only skip if the whole line is inside a fenced block (not just an inline code span on the line)
      const inFence = fencedBlockRanges.some(
        (r) => r.from <= lineFrom && r.to >= lineTo
      );
      if (isOverlappingReplaced(lineFrom, lineTo) || inFence) {
        olCounters.clear();
        activeListIndents.length = 1;
        activeListIndents[0] = 0;
        continue;
      }
    }

    const cursorOnLine = cursorTo >= lineFrom && cursorFrom <= lineTo;

    // 4a. Horizontal Rule: ---, ***, ___, - - -, * * *, etc.
    if (/^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(lineText.trim())) {
      olCounters.clear();
      activeListIndents.length = 1;
      activeListIndents[0] = 0;
      if (!cursorOnLine) {
        addReplace(
          lineFrom,
          lineTo,
          Decoration.replace({
            widget: new DividerWidget(lineFrom),
            block: true,
          })
        );
        continue;
      }
    }

    // 4b. Headings: # through ######
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(lineText);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const prefixLen = level + 1; // e.g. "## " = 3 chars
      const rawHeadingText = headingMatch[2].trim();
      const strippedHeadingText = stripHeadingNumberPrefix(rawHeadingText) || rawHeadingText;
      const baseSlug = slugify(strippedHeadingText.replace(/[*_`]/g, ''));
      const count = headingSlugCounts[baseSlug] || 0;
      headingSlugCounts[baseSlug] = count + 1;
      const headingId = count === 0 ? baseSlug : `${baseSlug}-${count}`;

      // Update hierarchical heading counters
      headingCounters[level - 1] += 1;
      for (let k = level; k < 6; k++) {
        headingCounters[k] = 0;
      }
      let startIdx = 0;
      while (startIdx < level - 1 && headingCounters[startIdx] === 0) {
        startIdx++;
      }
      const numParts: number[] = [];
      for (let k = startIdx; k < level; k++) {
        numParts.push(headingCounters[k] || 1);
      }
      const numberPrefix =
        numParts.length === 1 ? `${numParts[0]}.` : `${numParts.join('.')}.`;
      const alreadyNumbered = /^\d+(?:\.\d+)*\.?\s+/.test(rawHeadingText);

      items.push({
        from: lineFrom,
        to: lineFrom,
        deco: Decoration.line({
          attributes: { id: headingId, 'data-heading-level': String(level) },
        }),
      });

      const headingClass =
        level === 1
          ? 'cme-live-h1'
          : level === 2
            ? 'cme-live-h2'
            : level === 3
              ? 'cme-live-h3'
              : 'cme-live-h4';

      if (!cursorOnLine) {
        addReplace(lineFrom, lineFrom + prefixLen, Decoration.replace({}));
        if (numberHeaders && !alreadyNumbered) {
          items.push({
            from: lineFrom + prefixLen,
            to: lineFrom + prefixLen,
            deco: Decoration.widget({
              widget: new HeadingNumberWidget(numberPrefix),
              side: 1,
            }),
          });
        }
        items.push({
          from: lineFrom + prefixLen,
          to: lineTo,
          deco: Decoration.mark({ class: headingClass }),
        });
      } else {
        items.push({
          from: lineFrom,
          to: lineFrom + prefixLen,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
        if (numberHeaders && !alreadyNumbered) {
          items.push({
            from: lineFrom + prefixLen,
            to: lineFrom + prefixLen,
            deco: Decoration.widget({
              widget: new HeadingNumberWidget(numberPrefix),
              side: 1,
            }),
          });
        }
        items.push({
          from: lineFrom + prefixLen,
          to: lineTo,
          deco: Decoration.mark({ class: headingClass }),
        });
      }
    }

    // 4c. Blockquote & GFM Alerts / Obsidian Callouts: > text
    // Match optional leading spaces, '>', and at most one optional space so nested list indentation is preserved.
    const quoteMatch = /^(\s*>[ \t]?)(.*)$/.exec(lineText);
    const isBlockquoteLine = Boolean(quoteMatch);
    let isCalloutHeaderLine = false;
    if (isBlockquoteLine !== wasInBlockquote) {
      olCounters.clear();
      activeListIndents.length = 1;
      activeListIndents[0] = 0;
      wasInBlockquote = isBlockquoteLine;
    }
    if (quoteMatch) {
      const markerLen = quoteMatch[1].length;
      const innerText = quoteMatch[2];
      const calloutMeta = parseCalloutHeader(innerText);

      if (calloutMeta) {
        isCalloutHeaderLine = true;
        olCounters.clear();
        activeListIndents.length = 1;
        activeListIndents[0] = 0;
        if (!cursorOnLine) {
          // In Live Preview, render the alert banner when cursor is not on this header line
          addReplace(lineFrom, lineTo, Decoration.replace({
            widget: new CalloutHeaderWidget(calloutMeta.type, calloutMeta.title, lineFrom, lineTo),
          }));
        } else {
          // Cursor is editing the callout header line: dim marker and highlight callout badge
          items.push({
            from: lineFrom,
            to: lineFrom + markerLen,
            deco: Decoration.mark({ class: 'cme-syntax-marker' }),
          });
          items.push({
            from: lineFrom + markerLen,
            to: lineTo,
            deco: Decoration.mark({ class: `cme-live-callout-editing cme-callout-title-${calloutMeta.type}` }),
          });
        }
      } else {
        if (!cursorOnLine) {
          addReplace(lineFrom, lineFrom + markerLen, Decoration.replace({}));
          if (lineFrom + markerLen < lineTo) {
            items.push({
              from: lineFrom + markerLen,
              to: lineTo,
              deco: Decoration.mark({ class: 'cme-live-blockquote' }),
            });
          }
        } else {
          items.push({
            from: lineFrom,
            to: lineFrom + markerLen,
            deco: Decoration.mark({ class: 'cme-syntax-marker' }),
          });
        }
      }
    }

    // 4d. Inline code: `code` or ``code`` (processed BEFORE links, bold/italic, and inline math)
    const codeRegex = /(?<!`)(`+)(.*?)\1(?!`)/g;
    let cMatch: RegExpExecArray | null;
    while ((cMatch = codeRegex.exec(lineText)) !== null) {
      const cFrom = lineFrom + cMatch.index;
      const cTo = cFrom + cMatch[0].length;
      const tickLen = cMatch[1].length;

      if (isOverlappingReplaced(cFrom, cTo)) continue;

      const cursorInCode = cursorTo >= cFrom && cursorFrom <= cTo;
      if (!cursorInCode) {
        addReplace(cFrom, cFrom + tickLen, Decoration.replace({}));
        items.push({
          from: cFrom + tickLen,
          to: cTo - tickLen,
          deco: Decoration.mark({ class: 'cme-live-code' }),
        });
        addReplace(cTo - tickLen, cTo, Decoration.replace({}));
      }
      // Reserve the entire inline code span so inner syntax is never formatted as math/links/bold/pills
      replacedRanges.push({ from: cFrom, to: cTo });
    }

    // 4d0. Ordered & unordered list tracking & hierarchical markers (including inside blockquotes/callouts)
    const listContentOffset = quoteMatch && !isCalloutHeaderLine ? quoteMatch[1].length : 0;
    const listLineText = quoteMatch && !isCalloutHeaderLine ? quoteMatch[2] : lineText;
    const olMatch = !isCalloutHeaderLine ? /^(\s*)(\d+)([.)])(?:\s+(.*))?$/.exec(listLineText) : null;
    const isTaskList = !isCalloutHeaderLine && /^(\s*[-*+]\s+)\[([ xX])\](?:\s+.*|\s*)$/.test(listLineText);
    const ulMatch = !isCalloutHeaderLine && !olMatch && !isTaskList ? /^(\s*)([-*+])(?:\s+(.*)|\s*$)/.exec(listLineText) : null;

    if (olMatch) {
      const indentStr = olMatch[1];
      const numStr = olMatch[2];
      const delimiter = olMatch[3];
      const level = getListLevel(indentStr);
      const parsedNum = parseInt(numStr, 10);
      const prevCount = olCounters.get(level) || 0;
      let effectiveNum: number;
      if (prevCount === 0) {
        effectiveNum = isNaN(parsedNum) ? 1 : parsedNum;
      } else {
        effectiveNum = prevCount + 1;
      }
      olCounters.set(level, effectiveNum);

      if (level > 0) {
        const styleType = level % 3 === 1 ? 'alpha' : level % 3 === 2 ? 'roman' : 'decimal';
        const displayMarker =
          styleType === 'alpha'
            ? `${toAlpha(effectiveNum)}${delimiter}`
            : styleType === 'roman'
            ? `${toRoman(effectiveNum)}${delimiter}`
            : `${effectiveNum}${delimiter}`;

        if (!cursorOnLine) {
          const markerFrom = lineFrom + listContentOffset + indentStr.length;
          const markerTo = markerFrom + numStr.length + delimiter.length;
          addReplace(
            markerFrom,
            markerTo,
            Decoration.replace({
              widget: new ListMarkerWidget(displayMarker),
            })
          );
        }
      }
    } else if (ulMatch) {
      const indentStr = ulMatch[1];
      const markerChar = ulMatch[2];
      const level = getListLevel(indentStr);

      if (olCounters.size > 0) {
        const spaces = indentStr.replace(/\t/g, '  ').length;
        for (let k = activeListIndents.length - 1; k >= 0; k--) {
          if (activeListIndents[k] >= spaces) {
            olCounters.delete(k);
          }
        }
      }

      if (!cursorOnLine) {
        const markerFrom = lineFrom + listContentOffset + indentStr.length;
        const markerTo = markerFrom + markerChar.length;
        addReplace(
          markerFrom,
          markerTo,
          Decoration.replace({
            widget: new BulletMarkerWidget(getBulletChar(level), level),
          })
        );
      }
    } else if (!isCalloutHeaderLine) {
      const ulOrContMatch = /^(\s+)(?:[-*+]\s+|\S)/.exec(listLineText);
      if (ulOrContMatch && olCounters.size > 0) {
        const spaces = ulOrContMatch[1].replace(/\t/g, '  ').length;
        for (let k = activeListIndents.length - 1; k >= 0; k--) {
          if (activeListIndents[k] >= spaces) {
            olCounters.delete(k);
          }
        }
      } else {
        olCounters.clear();
        activeListIndents.length = 1;
        activeListIndents[0] = 0;
      }
    }

    // 4e. Task list checkbox: - [ ] or - [x] (including inside blockquotes/callouts)
    const taskMatch = !isCalloutHeaderLine ? /^(\s*[-*+]\s+)\[([ xX])\]\s+/.exec(listLineText) : null;
    if (taskMatch) {
      const prefixLen = taskMatch[1].length;
      const boxStart = lineFrom + listContentOffset + prefixLen;
      const boxEnd = boxStart + 3; // "[ ]" or "[x]"
      const isChecked = taskMatch[2].toLowerCase() === 'x';

      const cursorOnBox = cursorTo >= boxStart && cursorFrom <= boxEnd;
      if (!cursorOnBox) {
        addReplace(
          boxStart,
          boxEnd,
          Decoration.replace({
            widget: new TaskCheckboxWidget(isChecked, boxStart),
          })
        );
      }
    }

    // 4f0. Linked Images: [![alt](src)](href)
    const linkedImgRegex = /(?<!!)\[!\[([^\]]*)\]\(([^)\n]+)\)\]\(([^)\n]+)\)/g;
    let lkMatch: RegExpExecArray | null;
    while ((lkMatch = linkedImgRegex.exec(lineText)) !== null) {
      const lkFrom = lineFrom + lkMatch.index;
      const lkTo = lkFrom + lkMatch[0].length;
      if (isOverlappingReplaced(lkFrom, lkTo)) continue;

      const alt = lkMatch[1].trim();
      const rawSrc = lkMatch[2].trim();
      const rawHref = lkMatch[3].trim();
      const cursorInLk = cursorTo >= lkFrom && cursorFrom <= lkTo;
      if (cursorInLk) {
        activeLinkedImageRanges.push({ from: lkFrom, to: lkTo });
      } else if (rawSrc) {
        addReplace(
          lkFrom,
          lkTo,
          Decoration.replace({
            widget: new ImageEmbedWidget(alt, rawSrc, lkFrom, lkTo, documentPath, rawHref),
          })
        );
      }
    }

    // 4f1. Linked Obsidian Embeds: [![[target]]](href)
    const linkedEmbRegex = /(?<!!)\[!\[\[([^\]]+)\]\]\]\(([^)\n]+)\)/g;
    let leMatch: RegExpExecArray | null;
    while ((leMatch = linkedEmbRegex.exec(lineText)) !== null) {
      const leFrom = lineFrom + leMatch.index;
      const leTo = leFrom + leMatch[0].length;
      if (isOverlappingReplaced(leFrom, leTo)) continue;

      const inner = leMatch[1].trim();
      const rawHref = leMatch[2].trim();
      const cursorInLe = cursorTo >= leFrom && cursorFrom <= leTo;
      if (cursorInLe) {
        activeLinkedImageRanges.push({ from: leFrom, to: leTo });
      } else if (inner) {
        const pipeIdx = inner.indexOf('|');
        const rawTarget = pipeIdx >= 0 ? inner.slice(0, pipeIdx).trim() : inner;
        const altOrSize = pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : '';
        addReplace(
          leFrom,
          leTo,
          Decoration.replace({
            widget: new ImageEmbedWidget(altOrSize, rawTarget, leFrom, leTo, documentPath, rawHref),
          })
        );
      }
    }

    // 4f. Embedded Images: ![alt](src)
    const imgRegex = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
    let imgMatch: RegExpExecArray | null;
    while ((imgMatch = imgRegex.exec(lineText)) !== null) {
      const imgFrom = lineFrom + imgMatch.index;
      const imgTo = imgFrom + imgMatch[0].length;
      if (isOverlappingReplaced(imgFrom, imgTo) || isInsideActiveLinkedImage(imgFrom, imgTo)) continue;

      const alt = imgMatch[1].trim();
      const rawSrc = imgMatch[2].trim();
      const cursorInImg = cursorTo >= imgFrom && cursorFrom <= imgTo;
      if (!cursorInImg && rawSrc) {
        addReplace(
          imgFrom,
          imgTo,
          Decoration.replace({
            widget: new ImageEmbedWidget(alt, rawSrc, imgFrom, imgTo, documentPath),
          })
        );
      }
    }

    // 4g. Obsidian File & Image Embeds: ![[target]] or ![[target|alt]] or ![[target|alt|size]]
    const embedRegex = /!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
    let embMatch: RegExpExecArray | null;
    while ((embMatch = embedRegex.exec(lineText)) !== null) {
      const embFrom = lineFrom + embMatch.index;
      const embTo = embFrom + embMatch[0].length;
      if (isOverlappingReplaced(embFrom, embTo) || isInsideActiveLinkedImage(embFrom, embTo)) continue;

      const rawTarget = embMatch[1].trim();
      const altOrSize = embMatch[2] ? embMatch[2].trim() : '';
      const cursorInEmb = cursorTo >= embFrom && cursorFrom <= embTo;
      if (!cursorInEmb && rawTarget) {
        addReplace(
          embFrom,
          embTo,
          Decoration.replace({
            widget: new ImageEmbedWidget(altOrSize, rawTarget, embFrom, embTo, documentPath),
          })
        );
      }
    }

    // 4h. Wiki Links: [[target|label]] or [[target]] (excluding embeds ![[...]])
    const wikiRegex = /(?<!\!)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
    let wMatch: RegExpExecArray | null;
    while ((wMatch = wikiRegex.exec(lineText)) !== null) {
      const wFrom = lineFrom + wMatch.index;
      const wTo = wFrom + wMatch[0].length;
      if (isOverlappingReplaced(wFrom, wTo)) continue;

      const target = wMatch[1];
      const label = wMatch[2] || target;

      const cursorInWiki = cursorTo >= wFrom && cursorFrom <= wTo;
      if (!cursorInWiki) {
        const validation = validateLinkTarget(target, docText, documentPath);
        addReplace(
          wFrom,
          wTo,
          Decoration.replace({
            widget: new WikiLinkWidget(
              target,
              label,
              wFrom,
              wTo,
              validation.valid,
              false,
              validation.reason || '',
              documentPath
            ),
          })
        );
      }
    }

    // 4h2. Custom Pills & Badges: [pill:color|label], [pill:label], [status:...], [priority:...]
    const pillRegex = /(?<!!)\[(pill|status|priority):(?:([a-zA-Z0-9#_-]+)\|)?([^\]\n]+)\]/g;
    let pMatch: RegExpExecArray | null;
    while ((pMatch = pillRegex.exec(lineText)) !== null) {
      const pFrom = lineFrom + pMatch.index;
      const pTo = pFrom + pMatch[0].length;
      if (isOverlappingReplaced(pFrom, pTo) || isInsideCodeOrFence(pFrom, pTo)) continue;

      const parsed = parsePillSyntax(pMatch[0]);
      if (!parsed) continue;

      const cursorInPill = cursorTo >= pFrom && cursorFrom <= pTo;
      if (!cursorInPill) {
        addReplace(
          pFrom,
          pTo,
          Decoration.replace({
            widget: new PillWidget(parsed.color, parsed.label, pFrom, pTo, pMatch[0]),
          })
        );
      }
    }

    // 4i. Standard Markdown Links: [label](target) (excluding images ![alt](src))
    const mdLinkRegex = /(?<!!)\[([^\][\n]+)\]\(([^)\n]+)\)/g;
    let mdMatch: RegExpExecArray | null;
    while ((mdMatch = mdLinkRegex.exec(lineText)) !== null) {
      const mFrom = lineFrom + mdMatch.index;
      const mTo = mFrom + mdMatch[0].length;
      if (isOverlappingReplaced(mFrom, mTo) || isInsideActiveLinkedImage(mFrom, mTo)) continue;

      const label = mdMatch[1].trim();
      const rawTarget = parseImageTarget(mdMatch[2]).cleanSrc;

      const cursorInLink = cursorTo >= mFrom && cursorFrom <= mTo;
      if (!cursorInLink && rawTarget) {
        const validation = validateLinkTarget(rawTarget, docText, documentPath);
        addReplace(
          mFrom,
          mTo,
          Decoration.replace({
            widget: new WikiLinkWidget(
              rawTarget,
              label,
              mFrom,
              mTo,
              validation.valid,
              true,
              validation.reason || '',
              documentPath
            ),
          })
        );
      }
    }

    // 4h4. Bold Italic ***text*** and ___text___
    const boldItalicRegex = /(?:\*\*\*([^\*\n]+)\*\*\*|(?<![a-zA-Z0-9_])___([^\s_\n](?:[^_\n]*?[^\s_\n])?)___(?![a-zA-Z0-9_]))/g;
    let biMatch: RegExpExecArray | null;
    while ((biMatch = boldItalicRegex.exec(lineText)) !== null) {
      const biFrom = lineFrom + biMatch.index;
      const biTo = biFrom + biMatch[0].length;

      if (
        isOverlappingReplaced(biFrom, biFrom + 3) ||
        isOverlappingReplaced(biTo - 3, biTo) ||
        isInsideCodeOrFence(biFrom, biFrom + 3) ||
        isInsideCodeOrFence(biTo - 3, biTo)
      ) {
        continue;
      }

      const cursorInBI = cursorTo >= biFrom && cursorFrom <= biTo;
      if (!cursorInBI) {
        addReplace(biFrom, biFrom + 3, Decoration.replace({}));
        items.push({
          from: biFrom + 3,
          to: biTo - 3,
          deco: Decoration.mark({ class: 'cme-live-bold cme-live-italic font-bold italic' }),
        });
        addReplace(biTo - 3, biTo, Decoration.replace({}));
      } else {
        items.push({
          from: biFrom,
          to: biFrom + 3,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
        items.push({
          from: biTo - 3,
          to: biTo,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
      }
    }

    // 4i. Inline formatting: Bold **text** and __text__
    const boldRegex = /(?<!\*)\*\*(?!\s)((?:[^\*\n]|\*[^\*\n]+?\*)+?)(?<!\s)\*\*(?!\*\*)/g;
    let bMatch: RegExpExecArray | null;
    while ((bMatch = boldRegex.exec(lineText)) !== null) {
      const bFrom = lineFrom + bMatch.index;
      const bTo = bFrom + bMatch[0].length;

      if (
        isOverlappingReplaced(bFrom, bFrom + 2) ||
        isOverlappingReplaced(bTo - 2, bTo) ||
        isInsideCodeOrFence(bFrom, bFrom + 2) ||
        isInsideCodeOrFence(bTo - 2, bTo)
      ) {
        continue;
      }

      const cursorInBold = cursorTo >= bFrom && cursorFrom <= bTo;
      if (!cursorInBold) {
        addReplace(bFrom, bFrom + 2, Decoration.replace({}));
        items.push({
          from: bFrom + 2,
          to: bTo - 2,
          deco: Decoration.mark({ class: 'cme-live-bold font-bold' }),
        });
        addReplace(bTo - 2, bTo, Decoration.replace({}));
      } else {
        items.push({
          from: bFrom,
          to: bFrom + 2,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
        items.push({
          from: bTo - 2,
          to: bTo,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
      }
    }

    const boldUnderscoreRegex = /(?<![a-zA-Z0-9_])__(?!\s)((?:[^_\n]|_[^_\n]+?_)+?)__(?![a-zA-Z0-9_])/g;
    while ((bMatch = boldUnderscoreRegex.exec(lineText)) !== null) {
      const bFrom = lineFrom + bMatch.index;
      const bTo = bFrom + bMatch[0].length;

      if (
        isOverlappingReplaced(bFrom, bFrom + 2) ||
        isOverlappingReplaced(bTo - 2, bTo) ||
        isInsideCodeOrFence(bFrom, bFrom + 2) ||
        isInsideCodeOrFence(bTo - 2, bTo)
      ) {
        continue;
      }

      const cursorInBold = cursorTo >= bFrom && cursorFrom <= bTo;
      if (!cursorInBold) {
        addReplace(bFrom, bFrom + 2, Decoration.replace({}));
        items.push({
          from: bFrom + 2,
          to: bTo - 2,
          deco: Decoration.mark({ class: 'cme-live-bold font-bold' }),
        });
        addReplace(bTo - 2, bTo, Decoration.replace({}));
      } else {
        items.push({
          from: bFrom,
          to: bFrom + 2,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
        items.push({
          from: bTo - 2,
          to: bTo,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
      }
    }

    // 4j. Inline formatting: Italic *text* and _text_ (when not bold)
    const italicRegex = /(?<!\*)\*(?!\s)((?:[^\*\n]|\*\*[^\*\n]+?\*\*)+?)(?<!\s)\*(?!\*\*\*)/g;
    let iMatch: RegExpExecArray | null;
    while ((iMatch = italicRegex.exec(lineText)) !== null) {
      const iFrom = lineFrom + iMatch.index;
      const iTo = iFrom + iMatch[0].length;

      if (
        isOverlappingReplaced(iFrom, iFrom + 1) ||
        isOverlappingReplaced(iTo - 1, iTo) ||
        isInsideCodeOrFence(iFrom, iFrom + 1) ||
        isInsideCodeOrFence(iTo - 1, iTo)
      ) {
        continue;
      }

      const cursorInItalic = cursorTo >= iFrom && cursorFrom <= iTo;
      if (!cursorInItalic) {
        addReplace(iFrom, iFrom + 1, Decoration.replace({}));
        items.push({
          from: iFrom + 1,
          to: iTo - 1,
          deco: Decoration.mark({ class: 'cme-live-italic italic' }),
        });
        addReplace(iTo - 1, iTo, Decoration.replace({}));
      } else {
        items.push({
          from: iFrom,
          to: iFrom + 1,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
        items.push({
          from: iTo - 1,
          to: iTo,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
      }
    }

    const italicUnderscoreRegex = /(?<![a-zA-Z0-9_])_(?!\s)((?:[^_\n]|__[^\n]+?__|\*\*[^\n]+?\*\*)+?)(?<!\s)_(?![a-zA-Z0-9_])/g;
    while ((iMatch = italicUnderscoreRegex.exec(lineText)) !== null) {
      const iFrom = lineFrom + iMatch.index;
      const iTo = iFrom + iMatch[0].length;

      if (
        isOverlappingReplaced(iFrom, iFrom + 1) ||
        isOverlappingReplaced(iTo - 1, iTo) ||
        isInsideCodeOrFence(iFrom, iFrom + 1) ||
        isInsideCodeOrFence(iTo - 1, iTo)
      ) {
        continue;
      }

      const cursorInItalic = cursorTo >= iFrom && cursorFrom <= iTo;
      if (!cursorInItalic) {
        addReplace(iFrom, iFrom + 1, Decoration.replace({}));
        items.push({
          from: iFrom + 1,
          to: iTo - 1,
          deco: Decoration.mark({ class: 'cme-live-italic italic' }),
        });
        addReplace(iTo - 1, iTo, Decoration.replace({}));
      } else {
        items.push({
          from: iFrom,
          to: iFrom + 1,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
        items.push({
          from: iTo - 1,
          to: iTo,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
      }
    }

    // 4k. Inline formatting: Strikethrough ~~text~~
    const strikeRegex = /~~([^~\n]+)~~/g;
    let sMatch: RegExpExecArray | null;
    while ((sMatch = strikeRegex.exec(lineText)) !== null) {
      const sFrom = lineFrom + sMatch.index;
      const sTo = sFrom + sMatch[0].length;

      if (
        isOverlappingReplaced(sFrom, sFrom + 2) ||
        isOverlappingReplaced(sTo - 2, sTo) ||
        isInsideCodeOrFence(sFrom, sFrom + 2) ||
        isInsideCodeOrFence(sTo - 2, sTo)
      ) {
        continue;
      }

      const cursorInStrike = cursorTo >= sFrom && cursorFrom <= sTo;
      if (!cursorInStrike) {
        addReplace(sFrom, sFrom + 2, Decoration.replace({}));
        items.push({
          from: sFrom + 2,
          to: sTo - 2,
          deco: Decoration.mark({ class: 'cme-live-strike' }),
        });
        addReplace(sTo - 2, sTo, Decoration.replace({}));
      }
    }

    // 4l. Inline math: $formula$
    const inlineMathRegex = /(?<![\$\\])\$(?!\s|\$)([^\$\n]+?)(?<!\s|\$)\$(?!\$)/g;
    let mMatch: RegExpExecArray | null;
    while ((mMatch = inlineMathRegex.exec(lineText)) !== null) {
      const mathFormula = mMatch[1].trim();
      // Skip pure currency like $10 or $5.50
      if (/^\d+(?:\.\d+)?$/.test(mathFormula)) {
        continue;
      }
      const mFrom = lineFrom + mMatch.index;
      const mTo = mFrom + mMatch[0].length;

      if (isOverlappingReplaced(mFrom, mTo) || isInsideActiveLinkedImage(mFrom, mTo)) continue;

      // Math blocks inside quotes (> blockquote or "..." / '...') should show as monospace, not rendered
      if (isBlockquoteLine || isRangeInQuote(mFrom, mTo)) {
        items.push({
          from: mFrom,
          to: mTo,
          deco: Decoration.mark({ class: 'cme-live-code font-mono' }),
        });
        continue;
      }

      const cursorInMath = cursorTo >= mFrom && cursorFrom <= mTo;
      if (!cursorInMath) {
        addReplace(
          mFrom,
          mTo,
          Decoration.replace({
            widget: new InlineMathWidget(mathFormula, mFrom, mTo),
          })
        );
      } else {
        items.push({
          from: mFrom,
          to: mFrom + 1,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
        items.push({
          from: mFrom + 1,
          to: mTo - 1,
          deco: Decoration.mark({ class: 'cme-live-code font-mono text-pink-600 dark:text-pink-400' }),
        });
        items.push({
          from: mTo - 1,
          to: mTo,
          deco: Decoration.mark({ class: 'cme-syntax-marker' }),
        });
      }
    }
  }

  // Sort items strictly by `from`, then by `startSide`, then by `to`
  items.sort((a, b) => {
    if (a.from !== b.from) return a.from - b.from;
    const sideA = (a.deco as any).startSide ?? 0;
    const sideB = (b.deco as any).startSide ?? 0;
    if (sideA !== sideB) return sideA - sideB;
    return a.to - b.to;
  });

  // Add to RangeSetBuilder
  for (const item of items) {
    try {
      builder.add(item.from, item.to, item.deco);
    } catch {
      // Safe guard against duplicate bounds
    }
  }

  return builder.finish();
}
