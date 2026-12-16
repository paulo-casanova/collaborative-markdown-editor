/**
 * Dual Text-Anchoring Engine
 *
 * Implements:
 * 1. Strategy A: Yjs Relative Positions (Primary Real-Time Tracking via CRDT IDs)
 * 2. Strategy B: W3C Web Annotation TextQuoteSelector (Offline & External Edit Fallback)
 * 3. Anchor Drift Reconciliation on Document Open & Concurrent Synchronization
 */

import * as Y from 'yjs';
import {
  DualAnchor,
  W3CQuoteSelector,
  RelativePositionPoint,
  YjsRelativePosition,
  ReconciledAnchorResult,
  ReconciliationStatus,
  CommentRecord,
  SuggestionRecord,
} from './types';

export const DEFAULT_CONTEXT_LENGTH = 32;

/**
 * Maximum string length for exact Levenshtein distance calculation.
 * Longer strings use a linear-time bigram similarity metric to avoid
 * O(m * n) CPU and memory blowups.
 */
export const MAX_LEVENSHTEIN_LENGTH = 512;

/**
 * Maximum quote length eligible for sliding-window fuzzy search (Tier 5).
 * For longer passages, sliding-window edit distance is slow and ineffective;
 * long passages instead use O(N) exact, markdown-aware, boundary, and head/tail matching.
 */
export const MAX_FUZZY_QUOTE_LENGTH = 160;

/**
 * Normalizes and extracts W3C Web Annotation TextQuoteSelector from text.
 */
export function createQuoteSelector(
  fullText: string,
  start: number,
  end: number,
  contextLength = DEFAULT_CONTEXT_LENGTH
): W3CQuoteSelector {
  const safeStart = Math.max(0, Math.min(start, fullText.length));
  const safeEnd = Math.max(safeStart, Math.min(end, fullText.length));

  const exact = fullText.slice(safeStart, safeEnd);
  const prefix = fullText.slice(Math.max(0, safeStart - contextLength), safeStart);
  const suffix = fullText.slice(safeEnd, Math.min(fullText.length, safeEnd + contextLength));

  return { exact, prefix, suffix };
}

/**
 * Creates a clean, JSON-serializable Yjs relative position.
 */
export function createRelativePosition(
  ytype: Y.AbstractType<any>,
  index: number,
  assoc = 0
): YjsRelativePosition {
  const rel = Y.createRelativePositionFromTypeIndex(ytype, index, assoc);
  return {
    type: null,
    tname: (ytype as any)._item?.parentSub || (ytype as any).name || (ytype as any)._tname || 'content',
    item: rel.item ? { client: rel.item.client, clock: rel.item.clock } : null,
    assoc: rel.assoc,
  };
}

/**
 * Resolves a Yjs relative position back to an absolute index in the current Y.Doc.
 */
export function resolveRelativePosition(
  relPos: YjsRelativePosition | RelativePositionPoint | Y.RelativePosition | null | undefined,
  ydoc: Y.Doc,
  defaultTname = 'content'
): number | null {
  if (!relPos || !ydoc) return null;

  let yRel: Y.RelativePosition;
  if ('item' in relPos) {
    yRel = {
      type: null,
      tname: (relPos as YjsRelativePosition).tname || defaultTname,
      item: (relPos as YjsRelativePosition).item
        ? (relPos as YjsRelativePosition).item as any
        : null,
      assoc: (relPos as YjsRelativePosition).assoc ?? 0,
    };
  } else if ('client' in relPos && 'clock' in relPos) {
    yRel = {
      type: null,
      tname: defaultTname,
      item: { client: (relPos as RelativePositionPoint).client, clock: (relPos as RelativePositionPoint).clock } as any,
      assoc: 0,
    };
  } else {
    yRel = relPos as Y.RelativePosition;
  }

  try {
    const absPos = Y.createAbsolutePositionFromRelativePosition(yRel, ydoc);
    return absPos ? absPos.index : null;
  } catch {
    return null;
  }
}

/**
 * Creates a complete DualAnchor combining Strategy A (Yjs CRDT Relative Position)
 * and Strategy B (W3C Web Annotation TextQuoteSelector).
 */
export function createDualAnchor(
  ytypeOrDoc: Y.AbstractType<any> | Y.Doc,
  start: number,
  end: number,
  fullText: string,
  options?: {
    nodeId?: string;
    contextLength?: number;
    tname?: string;
  }
): DualAnchor {
  let ytype: Y.AbstractType<any>;
  if (ytypeOrDoc instanceof Y.Doc) {
    ytype = ytypeOrDoc.getText(options?.tname || 'content');
  } else {
    ytype = ytypeOrDoc;
  }

  const quote = createQuoteSelector(fullText, start, end, options?.contextLength);
  const startRel = createRelativePosition(ytype, start, 0);
  const endRel = createRelativePosition(ytype, end, 0);

  return {
    type: 'dual',
    start: startRel,
    end: endRel,
    yjs: {
      start: startRel,
      end: endRel,
      node_id: options?.nodeId,
    },
    quote,
    offset: start,
    length: end - start,
    node_id: options?.nodeId,
  };
}

/**
 * Levenshtein distance between two strings for fuzzy matching.
 * Uses O(min(m, n)) memory with two Int32Array rows and optional banded early exit.
 */
function levenshteinDistance(s1: string, s2: string, maxDistance?: number): number {
  if (s1 === s2) return 0;

  let a = s1;
  let b = s2;
  if (a.length < b.length) {
    a = s2;
    b = s1;
  }

  const m = a.length;
  const n = b.length;
  if (n === 0) return m;
  if (maxDistance !== undefined && m - n > maxDistance) {
    return maxDistance + 1;
  }

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  const limit = maxDistance !== undefined ? maxDistance : m;

  for (let i = 1; i <= m; i++) {
    const aChar = a.charCodeAt(i - 1);
    const jStart = Math.max(1, i - limit);
    const jEnd = Math.min(n, i + limit);

    curr[0] = i;
    if (jStart > 1) {
      curr[jStart - 1] = limit + 1;
    }

    let rowMin = jStart === 1 ? i : limit + 1;

    for (let j = jStart; j <= jEnd; j++) {
      const cost = aChar === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      const val = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (jEnd < n) {
      curr[jEnd + 1] = limit + 1;
    }

    if (maxDistance !== undefined && rowMin > maxDistance) {
      return maxDistance + 1;
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

/**
 * Fast O(m + n) Sørensen-Dice similarity over character bigrams.
 * Uses integer keys to avoid substring allocations on large passages.
 */
function bigramSimilarity(s1: string, s2: string): number {
  if (s1 === s2) return 1.0;
  if (s1.length < 2 || s2.length < 2) return 0.0;

  const counts = new Map<number, number>();
  const len1 = s1.length - 1;
  for (let i = 0; i < len1; i++) {
    const key = (s1.charCodeAt(i) << 16) | s1.charCodeAt(i + 1);
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  let intersection = 0;
  const len2 = s2.length - 1;
  for (let i = 0; i < len2; i++) {
    const key = (s2.charCodeAt(i) << 16) | s2.charCodeAt(i + 1);
    const count = counts.get(key);
    if (count && count > 0) {
      intersection++;
      counts.set(key, count - 1);
    }
  }

  return (2 * intersection) / (len1 + len2);
}

/**
 * Computes similarity score between 0.0 and 1.0.
 * Uses exact Levenshtein distance for strings up to MAX_LEVENSHTEIN_LENGTH,
 * and linear-time bigram similarity for longer passages.
 */
export function stringSimilarity(s1: string, s2: string, minSimilarity?: number): number {
  if (s1 === s2) return 1.0;
  const maxLen = Math.max(s1.length, s2.length);
  if (maxLen === 0) return 1.0;

  const minLen = Math.min(s1.length, s2.length);
  if (minSimilarity !== undefined && minLen / maxLen < minSimilarity) {
    return 0;
  }

  if (maxLen > MAX_LEVENSHTEIN_LENGTH) {
    return bigramSimilarity(s1, s2);
  }

  const maxDist =
    minSimilarity !== undefined ? Math.floor((1 - minSimilarity) * maxLen) : undefined;
  const dist = levenshteinDistance(s1, s2, maxDist);
  if (maxDist !== undefined && dist > maxDist) {
    return 0;
  }
  return 1.0 - dist / maxLen;
}

/**
 * Strips inline and block markdown formatting syntax, returning plain readable text.
 */
export function stripMarkdownFormatting(md: string): string {
  if (!md) return '';
  return md
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(\s*[-*+]\s+)(\[[ xX]\]\s+)?/, '')
    .replace(/^>\s*(?:\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*)?/i, '')
    .replace(/\[!\[([^\]]*)\]\([^)]+\)\]\([^)]+\)/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, '$1')
    .replace(/\[(?:pill|status|priority):(?:[a-zA-Z0-9#_-]+\|)?([^\]]+)\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`+([^`]+)`+/g, '$1')
    .replace(/\$\$([^\$]+)\$\$/g, '$1')
    .replace(/\$([^\$]+)\$/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/___([^_]+)___/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1');
}

const RE_BLOCK_PREFIX =
  /^(#{1,6}\s+|>\s*(?:\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*)?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/i;
const RE_IMG_STICKY = /!\[([^\]]*)\]\([^)]+\)/y;
const RE_WIKILINK_STICKY = /\[\[([^\]]+)\]\]/y;
const RE_PILL_STICKY = /\[(?:pill|status|priority):(?:[a-zA-Z0-9#_-]+\|)?([^\]]+)\]/y;
const RE_MD_LINK_STICKY = /\[([^\]]+)\]\(([^)]+)\)/y;
const RE_INLINE_CODE_STICKY = /(`+)(.*?)\1/y;

/**
 * Builds a character index mapping from plain-text character offsets to raw markdown offsets.
 * Runs in O(raw.length) time using sticky regexes and offset-based startsWith checks.
 */
export function buildMarkdownOffsetMap(raw: string): { plainText: string; plainToRaw: number[] } {
  const plainToRaw: number[] = [];
  const plainChars: string[] = [];
  let i = 0;

  // Skip block-level prefix if any (headings, blockquotes, callouts, lists, tasks)
  const blockPrefixMatch = RE_BLOCK_PREFIX.exec(raw);
  if (blockPrefixMatch) {
    i = blockPrefixMatch[0].length;
  }

  while (i < raw.length) {
    const ch = raw[i];

    // 1. Linked image or embedded image: ![alt](src)
    if (ch === '!' && raw[i + 1] === '[') {
      RE_IMG_STICKY.lastIndex = i;
      const imgMatch = RE_IMG_STICKY.exec(raw);
      if (imgMatch) {
        i += imgMatch[0].length;
        continue;
      }
    }

    // 2. WikiLink [[target|label]] or [[target]]
    if (ch === '[' && raw[i + 1] === '[') {
      RE_WIKILINK_STICKY.lastIndex = i;
      const m = RE_WIKILINK_STICKY.exec(raw);
      if (m) {
        const parts = m[1].split('|');
        const label = (parts[1] || parts[0]).trim();
        const labelOffset = m[0].indexOf(label);
        for (let c = 0; c < label.length; c++) {
          plainToRaw.push(i + labelOffset + c);
          plainChars.push(label[c]);
        }
        i += m[0].length;
        continue;
      }
    }

    // 3. Custom pill [pill:...|label]
    if (
      ch === '[' &&
      (raw.startsWith('[pill:', i) ||
        raw.startsWith('[status:', i) ||
        raw.startsWith('[priority:', i))
    ) {
      RE_PILL_STICKY.lastIndex = i;
      const m = RE_PILL_STICKY.exec(raw);
      if (m) {
        const label = m[1];
        const labelOffset = m[0].indexOf(label);
        for (let c = 0; c < label.length; c++) {
          plainToRaw.push(i + labelOffset + c);
          plainChars.push(label[c]);
        }
        i += m[0].length;
        continue;
      }
    }

    // 4. Standard link [label](url)
    if (ch === '[' && raw[i + 1] !== '[') {
      RE_MD_LINK_STICKY.lastIndex = i;
      const m = RE_MD_LINK_STICKY.exec(raw);
      if (m) {
        const label = m[1];
        for (let c = 0; c < label.length; c++) {
          plainToRaw.push(i + 1 + c);
          plainChars.push(label[c]);
        }
        i += m[0].length;
        continue;
      }
    }

    // 5. Code `...`
    if (ch === '`') {
      RE_INLINE_CODE_STICKY.lastIndex = i;
      const m = RE_INLINE_CODE_STICKY.exec(raw);
      if (m) {
        const codeText = m[2];
        for (let c = 0; c < codeText.length; c++) {
          plainToRaw.push(i + m[1].length + c);
          plainChars.push(codeText[c]);
        }
        i += m[0].length;
        continue;
      }
    }

    // 6. Display Math $$...$$
    if (ch === '$' && raw[i + 1] === '$') {
      const endIdx = raw.indexOf('$$', i + 2);
      if (endIdx !== -1) {
        for (let c = i + 2; c < endIdx; c++) {
          plainToRaw.push(c);
          plainChars.push(raw[c]);
        }
        i = endIdx + 2;
        continue;
      }
    }

    // 7. Inline Math $...$
    if (ch === '$' && raw[i + 1] !== '$' && raw[i + 1] !== ' ') {
      const endIdx = raw.indexOf('$', i + 1);
      if (endIdx !== -1 && raw[endIdx - 1] !== ' ') {
        for (let c = i + 1; c < endIdx; c++) {
          plainToRaw.push(c);
          plainChars.push(raw[c]);
        }
        i = endIdx + 1;
        continue;
      }
    }

    // 8. Delimiters (bold italic, bold, strikethrough, italic)
    if ((ch === '*' && raw.startsWith('***', i)) || (ch === '_' && raw.startsWith('___', i))) {
      i += 3;
      continue;
    }
    if ((ch === '*' && raw[i + 1] === '*') || (ch === '_' && raw[i + 1] === '_')) {
      i += 2;
      continue;
    }
    if (ch === '~' && raw[i + 1] === '~') {
      i += 2;
      continue;
    }
    if (ch === '*' || ch === '_') {
      const prev = i > 0 ? raw[i - 1] : ' ';
      const next = i + 1 < raw.length ? raw[i + 1] : ' ';
      if (!(prev === ' ' && next === ' ')) {
        i += 1;
        continue;
      }
    }

    // Normal content character
    plainToRaw.push(i);
    plainChars.push(ch);
    i++;
  }

  return { plainText: plainChars.join(''), plainToRaw };
}

/**
 * Helper: finds a single-line plain or raw text snippet inside fullContent[searchFrom..searchTo].
 */
function findSingleLineMarkdownRange(
  fullContent: string,
  targetLine: string,
  searchFrom = 0,
  searchTo = fullContent.length
): { start: number; end: number } | null {
  if (!targetLine) return null;

  // Fast path: direct substring match within bounds
  const directIdx = fullContent.indexOf(targetLine, searchFrom);
  if (directIdx !== -1 && directIdx + targetLine.length <= searchTo) {
    return { start: directIdx, end: directIdx + targetLine.length };
  }

  // Markdown-aware line scan within [searchFrom, searchTo]
  let lineStart = searchFrom > 0 ? fullContent.lastIndexOf('\n', searchFrom - 1) + 1 : 0;
  while (lineStart < searchTo) {
    const nlIdx = fullContent.indexOf('\n', lineStart);
    const lineEnd = nlIdx === -1 ? fullContent.length : nlIdx;
    const lineLen = lineEnd - lineStart;

    if (lineLen >= targetLine.length) {
      const line = fullContent.slice(lineStart, lineEnd);
      const { plainText, plainToRaw } = buildMarkdownOffsetMap(line);
      const pIdx = plainText.indexOf(targetLine);
      if (pIdx !== -1 && pIdx < plainToRaw.length) {
        const rawStart = plainToRaw[pIdx];
        const endPlainIdx = Math.min(plainToRaw.length - 1, pIdx + targetLine.length - 1);
        const rawEnd = plainToRaw[endPlainIdx] + 1;
        const absStart = lineStart + rawStart;
        const absEnd = lineStart + rawEnd;
        if (absStart >= searchFrom && absEnd <= searchTo) {
          return { start: absStart, end: absEnd };
        }
      }
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  return null;
}

/**
 * Helper: finds the occurrence of `needle` in `haystack` closest to `expectedOffset`
 * (or the first occurrence if `expectedOffset` is undefined).
 */
function findClosestOccurrence(
  haystack: string,
  needle: string,
  expectedOffset?: number
): number {
  if (!needle) return -1;
  const first = haystack.indexOf(needle);
  if (first === -1 || expectedOffset === undefined) return first;

  let best = first;
  let bestDiff = Math.abs(first - expectedOffset);
  let cur = haystack.indexOf(needle, first + 1);
  while (cur !== -1) {
    const diff = Math.abs(cur - expectedOffset);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = cur;
    } else if (cur > expectedOffset && diff > bestDiff) {
      break;
    }
    cur = haystack.indexOf(needle, cur + 1);
  }
  return best;
}

/**
 * Accurately finds character offsets in raw markdown corresponding to selected text,
 * properly accounting for markdown syntax delimiters and rendered DOM contexts.
 */
export function findMarkdownSelection(
  fullContent: string,
  selectedText: string,
  options?: {
    blockStart?: number;
    blockEnd?: number;
    prefixInBlock?: string;
    suffixInBlock?: string;
    prefix?: string;
    suffix?: string;
  }
): { start: number; end: number; exact: string } {
  if (!fullContent || !selectedText) {
    return { start: 0, end: 0, exact: '' };
  }

  const trimmed = selectedText.trim();
  if (!trimmed) {
    return { start: 0, end: 0, exact: '' };
  }

  // A. Block-scoped search when blockStart/blockEnd are provided from DOM
  if (
    typeof options?.blockStart === 'number' &&
    typeof options?.blockEnd === 'number' &&
    options.blockEnd > options.blockStart
  ) {
    const blockRaw = fullContent.slice(options.blockStart, options.blockEnd);
    const { plainText, plainToRaw } = buildMarkdownOffsetMap(blockRaw);

    let pIdx = -1;
    if (options.prefixInBlock !== undefined) {
      const prefixLen = options.prefixInBlock.length;
      if (
        prefixLen <= plainText.length &&
        plainText.slice(prefixLen, prefixLen + trimmed.length) === trimmed
      ) {
        pIdx = prefixLen;
      } else {
        pIdx = plainText.indexOf(trimmed, Math.max(0, prefixLen - 10));
      }
    }

    if (pIdx === -1) {
      pIdx = plainText.indexOf(trimmed);
    }

    if (pIdx !== -1 && pIdx < plainToRaw.length) {
      const rawStart = plainToRaw[pIdx];
      const endPlainIdx = Math.min(plainToRaw.length - 1, pIdx + trimmed.length - 1);
      const rawEnd = plainToRaw[endPlainIdx] + 1;
      const start = options.blockStart + rawStart;
      const end = options.blockStart + rawEnd;
      return {
        start,
        end,
        exact: fullContent.slice(start, end),
      };
    }
  }

  // B. Exact direct match in fullContent (with prefix/suffix context if available)
  let directIdx = -1;
  if (options?.prefix) {
    const pattern = options.prefix + trimmed;
    const pos = fullContent.indexOf(pattern);
    if (pos !== -1) {
      directIdx = pos + options.prefix.length;
    }
  }
  if (directIdx === -1 && options?.suffix) {
    const pattern = trimmed + options.suffix;
    const pos = fullContent.indexOf(pattern);
    if (pos !== -1) {
      directIdx = pos;
    }
  }
  if (directIdx === -1) {
    directIdx = fullContent.indexOf(trimmed);
  }

  if (directIdx !== -1) {
    return {
      start: directIdx,
      end: directIdx + trimmed.length,
      exact: fullContent.slice(directIdx, directIdx + trimmed.length),
    };
  }

  // C. Markdown-aware scan across lines in fullContent
  if (!trimmed.includes('\n')) {
    const singleMatch = findSingleLineMarkdownRange(fullContent, trimmed);
    if (singleMatch) {
      return {
        start: singleMatch.start,
        end: singleMatch.end,
        exact: fullContent.slice(singleMatch.start, singleMatch.end),
      };
    }
  } else {
    // Multi-line selection (e.g., large passage across paragraphs in Reader Mode):
    // anchor via first and last non-empty lines in O(N) time.
    const selectedLines = trimmed
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (selectedLines.length >= 2) {
      const firstLine = selectedLines[0];
      const lastLine = selectedLines[selectedLines.length - 1];
      const firstMatch = findSingleLineMarkdownRange(fullContent, firstLine);
      if (firstMatch) {
        const searchLimit = Math.min(
          fullContent.length,
          firstMatch.start + trimmed.length * 2 + 1000
        );
        const lastMatch = findSingleLineMarkdownRange(
          fullContent,
          lastLine,
          firstMatch.end,
          searchLimit
        );
        if (lastMatch && lastMatch.end > firstMatch.start) {
          const candidate = fullContent.slice(firstMatch.start, lastMatch.end);
          if (stringSimilarity(candidate, trimmed, 0.45) >= 0.45) {
            return {
              start: firstMatch.start,
              end: lastMatch.end,
              exact: candidate,
            };
          }
        }
      }
    }
  }

  // D. Fallback: return start=0
  return {
    start: 0,
    end: Math.min(fullContent.length, trimmed.length),
    exact: fullContent.slice(0, trimmed.length),
  };
}

/**
 * Strategy B Fallback: Matches W3C TextQuoteSelector against raw document text.
 *
 * Supports:
 * - Tier 1: Full context (prefix + exact + suffix)
 * - Tier 2: Partial context (prefix + exact OR exact + suffix)
 * - Tier 3: Exact quote match with proximity disambiguation
 * - Tier 3.5: Markdown-aware syntax match
 * - Tier 4: Localized fuzzy search
 */
export function matchQuoteSelector(
  text: string,
  quote: W3CQuoteSelector,
  expectedOffset?: number
): { start: number; end: number; score: number } | null {
  if (!quote || !quote.exact) return null;

  const { exact, prefix = '', suffix = '' } = quote;

  // Tier 1: prefix + exact + suffix
  if (prefix && suffix) {
    const fullPattern = prefix + exact + suffix;
    const pos = text.indexOf(fullPattern);
    if (pos !== -1) {
      const start = pos + prefix.length;
      return { start, end: start + exact.length, score: 1.0 };
    }
  }

  // Tier 2a: prefix + exact
  if (prefix) {
    const prePattern = prefix + exact;
    const pos = text.indexOf(prePattern);
    if (pos !== -1) {
      const start = pos + prefix.length;
      return { start, end: start + exact.length, score: 0.95 };
    }
  }

  // Tier 2b: exact + suffix
  if (suffix) {
    const postPattern = exact + suffix;
    const pos = text.indexOf(postPattern);
    if (pos !== -1) {
      return { start: pos, end: pos + exact.length, score: 0.95 };
    }
  }

  // Tier 3: exact text search with proximity to expectedOffset
  const occurrences: number[] = [];
  let cur = text.indexOf(exact);
  while (cur !== -1) {
    occurrences.push(cur);
    cur = text.indexOf(exact, cur + 1);
  }

  if (occurrences.length === 1) {
    return { start: occurrences[0], end: occurrences[0] + exact.length, score: 0.9 };
  } else if (occurrences.length > 1) {
    const target = expectedOffset ?? 0;
    let closest = occurrences[0];
    let minDiff = Math.abs(closest - target);
    for (let i = 1; i < occurrences.length; i++) {
      const diff = Math.abs(occurrences[i] - target);
      if (diff < minDiff) {
        minDiff = diff;
        closest = occurrences[i];
      }
    }
    return { start: closest, end: closest + exact.length, score: 0.85 };
  }

  // Tier 3.5: Markdown-Aware Syntax Matching
  const mdMatch = findMarkdownSelection(text, exact, { prefix, suffix });
  if (mdMatch && mdMatch.end > mdMatch.start && (mdMatch.start !== 0 || text.startsWith(exact))) {
    if (!exact.includes('\n') || stringSimilarity(mdMatch.exact, exact, 0.65) >= 0.65) {
      return { start: mdMatch.start, end: mdMatch.end, score: 0.95 };
    }
  }

  // Tier 4: Prefix/Suffix Boundary-Assisted Fuzzy Search
  if (prefix && suffix) {
    const pPos = findClosestOccurrence(
      text,
      prefix,
      expectedOffset !== undefined ? expectedOffset - prefix.length : undefined
    );
    if (pPos !== -1) {
      const start = pPos + prefix.length;
      const minSpan = Math.floor(exact.length * 0.65);
      const maxSpan = Math.ceil(exact.length / 0.65) + 16;
      const sPos = text.indexOf(suffix, start);
      if (sPos !== -1 && sPos >= start) {
        const candLen = sPos - start;
        if (candLen >= minSpan && candLen <= maxSpan) {
          const candidate = text.slice(start, sPos);
          const sim = stringSimilarity(candidate, exact, 0.65);
          if (sim >= 0.65) {
            return { start, end: sPos, score: sim };
          }
        }
      }
    }
  }

  // Tier 4.5: Fast O(N) Head/Tail Endpoint Recovery for Long Passages
  // Sliding-window edit distance is slow and ineffective for long passages;
  // probe start/end anchors instead and verify with linear-time similarity.
  if (exact.length > MAX_FUZZY_QUOTE_LENGTH) {
    const probeLen = Math.min(48, Math.floor(exact.length / 4));
    const headProbe = exact.slice(0, probeLen);
    const tailProbe = exact.slice(exact.length - probeLen);

    const headPos = findClosestOccurrence(text, headProbe, expectedOffset);
    const expectedTail =
      (headPos !== -1 ? headPos : expectedOffset ?? 0) + exact.length - probeLen;
    const tailPos = findClosestOccurrence(text, tailProbe, expectedTail);

    // Case 1: Both head and tail probes found in order within plausible span
    if (headPos !== -1 && tailPos !== -1 && tailPos >= headPos) {
      const start = headPos;
      const end = tailPos + probeLen;
      const spanLen = end - start;
      if (spanLen >= exact.length * 0.5 && spanLen <= exact.length * 1.8) {
        const candidate = text.slice(start, end);
        const sim = stringSimilarity(candidate, exact, 0.65);
        if (sim >= 0.65) {
          return { start, end, score: sim };
        }
      }
    }

    // Case 2: Head probe found (tail may have been edited)
    if (headPos !== -1) {
      const start = headPos;
      const end = Math.min(text.length, start + exact.length);
      const candidate = text.slice(start, end);
      const sim = stringSimilarity(candidate, exact, 0.65);
      if (sim >= 0.65) {
        return { start, end, score: sim };
      }
    }

    // Case 3: Tail probe found (head may have been edited)
    if (tailPos !== -1) {
      const end = tailPos + probeLen;
      const start = Math.max(0, end - exact.length);
      const candidate = text.slice(start, end);
      const sim = stringSimilarity(candidate, exact, 0.65);
      if (sim >= 0.65) {
        return { start, end, score: sim };
      }
    }

    return null;
  }

  // Tier 5: Localized sliding-window fuzzy search for short quotes only
  if (exact.length >= 4 && exact.length <= MAX_FUZZY_QUOTE_LENGTH) {
    let searchCenter = expectedOffset ?? 0;
    if (prefix) {
      const pIdx = findClosestOccurrence(
        text,
        prefix,
        expectedOffset !== undefined ? expectedOffset - prefix.length : undefined
      );
      if (pIdx !== -1) {
        searchCenter = pIdx + prefix.length;
      }
    } else if (suffix) {
      const sIdx = findClosestOccurrence(
        text,
        suffix,
        expectedOffset !== undefined ? expectedOffset + exact.length : undefined
      );
      if (sIdx !== -1) {
        searchCenter = Math.max(0, sIdx - exact.length);
      }
    }

    const windowStart = Math.max(0, searchCenter - 250);
    const windowEnd = Math.min(text.length, searchCenter + exact.length + 250);
    const candidateText = text.slice(windowStart, windowEnd);

    const minThreshold = 0.65;
    let bestScore = 0;
    let bestLocalStart = -1;
    let bestLocalLen = exact.length;

    // Search around length variations (-4 .. +4 characters) using branch-and-bound Levenshtein
    for (let lenOffset = -4; lenOffset <= 4; lenOffset++) {
      const len = exact.length + lenOffset;
      if (len <= 0 || len > candidateText.length) continue;

      const maxLen = Math.max(len, exact.length);
      for (let i = 0; i <= candidateText.length - len; i++) {
        const threshold = bestScore > minThreshold ? bestScore : minThreshold;
        const maxDist = Math.floor((1 - threshold) * maxLen);
        const slice = candidateText.slice(i, i + len);
        const dist = levenshteinDistance(slice, exact, maxDist);
        if (dist <= maxDist) {
          const sim = 1.0 - dist / maxLen;
          if (sim > bestScore) {
            bestScore = sim;
            bestLocalStart = i;
            bestLocalLen = len;
          }
        }
      }
    }

    if (bestScore >= minThreshold && bestLocalStart !== -1) {
      const start = windowStart + bestLocalStart;
      return { start, end: start + bestLocalLen, score: bestScore };
    }
  }

  return null;
}

/**
 * Reconciles an anchor against current document state.
 *
 * 1. Checks Strategy A (Yjs Relative Position) first.
 * 2. If valid, confirms text slice and returns exact CRDT coordinate.
 * 3. If CRDT clocks desynchronized or missing, falls back to Strategy B (W3C Quote matching).
 * 4. If found, updates relative positions and returns reconciled range.
 * 5. If text was deleted and cannot be found, flags as orphaned.
 */
export function reconcileAnchor(
  anchor: DualAnchor | any,
  ydocOrText: Y.Doc | string,
  ytype?: Y.AbstractType<any>,
  precomputedText?: string
): ReconciledAnchorResult {
  if (!anchor) {
    return {
      status: 'orphaned',
      range: null,
      text: null,
      drift: 0,
      confidence: 0,
      updatedAnchor: anchor,
    };
  }

  let ydoc: Y.Doc | null = null;
  let currentText = '';

  if (typeof ydocOrText === 'string') {
    currentText = ydocOrText;
  } else if (ydocOrText instanceof Y.Doc) {
    ydoc = ydocOrText;
    if (precomputedText !== undefined) {
      currentText = precomputedText;
    } else {
      const type = ytype || ydoc.getText('content');
      currentText = type.toString();
    }
  }

  const quote: W3CQuoteSelector | undefined = anchor.quote || (anchor.exact ? {
    exact: anchor.exact,
    prefix: anchor.prefix || '',
    suffix: anchor.suffix || '',
  } : undefined);

  const startRel = anchor.yjs?.start || anchor.start;
  const endRel = anchor.yjs?.end || anchor.end;

  // ---------------------------------------------------------------------------
  // Strategy A: CRDT Relative Position Tracking
  // ---------------------------------------------------------------------------
  if (ydoc && startRel && endRel) {
    const tname = (ytype as any)?._item?.parentSub || (ytype as any)?.name || 'content';
    const startIdx = resolveRelativePosition(startRel, ydoc, tname);
    const endIdx = resolveRelativePosition(endRel, ydoc, tname);

    if (startIdx !== null && endIdx !== null && startIdx <= endIdx) {
      // Ensure anchor has not collapsed to 0 if document is populated and offset was > 0
      const collapsedToZero = startIdx === 0 && endIdx === 0 && currentText.length > 0 && (anchor.offset || 0) > 0;
      if (!collapsedToZero) {
        const slice = currentText.slice(startIdx, endIdx);
        const originalOffset = typeof anchor.offset === 'number' ? anchor.offset : startIdx;
        const drift = startIdx - originalOffset;

        const isExactMatch = !quote || slice === quote.exact;
        const confidence = isExactMatch
          ? 1.0
          : quote
          ? Math.max(0.7, stringSimilarity(slice, quote.exact, 0.7))
          : 0.95;

        const updatedAnchor: DualAnchor = {
          ...anchor,
          type: 'dual',
          offset: startIdx,
          length: endIdx - startIdx,
          start: startRel,
          end: endRel,
          yjs: {
            start: startRel,
            end: endRel,
            node_id: anchor.node_id || anchor.yjs?.node_id,
          },
          quote: quote || createQuoteSelector(currentText, startIdx, endIdx),
        };

        return {
          status: 'exact-crdt',
          range: { start: startIdx, end: endIdx },
          text: slice,
          drift,
          confidence,
          updatedAnchor,
        };
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Strategy B: W3C Text Quote Robustness Fallback
  // ---------------------------------------------------------------------------
  if (quote && quote.exact) {
    const match = matchQuoteSelector(currentText, quote, anchor.offset);
    if (match) {
      const slice = currentText.slice(match.start, match.end);
      const originalOffset = typeof anchor.offset === 'number' ? anchor.offset : match.start;
      const drift = match.start - originalOffset;

      let newAnchor: DualAnchor;
      if (ydoc) {
        const type = ytype || ydoc.getText('content');
        newAnchor = createDualAnchor(type, match.start, match.end, currentText, {
          nodeId: anchor.node_id,
        });
      } else {
        newAnchor = {
          ...anchor,
          type: 'dual',
          offset: match.start,
          length: match.end - match.start,
          quote: createQuoteSelector(currentText, match.start, match.end),
        };
      }

      const status: ReconciliationStatus = match.score >= 0.85 ? 'reconciled-quote' : 'fuzzy-reconciled';

      return {
        status,
        range: { start: match.start, end: match.end },
        text: slice,
        drift,
        confidence: match.score,
        updatedAnchor: newAnchor,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Strategy C: Numerical Offset & Length Validation
  // ---------------------------------------------------------------------------
  if (typeof anchor.offset === 'number' && typeof anchor.length === 'number') {
    const off = anchor.offset;
    const len = anchor.length;
    if (off >= 0 && off + len <= currentText.length) {
      const slice = currentText.slice(off, off + len);
      if (!quote || slice === quote.exact) {
        return {
          status: 'exact-crdt',
          range: { start: off, end: off + len },
          text: slice,
          drift: 0,
          confidence: 0.9,
          updatedAnchor: anchor,
        };
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Orphaned (Text removed or completely transformed)
  // ---------------------------------------------------------------------------
  return {
    status: 'orphaned',
    range: null,
    text: null,
    drift: 0,
    confidence: 0,
    updatedAnchor: anchor,
  };
}

/**
 * Returns true if a review item is already resolved/closed and does not need
 * document location reconciliation.
 */
export function isResolvedReviewItem(item: { status?: string }): boolean {
  return (
    item.status === 'RESOLVED' ||
    item.status === 'ARCHIVED' ||
    item.status === 'ACCEPTED' ||
    item.status === 'REJECTED'
  );
}

/**
 * Batch reconciles all open comments and suggestions when a document is opened.
 * Resolved/archived comments and accepted/rejected suggestions are skipped without
 * performing location resolution.
 */
export function reconcileDocumentReviewItems<T extends CommentRecord | SuggestionRecord>(
  items: T[],
  ydocOrText: Y.Doc | string,
  ytype?: Y.AbstractType<any>
): {
  reconciledItems: (T & { reconciled: ReconciledAnchorResult })[];
  orphanedCount: number;
  driftedCount: number;
} {
  let orphanedCount = 0;
  let driftedCount = 0;

  let precomputedText: string | undefined;
  if (typeof ydocOrText === 'string') {
    precomputedText = ydocOrText;
  } else if (ydocOrText instanceof Y.Doc) {
    const type = ytype || ydocOrText.getText('content');
    precomputedText = type.toString();
  }

  const reconciledItems = items.map((item) => {
    if (isResolvedReviewItem(item)) {
      return {
        ...item,
        reconciled: {
          status: 'skipped' as ReconciliationStatus,
          range: null,
          text: null,
          drift: 0,
          confidence: 0,
          updatedAnchor: item.anchor,
        },
      };
    }

    const reconciled = reconcileAnchor(item.anchor, ydocOrText, ytype, precomputedText);
    if (reconciled.status === 'orphaned') {
      orphanedCount++;
    } else if (reconciled.drift !== 0) {
      driftedCount++;
    }
    return {
      ...item,
      reconciled,
    };
  });

  return { reconciledItems, orphanedCount, driftedCount };
}
