import { describe, it, expect } from 'vitest';
import {
  DEFAULT_APP_TITLE,
  buildDocumentUrl,
  extractEditorRouteId,
  extractReaderRouteTarget,
  formatBrowserTabTitle,
  getDocumentDisplayTitle,
  getErrorBoundaryKey,
  isPathnameForDocument,
  slugifyDocumentTitle,
} from '../../src/utils/documentUrl';

const SAMPLE_UUID = '7027d704-5d9c-4835-ab35-3b999cf3a568';

describe('Document URL slugs, Stack Overflow-style routing, and browser tab titles', () => {
  describe('slugifyDocumentTitle', () => {
    it('creates clean lowercase hyphenated slugs from titles', () => {
      expect(slugifyDocumentTitle('Architecture Overview')).toBe('architecture-overview');
      expect(slugifyDocumentTitle('API v2.0: Auth & Permissions!')).toBe('api-v2-0-auth-permissions');
      expect(slugifyDocumentTitle('  Multiple   Spaces---Here  ')).toBe('multiple-spaces-here');
    });

    it('strips markdown/bundle extensions and diacritics while preserving Unicode letters', () => {
      expect(slugifyDocumentTitle('design-spec.md')).toBe('design-spec');
      expect(slugifyDocumentTitle('handbook.bundle')).toBe('handbook');
      expect(slugifyDocumentTitle('Café & Résumé')).toBe('cafe-resume');
      expect(slugifyDocumentTitle('設計ドキュメント')).toBe('設計ドキュメント');
    });

    it('caps slug length cleanly without trailing hyphens', () => {
      const longTitle = 'a'.repeat(120);
      expect(slugifyDocumentTitle(longTitle).length).toBeLessThanOrEqual(80);
      expect(slugifyDocumentTitle('word '.repeat(30)).endsWith('-')).toBe(false);
    });

    it('returns empty string for empty or punctuation-only titles', () => {
      expect(slugifyDocumentTitle('')).toBe('');
      expect(slugifyDocumentTitle('   ')).toBe('');
      expect(slugifyDocumentTitle('???!!!')).toBe('');
      expect(slugifyDocumentTitle(undefined)).toBe('');
    });
  });

  describe('getDocumentDisplayTitle', () => {
    it('prefers explicit title and falls back to extensionless path basename', () => {
      expect(getDocumentDisplayTitle('My Spec', 'specs/other.md')).toBe('My Spec');
      expect(getDocumentDisplayTitle('', 'specs/architecture.md')).toBe('architecture');
      expect(getDocumentDisplayTitle(undefined, 'guides/onboarding.bundle')).toBe('onboarding');
    });
  });

  describe('buildDocumentUrl', () => {
    it('builds Stack Overflow-style URLs with title slug for editor and reader UUIDs', () => {
      expect(buildDocumentUrl('documents', SAMPLE_UUID, 'Architecture Overview')).toBe(
        `/documents/${SAMPLE_UUID}/architecture-overview`
      );
      expect(buildDocumentUrl('docs', SAMPLE_UUID, 'Architecture Overview', 'overview')).toBe(
        `/docs/${SAMPLE_UUID}/architecture-overview#overview`
      );
      expect(buildDocumentUrl('docs', SAMPLE_UUID, 'Architecture Overview', '#overview')).toBe(
        `/docs/${SAMPLE_UUID}/architecture-overview#overview`
      );
    });

    it('omits slug when title is empty or for directory links', () => {
      expect(buildDocumentUrl('documents', SAMPLE_UUID, '')).toBe(`/documents/${SAMPLE_UUID}`);
      expect(buildDocumentUrl('documents', 'dir:specs/sub', 'sub')).toBe('/documents/dir:specs/sub');
      expect(buildDocumentUrl('docs', 'dir:specs/sub', 'sub')).toBe('/documents/dir:specs/sub');
    });

    it('does not append a slug for non-UUID reader targets so workspace paths stay unambiguous', () => {
      expect(buildDocumentUrl('docs', 'specs/architecture.md', 'Architecture')).toBe(
        '/docs/specs/architecture.md'
      );
    });
  });

  describe('extractEditorRouteId', () => {
    it('extracts document ID and ignores any trailing slug segments', () => {
      expect(extractEditorRouteId(undefined, SAMPLE_UUID)).toBe(SAMPLE_UUID);
      expect(extractEditorRouteId(undefined, `${SAMPLE_UUID}/architecture-overview`)).toBe(SAMPLE_UUID);
      expect(extractEditorRouteId(undefined, `${SAMPLE_UUID}/wrong-old-slug/extra`)).toBe(SAMPLE_UUID);
      expect(extractEditorRouteId(SAMPLE_UUID, 'some-slug')).toBe(SAMPLE_UUID);
    });

    it('preserves directory IDs with slashes and by-path routes', () => {
      expect(extractEditorRouteId(undefined, 'dir:specs/nested/folder')).toBe('dir:specs/nested/folder');
      expect(extractEditorRouteId(undefined, 'by-path')).toBe('by-path');
      expect(extractEditorRouteId(undefined, 'by-path/extra')).toBe('by-path');
    });
  });

  describe('extractReaderRouteTarget', () => {
    it('extracts UUID and ignores any trailing title slug after the UUID', () => {
      expect(extractReaderRouteTarget(null, SAMPLE_UUID, undefined)).toBe(SAMPLE_UUID);
      expect(extractReaderRouteTarget(null, undefined, `${SAMPLE_UUID}/architecture-overview`)).toBe(SAMPLE_UUID);
      expect(extractReaderRouteTarget(null, undefined, `${SAMPLE_UUID}/any-old-title/extra`)).toBe(SAMPLE_UUID);
    });

    it('preserves relative workspace paths when the first segment is not a UUID', () => {
      expect(extractReaderRouteTarget(null, undefined, 'specs/architecture.md')).toBe(
        'specs/architecture.md'
      );
      expect(extractReaderRouteTarget('specs/architecture.md', 'by-path', undefined)).toBe(
        'specs/architecture.md'
      );
    });
  });

  describe('isPathnameForDocument', () => {
    it('matches document routes both with and without trailing title slugs', () => {
      expect(isPathnameForDocument(`/documents/${SAMPLE_UUID}`, SAMPLE_UUID)).toBe(true);
      expect(isPathnameForDocument(`/documents/${SAMPLE_UUID}/my-title`, SAMPLE_UUID)).toBe(true);
      expect(isPathnameForDocument(`/docs/${SAMPLE_UUID}`, SAMPLE_UUID)).toBe(true);
      expect(isPathnameForDocument(`/docs/${SAMPLE_UUID}/my-title`, SAMPLE_UUID)).toBe(true);
      expect(isPathnameForDocument(`/doc/${SAMPLE_UUID}/my-title`, SAMPLE_UUID)).toBe(true);
      expect(isPathnameForDocument(`/d/${SAMPLE_UUID}/my-title`, SAMPLE_UUID)).toBe(true);
      expect(isPathnameForDocument(`/documents/${SAMPLE_UUID}0`, SAMPLE_UUID)).toBe(false);
      expect(isPathnameForDocument('/tasks', SAMPLE_UUID)).toBe(false);
    });
  });

  describe('getErrorBoundaryKey', () => {
    it('returns the same key for bare UUID and slugged reader URLs to prevent remounts', () => {
      expect(getErrorBoundaryKey(`/docs/${SAMPLE_UUID}`)).toBe(`reader:${SAMPLE_UUID}`);
      expect(getErrorBoundaryKey(`/docs/${SAMPLE_UUID}/architecture-overview`)).toBe(`reader:${SAMPLE_UUID}`);
      expect(getErrorBoundaryKey(`/docs/${SAMPLE_UUID}/renamed-title`)).toBe(`reader:${SAMPLE_UUID}`);
    });

    it('keeps editor routes on a shared workspace key', () => {
      expect(getErrorBoundaryKey(`/documents/${SAMPLE_UUID}`)).toBe('editor-workspace');
      expect(getErrorBoundaryKey(`/documents/${SAMPLE_UUID}/architecture-overview`)).toBe('editor-workspace');
      expect(getErrorBoundaryKey(`/doc/${SAMPLE_UUID}/foo`)).toBe('editor-workspace');
    });
  });

  describe('formatBrowserTabTitle', () => {
    it('puts the document or page name first so multiple browser tabs are easy to tell apart', () => {
      expect(formatBrowserTabTitle('Architecture Overview')).toBe('Architecture Overview — CME');
      expect(formatBrowserTabTitle('Dashboard')).toBe('Dashboard — CME');
      expect(formatBrowserTabTitle('  Trimmed Title  ')).toBe('Trimmed Title — CME');
    });

    it('falls back to the default app title when no title is available', () => {
      expect(formatBrowserTabTitle('')).toBe(DEFAULT_APP_TITLE);
      expect(formatBrowserTabTitle(null)).toBe(DEFAULT_APP_TITLE);
      expect(formatBrowserTabTitle(undefined)).toBe(DEFAULT_APP_TITLE);
    });
  });
});
