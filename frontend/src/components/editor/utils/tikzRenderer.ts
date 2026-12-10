import { apiFetch, TOKEN_STORAGE_KEY } from '../../../api/client';

export type TikzThemeMode = 'invert' | 'paper';

export interface TikzFenceInfo {
  isTikz: boolean;
  theme: TikzThemeMode;
}

export interface TikzRenderOutput {
  hash: string;
  url: string;
  cached: boolean;
  isBlobUrl?: boolean;
}

export class TikzRenderError extends Error {
  constructor(
    message: string,
    public details: string = '',
    public status: number = 422
  ) {
    super(message);
    this.name = 'TikzRenderError';
  }
}

export function normalizeTikzSource(source: string): string {
  return source.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

export function parseTikzFenceInfo(rawInfo: string): TikzFenceInfo {
  const trimmed = (rawInfo || '').trim();
  const lower = trimmed.toLowerCase();
  if (lower !== 'tikz' && !lower.startsWith('tikz ')) {
    return { isTikz: false, theme: 'invert' };
  }
  const isPaper =
    /\btheme\s*=\s*(?:paper|light)\b/i.test(trimmed);
  return {
    isTikz: true,
    theme: isPaper ? 'paper' : 'invert',
  };
}

export function getTikzImageFilter(isDark: boolean, theme: TikzThemeMode): string {
  return isDark && theme === 'invert' ? 'invert(1) hue-rotate(180deg)' : 'none';
}

const MAX_CACHE_ENTRIES = 200;
const resultCache = new Map<string, TikzRenderOutput>();
const inFlight = new Map<string, Promise<TikzRenderOutput>>();

export function getCachedTikzResult(source: string): TikzRenderOutput | undefined {
  return resultCache.get(normalizeTikzSource(source));
}

export function clearTikzCache(): void {
  for (const entry of resultCache.values()) {
    if (entry.isBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(entry.url);
      } catch {
        // ignore
      }
    }
  }
  resultCache.clear();
  inFlight.clear();
}

function setCacheEntry(key: string, value: TikzRenderOutput): void {
  if (resultCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = resultCache.keys().next().value;
    if (oldestKey) {
      const oldest = resultCache.get(oldestKey);
      if (oldest?.isBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(oldest.url);
        } catch {
          // ignore
        }
      }
      resultCache.delete(oldestKey);
    }
  }
  resultCache.set(key, value);
}

async function resolveAuthenticatedSvgUrl(svgUrl: string): Promise<{ url: string; isBlobUrl: boolean }> {
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem(TOKEN_STORAGE_KEY) : null;
  if (!token || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { url: svgUrl, isBlobUrl: false };
  }

  // Fetch with Bearer header (hits browser immutable HTTP cache on reload) and convert to Blob URL
  // so <img> rendering works even when session cookies are not used.
  const res = await apiFetch(svgUrl, {
    method: 'GET',
    headers: { Accept: 'image/svg+xml' },
  });
  if (!res.ok) {
    return { url: svgUrl, isBlobUrl: false };
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  return { url: objectUrl, isBlobUrl: true };
}

export async function renderTikzDiagram(source: string): Promise<TikzRenderOutput> {
  const normalized = normalizeTikzSource(source);
  if (!normalized) {
    throw new TikzRenderError('TikZ source is empty', '', 400);
  }

  const cached = resultCache.get(normalized);
  if (cached) {
    return cached;
  }

  const pending = inFlight.get(normalized);
  if (pending) {
    return pending;
  }

  const promise = (async (): Promise<TikzRenderOutput> => {
    const response = await apiFetch('/api/v1/tikz/render', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ source: normalized }),
    });

    if (!response.ok) {
      let errMsg = `TikZ render failed (HTTP ${response.status})`;
      let details = '';
      try {
        const errJson = await response.json();
        if (errJson?.error) errMsg = String(errJson.error);
        if (errJson?.details) details = String(errJson.details);
      } catch {
        // non-JSON error body
      }
      throw new TikzRenderError(errMsg, details, response.status);
    }

    const data = (await response.json()) as { hash: string; url: string; cached?: boolean };
    if (!data?.url || !data?.hash) {
      throw new TikzRenderError('Malformed response from TikZ renderer', '', 502);
    }

    const resolved = await resolveAuthenticatedSvgUrl(data.url);
    const output: TikzRenderOutput = {
      hash: data.hash,
      url: resolved.url,
      cached: Boolean(data.cached),
      isBlobUrl: resolved.isBlobUrl,
    };
    setCacheEntry(normalized, output);
    return output;
  })();

  inFlight.set(normalized, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(normalized);
  }
}
