import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  DEFAULT_READER_PREFS,
  MAX_STORED_DOC_PREFS,
  READER_DEFAULTS_STORAGE_KEY,
  READER_DOC_PREFS_STORAGE_KEY,
  getReaderGlobalDefaults,
  setReaderGlobalDefaults,
  getReaderPreferencesForDoc,
  setReaderDocumentPreference,
  clearReaderDocumentPreferences,
  getReaderDocumentOverrideCount,
  getAllReaderDocumentPreferences,
} from '../../src/utils/readerPreferences';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('Reader per-document preferences with global fallback', () => {
  let originalLocalStorage: any;

  beforeEach(() => {
    originalLocalStorage = (globalThis as any).localStorage;
    (globalThis as any).localStorage = createMemoryStorage();
  });

  afterEach(() => {
    (globalThis as any).localStorage = originalLocalStorage;
  });

  it('returns default serif + standard when nothing is stored', () => {
    expect(getReaderGlobalDefaults()).toEqual(DEFAULT_READER_PREFS);
    expect(getReaderPreferencesForDoc(['doc-1'])).toEqual({
      fontMode: 'serif',
      widthMode: 'standard',
    });
  });

  it('persists global defaults and applies them to uncustomized documents', () => {
    setReaderGlobalDefaults({ fontMode: 'sans', widthMode: 'full' });

    expect(getReaderGlobalDefaults()).toEqual({ fontMode: 'sans', widthMode: 'full' });
    expect(getReaderPreferencesForDoc(['doc-uncustomized'])).toEqual({
      fontMode: 'sans',
      widthMode: 'full',
    });
  });

  it('stores per-document overrides independently without affecting other documents', () => {
    setReaderDocumentPreference('doc-a', { fontMode: 'mono', widthMode: 'full' });
    setReaderDocumentPreference('doc-b', { fontMode: 'sans' });

    expect(getReaderPreferencesForDoc(['doc-a'])).toEqual({
      fontMode: 'mono',
      widthMode: 'full',
    });
    // doc-b only overrode fontMode, so widthMode inherits global default ('standard')
    expect(getReaderPreferencesForDoc(['doc-b'])).toEqual({
      fontMode: 'sans',
      widthMode: 'standard',
    });
    // doc-c has no overrides -> inherits global defaults
    expect(getReaderPreferencesForDoc(['doc-c'])).toEqual({
      fontMode: 'serif',
      widthMode: 'standard',
    });

    // Updating global default width updates doc-b's unset widthMode, but keeps doc-a's override
    setReaderGlobalDefaults({ widthMode: 'full' });
    expect(getReaderPreferencesForDoc(['doc-b'])).toEqual({
      fontMode: 'sans',
      widthMode: 'full',
    });
    setReaderGlobalDefaults({ widthMode: 'standard' });
    expect(getReaderPreferencesForDoc(['doc-a'])).toEqual({
      fontMode: 'mono',
      widthMode: 'full',
    });
  });

  it('resolves preference keys in priority order and strips URL hash fragments', () => {
    setReaderDocumentPreference('uuid-123', { widthMode: 'full' });
    setReaderDocumentPreference('specs/guide.md', { fontMode: 'sans' });

    // uuid-123 takes precedence over path fallback
    expect(getReaderPreferencesForDoc(['uuid-123#section-1', 'specs/guide.md'])).toEqual({
      fontMode: 'serif',
      widthMode: 'full',
    });

    // When uuid is not yet loaded, falls back to path key
    expect(getReaderPreferencesForDoc(['', 'specs/guide.md#intro'])).toEqual({
      fontMode: 'sans',
      widthMode: 'standard',
    });
  });

  it('safely ignores invalid or corrupt localStorage JSON', () => {
    localStorage.setItem(READER_DEFAULTS_STORAGE_KEY, '{not-valid-json');
    localStorage.setItem(READER_DOC_PREFS_STORAGE_KEY, JSON.stringify({ 'doc-x': { fontMode: 'comic-sans', widthMode: 'huge' } }));

    expect(getReaderGlobalDefaults()).toEqual(DEFAULT_READER_PREFS);
    expect(getReaderPreferencesForDoc(['doc-x'])).toEqual(DEFAULT_READER_PREFS);
    expect(getReaderDocumentOverrideCount()).toBe(0);
  });

  it('clears all per-document overrides while preserving global defaults', () => {
    setReaderGlobalDefaults({ fontMode: 'sans' });
    setReaderDocumentPreference('doc-1', { fontMode: 'mono', widthMode: 'full' });
    setReaderDocumentPreference('doc-2', { widthMode: 'full' });
    expect(getReaderDocumentOverrideCount()).toBe(2);

    clearReaderDocumentPreferences();
    expect(getReaderDocumentOverrideCount()).toBe(0);
    expect(getReaderGlobalDefaults()).toEqual({ fontMode: 'sans', widthMode: 'standard' });
    expect(getReaderPreferencesForDoc(['doc-1'])).toEqual({ fontMode: 'sans', widthMode: 'standard' });
  });

  it('bounds stored per-document preferences via LRU eviction', () => {
    const seed: Record<string, { fontMode: 'sans'; updatedAt: number }> = {};
    for (let i = 0; i < MAX_STORED_DOC_PREFS; i++) {
      seed[`doc-${i}`] = { fontMode: 'sans', updatedAt: i + 1 };
    }
    localStorage.setItem(READER_DOC_PREFS_STORAGE_KEY, JSON.stringify(seed));

    setReaderDocumentPreference('doc-newest', { fontMode: 'mono' });

    const all = getAllReaderDocumentPreferences();
    expect(Object.keys(all).length).toBe(MAX_STORED_DOC_PREFS);
    expect(all['doc-0']).toBeUndefined(); // oldest evicted
    expect(all['doc-newest']?.fontMode).toBe('mono');
  });
});
