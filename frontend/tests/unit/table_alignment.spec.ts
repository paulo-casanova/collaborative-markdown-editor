import { describe, it, expect } from 'vitest';
import {
  parseMarkdownTable,
  formatMarkdownTable,
  setColumnAlignment,
  addColumn,
  deleteColumn,
  moveColumn,
  type TableData,
} from '../../src/utils/tableUtils';

describe('Table Column Alignment and Normalization', () => {
  const sampleTableMarkdown = [
    '| Col A | Col B | Col C |',
    '| :--- | :---: | ---: |',
    '| a1 | b1 | c1 |',
    '| a2 | b2 | c2 |',
  ].join('\n');

  it('parses column alignments correctly from delimiter row', () => {
    const data = parseMarkdownTable(sampleTableMarkdown);
    expect(data).not.toBeNull();
    expect(data!.alignments).toEqual(['left', 'center', 'right']);
  });

  it('allows cycling alignment across all columns: left, middle, right', () => {
    let data = parseMarkdownTable(sampleTableMarkdown)!;

    // Cycle Col A (index 0): left -> center
    data = setColumnAlignment(data, 0, 'center');
    expect(data.alignments[0]).toBe('center');

    // Cycle Col B (index 1): center -> right
    data = setColumnAlignment(data, 1, 'right');
    expect(data.alignments[1]).toBe('right');

    // Cycle Col C (index 2): right -> left
    data = setColumnAlignment(data, 2, 'left');
    expect(data.alignments[2]).toBe('left');

    const formatted = formatMarkdownTable(data);
    const reparsed = parseMarkdownTable(formatted);
    expect(reparsed?.alignments).toEqual(['center', 'right', 'left']);
  });

  it('handles tables where alignments array length is shorter than headers (missing delimiter alignments)', () => {
    const sparseData: TableData = {
      headers: ['Col 1', 'Col 2', 'Col 3', 'Col 4'],
      alignments: ['left'], // Only 1 alignment provided
      rows: [['a', 'b', 'c', 'd']],
    };

    // Setting alignment on column 2 (index 2) must not leave holes/empty slots
    const updated = setColumnAlignment(sparseData, 2, 'center');
    expect(updated.alignments.length).toBe(4);
    expect(updated.alignments).toEqual(['left', 'left', 'center', 'left']);

    // Formatting must not produce invalid delimiter row
    const formatted = formatMarkdownTable(updated);
    expect(formatted).toContain('| :---- | :---- | :---: | :---- |');

    const reparsed = parseMarkdownTable(formatted);
    expect(reparsed?.alignments).toEqual(['left', 'left', 'center', 'left']);
  });

  it('handles formatMarkdownTable when alignments length is longer than headers without throwing NaN error', () => {
    const excessData: TableData = {
      headers: ['Col 1', 'Col 2'],
      alignments: ['center', 'right', 'center', 'right'], // Excess alignments
      rows: [['1', '2']],
    };

    // Before fix, this would throw RangeError: Invalid count value: NaN
    expect(() => formatMarkdownTable(excessData)).not.toThrow();
    const formatted = formatMarkdownTable(excessData);
    const reparsed = parseMarkdownTable(formatted);
    expect(reparsed?.headers).toEqual(['Col 1', 'Col 2']);
    expect(reparsed?.alignments).toEqual(['center', 'right']);
  });

  it('preserves alignment across addColumn, deleteColumn, and moveColumn operations', () => {
    let data = parseMarkdownTable(sampleTableMarkdown)!;
    expect(data.alignments).toEqual(['left', 'center', 'right']);

    // Add column between B and C (at index 2)
    data = addColumn(data, 2, 'Col B2');
    expect(data.headers).toEqual(['Col A', 'Col B', 'Col B2', 'Col C']);
    expect(data.alignments).toEqual(['left', 'center', 'left', 'right']);

    // Set alignment on newly added column
    data = setColumnAlignment(data, 2, 'center');
    expect(data.alignments).toEqual(['left', 'center', 'center', 'right']);

    // Move column C (index 3) to left
    data = moveColumn(data, 3, 'left');
    expect(data.headers).toEqual(['Col A', 'Col B', 'Col C', 'Col B2']);
    expect(data.alignments).toEqual(['left', 'center', 'right', 'center']);

    // Delete column B (index 1)
    data = deleteColumn(data, 1);
    expect(data.headers).toEqual(['Col A', 'Col C', 'Col B2']);
    expect(data.alignments).toEqual(['left', 'right', 'center']);

    // Format and reparse to ensure roundtrip fidelity
    const formatted = formatMarkdownTable(data);
    const reparsed = parseMarkdownTable(formatted);
    expect(reparsed?.alignments).toEqual(['left', 'right', 'center']);
  });

  it('ignores invalid column index without mutating data', () => {
    const data = parseMarkdownTable(sampleTableMarkdown)!;
    const same1 = setColumnAlignment(data, -1, 'center');
    expect(same1).toBe(data);

    const same2 = setColumnAlignment(data, 99, 'center');
    expect(same2).toBe(data);
  });
});
