import { describe, it, expect } from 'vitest';
import { computePathMatchRanges } from '../../src/components/search/SearchModal';

function extractMatchedSlices(path: string, query: string): string[] {
  return computePathMatchRanges(path, query).map(([s, e]) => path.slice(s, e));
}

describe('SearchModal partial path match highlighting', () => {
  it('highlights foo/bar across exact, partial, and nested paths', () => {
    expect(extractMatchedSlices('foo/bar.md', 'foo/bar')).toEqual(['foo', 'bar']);
    expect(extractMatchedSlices('myfoo/mybar.md', 'foo/bar')).toEqual(['foo', 'bar']);
    expect(extractMatchedSlices('myfoobar/foobar.md', 'foo/bar')).toEqual(['foo', 'bar']);
    expect(extractMatchedSlices('a/myfoo/sub/mybar.md', 'foo/bar')).toEqual(['foo', 'bar']);
  });

  it('matches case-insensitively and preserves original slice indices', () => {
    const path = 'MyFooDir/MyBarDoc.md';
    const ranges = computePathMatchRanges(path, 'foo/bar');
    expect(ranges).toEqual([
      [2, 5],
      [11, 14],
    ]);
    expect(ranges.map(([s, e]) => path.slice(s, e))).toEqual(['Foo', 'Bar']);
  });

  it('returns empty ranges when path order or slash structure does not match', () => {
    expect(computePathMatchRanges('foobar.md', 'foo/bar')).toEqual([]);
    expect(computePathMatchRanges('bar/foo.md', 'foo/bar')).toEqual([]);
    expect(computePathMatchRanges('foo_bar/baz.md', 'foo/bar')).toEqual([]);
  });

  it('handles leading slashes, trailing slashes, and single-segment queries', () => {
    expect(extractMatchedSlices('foo/bar.md', '/foo/bar')).toEqual(['foo', 'bar']);
    expect(extractMatchedSlices('myfoo/bar.md', 'foo/')).toEqual(['foo']);
    expect(computePathMatchRanges('myfoo.md', 'foo/')).toEqual([]);
    expect(extractMatchedSlices('docs/guide.md', 'guide')).toEqual(['guide']);
  });
});
