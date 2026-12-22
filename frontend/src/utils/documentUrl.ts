export const DEFAULT_APP_TITLE = 'Collaborative Markdown Editor (CME)';
export const APP_TITLE_SUFFIX = 'CME';

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value?: string | null): boolean {
  if (!value) return false;
  return UUID_PATTERN.test(value.trim());
}

/**
 * Derive a clean human-readable document title from a document's title and/or path.
 */
export function getDocumentDisplayTitle(
  title?: string | null,
  path?: string | null
): string {
  const trimmedTitle = (title || '').trim();
  if (trimmedTitle) return trimmedTitle;

  const trimmedPath = (path || '').trim().replace(/\/+$/, '');
  if (!trimmedPath) return '';
  const basename = trimmedPath.split('/').pop() || trimmedPath;
  return basename.replace(/\.(md|bundle)$/i, '').trim();
}

/**
 * Convert a document title into a URL-safe, Stack Overflow-style slug.
 * e.g. "Architecture Overview (v2)" -> "architecture-overview-v2"
 */
export function slugifyDocumentTitle(title?: string | null, maxLength = 80): string {
  const raw = (title || '').trim();
  if (!raw) return '';

  const withoutExt = raw.replace(/\.(md|bundle)$/i, '');
  const normalized = withoutExt
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase();

  let slug = normalized
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');

  if (slug.length > maxLength) {
    slug = slug.slice(0, maxLength).replace(/-+$/g, '');
  }

  return slug;
}

/**
 * Build a canonical document (or directory) route URL, appending an optional
 * Stack Overflow-style title slug after the document ID:
 *   /docs/<id>/<title-slug>#hash
 *   /documents/<id>/<title-slug>#hash
 */
export function buildDocumentUrl(
  mode: 'documents' | 'docs',
  id: string,
  title?: string | null,
  hash?: string | null
): string {
  const normalizedHash = hash
    ? hash.startsWith('#')
      ? hash
      : `#${hash}`
    : '';

  if (!id) {
    return `/${mode}${normalizedHash}`;
  }

  if (id.startsWith('dir:')) {
    return `/documents/${id}${normalizedHash}`;
  }

  // In /docs/*, multi-segment non-UUID paths represent workspace file paths (e.g. /docs/specs/arch.md),
  // so only append a Stack Overflow-style title slug after UUID document IDs in reader mode.
  if (mode === 'docs' && !isUuid(id)) {
    return `/docs/${id}${normalizedHash}`;
  }

  const slug = slugifyDocumentTitle(title);
  const slugSegment = slug ? `/${encodeURIComponent(slug)}` : '';
  return `/${mode}/${id}${slugSegment}${normalizedHash}`;
}

/**
 * Extract the document or directory ID from an EditorPage route (/documents/*, /doc/:id/*, /d/:id/*).
 * Any trailing slug segments after the document ID are ignored.
 */
export function extractEditorRouteId(
  idParam?: string,
  wildcard?: string
): string | undefined {
  if (idParam) {
    return idParam;
  }
  if (!wildcard) {
    return undefined;
  }
  const cleaned = wildcard.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned) {
    return undefined;
  }
  if (cleaned === 'by-path' || cleaned.startsWith('by-path/')) {
    return 'by-path';
  }
  if (cleaned.startsWith('dir:')) {
    return cleaned;
  }
  return cleaned.split('/')[0];
}

/**
 * Extract the document target (UUID or workspace path) from a ReaderPage route
 * (/docs/by-path?path=..., /docs/:id, /docs/:id/<ignored-slug>, /docs/<path>).
 * When the first path segment is a UUID, any trailing slug segments are ignored.
 */
export function extractReaderRouteTarget(
  pathParam: string | null,
  idParam?: string,
  wildcard?: string
): string {
  if (pathParam) {
    return pathParam;
  }
  if (idParam && idParam !== 'by-path') {
    return idParam;
  }
  if (!wildcard) {
    return '';
  }
  const cleaned = wildcard.replace(/^\/+/, '');
  if (!cleaned) {
    return '';
  }
  const firstSegment = cleaned.split('/')[0];
  if (isUuid(firstSegment)) {
    return firstSegment;
  }
  return cleaned;
}

/**
 * Check whether a URL pathname points to a given document ID (with or without a trailing title slug).
 */
export function isPathnameForDocument(pathname: string, docId: string): boolean {
  if (!pathname || !docId) return false;
  const prefixes = ['/documents/', '/docs/', '/doc/', '/d/'];
  for (const prefix of prefixes) {
    if (pathname.startsWith(prefix)) {
      const rest = pathname.slice(prefix.length);
      if (rest === docId || rest.startsWith(`${docId}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Compute a stable ErrorBoundary key so canonicalizing a UUID URL by adding/updating
 * its title slug does not unmount and remount the active page.
 */
export function getErrorBoundaryKey(pathname: string): string {
  if (
    pathname.startsWith('/documents') ||
    pathname.startsWith('/doc/') ||
    pathname.startsWith('/d/')
  ) {
    return 'editor-workspace';
  }
  if (pathname.startsWith('/docs/')) {
    const rest = pathname.slice('/docs/'.length).replace(/^\/+/, '');
    const firstSegment = rest.split('/')[0];
    if (isUuid(firstSegment)) {
      return `reader:${firstSegment}`;
    }
  }
  return pathname;
}

/**
 * Format the browser tab title with the active document/page name first so multiple
 * open browser tabs are immediately distinguishable.
 */
export function formatBrowserTabTitle(title?: string | null): string {
  const trimmed = (title || '').trim();
  if (!trimmed) {
    return DEFAULT_APP_TITLE;
  }
  return `${trimmed} — ${APP_TITLE_SUFFIX}`;
}
