/**
 * Lightweight and robust Markdown to semantic HTML parser for TipTap / ProseMirror editor initialization.
 */

import { splitTableRow, parseTableAlignments, isTableDelimiterRow } from './tableUtils';
import { parseCalloutHeader, getCalloutSvgIcon } from './calloutUtils';

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-') || 'heading';
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function inlineFormat(text: string): string {
  let res = escapeHtml(text);

  // 1. Mask inline code spans: `...` or ``...`` so pills, math, links, formatting inside code are ignored
  const codeSpans: string[] = [];
  res = res.replace(/(?<!`)(`+)([\s\S]*?)\1(?!`)/g, (_match, _ticks, code) => {
    const idx = codeSpans.length;
    codeSpans.push(code);
    return `\x00CME_CODE_${idx}\x00`;
  });

  // Math: $inline$
  res = res.replace(/\$([^$\n]+)\$/g, '<span class="inline-math" data-latex="$1"></span>');

  // WikiLinks: [[target|label]] or [[target]]
  res = res.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '<a class="wiki-link" data-target="$1">$2</a>');
  res = res.replace(/\[\[([^\]]+)\]\]/g, '<a class="wiki-link" data-target="$1">$1</a>');

  // Custom Pills & Badges: [pill:color|label], [pill:label], [status:...], [priority:...]
  res = res.replace(/(?<!!)\[(pill|status|priority):(?:([a-zA-Z0-9#_-]+)(?:\\?\|))?([^\]\n]+)\]/g, (_match, prefix, color, rawLabel) => {
    let c = (color || 'slate').toLowerCase();
    let label = rawLabel.trim();
    if (prefix === 'status') {
      const norm = label.toLowerCase();
      if (norm === 'done' || norm === 'completed') { c = 'green'; label = 'Done'; }
      else if (norm === 'in-progress' || norm === 'in progress') { c = 'amber'; label = 'In Progress'; }
      else if (norm === 'blocked') { c = 'rose'; label = 'Blocked'; }
      else { c = 'blue'; }
    } else if (prefix === 'priority') {
      const norm = label.toLowerCase();
      if (norm === 'p0' || norm === 'high') { c = 'rose'; label = label.toUpperCase(); }
      else if (norm === 'p1' || norm === 'medium') { c = 'amber'; label = label.toUpperCase(); }
      else { c = 'blue'; label = label.toUpperCase(); }
    }
    return `<span class="cme-pill cme-pill-${escapeHtml(c)}" data-color="${escapeHtml(c)}">${escapeHtml(label)}</span>`;
  });

  // Linked Images: [![alt](src)](href)
  res = res.replace(/(?<!!)\[!\[([^\]]*)\]\(([^)\n]+)\)\]\(([^)\n]+)\)/g, '<a href="$3" target="_blank" rel="noopener noreferrer"><img src="$2" alt="$1" class="align-middle" /></a>');

  // Standalone Images: ![alt](src)
  res = res.replace(/!\[([^\]]*)\]\(([^)\n]+)\)/g, '<img src="$2" alt="$1" class="align-middle" />');

  // Standard Markdown Links: [label](target)
  res = res.replace(/(?<!!)\[([^\][\n]+)\]\(([^)\n]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

  // Bold Italic: ***text*** and ___text___
  res = res.replace(/\*\*\*([^\*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  res = res.replace(/(?<![a-zA-Z0-9_])___([^\s_\n](?:[^_\n]*?[^\s_\n])?)___(?![a-zA-Z0-9_])/g, '<strong><em>$1</em></strong>');

  // Bold: **text** and __text__
  res = res.replace(/(?<!\*)\*\*(?!\s)((?:[^\*\n]|\*[^\*\n]+?\*)+?)(?<!\s)\*\*(?!\*\*)/g, '<strong>$1</strong>');
  res = res.replace(/(?<![a-zA-Z0-9_])__(?!\s)((?:[^_\n]|_[^_\n]+?_)+?)__(?![a-zA-Z0-9_])/g, '<strong>$1</strong>');

  // Italic: *text* and _text_
  res = res.replace(/(?<!\*)\*(?!\s)((?:[^\*\n]|\*\*[^\*\n]+?\*\*)+?)(?<!\s)\*(?!\*\*\*)/g, '<em>$1</em>');
  res = res.replace(/(?<![a-zA-Z0-9_])_(?!\s)((?:[^_\n]|__[^\n]+?__|\*\*[^\n]+?\*\*)+?)(?<!\s)_(?![a-zA-Z0-9_])/g, '<em>$1</em>');

  // Strikethrough: ~~text~~
  res = res.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');

  // Restore Inline Code
  res = res.replace(/\x00CME_CODE_(\d+)\x00/g, (_m, idxStr) => {
    const raw = codeSpans[Number(idxStr)] ?? '';
    return `<code>${raw}</code>`;
  });

  return res;
}

export function parseMarkdownToHtml(markdown: string): string {
  if (!markdown || !markdown.trim()) {
    return '<p></p>';
  }

  const lines = markdown.split('\n');
  const output: string[] = [];

  let inCode = false;
  let codeFenceChar = '';
  let codeFenceLen = 0;
  let codeLang = '';
  let codeLines: string[] = [];
  let inList: 'ul' | 'ol' | 'taskList' | null = null;
  let inBlockquote = false;
  let activeListIndents: number[] = [0];
  const olCounters = new Map<number, number>();

  function getListLevel(indentStr: string): number {
    const spaces = indentStr.replace(/\t/g, '  ').length;
    if (spaces === 0) {
      activeListIndents = [0];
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
  }

  function closeList(resetHierarchy = true) {
    if (inList === 'ul') output.push('</ul>');
    else if (inList === 'ol') output.push('</ol>');
    else if (inList === 'taskList') output.push('</ul>');
    inList = null;
    if (resetHierarchy) {
      activeListIndents = [0];
      olCounters.clear();
    }
  }

  function closeBlockquote() {
    if (inBlockquote) {
      output.push('</blockquote>');
      inBlockquote = false;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fenced Code Block or Mermaid block (``` or ~~~)
    if (!inCode) {
      const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const char = marker[0];
        const len = marker.length;
        const rawInfo = fenceMatch[2].trim();
        if (!(char === '`' && rawInfo.includes('`'))) {
          closeList();
          closeBlockquote();
          inCode = true;
          codeFenceChar = char;
          codeFenceLen = len;
          codeLang = rawInfo;
          codeLines = [];
          continue;
        }
      }
    } else {
      const closeMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === codeFenceChar &&
        closeMatch[1].length >= codeFenceLen
      ) {
        inCode = false;
        const code = codeLines.join('\n');
        if (codeLang === 'mermaid') {
          output.push(`<div class="mermaid" data-source="${code.replace(/"/g, '&quot;')}"></div>`);
        } else if (codeLang.toLowerCase() === 'tikz' || codeLang.toLowerCase().startsWith('tikz ')) {
          output.push(`<div class="tikz" data-source="${code.replace(/"/g, '&quot;')}"></div>`);
        } else if (codeLang === 'gantt' || codeLang === 'hierarchical-gantt') {
          output.push(`<div class="gantt" data-source="${code.replace(/"/g, '&quot;')}"></div>`);
        } else {
          const isSnippet = codeLang.includes('|');
          const parts = codeLang.split('|').map((p) => p.trim());
          const effectiveLang = (parts[0] || 'plaintext').toLowerCase();
          const sourceAttr = isSnippet && parts[1] ? ` data-snippet-source="${escapeHtml(parts[1])}"` : '';
          const markerAttr = isSnippet && parts[2] ? ` data-snippet-marker="${escapeHtml(parts[2])}"` : '';
          output.push(`<pre${sourceAttr}${markerAttr}><code class="language-${effectiveLang || 'plaintext'}">${escapeHtml(code)}</code></pre>`);
        }
        continue;
      }
      codeLines.push(line);
      continue;
    }

    // Display Math $$...$$
    if (line.trim().startsWith('$$')) {
      closeList();
      closeBlockquote();

      const mathLines: string[] = [];
      const trimmedLine = line.trim();
      const afterOpen = trimmedLine.slice(2);
      const singleLineEndIdx = afterOpen.indexOf('$$');

      if (singleLineEndIdx !== -1) {
        const formula = afterOpen.slice(0, singleLineEndIdx).trim();
        if (formula.length > 0) {
          mathLines.push(formula);
        }
      } else {
        if (afterOpen.trim().length > 0) {
          mathLines.push(afterOpen.trim());
        }
        i++;
        while (i < lines.length) {
          const curLine = lines[i];
          const closeIdx = curLine.indexOf('$$');
          if (closeIdx !== -1) {
            const beforeClose = curLine.slice(0, closeIdx).trim();
            if (beforeClose.length > 0) {
              mathLines.push(beforeClose);
            }
            break;
          } else {
            mathLines.push(curLine);
            i++;
          }
        }
      }
      const formula = mathLines.join('\n');
      output.push(`<div class="katex-display-block" data-latex="${formula.replace(/"/g, '&quot;')}"></div>`);
      continue;
    }

    const trimmed = line.trim();

    // Empty lines break lists & blockquotes
    if (!trimmed) {
      closeList();
      closeBlockquote();
      continue;
    }

    // Horizontal Rule
    if (/^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(trimmed)) {
      closeList();
      closeBlockquote();
      output.push('<hr>');
      continue;
    }

    // Blockquote & GFM Alerts / Obsidian Callouts
    if (line.startsWith('>')) {
      closeList();
      closeBlockquote();

      const quoteLines: string[] = [];
      while (i < lines.length) {
        if (lines[i].startsWith('>')) {
          quoteLines.push(lines[i].replace(/^>\s?/, ''));
          i++;
        } else if (lines[i].trim() === '' && i + 1 < lines.length && lines[i + 1].startsWith('>')) {
          quoteLines.push('');
          i++;
        } else {
          break;
        }
      }
      i--;

      const renderQuoteBodyHtml = (bodyLines: string[]): string => {
        const innerOut: string[] = [];
        let currentPara: string[] = [];
        let qInList: 'ul' | 'ol' | 'taskList' | null = null;
        let qActiveIndents: number[] = [0];
        const qOlCounters = new Map<number, number>();

        const getQuoteListLevel = (indentStr: string): number => {
          const spaces = indentStr.replace(/\t/g, '  ').length;
          if (spaces === 0) {
            qActiveIndents = [0];
            for (const k of Array.from(qOlCounters.keys())) {
              if (k > 0) qOlCounters.delete(k);
            }
            return 0;
          }
          if (spaces > qActiveIndents[qActiveIndents.length - 1]) {
            qActiveIndents.push(spaces);
            return qActiveIndents.length - 1;
          }
          while (
            qActiveIndents.length > 1 &&
            qActiveIndents[qActiveIndents.length - 1] > spaces
          ) {
            qActiveIndents.pop();
          }
          if (spaces > qActiveIndents[qActiveIndents.length - 1]) {
            qActiveIndents.push(spaces);
          }
          const level = qActiveIndents.length - 1;
          for (const k of Array.from(qOlCounters.keys())) {
            if (k > level) qOlCounters.delete(k);
          }
          return level;
        };

        const closeQuoteList = (resetHierarchy = true) => {
          if (qInList === 'ul') innerOut.push('</ul>');
          else if (qInList === 'ol') innerOut.push('</ol>');
          else if (qInList === 'taskList') innerOut.push('</ul>');
          qInList = null;
          if (resetHierarchy) {
            qActiveIndents = [0];
            qOlCounters.clear();
          }
        };

        const flushPara = () => {
          if (currentPara.length === 0) return;
          closeQuoteList();
          innerOut.push(`<p>${inlineFormat(currentPara.join(' '))}</p>`);
          currentPara = [];
        };

        for (const qLine of bodyLines) {
          if (qLine.trim() === '') {
            flushPara();
            closeQuoteList();
            continue;
          }

          const qTaskMatch = qLine.match(/^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/);
          if (qTaskMatch) {
            flushPara();
            if (qInList !== 'taskList') {
              closeQuoteList(false);
              innerOut.push('<ul data-type="taskList">');
              qInList = 'taskList';
            }
            const indentLevel = getQuoteListLevel(qTaskMatch[1]);
            qOlCounters.delete(indentLevel);
            const checked = qTaskMatch[2].toLowerCase() === 'x';
            const indentStyle = indentLevel > 0 ? ` style="margin-left: ${indentLevel * 1.5}rem;"` : '';
            innerOut.push(
              `<li data-type="taskItem" data-checked="${checked}"${indentStyle}><p>${inlineFormat(qTaskMatch[3])}</p></li>`
            );
            continue;
          }

          const qBulletMatch = qLine.match(/^(\s*)([-*+])\s+(.+)$/);
          if (qBulletMatch) {
            flushPara();
            if (qInList !== 'ul') {
              closeQuoteList(false);
              innerOut.push('<ul>');
              qInList = 'ul';
            }
            const indentLevel = getQuoteListLevel(qBulletMatch[1]);
            qOlCounters.delete(indentLevel);
            const styleType = indentLevel % 3 === 1 ? 'circle' : indentLevel % 3 === 2 ? 'square' : 'disc';
            const indentStyle =
              indentLevel > 0 ? ` style="margin-left: ${indentLevel * 1.5}rem; list-style-type: ${styleType};"` : '';
            innerOut.push(`<li${indentStyle}><p>${inlineFormat(qBulletMatch[3])}</p></li>`);
            continue;
          }

          const qNumMatch = qLine.match(/^(\s*)(\d+)[.)]\s+(.+)$/);
          if (qNumMatch) {
            flushPara();
            if (qInList !== 'ol') {
              closeQuoteList(false);
              innerOut.push('<ol>');
              qInList = 'ol';
            }
            const indentLevel = getQuoteListLevel(qNumMatch[1]);
            const parsedNum = parseInt(qNumMatch[2], 10);
            const prevCount = qOlCounters.get(indentLevel) || 0;
            let effectiveNum: number;
            if (prevCount === 0) {
              effectiveNum = isNaN(parsedNum) ? 1 : parsedNum;
            } else if (!isNaN(parsedNum) && parsedNum > 1 && parsedNum !== prevCount) {
              effectiveNum = parsedNum;
            } else {
              effectiveNum = prevCount + 1;
            }
            qOlCounters.set(indentLevel, effectiveNum);

            const styleType =
              indentLevel % 3 === 1 ? 'lower-alpha' : indentLevel % 3 === 2 ? 'lower-roman' : 'decimal';
            const styles: string[] = [];
            if (indentLevel > 0) {
              styles.push(`margin-left: ${indentLevel * 1.5}rem`);
            }
            styles.push(`list-style-type: ${styleType}`);
            styles.push(`counter-set: list-item ${effectiveNum}`);
            innerOut.push(
              `<li value="${effectiveNum}" style="${styles.join('; ')};"><p>${inlineFormat(qNumMatch[3])}</p></li>`
            );
            continue;
          }

          closeQuoteList();
          currentPara.push(qLine);
        }

        flushPara();
        closeQuoteList();
        return innerOut.join('');
      };

      // Check if this blockquote is a GFM Alert / Obsidian Callout (e.g. > [!NOTE])
      const calloutMeta = quoteLines.length > 0 ? parseCalloutHeader(quoteLines[0]) : null;
      if (calloutMeta) {
        const innerHtml = renderQuoteBodyHtml(quoteLines.slice(1));
        const iconSvg = getCalloutSvgIcon(calloutMeta.type);
        output.push(
          `<div class="cme-callout cme-callout-${calloutMeta.type}" data-callout="${calloutMeta.type}">` +
            `<div class="cme-callout-title">` +
              `<span class="cme-callout-icon">${iconSvg}</span>` +
              `<span class="cme-callout-title-text">${inlineFormat(calloutMeta.title)}</span>` +
            `</div>` +
            (innerHtml.length > 0
              ? `<div class="cme-callout-content">${innerHtml}</div>`
              : '') +
          `</div>`
        );
        continue;
      }

      const quoteInnerHtml = renderQuoteBodyHtml(quoteLines);
      output.push('<blockquote>');
      if (quoteInnerHtml.length > 0) {
        output.push(quoteInnerHtml);
      } else {
        output.push('<p></p>');
      }
      output.push('</blockquote>');
      continue;
    } else {
      closeBlockquote();
    }

    // GFM Table block
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const nextTrimmed = lines[i + 1].trim();
      if (isTableDelimiterRow(nextTrimmed)) {
        closeList();
        closeBlockquote();

        const tableLines: string[] = [trimmed, nextTrimmed];
        let curIdx = i + 2;
        while (curIdx < lines.length) {
          const rowTrimmed = lines[curIdx].trim();
          if (!rowTrimmed.includes('|') || rowTrimmed.length === 0) {
            break;
          }
          tableLines.push(rowTrimmed);
          curIdx++;
        }

        const headerCells = splitTableRow(tableLines[0]);
        const alignments = parseTableAlignments(tableLines[1]);
        const dataRows = tableLines.slice(2).map((row) => splitTableRow(row));

        let tableHtml = '<table><thead><tr>';
        for (let colIdx = 0; colIdx < headerCells.length; colIdx++) {
          const align = alignments[colIdx];
          const alignAttr = align && align !== 'left' ? ` align="${align}" style="text-align: ${align};"` : '';
          tableHtml += `<th${alignAttr}>${inlineFormat(headerCells[colIdx])}</th>`;
        }
        tableHtml += '</tr></thead>';

        if (dataRows.length > 0) {
          tableHtml += '<tbody>';
          for (const rowCells of dataRows) {
            tableHtml += '<tr>';
            for (let colIdx = 0; colIdx < headerCells.length; colIdx++) {
              const align = alignments[colIdx];
              const alignAttr = align && align !== 'left' ? ` align="${align}" style="text-align: ${align};"` : '';
              tableHtml += `<td${alignAttr}>${inlineFormat(rowCells[colIdx] || '')}</td>`;
            }
            tableHtml += '</tr>';
          }
          tableHtml += '</tbody>';
        }
        tableHtml += '</table>';
        output.push(tableHtml);

        i = curIdx - 1;
        continue;
      }
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      closeList();
      const level = headingMatch[1].length;
      const rawHeading = headingMatch[2].trim();
      const slug = slugify(rawHeading);
      output.push(`<h${level} id="${slug}">${inlineFormat(rawHeading)}</h${level}>`);
      continue;
    }

    // Task List item: - [ ] or - [x] with optional indentation
    const taskMatch = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/);
    if (taskMatch) {
      if (inList !== 'taskList') {
        closeList(false);
        output.push('<ul data-type="taskList">');
        inList = 'taskList';
      }
      const indentLevel = getListLevel(taskMatch[1]);
      olCounters.delete(indentLevel);
      const checked = taskMatch[2].toLowerCase() === 'x';
      const indentStyle = indentLevel > 0 ? ` style="margin-left: ${indentLevel * 1.5}rem;"` : '';
      output.push(
        `<li data-type="taskItem" data-checked="${checked}"${indentStyle}><p>${inlineFormat(taskMatch[3])}</p></li>`
      );
      continue;
    }

    // Bullet List item: - or * or + with optional indentation
    const bulletMatch = line.match(/^(\s*)([-*+])\s+(.+)$/);
    if (bulletMatch) {
      if (inList !== 'ul') {
        closeList(false);
        output.push('<ul>');
        inList = 'ul';
      }
      const indentLevel = getListLevel(bulletMatch[1]);
      olCounters.delete(indentLevel);
      const styleType = indentLevel % 3 === 1 ? 'circle' : indentLevel % 3 === 2 ? 'square' : 'disc';
      const indentStyle = indentLevel > 0 ? ` style="margin-left: ${indentLevel * 1.5}rem; list-style-type: ${styleType};"` : '';
      output.push(`<li${indentStyle}><p>${inlineFormat(bulletMatch[3])}</p></li>`);
      continue;
    }

    // Numbered List item: 1. or 1) with optional indentation
    const numMatch = line.match(/^(\s*)(\d+)[.)]\s+(.+)$/);
    if (numMatch) {
      if (inList !== 'ol') {
        closeList(false);
        output.push('<ol>');
        inList = 'ol';
      }
      const indentLevel = getListLevel(numMatch[1]);
      const parsedNum = parseInt(numMatch[2], 10);
      const prevCount = olCounters.get(indentLevel) || 0;
      let effectiveNum: number;
      if (prevCount === 0) {
        effectiveNum = isNaN(parsedNum) ? 1 : parsedNum;
      } else if (!isNaN(parsedNum) && parsedNum > 1 && parsedNum !== prevCount) {
        effectiveNum = parsedNum;
      } else {
        effectiveNum = prevCount + 1;
      }
      olCounters.set(indentLevel, effectiveNum);

      const styleType = indentLevel % 3 === 1 ? 'lower-alpha' : indentLevel % 3 === 2 ? 'lower-roman' : 'decimal';
      const styles: string[] = [];
      if (indentLevel > 0) {
        styles.push(`margin-left: ${indentLevel * 1.5}rem`);
      }
      styles.push(`list-style-type: ${styleType}`);
      styles.push(`counter-set: list-item ${effectiveNum}`);
      output.push(`<li value="${effectiveNum}" style="${styles.join('; ')};"><p>${inlineFormat(numMatch[3])}</p></li>`);
      continue;
    }

    // Regular Paragraph
    closeList();
    output.push(`<p>${inlineFormat(line)}</p>`);
  }

  closeList();
  closeBlockquote();

  return output.length > 0 ? output.join('') : '<p></p>';
}
