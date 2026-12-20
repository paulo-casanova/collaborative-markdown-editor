export type ReaderFontMode = 'sans' | 'serif' | 'mono';
export type ReaderWidthMode = 'standard' | 'full';

export interface ReaderGlobalDefaults {
  fontMode: ReaderFontMode;
  widthMode: ReaderWidthMode;
}

export interface ReaderDocumentPreferences {
  fontMode?: ReaderFontMode;
  widthMode?: ReaderWidthMode;
  updatedAt?: number;
}

export const READER_DEFAULTS_STORAGE_KEY = 'cme_reader_defaults';
export const READER_DOC_PREFS_STORAGE_KEY = 'cme_reader_doc_prefs';
export const MAX_STORED_DOC_PREFS = 500;

export const DEFAULT_READER_PREFS: ReaderGlobalDefaults = {
  fontMode: 'serif',
  widthMode: 'standard',
};

function isValidFontMode(val: unknown): val is ReaderFontMode {
  return val === 'sans' || val === 'serif' || val === 'mono';
}

function isValidWidthMode(val: unknown): val is ReaderWidthMode {
  return val === 'standard' || val === 'full';
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // ignore storage access errors
  }
  return null;
}

function normalizeDocKey(key: string | undefined | null): string {
  if (!key) return '';
  return key.split('#')[0].trim();
}

export function getReaderGlobalDefaults(): ReaderGlobalDefaults {
  const storage = getStorage();
  if (!storage) return { ...DEFAULT_READER_PREFS };

  try {
    const raw = storage.getItem(READER_DEFAULTS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_READER_PREFS };
    const parsed = JSON.parse(raw);
    return {
      fontMode: isValidFontMode(parsed?.fontMode) ? parsed.fontMode : DEFAULT_READER_PREFS.fontMode,
      widthMode: isValidWidthMode(parsed?.widthMode) ? parsed.widthMode : DEFAULT_READER_PREFS.widthMode,
    };
  } catch {
    return { ...DEFAULT_READER_PREFS };
  }
}

export function setReaderGlobalDefaults(
  patch: Partial<ReaderGlobalDefaults>
): ReaderGlobalDefaults {
  const current = getReaderGlobalDefaults();
  const next: ReaderGlobalDefaults = {
    fontMode: isValidFontMode(patch.fontMode) ? patch.fontMode : current.fontMode,
    widthMode: isValidWidthMode(patch.widthMode) ? patch.widthMode : current.widthMode,
  };

  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(READER_DEFAULTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota/storage errors
    }
  }
  return next;
}

export function getAllReaderDocumentPreferences(): Record<string, ReaderDocumentPreferences> {
  const storage = getStorage();
  if (!storage) return {};

  try {
    const raw = storage.getItem(READER_DOC_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const clean: Record<string, ReaderDocumentPreferences> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!k || !v || typeof v !== 'object') continue;
      const entry = v as Record<string, unknown>;
      const sanitized: ReaderDocumentPreferences = {};
      if (isValidFontMode(entry.fontMode)) sanitized.fontMode = entry.fontMode;
      if (isValidWidthMode(entry.widthMode)) sanitized.widthMode = entry.widthMode;
      if (typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)) {
        sanitized.updatedAt = entry.updatedAt;
      }
      if (sanitized.fontMode !== undefined || sanitized.widthMode !== undefined) {
        clean[k] = sanitized;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function getReaderDocumentOverride(
  docKeys: Array<string | undefined | null>
): ReaderDocumentPreferences | null {
  const all = getAllReaderDocumentPreferences();
  for (const rawKey of docKeys) {
    const key = normalizeDocKey(rawKey);
    if (key && all[key]) {
      return all[key];
    }
  }
  return null;
}

export function getReaderPreferencesForDoc(
  docKeys: Array<string | undefined | null>
): ReaderGlobalDefaults {
  const defaults = getReaderGlobalDefaults();
  const override = getReaderDocumentOverride(docKeys);
  return {
    fontMode: override?.fontMode ?? defaults.fontMode,
    widthMode: override?.widthMode ?? defaults.widthMode,
  };
}

export function setReaderDocumentPreference(
  docKey: string | undefined | null,
  patch: Partial<Pick<ReaderDocumentPreferences, 'fontMode' | 'widthMode'>>
): ReaderDocumentPreferences | null {
  const key = normalizeDocKey(docKey);
  if (!key) return null;

  const all = getAllReaderDocumentPreferences();
  const existing = all[key] || {};
  const next: ReaderDocumentPreferences = {
    ...existing,
    updatedAt: Date.now(),
  };

  if (patch.fontMode !== undefined && isValidFontMode(patch.fontMode)) {
    next.fontMode = patch.fontMode;
  }
  if (patch.widthMode !== undefined && isValidWidthMode(patch.widthMode)) {
    next.widthMode = patch.widthMode;
  }

  all[key] = next;

  // Enforce bounded LRU size so localStorage never grows unbounded
  const keys = Object.keys(all);
  if (keys.length > MAX_STORED_DOC_PREFS) {
    keys.sort((a, b) => (all[a].updatedAt ?? 0) - (all[b].updatedAt ?? 0));
    const excess = keys.length - MAX_STORED_DOC_PREFS;
    for (let i = 0; i < excess; i++) {
      delete all[keys[i]];
    }
  }

  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(READER_DOC_PREFS_STORAGE_KEY, JSON.stringify(all));
    } catch {
      // ignore quota/storage errors
    }
  }

  return next;
}

export function clearReaderDocumentPreferences(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(READER_DOC_PREFS_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getReaderDocumentOverrideCount(): number {
  return Object.keys(getAllReaderDocumentPreferences()).length;
}
