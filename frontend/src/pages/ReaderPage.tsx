import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { useParams, Link, useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  ArrowLeft,
  ArrowRight,
  Edit3,
  MessageSquare,
  AlertCircle,
  Maximize2,
  Minimize2,
  Copy,
  Check,
  Link2,
  Trash2,
  Pencil,
  GitPullRequest,
  RotateCw,
  Sparkles,
  History,
  Lock,
  FolderTree,
  Archive,
  Search,
  X,
} from 'lucide-react';
import { ReaderFindBar } from '../components/reader/ReaderFindBar';
import { useNavigationStore } from '../stores/navigationStore';
import katex from 'katex';
import hljs from 'highlight.js';

try {
  hljs.registerAliases(['udiff'], { languageName: 'diff' });
} catch {
  // ignore
}
import * as Y from 'yjs';
import { fetchCurrentUser } from '../api/auth';
import { fetchNodePermissions } from '../api/permissions';
import { useReviewStore } from '../stores/reviewStore';
import {
  createDualAnchor,
  reconcileAnchor,
  findMarkdownSelection,
  stripMarkdownFormatting,
} from '../review/textAnchoring';
import { applyUnifiedDiff, computeReplacementChange } from '../utils/diffPatcher';
import { NewCommentModal } from '../components/review/NewCommentModal';
import { NewSuggestionModal } from '../components/review/NewSuggestionModal';
import {
  buildDocumentUrl,
  extractReaderRouteTarget,
  getDocumentDisplayTitle,
  isPathnameForDocument,
  isUuid,
} from '../utils/documentUrl';
import { DocumentHistoryModal } from '../components/history/DocumentHistoryModal';
import {
  fetchDocument,
  fetchDocumentByPath,
  fetchDocumentRevisions,
  fetchDocumentRevision,
  findWorkspacePath,
  getWorkspaceFileUrl,
  isMarkdownPath,
  updateDocument,
  type DocumentRevisionSummary,
} from '../api/documents';
import { computeRevisionDiffSuggestions } from '../utils/revisionDiff';
import {
  acceptSuggestion,
  rejectSuggestion,
  archiveSuggestion,
  replyComment,
  updateComment,
  updateCommentStatus,
  deleteComment,
  fetchDocumentComments,
  fetchDocumentSuggestions,
} from '../api/reviews';
import type { CommentRecord, SuggestionRecord } from '../review/types';
import { parseMarkdownToHtml } from '../utils/markdownToHtml';
import { parseCalloutHeader, getCalloutReactIcon } from '../utils/calloutUtils';
import { useUIStore } from '../stores/uiStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useThemeStore } from '../stores/themeStore';
import { DialogSidecar } from '../components/dialog/DialogSidecar';
import { ReviewSidebar } from '../components/review/ReviewSidebar';
import { LlmBadge } from '../components/common/LlmBadge';
import { useDialogStore } from '../stores/dialogStore';
import {
  DocumentOutline,
  extractHeadingsFromMarkdown,
  slugify,
  findHeadingElement,
} from '../components/navigation/DocumentOutline';
import { renderMermaidSvg } from '../components/editor/utils/mermaidRenderer';
import {
  renderTikzDiagram,
  getCachedTikzResult,
  parseTikzFenceInfo,
  TikzRenderError,
  TikzThemeMode,
} from '../components/editor/utils/tikzRenderer';
import { parseGanttMarkdown } from '../utils/ganttParser';
import { renderVegaGantt, copyGanttAsPng } from '../components/editor/utils/vegaGanttTemplate';
import {
  validateLinkTarget,
  isExternalUrl,
  stripHeadingNumberPrefix,
  subscribeLinkValidation,
  extractDocumentHeadings,
  matchesHeadingTarget,
} from '../utils/linkValidator';
import { parsePillSyntax, resolvePillStyle } from '../utils/pillUtils';
import { parseImageDimensionAndAlt, getImageStyles, parseImageTarget } from '../utils/imageDimensions';
import { splitTableRow, parseTableAlignments } from '../utils/tableUtils';
import {
  type ReaderFontMode,
  type ReaderWidthMode,
  getReaderPreferencesForDoc,
  setReaderDocumentPreference,
} from '../utils/readerPreferences';

type FontMode = ReaderFontMode;
type WidthMode = ReaderWidthMode;

const EMPTY_COMMENTS: CommentRecord[] = [];
const EMPTY_SUGGESTIONS: SuggestionRecord[] = [];
const EMPTY_REVISIONS: DocumentRevisionSummary[] = [];

export async function refreshReaderDocumentQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  documentId: string | undefined,
  refetchDoc: () => Promise<unknown>
): Promise<void> {
  await Promise.all([
    refetchDoc(),
    documentId
      ? Promise.all([
          queryClient.invalidateQueries({ queryKey: ['reader-comments', documentId] }),
          queryClient.refetchQueries({ queryKey: ['reader-comments', documentId] }),
          queryClient.invalidateQueries({ queryKey: ['reader-suggestions', documentId] }),
          queryClient.refetchQueries({ queryKey: ['reader-suggestions', documentId] }),
          queryClient.invalidateQueries({ queryKey: ['document-revisions', documentId] }),
          queryClient.refetchQueries({ queryKey: ['document-revisions', documentId] }),
          queryClient.invalidateQueries({ queryKey: ['document-revision', documentId] }),
        ])
      : Promise.resolve(),
  ]);
}

export function computeCommentsSignature(comments: CommentRecord[] = []): string {
  if (!comments || comments.length === 0) return '';
  return comments
    .map((c) => {
      const replyParts = (c.replies || [])
        .map((r) => `${r.id}:${r.status || 'OPEN'}:${r.updated_at || r.created_at || ''}:${r.content || ''}`)
        .sort()
        .join(';');
      return `${c.id}:${c.status || 'OPEN'}:${c.updated_at || c.created_at || ''}:${c.content || ''}[${replyParts}]`;
    })
    .sort()
    .join('|');
}

export function computeSuggestionsSignature(suggestions: SuggestionRecord[] = []): string {
  if (!suggestions || suggestions.length === 0) return '';
  return suggestions
    .map((s) => `${s.id}:${s.status || 'PENDING'}:${s.resolved_at || s.created_at || ''}:${s.suggested_text || ''}`)
    .sort()
    .join('|');
}

export interface ReaderSuggestionCardProps {
  suggestion: SuggestionRecord;
  onAccept?: (id: string) => void;
  onReject?: (id: string) => void;
  onArchive?: (id: string) => void;
}

export const ReaderSuggestionCard: React.FC<ReaderSuggestionCardProps> = ({
  suggestion: sugg,
  onAccept,
  onReject,
  onArchive,
}) => {
  const isRevisionDiff = sugg.status === 'REVISION_DIFF';
  const statusLower = (sugg.status || '').toLowerCase();
  const isPending = statusLower === 'pending';
  const isAccepted = statusLower === 'accepted';
  const isArchived = statusLower === 'archived';
  const author = sugg.author || {
    id: '',
    username: 'Reviewer',
    display_name: 'Reviewer',
    avatar_color: '#10b981',
  };
  const authorName = author.display_name || author.username || (isRevisionDiff ? 'Next Revision' : 'Reviewer');
  const authorColor = author.avatar_color || (isRevisionDiff ? '#8b5cf6' : '#10b981');
  const initials = authorName.slice(0, 2).toUpperCase();

  return (
    <div
      key={sugg.id}
      className={`rounded-lg border-y border-r border-cme-border-base bg-cme-bg-surface overflow-hidden shadow-sm border-l-4 my-2.5 not-prose ${
        isRevisionDiff
          ? 'border-l-indigo-500'
          : isAccepted
          ? 'border-l-emerald-500'
          : isPending
          ? 'border-l-amber-500'
          : 'border-l-rose-500'
      }`}
      data-testid="suggestion-item"
      data-suggestion-id={sugg.id}
      data-is-revision-diff={isRevisionDiff ? 'true' : 'false'}
    >
      {/* Diff Header */}
      <div className="flex items-center justify-between px-2.5 py-1 bg-cme-bg-subtle/80 border-b border-cme-border-base text-xs min-h-[26px]">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full text-white font-bold text-[8px] flex-shrink-0"
            style={{ backgroundColor: authorColor }}
          >
            {initials}
          </span>
          <span className="font-medium text-cme-text-base text-[11px] truncate max-w-[120px]">{authorName}</span>
          <LlmBadge model={sugg.llm_model} />
          <span className="text-[10px] text-cme-text-muted whitespace-nowrap">
            • {new Date(sugg.created_at).toLocaleDateString()}
          </span>
          <span
            className={`px-1 py-0.2 rounded text-[9px] font-medium whitespace-nowrap ${
              isRevisionDiff
                ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20'
                : isAccepted
                ? 'bg-emerald-500/10 text-emerald-500 border border-emerald-500/20'
                : isPending
                ? 'bg-amber-500/10 text-amber-500 border border-amber-500/20'
                : 'bg-rose-500/10 text-rose-500 border border-rose-500/20'
            }`}
          >
            {isRevisionDiff ? 'Next Rev Diff' : sugg.status}
          </span>
        </div>
        {!isRevisionDiff && !isArchived && (
          <div className="flex items-center gap-1 flex-shrink-0">
            {isPending && (
              <>
                <button
                  type="button"
                  onClick={() => onAccept?.(sugg.id)}
                  className="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white font-medium text-[11px] leading-tight flex items-center gap-1 transition-all shadow-xs cursor-pointer"
                  data-testid="accept-suggestion-btn"
                >
                  ✓ Accept
                </button>
                <button
                  type="button"
                  onClick={() => onReject?.(sugg.id)}
                  className="px-2 py-0.5 rounded bg-rose-500/10 hover:bg-rose-500/20 active:scale-95 text-rose-600 dark:text-rose-400 font-medium text-[11px] leading-tight flex items-center gap-1 border border-rose-500/30 transition-all cursor-pointer"
                  data-testid="reject-suggestion-btn"
                >
                  ✕ Reject
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => onArchive?.(sugg.id)}
              className="p-1 text-cme-text-muted hover:text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-950/40 rounded transition-colors cursor-pointer"
              title="Archive suggestion"
              data-testid="archive-suggestion-btn"
            >
              <Archive className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Unified Diff Block */}
      <div className="font-mono text-xs divide-y divide-cme-border-base/30 bg-cme-bg-surface select-text cursor-text">
        {Boolean(sugg.original_text) && (
          <div className="diff-deletion flex items-start gap-2 px-2.5 py-1 bg-rose-500/10 text-rose-700 dark:text-rose-300 border-l-4 border-rose-500">
            <span className="select-none font-bold text-rose-500 flex-shrink-0">-</span>
            <span className="line-through whitespace-pre-wrap break-all leading-relaxed select-text cursor-text">
              {sugg.original_text}
            </span>
          </div>
        )}
        {Boolean(sugg.suggested_text) && (
          <div className="diff-addition flex items-start gap-2 px-2.5 py-1 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-l-4 border-emerald-500">
            <span className="select-none font-bold text-emerald-500 flex-shrink-0">+</span>
            <span className="whitespace-pre-wrap break-all leading-relaxed select-text cursor-text">
              {sugg.suggested_text}
            </span>
          </div>
        )}
      </div>
    </div>
  );
};

export const ReaderPage: React.FC = () => {
  const params = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const wildcard = params['*'];
  const idParam = params.id;
  const pathParam = searchParams.get('path');
  const rawTarget = extractReaderRouteTarget(pathParam, idParam, wildcard);

  const { setBreadcrumbs, setViewMode, dialogSidecarOpen, toggleDialogSidecar, triggerRevealInFileTree } = useUIStore();
  const { closeAllTabs, outlineWidth, setOutlineWidth } = useWorkspaceStore();
  const { lastLinkJump, clearLastLinkJump, saveScrollPosition, getScrollPosition } = useNavigationStore();
  const [isResizingOutline, setIsResizingOutline] = useState<boolean>(false);

  const handleReturnToPreviousLocation = useCallback(() => {
    if (!lastLinkJump) {
      if (typeof window !== 'undefined' && window.history.length > 1) {
        window.history.back();
      } else {
        navigate(-1);
      }
      return;
    }

    const from = lastLinkJump.fromLocation;
    clearLastLinkJump();

    const currentFull = typeof window !== 'undefined' ? window.location.pathname + window.location.search : '';
    const fromFull = from.pathname + (from.search || '');

    if (currentFull === fromFull && from.scrollTop !== undefined) {
      // Same-document return: smoothly scroll back
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTo({ top: from.scrollTop, behavior: 'smooth' });
      }
      try {
        window.history.pushState(null, '', fromFull + (from.hash || ''));
      } catch {
        // ignore
      }
      return;
    }

    // Cross-document return
    if (from.pathname) {
      navigate(`${fromFull}${from.hash || ''}`);
    } else {
      navigate(-1);
    }
  }, [lastLinkJump, clearLastLinkJump, navigate]);

  const handleOutlineResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startWidth = outlineWidth || 288;
      setIsResizingOutline(true);

      if (typeof window !== 'undefined') {
        window.document.body.style.userSelect = 'none';
        window.document.body.style.cursor = 'col-resize';
      }

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const deltaX = startX - moveEvent.clientX;
        setOutlineWidth(startWidth + deltaX);
      };

      const handleMouseUp = () => {
        setIsResizingOutline(false);
        if (typeof window !== 'undefined') {
          window.document.body.style.userSelect = '';
          window.document.body.style.cursor = '';
        }
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
      };

      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    },
    [outlineWidth, setOutlineWidth]
  );

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined') {
        window.document.body.style.userSelect = '';
        window.document.body.style.cursor = '';
      }
    };
  }, []);
  const [showReviews, setShowReviews] = useState(true);
  const [fontMode, setFontMode] = useState<FontMode>(
    () => getReaderPreferencesForDoc([rawTarget]).fontMode
  );
  const [widthMode, setWidthMode] = useState<WidthMode>(
    () => getReaderPreferencesForDoc([rawTarget]).widthMode
  );
  const [showFindBar, setShowFindBar] = useState(false);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const [linkValVer, setLinkValVer] = useState(0);
  const [hasNewVersion, setHasNewVersion] = useState(false);
  const [refreshReason, setRefreshReason] = useState<'content' | 'comments' | 'all' | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Global shortcut to toggle Find in document (Ctrl+F / Cmd+F)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowFindBar(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  useEffect(() => {
    return subscribeLinkValidation(() => {
      setLinkValVer((v) => v + 1);
    });
  }, []);

  // Document query supporting both UUID and relative path (manual refresh via toolbar)
  const {
    data: document,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['doc-reader', rawTarget],
    queryFn: async () => {
      if (!rawTarget) throw new Error('No document path or ID provided');
      let targetPath = rawTarget.split('#')[0].trim();
      try {
        targetPath = decodeURIComponent(targetPath);
      } catch {
        // ignore
      }
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetPath);
      if (isUuid) {
        return await fetchDocument(targetPath);
      }
      const resolved = findWorkspacePath(targetPath);
      if (resolved) {
        targetPath = resolved;
      }
      try {
        return await fetchDocumentByPath(targetPath);
      } catch (err) {
        if (!targetPath.endsWith('.bundle')) {
          try {
            return await fetchDocumentByPath(`${targetPath}.bundle`);
          } catch {
            // ignore
          }
        }
        if (!targetPath.startsWith('workspace/')) {
          try {
            return await fetchDocumentByPath(`workspace/${targetPath}`);
          } catch {
            throw err;
          }
        }
        throw err;
      }
    },
    enabled: Boolean(rawTarget),
    retry: 1,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // Query reviews for the overlay
  const docId = document?.id || '';
  const docPath = document?.path || '';

  // Sync per-document viewer preferences (falling back to global defaults) whenever the active document changes
  useEffect(() => {
    const resolved = getReaderPreferencesForDoc([docId, docPath, rawTarget]);
    setFontMode(resolved.fontMode);
    setWidthMode(resolved.widthMode);
  }, [docId, docPath, rawTarget]);
  const { data: commentsData } = useQuery({
    queryKey: ['reader-comments', docId],
    queryFn: () => (docId ? fetchDocumentComments(docId) : Promise.resolve([])),
    enabled: Boolean(docId),
  });

  const { data: suggestionsData } = useQuery({
    queryKey: ['reader-suggestions', docId],
    queryFn: () => (docId ? fetchDocumentSuggestions(docId) : Promise.resolve([])),
    enabled: Boolean(docId),
  });

  const comments = commentsData ?? EMPTY_COMMENTS;
  const suggestions = suggestionsData ?? EMPTY_SUGGESTIONS;

  // Document revision history & historical viewing state
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [selectedRevNumber, setSelectedRevNumber] = useState<number | null>(null);
  const [showNextRevDiff, setShowNextRevDiff] = useState(true);

  // Reset selected revision when document id changes
  useEffect(() => {
    setSelectedRevNumber(null);
  }, [docId]);

  // Query document revision history
  const {
    data: revisionsData,
    isLoading: isLoadingRevisions,
  } = useQuery({
    queryKey: ['document-revisions', docId],
    queryFn: () => (docId ? fetchDocumentRevisions(docId) : Promise.resolve([])),
    enabled: Boolean(docId),
  });
  const revisions = revisionsData ?? EMPTY_REVISIONS;

  const isHistorical = selectedRevNumber !== null;

  // Selected revision detail
  const {
    data: selectedRevisionDetail,
    isLoading: isLoadingSelectedRevision,
  } = useQuery({
    queryKey: ['document-revision', docId, selectedRevNumber],
    queryFn: () =>
      docId && selectedRevNumber !== null
        ? fetchDocumentRevision(docId, selectedRevNumber)
        : Promise.resolve(null),
    enabled: Boolean(docId && selectedRevNumber !== null),
  });

  // Next revision detail (to compute line diff against)
  const nextRevNumber = useMemo(() => {
    if (selectedRevNumber === null || !revisions.length) return null;
    const higherRevs = revisions
      .filter((r) => r.revision_number > selectedRevNumber)
      .sort((a, b) => a.revision_number - b.revision_number);
    return higherRevs.length > 0 ? higherRevs[0].revision_number : null;
  }, [revisions, selectedRevNumber]);

  const { data: nextRevisionDetail } = useQuery({
    queryKey: ['document-revision', docId, nextRevNumber],
    queryFn: () =>
      docId && nextRevNumber !== null
        ? fetchDocumentRevision(docId, nextRevNumber)
        : Promise.resolve(null),
    enabled: Boolean(docId && nextRevNumber !== null && isHistorical && showNextRevDiff),
  });

  const revisionDiffSuggestions = useMemo(() => {
    if (!isHistorical || !showNextRevDiff || !selectedRevisionDetail || !nextRevisionDetail) {
      return [];
    }
    return computeRevisionDiffSuggestions(
      docId,
      selectedRevisionDetail.content,
      nextRevisionDetail.content,
      nextRevisionDetail.revision_number,
      {
        id: nextRevisionDetail.author_id,
        name: nextRevisionDetail.author_name,
      },
      nextRevisionDetail.created_at
    );
  }, [
    isHistorical,
    showNextRevDiff,
    selectedRevisionDetail,
    nextRevisionDetail,
    docId,
  ]);

  const activeContent = isHistorical
    ? (selectedRevisionDetail?.content ?? '')
    : (document?.content ?? '');

  const queryClient = useQueryClient();

  // Poll server every 5 seconds to check if a new version or comments/suggestions exist (Issue #19)
  useEffect(() => {
    if (!document?.id) return;

    let isMounted = true;
    const currentId = document.id;
    const displayedCommentsSig = computeCommentsSignature(comments);
    const displayedSuggestionsSig = computeSuggestionsSignature(suggestions);

    const checkServerVersion = async () => {
      try {
        const [latestDoc, latestComments, latestSuggestions] = await Promise.all([
          fetchDocument(currentId),
          fetchDocumentComments(currentId),
          fetchDocumentSuggestions(currentId),
        ]);
        if (!isMounted) return;

        const latestContent = latestDoc.content ?? '';
        const effectiveContent = latestContentRef.current || (document.content ?? '');
        const contentChanged = latestContent !== effectiveContent;
        const latestCommentsSig = computeCommentsSignature(latestComments);
        const commentsChanged = latestCommentsSig !== displayedCommentsSig;
        const latestSuggestionsSig = computeSuggestionsSignature(latestSuggestions);
        const suggestionsChanged = latestSuggestionsSig !== displayedSuggestionsSig;

        if (contentChanged && (commentsChanged || suggestionsChanged)) {
          setHasNewVersion(true);
          setRefreshReason('all');
        } else if (contentChanged) {
          setHasNewVersion(true);
          setRefreshReason('content');
        } else if (commentsChanged || suggestionsChanged) {
          setHasNewVersion(true);
          setRefreshReason('comments');
        } else {
          setHasNewVersion(false);
          setRefreshReason(null);
        }
      } catch {
        // Silently ignore background polling errors
      }
    };

    const intervalId = setInterval(checkServerVersion, 5000);
    return () => {
      isMounted = false;
      clearInterval(intervalId);
    };
  }, [document?.id, document?.content, comments, suggestions]);

  // Also listen for reviewStore mutations (e.g. AI agent actions or WebSocket events)
  useEffect(() => {
    if (!docId) return;
    const unsub = useReviewStore.subscribe((state, prevState) => {
      if (state.documentId && state.documentId !== docId) return;
      const prevSig = computeCommentsSignature(prevState.comments);
      const currSig = computeCommentsSignature(state.comments);
      const prevSuggSig = computeSuggestionsSignature(prevState.suggestions);
      const currSuggSig = computeSuggestionsSignature(state.suggestions);

      const commentsMutated = currSig && currSig !== prevSig && currSig !== computeCommentsSignature(comments);
      const suggestionsMutated = currSuggSig && currSuggSig !== prevSuggSig && currSuggSig !== computeSuggestionsSignature(suggestions);

      if (commentsMutated || suggestionsMutated) {
        setHasNewVersion(true);
        setRefreshReason('comments');
      }
    });
    return () => unsub();
  }, [docId, comments, suggestions]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await refreshReaderDocumentQueries(queryClient, document?.id, refetch);
      setHasNewVersion(false);
      setRefreshReason(null);
    } finally {
      setIsRefreshing(false);
    }
  };
  const setPendingCommentSelection = useReviewStore((s) => s.setPendingCommentSelection);
  const setPendingSuggestionSelection = useReviewStore((s) => s.setPendingSuggestionSelection);
  const pendingCommentSelection = useReviewStore((s) => s.pendingCommentSelection);
  const pendingSuggestionSelection = useReviewStore((s) => s.pendingSuggestionSelection);
  const initDocument = useReviewStore((s) => s.initDocument);
  const isSidebarOpen = useReviewStore((s) => s.isSidebarOpen);
  const setSidebarOpen = useReviewStore((s) => s.setSidebarOpen);
  const showInTextReviews = useReviewStore((s) => s.showInTextReviews);

  // Sync React Query comments and suggestions to useReviewStore so ReviewSidebar has full data
  useEffect(() => {
    if (commentsData) {
      useReviewStore.setState({ comments: commentsData });
    }
  }, [commentsData]);

  useEffect(() => {
    if (suggestionsData) {
      useReviewStore.setState({ suggestions: suggestionsData });
    }
  }, [suggestionsData]);

  const openReviewsCount = useMemo(() => {
    const openComments = comments.filter((c) => c.status === 'OPEN').length;
    const pendingSuggs = suggestions.filter((s) => s.status === 'PENDING').length;
    return openComments + pendingSuggs;
  }, [comments, suggestions]);

  const handleToggleReviews = useCallback(() => {
    if (!showReviews) {
      setShowReviews(true);
      setSidebarOpen(true);
    } else if (!isSidebarOpen) {
      setSidebarOpen(true);
    } else {
      setShowReviews(false);
      setSidebarOpen(false);
    }
  }, [showReviews, isSidebarOpen, setSidebarOpen]);

  const { data: currentUser } = useQuery({
    queryKey: ['auth-me'],
    queryFn: fetchCurrentUser,
    retry: false,
  });

  const { data: nodePerms } = useQuery({
    queryKey: ['node-permissions', 'DOCUMENT', docId],
    queryFn: () => fetchNodePermissions({ target_type: 'DOCUMENT', target_id: docId }),
    enabled: Boolean(docId),
    retry: false,
  });

  const canComment = useMemo(() => {
    if (selectedRevNumber !== null) return false;
    if (!currentUser) return false;
    if (currentUser.is_system_admin || currentUser.is_admin) return true;
    if (document?.owner_user_id && document.owner_user_id === currentUser.id) return true;
    if (nodePerms) {
      if (nodePerms.can_manage) return true;
      const eff = (nodePerms.effective_permission || '').toLowerCase();
      return eff === 'comment' || eff === 'edit' || eff === 'admin';
    }
    return false;
  }, [currentUser, document?.owner_user_id, nodePerms, selectedRevNumber]);

  const canEdit = useMemo(() => {
    if (!currentUser) return false;
    if (currentUser.is_system_admin || currentUser.is_admin) return true;
    if (document?.owner_user_id && document.owner_user_id === currentUser.id) return true;
    if (nodePerms) {
      if (nodePerms.can_manage) return true;
      const eff = (nodePerms.effective_permission || '').toLowerCase();
      return eff === 'edit' || eff === 'admin';
    }
    return false;
  }, [currentUser, document?.owner_user_id, nodePerms]);

  useEffect(() => {
    if (docId) {
      initDocument(docId);
      void useDialogStore.getState().syncDocumentDialogPreference(docId);
    }
  }, [docId, initDocument]);

  const documentRef = useRef(document);
  documentRef.current = document;

  const latestContentRef = useRef<string>(document?.content ?? '');
  useEffect(() => {
    if (document?.content !== undefined) {
      latestContentRef.current = document.content;
    }
  }, [document?.content]);

  const editQueueRef = useRef<Promise<any>>(Promise.resolve());

  const handleApplyDiffInReader = useCallback(
    (diff: string): Promise<boolean> => {
      const runEdit = async (): Promise<boolean> => {
        const currentDoc = documentRef.current;
        const targetDocId = currentDoc?.id;
        if (!targetDocId) {
          console.warn('[ReaderPage] No active document ID for applying diff');
          return false;
        }

        try {
          // Refetch latest document content from server so sequential edits build on the latest persisted text
          let currentContent = latestContentRef.current;
          try {
            const freshDoc = await fetchDocument(targetDocId);
            if (freshDoc?.content !== undefined) {
              currentContent = freshDoc.content;
              latestContentRef.current = freshDoc.content;
            }
          } catch (fetchErr) {
            console.warn('[ReaderPage] Could not fetch latest doc before diff, falling back to cached content:', fetchErr);
          }

          const patchResult = applyUnifiedDiff(currentContent, diff);
          if (patchResult.appliedCount > 0) {
            const updatedDoc = await updateDocument(targetDocId, { content: patchResult.newText });
            const resultingContent = updatedDoc.content ?? patchResult.newText;
            latestContentRef.current = resultingContent;

            // Immediately update React Query caches so reader UI updates without waiting for background queries
            queryClient.setQueryData(['doc-reader', rawTarget], (old: any) => {
              if (!old) return updatedDoc;
              return { ...old, ...updatedDoc, content: resultingContent };
            });
            queryClient.setQueryData(['document', targetDocId], (old: any) => {
              if (!old) return updatedDoc;
              return { ...old, ...updatedDoc, content: resultingContent };
            });

            queryClient.invalidateQueries({ queryKey: ['doc-reader'] });
            queryClient.invalidateQueries({ queryKey: ['document'] });
            queryClient.invalidateQueries({ queryKey: ['document-revisions', targetDocId] });
            queryClient.invalidateQueries({ queryKey: ['recent-documents'] });
            queryClient.invalidateQueries({ queryKey: ['recents'] });
            setHasNewVersion(true);
            setRefreshReason('content');
            return true;
          } else {
            console.warn('[ReaderPage] Could not match diff hunks to reader document, skipped.');
            return false;
          }
        } catch (err) {
          console.warn('[ReaderPage] Failed to apply diff in reader mode:', err);
          return false;
        }
      };

      const nextPromise = editQueueRef.current.then(runEdit, runEdit);
      editQueueRef.current = nextPromise.catch(() => false);
      return nextPromise;
    },
    [rawTarget, queryClient]
  );

  const handleApplyReplacementInReader = useCallback(
    (orig: string, rep: string): Promise<boolean> => {
      const runEdit = async (): Promise<boolean> => {
        const currentDoc = documentRef.current;
        const targetDocId = currentDoc?.id;
        if (!targetDocId) {
          console.warn('[ReaderPage] No active document ID for applying replacement');
          return false;
        }

        try {
          // Refetch latest document content from server so sequential edits build on the latest persisted text
          let currentContent = latestContentRef.current;
          try {
            const freshDoc = await fetchDocument(targetDocId);
            if (freshDoc?.content !== undefined) {
              currentContent = freshDoc.content;
              latestContentRef.current = freshDoc.content;
            }
          } catch (fetchErr) {
            console.warn('[ReaderPage] Could not fetch latest doc before edit, falling back to cached content:', fetchErr);
          }

          const change = computeReplacementChange(currentContent, orig, rep);
          if (!change) {
            const trimmedOrig = orig ? orig.trim() : '';
            const trimmedRep = rep ? rep.trim() : '';
            if (trimmedRep && currentContent.includes(trimmedRep) && !currentContent.includes(trimmedOrig)) {
              console.info('[ReaderPage] handleApplyReplacement: text appears already replaced.');
              return true;
            }
            console.warn('[ReaderPage] Target replacement text not found in reader document, skipped.');
            return false;
          }

          const newContent = currentContent.slice(0, change.from) + change.insert + currentContent.slice(change.to);
          const updatedDoc = await updateDocument(targetDocId, { content: newContent });
          const resultingContent = updatedDoc.content ?? newContent;
          latestContentRef.current = resultingContent;

          // Immediately update React Query caches so reader UI updates without waiting for background queries
          queryClient.setQueryData(['doc-reader', rawTarget], (old: any) => {
            if (!old) return updatedDoc;
            return { ...old, ...updatedDoc, content: resultingContent };
          });
          queryClient.setQueryData(['document', targetDocId], (old: any) => {
            if (!old) return updatedDoc;
            return { ...old, ...updatedDoc, content: resultingContent };
          });

          queryClient.invalidateQueries({ queryKey: ['doc-reader'] });
          queryClient.invalidateQueries({ queryKey: ['document'] });
          queryClient.invalidateQueries({ queryKey: ['document-revisions', targetDocId] });
          queryClient.invalidateQueries({ queryKey: ['recent-documents'] });
          queryClient.invalidateQueries({ queryKey: ['recents'] });
          queryClient.invalidateQueries({ queryKey: ['reader-suggestions', targetDocId] });
          setHasNewVersion(false);
          setRefreshReason(null);
          return true;
        } catch (err) {
          console.warn('[ReaderPage] Failed to apply replacement in reader mode:', err);
          return false;
        }
      };

      const nextPromise = editQueueRef.current.then(runEdit, runEdit);
      editQueueRef.current = nextPromise.catch(() => false);
      return nextPromise;
    },
    [rawTarget, queryClient]
  );

  const prevPendingComment = useRef(pendingCommentSelection);
  const prevPendingSuggestion = useRef(pendingSuggestionSelection);

  useEffect(() => {
    if (prevPendingComment.current && !pendingCommentSelection) {
      queryClient.invalidateQueries({ queryKey: ['reader-comments', docId] });
      setShowReviews(true);
      setSidebarOpen(true);
    }
    prevPendingComment.current = pendingCommentSelection;
  }, [pendingCommentSelection, docId, queryClient, setSidebarOpen]);

  useEffect(() => {
    if (prevPendingSuggestion.current && !pendingSuggestionSelection) {
      queryClient.invalidateQueries({ queryKey: ['reader-suggestions', docId] });
      setShowReviews(true);
      setSidebarOpen(true);
    }
    prevPendingSuggestion.current = pendingSuggestionSelection;
  }, [pendingSuggestionSelection, docId, queryClient, setSidebarOpen]);

  const articleRef = useRef<HTMLElement>(null);

  const handleJumpToEditInReader = useCallback(
    (action: any) => {
      const payload = action?.payload || {};
      const rep = payload.replacement_text;
      const orig = payload.original_text;
      const diff = payload.diff;
      const anchor = payload.anchor;

      const container = articleRef.current;
      if (!container) return;

      // Extract search target text
      let targetText = '';
      if (rep && typeof rep === 'string' && rep.trim()) {
        targetText = rep.trim();
      } else if (diff && typeof diff === 'string') {
        const addedLines = diff
          .split('\n')
          .filter((l: string) => l.startsWith('+') && !l.startsWith('+++'))
          .map((l: string) => l.slice(1).trim())
          .filter((l: string) => l.length >= 3);
        if (addedLines.length > 0) {
          targetText = addedLines[0];
        }
      } else if (anchor?.quote?.exact) {
        targetText = String(anchor.quote.exact).trim();
      } else if (orig && typeof orig === 'string' && orig.trim()) {
        targetText = orig.trim();
      }

      if (!targetText) return;

      const findTargetEl = (): HTMLElement | null => {
        const primarySearch = targetText.split('\n')[0].trim().toLowerCase();
        if (!primarySearch) return null;

        // 1. Check for text node match using TreeWalker
        if (typeof window !== 'undefined' && window.document) {
          const walker = window.document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            const val = (node.nodeValue || '').toLowerCase();
            if (val.includes(primarySearch)) {
              return (node.parentElement as HTMLElement) || null;
            }
          }
        }

        // 2. Check block elements textContent
        const blocks = container.querySelectorAll(
          'p, li, blockquote, pre, tr, h1, h2, h3, h4, h5, h6, .callout, div'
        );
        for (const block of Array.from(blocks)) {
          const text = (block.textContent || '').toLowerCase();
          if (text.includes(primarySearch)) {
            return block as HTMLElement;
          }
        }

        // 3. Fallback: first 3 words
        const words = primarySearch.split(/\s+/).filter(Boolean);
        if (words.length >= 3) {
          const phrase = words.slice(0, 3).join(' ');
          for (const block of Array.from(blocks)) {
            if ((block.textContent || '').toLowerCase().includes(phrase)) {
              return block as HTMLElement;
            }
          }
        }

        return null;
      };

      const targetEl = findTargetEl();
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetEl.classList.remove('cme-edit-highlight');
        // Trigger reflow to restart animation if clicked repeatedly
        void targetEl.offsetWidth;
        targetEl.classList.add('cme-edit-highlight');
        setTimeout(() => {
          targetEl.classList.remove('cme-edit-highlight');
        }, 2600);
      } else {
        console.warn('[ReaderPage] Could not find edit text in rendered document to jump to:', targetText);
      }
    },
    []
  );

  const handleScrollToAnchorInReader = useCallback(
    (anchor: any) => {
      if (!anchor) return;
      const container = articleRef.current;
      if (!container) return;

      // 1. If anchor has comment_id or suggestion_id, check for direct DOM elements
      if (anchor.comment_id) {
        const commentEl = container.querySelector(`[data-comment-id="${anchor.comment_id}"]`);
        if (commentEl) {
          commentEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
      }
      if (anchor.suggestion_id) {
        const suggEl = container.querySelector(`[data-suggestion-id="${anchor.suggestion_id}"]`);
        if (suggEl) {
          suggEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
      }

      // 2. Extract search target text from anchor quote or exact text
      const exact = anchor.quote?.exact || anchor.exact || anchor.target_text || anchor.original_text || '';
      const targetText = typeof exact === 'string' ? exact.trim() : '';

      if (!targetText) return;

      const primarySearch = targetText.split('\n')[0].trim().toLowerCase();
      if (!primarySearch) return;

      // Check for text node match using TreeWalker
      if (typeof window !== 'undefined' && window.document) {
        const walker = window.document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const val = (node.nodeValue || '').toLowerCase();
          if (val.includes(primarySearch)) {
            const el = node.parentElement as HTMLElement;
            if (el) {
              el.scrollIntoView({ behavior: 'smooth', block: 'center' });
              el.classList.remove('cme-edit-highlight');
              void el.offsetWidth;
              el.classList.add('cme-edit-highlight');
              setTimeout(() => {
                el.classList.remove('cme-edit-highlight');
              }, 2600);
              return;
            }
          }
        }
      }

      // Check block elements textContent
      const blocks = container.querySelectorAll(
        'p, li, blockquote, pre, tr, h1, h2, h3, h4, h5, h6, .callout, div'
      );
      for (const block of Array.from(blocks)) {
        const text = (block.textContent || '').toLowerCase();
        if (text.includes(primarySearch)) {
          const el = block as HTMLElement;
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.classList.remove('cme-edit-highlight');
          void el.offsetWidth;
          el.classList.add('cme-edit-highlight');
          setTimeout(() => {
            el.classList.remove('cme-edit-highlight');
          }, 2600);
          return;
        }
      }

      // Fallback: first 3 words
      const words = primarySearch.split(/\s+/).filter(Boolean);
      if (words.length >= 3) {
        const phrase = words.slice(0, 3).join(' ');
        for (const block of Array.from(blocks)) {
          if ((block.textContent || '').toLowerCase().includes(phrase)) {
            const el = block as HTMLElement;
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.remove('cme-edit-highlight');
            void el.offsetWidth;
            el.classList.add('cme-edit-highlight');
            setTimeout(() => {
              el.classList.remove('cme-edit-highlight');
            }, 2600);
            return;
          }
        }
      }
    },
    []
  );
  const floatingMenuRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const userInteractedRef = useRef<boolean>(false);
  const [floatingMenuPos, setFloatingMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [readerSelectedText, setReaderSelectedText] = useState('');
  const [readerSelectionContext, setReaderSelectionContext] = useState<{
    blockStart?: number;
    blockEnd?: number;
    prefixInBlock?: string;
    suffixInBlock?: string;
  } | null>(null);

  const updateSelection = useCallback(() => {
    if (!canComment) {
      setFloatingMenuPos(null);
      setReaderSelectedText('');
      setReaderSelectionContext(null);
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setFloatingMenuPos(null);
      setReaderSelectedText('');
      setReaderSelectionContext(null);
      return;
    }

    const text = sel.toString().trim();
    if (!text) {
      setFloatingMenuPos(null);
      setReaderSelectedText('');
      setReaderSelectionContext(null);
      return;
    }

    if (!articleRef.current) return;
    const range = sel.getRangeAt(0);
    if (!articleRef.current.contains(range.commonAncestorContainer)) {
      setFloatingMenuPos(null);
      setReaderSelectedText('');
      setReaderSelectionContext(null);
      return;
    }

    const rect = range.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      setFloatingMenuPos({
        top: Math.max(10, rect.top - 46),
        left: Math.max(10, rect.left + rect.width / 2),
      });
      setReaderSelectedText(sel.toString());

      const containerEl =
        range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
          ? (range.commonAncestorContainer as HTMLElement)
          : range.commonAncestorContainer.parentElement;

      const blockEl = containerEl?.closest?.('.cme-reader-block');
      let selContext: {
        blockStart?: number;
        blockEnd?: number;
        prefixInBlock?: string;
        suffixInBlock?: string;
      } | null = null;

      if (blockEl) {
        const bStartStr = blockEl.getAttribute('data-block-start');
        const bEndStr = blockEl.getAttribute('data-block-end');
        if (bStartStr !== null && bEndStr !== null) {
          const blockStart = parseInt(bStartStr, 10);
          const blockEnd = parseInt(bEndStr, 10);
          let prefixInBlock = '';
          let suffixInBlock = '';
          try {
            const preRange = window.document.createRange();
            preRange.selectNodeContents(blockEl);
            preRange.setEnd(range.startContainer, range.startOffset);
            prefixInBlock = preRange.toString();

            const postRange = window.document.createRange();
            postRange.selectNodeContents(blockEl);
            postRange.setStart(range.endContainer, range.endOffset);
            suffixInBlock = postRange.toString();
          } catch {
            // fallback
          }
          selContext = {
            blockStart,
            blockEnd,
            prefixInBlock,
            suffixInBlock,
          };
        }
      }
      setReaderSelectionContext(selContext);
    }
  }, [canComment]);

  useEffect(() => {
    const handleMouseUp = () => {
      setTimeout(updateSelection, 10);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (
        e.key === 'Shift' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown'
      ) {
        setTimeout(updateSelection, 10);
      }
    };

    const handleMouseDown = (e: MouseEvent) => {
      if (
        floatingMenuRef.current &&
        floatingMenuRef.current.contains(e.target as Node)
      ) {
        return;
      }
    };

    window.document.addEventListener('mouseup', handleMouseUp);
    window.document.addEventListener('keyup', handleKeyUp);
    window.document.addEventListener('mousedown', handleMouseDown);
    return () => {
      window.document.removeEventListener('mouseup', handleMouseUp);
      window.document.removeEventListener('keyup', handleKeyUp);
      window.document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [updateSelection]);

  const handleOpenComment = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!document?.content || !readerSelectedText) return;

    const fullText = document.content;
    const match = findMarkdownSelection(
      fullText,
      readerSelectedText,
      readerSelectionContext || undefined
    );
    const start = match.start;
    const end = match.end;
    const textToAnchor = match.exact || readerSelectedText.trim();

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('content');
    ytext.insert(0, fullText);
    const anchor = createDualAnchor(ytext, start, end, fullText);

    setPendingCommentSelection({
      start,
      end,
      text: textToAnchor,
      anchor,
    });
    setFloatingMenuPos(null);
  };

  const handleOpenSuggestion = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!document?.content || !readerSelectedText) return;

    const fullText = document.content;
    const match = findMarkdownSelection(
      fullText,
      readerSelectedText,
      readerSelectionContext || undefined
    );
    const start = match.start;
    const end = match.end;
    const textToAnchor = match.exact || readerSelectedText.trim();

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('content');
    ytext.insert(0, fullText);
    const anchor = createDualAnchor(ytext, start, end, fullText);

    setPendingSuggestionSelection({
      start,
      end,
      text: textToAnchor,
      anchor,
    });
    setFloatingMenuPos(null);
  };

  const [replyInputs, setReplyInputs] = useState<Record<string, string>>({});
  const [isSubmittingReply, setIsSubmittingReply] = useState<Record<string, boolean>>({});
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentText, setEditingCommentText] = useState('');
  const [copiedPermalink, setCopiedPermalink] = useState<boolean>(false);

  const handleCopyPermalink = useCallback(() => {
    if (document?.id) {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const hash = typeof window !== 'undefined' ? window.location.hash : '';
      const displayTitle = getDocumentDisplayTitle(document.title, document.path);
      navigator.clipboard?.writeText(
        `${origin}${buildDocumentUrl('docs', document.id, displayTitle, hash)}`
      );
      setCopiedPermalink(true);
      setTimeout(() => setCopiedPermalink(false), 2000);
    }
  }, [document?.id, document?.title, document?.path]);

  const handleEditComment = async (commentId: string) => {
    const text = editingCommentText.trim();
    if (!text) return;
    try {
      await updateComment(commentId, text);
      setEditingCommentId(null);
      setEditingCommentText('');
      queryClient.invalidateQueries({ queryKey: ['reader-comments', docId] });
    } catch (err) {
      console.error('Failed to update comment in reader mode:', err);
    }
  };

  const handleAcceptSuggestion = async (suggId: string) => {
    try {
      const targetSugg = suggestions.find((s) => s.id === suggId);
      const effectiveDocId = docId || targetSugg?.document_id || '';
      const currentContent = latestContentRef.current || document?.content || '';

      // 1. Optimistically calculate and apply the replacement to the reader document
      let anticipatedContent = currentContent;
      if (targetSugg) {
        let change = computeReplacementChange(
          currentContent,
          targetSugg.original_text,
          targetSugg.suggested_text
        );
        if (!change && targetSugg.anchor) {
          const rec = reconcileAnchor(targetSugg.anchor, currentContent);
          if (rec?.range && rec.range.end > rec.range.start) {
            change = {
              from: rec.range.start,
              to: rec.range.end,
              insert: targetSugg.suggested_text,
            };
          }
        }
        if (change) {
          anticipatedContent =
            currentContent.slice(0, change.from) +
            change.insert +
            currentContent.slice(change.to);
        } else if (
          targetSugg.original_text &&
          currentContent.includes(targetSugg.original_text)
        ) {
          anticipatedContent = currentContent.replace(
            targetSugg.original_text,
            targetSugg.suggested_text
          );
        } else if (
          targetSugg.anchor?.quote?.exact &&
          currentContent.includes(targetSugg.anchor.quote.exact)
        ) {
          anticipatedContent = currentContent.replace(
            targetSugg.anchor.quote.exact,
            targetSugg.suggested_text
          );
        }

        if (anticipatedContent !== currentContent) {
          latestContentRef.current = anticipatedContent;
          queryClient.setQueryData(['doc-reader', rawTarget], (old: any) => {
            if (!old) return old;
            return { ...old, content: anticipatedContent };
          });
          if (effectiveDocId) {
            queryClient.setQueryData(['document', effectiveDocId], (old: any) => {
              if (!old) return old;
              return { ...old, content: anticipatedContent };
            });
          }
        }
      }

      // 2. Optimistically update suggestion state so card transitions to ACCEPTED immediately
      if (effectiveDocId) {
        queryClient.setQueryData<SuggestionRecord[]>(['reader-suggestions', effectiveDocId], (old) => {
          if (!old) return [];
          return old.map((s) =>
            s.id === suggId
              ? { ...s, status: 'ACCEPTED', resolved_at: new Date().toISOString() }
              : s
          );
        });
      }
      useReviewStore.setState((state) => ({
        suggestions: state.suggestions.map((s) =>
          s.id === suggId ? { ...s, status: 'ACCEPTED', resolved_at: new Date().toISOString() } : s
        ),
      }));

      // 3. Send accept API request to server (updates backend CRDT room and DB)
      const updatedSugg = await acceptSuggestion(suggId);
      if (updatedSugg?.resolved_at) {
        useReviewStore.setState((state) => ({
          suggestions: state.suggestions.map((s) =>
            s.id === suggId ? { ...s, resolved_at: updatedSugg.resolved_at } : s
          ),
        }));
      }

      // 4. Fetch the authoritative document from server to guarantee CRDT synchronization
      if (effectiveDocId) {
        try {
          const freshDoc = await fetchDocument(effectiveDocId);
          if (freshDoc?.content !== undefined) {
            latestContentRef.current = freshDoc.content;
            queryClient.setQueryData(['doc-reader', rawTarget], (old: any) => {
              if (!old) return freshDoc;
              return { ...old, ...freshDoc };
            });
            queryClient.setQueryData(['document', effectiveDocId], (old: any) => {
              if (!old) return freshDoc;
              return { ...old, ...freshDoc };
            });
          }
        } catch (fetchErr) {
          console.warn('[ReaderPage] Could not fetch fresh document after accept:', fetchErr);
        }
      }

      // 5. Invalidate and refetch queries
      await refetch();
      queryClient.invalidateQueries({ queryKey: ['doc-reader'] });
      if (effectiveDocId) {
        queryClient.invalidateQueries({ queryKey: ['reader-suggestions', effectiveDocId] });
        queryClient.invalidateQueries({ queryKey: ['document', effectiveDocId] });
        queryClient.invalidateQueries({ queryKey: ['document-revisions', effectiveDocId] });
      }
      queryClient.invalidateQueries({ queryKey: ['document-by-path'] });
      queryClient.invalidateQueries({ queryKey: ['recent-documents'] });
      queryClient.invalidateQueries({ queryKey: ['recents'] });

      // 6. Clear any stale new version banner
      setHasNewVersion(false);
      setRefreshReason(null);
    } catch (err) {
      console.error('Failed to accept suggestion in reader mode:', err);
      // In case of error, refetch to restore true state
      refetch();
      queryClient.invalidateQueries({ queryKey: ['doc-reader'] });
      if (docId) {
        queryClient.invalidateQueries({ queryKey: ['reader-suggestions', docId] });
      }
    }
  };

  const handleRejectSuggestion = async (suggId: string) => {
    try {
      const effectiveDocId = docId || '';
      if (effectiveDocId) {
        queryClient.setQueryData<SuggestionRecord[]>(['reader-suggestions', effectiveDocId], (old) => {
          if (!old) return [];
          return old.map((s) =>
            s.id === suggId
              ? { ...s, status: 'REJECTED', resolved_at: new Date().toISOString() }
              : s
          );
        });
      }
      useReviewStore.setState((state) => ({
        suggestions: state.suggestions.map((s) =>
          s.id === suggId ? { ...s, status: 'REJECTED', resolved_at: new Date().toISOString() } : s
        ),
      }));

      await rejectSuggestion(suggId);
      if (effectiveDocId) {
        queryClient.invalidateQueries({ queryKey: ['reader-suggestions', effectiveDocId] });
      }
    } catch (err) {
      console.error('Failed to reject suggestion in reader mode:', err);
      if (docId) {
        queryClient.invalidateQueries({ queryKey: ['reader-suggestions', docId] });
      }
    }
  };

  const handleArchiveSuggestion = async (suggId: string) => {
    try {
      const effectiveDocId = docId || '';
      if (effectiveDocId) {
        queryClient.setQueryData<SuggestionRecord[]>(['reader-suggestions', effectiveDocId], (old) => {
          if (!old) return [];
          return old.filter((s) => s.id !== suggId);
        });
      }
      useReviewStore.setState((state) => ({
        suggestions: state.suggestions.filter((s) => s.id !== suggId),
      }));

      await archiveSuggestion(suggId);
      if (effectiveDocId) {
        queryClient.invalidateQueries({ queryKey: ['reader-suggestions', effectiveDocId] });
      }
    } catch (err) {
      console.error('Failed to archive suggestion in reader mode:', err);
    }
  };

  const handleReplyComment = async (commentId: string) => {
    const text = (replyInputs[commentId] || '').trim();
    if (!text) return;
    setIsSubmittingReply((prev) => ({ ...prev, [commentId]: true }));
    try {
      await replyComment(commentId, text);
      setReplyInputs((prev) => ({ ...prev, [commentId]: '' }));
      queryClient.invalidateQueries({ queryKey: ['reader-comments', docId] });
    } catch (err) {
      console.error('Failed to post reply in reader mode:', err);
    } finally {
      setIsSubmittingReply((prev) => ({ ...prev, [commentId]: false }));
    }
  };

  const handleToggleCommentStatus = async (commentId: string, currentStatus: string) => {
    const nextStatus = currentStatus === 'OPEN' ? 'RESOLVED' : 'OPEN';
    try {
      await updateCommentStatus(commentId, nextStatus);
      queryClient.invalidateQueries({ queryKey: ['reader-comments', docId] });
    } catch (err) {
      console.error('Failed to toggle comment status in reader mode:', err);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    if (!window.confirm('Delete this comment thread?')) return;
    try {
      await deleteComment(commentId);
      queryClient.invalidateQueries({ queryKey: ['reader-comments', docId] });
    } catch (err) {
      console.error('Failed to delete comment in reader mode:', err);
    }
  };

  // Close all editing tabs when entering reader mode so only the current page is viewed
  useEffect(() => {
    closeAllTabs();
  }, [closeAllTabs]);

  // Keep breadcrumbs in sync
  useEffect(() => {
    if (document) {
      const parts = document.path.split('/');
      const breadcrumbs = [
        { label: 'Workspaces', path: '/' },
        ...parts.slice(0, -1).map((part, idx) => ({
          label: part,
          path: `/?dir=${parts.slice(0, idx + 1).join('/')}`,
        })),
        { label: document.title || parts[parts.length - 1], isCurrent: true },
      ];
      setBreadcrumbs(breadcrumbs);
    }
  }, [document, setBreadcrumbs]);

  // Canonicalize UUID-based reader URLs to include a readable title slug (e.g. /docs/<uuid>/<title-slug>)
  useEffect(() => {
    if (!document?.id || !isUuid(document.id)) return;
    if (!isPathnameForDocument(location.pathname, document.id)) return;
    const displayTitle = getDocumentDisplayTitle(document.title, document.path);
    const canonicalPathname = buildDocumentUrl('docs', document.id, displayTitle);
    if (location.pathname !== canonicalPathname) {
      navigate(`${canonicalPathname}${location.search}${location.hash}`, { replace: true });
    }
  }, [
    document?.id,
    document?.title,
    document?.path,
    location.pathname,
    location.search,
    location.hash,
    navigate,
  ]);

  const scrollTarget = useCallback((target: string) => {
    if (!target) return;
    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      // ignore
    }
    const clean = decoded.replace(/^#+/, '').trim();
    if (!clean) return;

    userInteractedRef.current = false;

    const tryScroll = () => {
      if (userInteractedRef.current) return false;
      const el = findHeadingElement(clean);
      if (el) {
        if (scrollContainerRef.current) {
          const container = scrollContainerRef.current;
          const containerRect = container.getBoundingClientRect();
          const elRect = el.getBoundingClientRect();
          const targetTop = container.scrollTop + (elRect.top - containerRect.top) - 70;
          container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
        } else {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        return true;
      }
      return false;
    };

    // Staggered attempts to account for asynchronous KaTeX, Mermaid, and image rendering
    const delays = [30, 100, 250, 500, 900, 1500];
    delays.forEach((delay) => {
      setTimeout(() => {
        tryScroll();
      }, delay);
    });
  }, []);

  useEffect(() => {
    const handleUserScroll = () => {
      userInteractedRef.current = true;
    };
    window.addEventListener('wheel', handleUserScroll, { passive: true });
    window.addEventListener('touchmove', handleUserScroll, { passive: true });
    return () => {
      window.removeEventListener('wheel', handleUserScroll);
      window.removeEventListener('touchmove', handleUserScroll);
    };
  }, []);

  // Auto-scroll to heading anchor or restore scroll position on load
  useEffect(() => {
    if (!document?.content || isLoading) return;
    const targetHash = window.location.hash || (rawTarget.includes('#') ? `#${rawTarget.split('#')[1].trim()}` : '');
    if (targetHash) {
      scrollTarget(targetHash);
    } else {
      const currentKey = document.id || document.path || window.location.pathname;
      const savedScroll = getScrollPosition(currentKey);
      if (savedScroll !== undefined && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTo({ top: savedScroll, behavior: 'instant' });
      }
    }
  }, [document?.id, document?.content, document?.path, isLoading, scrollTarget, rawTarget, getScrollPosition]);

  useEffect(() => {
    const handleHashChange = () => {
      if (window.location.hash) {
        scrollTarget(window.location.hash);
      }
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, [scrollTarget]);

  useEffect(() => {
    const handlePopState = () => {
      const hash = window.location.hash;
      if (hash) {
        scrollTarget(hash);
      } else if (lastLinkJump && lastLinkJump.fromLocation.scrollTop !== undefined) {
        const fromScroll = lastLinkJump.fromLocation.scrollTop;
        clearLastLinkJump();
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTo({ top: fromScroll, behavior: 'smooth' });
        }
      } else if (document) {
        const currentKey = document.id || document.path || window.location.pathname;
        const savedScroll = getScrollPosition(currentKey);
        if (savedScroll !== undefined && scrollContainerRef.current) {
          scrollContainerRef.current.scrollTo({ top: savedScroll, behavior: 'smooth' });
        }
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [document, lastLinkJump, clearLastLinkJump, scrollTarget, getScrollPosition]);

  useEffect(() => {
    const handleRestoreScroll = (e: Event) => {
      const customEvent = e as CustomEvent<{ scrollTop: number; hash?: string }>;
      if (customEvent.detail?.scrollTop !== undefined && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTo({ top: customEvent.detail.scrollTop, behavior: 'smooth' });
      }
    };
    window.addEventListener('cme-restore-scroll', handleRestoreScroll as EventListener);
    return () => window.removeEventListener('cme-restore-scroll', handleRestoreScroll as EventListener);
  }, []);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    let timeoutId: any = null;
    const onScroll = () => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        if (document) {
          const currentKey = document.id || document.path || window.location.pathname;
          saveScrollPosition(currentKey, container.scrollTop);
        }
      }, 200);
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (timeoutId) clearTimeout(timeoutId);
      container.removeEventListener('scroll', onScroll);
    };
  }, [document, saveScrollPosition]);

  // Document-level header numbering setting
  const numberHeaders = Boolean(document?.number_headers);

  // Headings extracted for Table of Contents
  const headings = useMemo(() => {
    if (!activeContent) return [];
    return extractHeadingsFromMarkdown(activeContent, numberHeaders);
  }, [activeContent, numberHeaders]);

  const renderCommentCard = useCallback(
    (comment: CommentRecord) => {
      const isResolved = comment.status === 'RESOLVED';
      const replies = comment.replies || [];
      const author = comment.author || {
        id: '',
        username: 'Collaborator',
        display_name: 'Collaborator',
        avatar_color: '#3b82f6',
      };
      const authorName = author.display_name || author.username || 'Collaborator';
      const authorColor = author.avatar_color || '#3b82f6';
      const initials = authorName.slice(0, 2).toUpperCase();
      const quoteText =
        comment.anchor?.quote?.exact ||
        (typeof comment.anchor?.quote === 'string' ? comment.anchor.quote : null);

      return (
        <div
          key={comment.id}
          className={`rounded-lg border-y border-r border-cme-border-base bg-cme-bg-surface overflow-hidden shadow-sm border-l-4 my-2.5 not-prose ${
            isResolved ? 'border-l-zinc-400' : 'border-l-blue-500'
          }`}
          data-testid="comment-item"
          data-comment-id={comment.id}
        >
          {/* Thread Header */}
          <div className="flex items-center justify-between px-2.5 py-1 bg-cme-bg-subtle/80 border-b border-cme-border-base text-xs min-h-[26px]">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full text-white font-bold text-[8px] flex-shrink-0"
                style={{ backgroundColor: authorColor }}
              >
                {initials}
              </span>
              <span className="font-medium text-cme-text-base text-[11px] truncate max-w-[120px]">{authorName}</span>
              <LlmBadge model={comment.llm_model} />
              <span className="text-cme-text-muted text-[10px] whitespace-nowrap">
                • {new Date(comment.created_at).toLocaleDateString()}
              </span>
              <span
                className={`px-1 py-0.2 rounded text-[9px] font-medium whitespace-nowrap ${
                  isResolved
                    ? 'bg-zinc-500/10 text-zinc-500 border border-zinc-500/20'
                    : 'bg-cme-primary/10 text-cme-primary border border-cme-primary/20'
                }`}
              >
                {isResolved ? 'Resolved' : 'Open'}
              </span>
            </div>
            {canComment && (
              <div className="flex items-center gap-1 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    if (editingCommentId === comment.id) {
                      setEditingCommentId(null);
                    } else {
                      setEditingCommentId(comment.id);
                      setEditingCommentText(comment.content);
                    }
                  }}
                  className="p-0.5 rounded hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors cursor-pointer"
                  data-testid="edit-comment-btn"
                  title="Edit comment"
                >
                  <Pencil className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => handleToggleCommentStatus(comment.id, comment.status)}
                  className="px-1.5 py-0.5 rounded border border-cme-border-base hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base text-[10px] leading-tight font-medium transition-colors cursor-pointer"
                  data-testid="resolve-comment-btn"
                  title="Toggle resolved status"
                >
                  {isResolved ? 'Reopen' : '✓ Resolve'}
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteComment(comment.id)}
                  className="p-0.5 rounded hover:bg-rose-500/10 text-cme-text-muted hover:text-rose-500 transition-colors cursor-pointer"
                  data-testid="delete-comment-btn"
                  title="Delete comment"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            )}
          </div>

          {/* Anchored Quote if present */}
          {quoteText && (
            <div className="mx-3 mt-2 text-xs italic text-cme-text-muted border-l-2 border-cme-primary pl-2 py-0.5 bg-cme-primary/5 rounded-r">
              "{quoteText}"
            </div>
          )}

          {/* Root Comment Content / Edit Form */}
          {editingCommentId === comment.id ? (
            <div className="p-2 space-y-1.5 bg-cme-bg-subtle/30 border-b border-cme-border-base">
              <textarea
                value={editingCommentText}
                onChange={(e) => setEditingCommentText(e.target.value)}
                className="w-full p-1.5 text-xs bg-cme-bg-surface border border-cme-border-base rounded text-cme-text-base focus:outline-hidden focus:border-cme-primary resize-y min-h-[48px]"
                autoFocus
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setEditingCommentId(null)}
                  className="px-2 py-0.5 text-[11px] rounded border border-cme-border-base hover:bg-cme-bg-hover text-cme-text-muted cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => handleEditComment(comment.id)}
                  className="px-2.5 py-0.5 text-[11px] rounded bg-cme-primary hover:bg-cme-primary/90 text-white font-medium cursor-pointer"
                >
                  Save
                </button>
              </div>
            </div>
          ) : (
            <div
              className="px-3 py-1.5 text-xs text-cme-text-base prose prose-xs dark:prose-invert max-w-none leading-relaxed"
              dangerouslySetInnerHTML={{ __html: parseMarkdownToHtml(comment.content || '') }}
            />
          )}

          {/* Nested Replies */}
          {replies.length > 0 && (
            <div className="border-t border-cme-border-base/40 divide-y divide-cme-border-base/30 bg-cme-bg-subtle/30">
              {replies.map((reply: CommentRecord) => {
                const rAuthor = reply.author || {
                  id: '',
                  username: 'Collaborator',
                  display_name: 'Collaborator',
                  avatar_color: '#6366f1',
                };
                const rName = rAuthor.display_name || rAuthor.username || 'Collaborator';
                const rColor = rAuthor.avatar_color || '#6366f1';
                const rInitials = rName.slice(0, 2).toUpperCase();
                return (
                  <div key={reply.id} className="px-3 py-1.5 flex items-start gap-2 text-xs">
                    <span
                      className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full text-white font-bold text-[8px] flex-shrink-0 mt-0.5"
                      style={{ backgroundColor: rColor }}
                    >
                      {rInitials}
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1.5 mb-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-medium text-cme-text-base text-[11px]">{rName}</span>
                          <LlmBadge model={reply.llm_model} />
                          <span className="text-cme-text-muted text-[10px]">
                            {new Date(reply.created_at).toLocaleDateString()}
                          </span>
                        </div>
                        {canComment && (
                          <button
                            type="button"
                            onClick={() => {
                              if (editingCommentId === reply.id) {
                                setEditingCommentId(null);
                              } else {
                                setEditingCommentId(reply.id);
                                setEditingCommentText(reply.content);
                              }
                            }}
                            className="p-0.5 text-cme-text-muted hover:text-cme-text-base rounded cursor-pointer"
                            title="Edit reply"
                          >
                            <Pencil className="w-2.5 h-2.5" />
                          </button>
                        )}
                      </div>
                      {editingCommentId === reply.id ? (
                        <div className="pt-1 space-y-1.5">
                          <textarea
                            value={editingCommentText}
                            onChange={(e) => setEditingCommentText(e.target.value)}
                            className="w-full p-1.5 text-xs bg-cme-bg-surface border border-cme-border-base rounded text-cme-text-base focus:outline-hidden focus:border-cme-primary resize-y min-h-[40px]"
                            autoFocus
                          />
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingCommentId(null)}
                              className="px-2 py-0.5 text-[10px] rounded border border-cme-border-base hover:bg-cme-bg-hover text-cme-text-muted cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={() => handleEditComment(reply.id)}
                              className="px-2 py-0.5 text-[10px] rounded bg-cme-primary hover:bg-cme-primary/90 text-white font-medium cursor-pointer"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div
                          className="text-cme-text-base prose prose-xs dark:prose-invert max-w-none leading-relaxed"
                          dangerouslySetInnerHTML={{ __html: parseMarkdownToHtml(reply.content || '') }}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Inline Reply Form */}
          {canComment && (
            <div className="px-2.5 py-1 bg-cme-bg-surface border-t border-cme-border-base flex items-center gap-1.5">
              <input
                type="text"
                placeholder="Write a reply..."
                value={replyInputs[comment.id] || ''}
                onChange={(e) =>
                  setReplyInputs((prev) => ({ ...prev, [comment.id]: e.target.value }))
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    handleReplyComment(comment.id);
                  }
                }}
                className="reply-input flex-1 px-2 py-0.5 rounded-md border border-cme-border-base bg-cme-bg-surface text-xs text-cme-text-base focus:outline-none focus:border-cme-primary"
                data-testid="inline-reply-input"
              />
              <button
                type="button"
                onClick={() => handleReplyComment(comment.id)}
                disabled={isSubmittingReply[comment.id]}
                className="reply-submit-btn px-2.5 py-0.5 rounded-md bg-cme-primary hover:bg-cme-primary/90 text-white font-medium text-xs transition-colors cursor-pointer disabled:opacity-50"
                data-testid="inline-reply-submit-btn"
              >
                {isSubmittingReply[comment.id] ? '...' : 'Reply'}
              </button>
            </div>
          )}
        </div>
      );
    },
    [
      canComment,
      editingCommentId,
      editingCommentText,
      replyInputs,
      isSubmittingReply,
      handleDeleteComment,
      handleEditComment,
      handleReplyComment,
      handleToggleCommentStatus,
    ]
  );

  const renderSuggestionCard = useCallback(
    (sugg: SuggestionRecord) => (
      <ReaderSuggestionCard
        key={sugg.id}
        suggestion={sugg}
        onAccept={handleAcceptSuggestion}
        onReject={handleRejectSuggestion}
        onArchive={handleArchiveSuggestion}
      />
    ),
    [handleAcceptSuggestion, handleRejectSuggestion, handleArchiveSuggestion]
  );

  const effectiveSuggestions = useMemo(() => {
    if (isHistorical) {
      return showNextRevDiff ? revisionDiffSuggestions : [];
    }
    return showReviews && showInTextReviews
      ? suggestions.filter((s) => s.status === 'PENDING' || s.status === 'REVISION_DIFF')
      : [];
  }, [isHistorical, showNextRevDiff, revisionDiffSuggestions, showReviews, showInTextReviews, suggestions]);

  const effectiveComments = useMemo(() => {
    if (isHistorical) return [];
    return showReviews && showInTextReviews
      ? comments.filter((c) => !c.parent_id && c.status === 'OPEN')
      : [];
  }, [isHistorical, showReviews, showInTextReviews, comments]);

  // Render markdown content into rich blocks with IDs on headings
  const renderedContent = useMemo(() => {
    if (!activeContent) return null;
    return renderMarkdown(
      activeContent,
      (code, id) => {
        navigator.clipboard.writeText(code);
        setCopiedCodeId(id);
        setTimeout(() => setCopiedCodeId(null), 2000);
      },
      copiedCodeId,
      document?.id || document?.path || '',
      activeContent,
      document?.path || '',
      numberHeaders,
      effectiveComments,
      renderCommentCard,
      effectiveSuggestions,
      renderSuggestionCard
    );
  }, [
    activeContent,
    document?.id,
    document?.path,
    copiedCodeId,
    numberHeaders,
    linkValVer,
    effectiveComments,
    renderCommentCard,
    effectiveSuggestions,
    renderSuggestionCard,
  ]);

  if (isLoading) {
    return (
      <div className="max-w-4xl mx-auto p-8 space-y-4 animate-pulse">
        <div className="h-10 bg-cme-bg-subtle rounded w-1/3" />
        <div className="h-4 bg-cme-bg-subtle rounded w-1/4" />
        <div className="h-96 bg-cme-bg-subtle rounded-2xl mt-8" />
      </div>
    );
  }

  if (isError || !document) {
    return (
      <div className="max-w-md mx-auto mt-16 p-6 border border-rose-500/20 bg-rose-500/10 rounded-2xl text-center space-y-3">
        <AlertCircle className="w-8 h-8 text-rose-500 mx-auto" />
        <h2 className="text-base font-semibold text-rose-600 dark:text-rose-400">
          Documentation Not Found
        </h2>
        <p className="text-xs text-cme-text-muted">
          {(error as any)?.message || `Could not find document at "${rawTarget}".`}
        </p>
        <div className="pt-2 flex items-center justify-center gap-2">
          <button
            type="button"
            onClick={handleReturnToPreviousLocation}
            className="px-4 py-2 border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-cme-text-base rounded-lg text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            data-testid="not-found-back-btn"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Go Back</span>
          </button>
          <Link
            to="/"
            className="px-4 py-2 bg-cme-primary text-white rounded-lg text-xs font-medium hover:bg-cme-primary-hover inline-block"
          >
            Back to Workspace
          </Link>
        </div>
      </div>
    );
  }

  const fontClass =
    fontMode === 'serif'
      ? 'font-serif'
      : fontMode === 'mono'
      ? 'font-mono'
      : 'font-sans';

  const containerWidthClass = widthMode === 'full' ? 'max-w-none w-full' : 'max-w-7xl mx-auto';
  const widthClass = widthMode === 'full' ? 'max-w-none w-full' : 'max-w-4xl mx-auto';

  const prefStorageKey = document.id || document.path || rawTarget;
  const handleSetFontMode = (nextFont: FontMode) => {
    setFontMode(nextFont);
    setReaderDocumentPreference(prefStorageKey, { fontMode: nextFont });
  };
  const handleToggleWidthMode = () => {
    const nextWidth: WidthMode = widthMode === 'standard' ? 'full' : 'standard';
    setWidthMode(nextWidth);
    setReaderDocumentPreference(prefStorageKey, { widthMode: nextWidth });
  };

  return (
    <div className="h-full flex overflow-hidden bg-cme-bg-base text-cme-text-base">
      <div
        ref={scrollContainerRef}
        id="reader-scroll-container"
        data-testid="reader-scroll-container"
        className="flex-1 overflow-y-auto min-w-0 pb-24"
      >
        {/* Top Reader Controls Header */}
      <header className="sticky top-0 z-20 bg-cme-bg-base/95 backdrop-blur-md border-b border-cme-border-base px-4 md:px-8 py-2.5 shadow-xs">
        <div className={`${containerWidthClass} flex items-center justify-between gap-4`}>
          {/* Left Metadata & History Navigation */}
          <div className="flex items-center gap-2 truncate">
            {/* Back / Forward Navigation Buttons */}
            <div className="flex items-center gap-1 flex-shrink-0">
              <button
                type="button"
                onClick={handleReturnToPreviousLocation}
                className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors"
                title="Go back to previous location or page (Alt+Left)"
                data-testid="reader-back-btn"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => navigate(1)}
                className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors"
                title="Go forward to next page (Alt+Right)"
                data-testid="reader-forward-btn"
              >
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-cme-primary/10 text-cme-primary text-[11px] font-semibold tracking-wide uppercase flex-shrink-0">
              <BookOpen className="w-3.5 h-3.5" />
              <span>Reader Mode</span>
            </span>
            <span className="truncate text-xs font-mono text-cme-text-muted hidden sm:inline">
              {document.path}
            </span>
          </div>

          {/* Right Toolbar Controls */}
          <div className="flex items-center gap-1.5">
            {/* Font Style Switcher */}
            <div className="hidden md:flex items-center border border-cme-border-base rounded-lg p-0.5 bg-cme-bg-surface text-xs">
              <button
                onClick={() => handleSetFontMode('sans')}
                className={`px-2 py-1 rounded font-sans transition-colors ${
                  fontMode === 'sans'
                    ? 'bg-cme-primary text-white font-medium'
                    : 'text-cme-text-muted hover:text-cme-text-base'
                }`}
                title="Sans-serif typography"
                data-testid="reader-font-sans"
              >
                Sans
              </button>
              <button
                onClick={() => handleSetFontMode('serif')}
                className={`px-2 py-1 rounded font-serif transition-colors ${
                  fontMode === 'serif'
                    ? 'bg-cme-primary text-white font-medium'
                    : 'text-cme-text-muted hover:text-cme-text-base'
                }`}
                title="Serif typography"
                data-testid="reader-font-serif"
              >
                Serif
              </button>
              <button
                onClick={() => handleSetFontMode('mono')}
                className={`px-2 py-1 rounded font-mono transition-colors ${
                  fontMode === 'mono'
                    ? 'bg-cme-primary text-white font-medium'
                    : 'text-cme-text-muted hover:text-cme-text-base'
                }`}
                title="Monospace typography"
                data-testid="reader-font-mono"
              >
                Mono
              </button>
            </div>

            {/* Width Toggle */}
            <button
              onClick={handleToggleWidthMode}
              className={`p-1.5 rounded-lg border transition-colors hidden sm:flex ${
                widthMode === 'full'
                  ? 'bg-cme-primary text-white border-cme-primary shadow-sm'
                  : 'border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover'
              }`}
              title={widthMode === 'full' ? 'Restore column width' : 'Expand to full pane width'}
              data-testid="reader-width-toggle"
            >
              {widthMode === 'full' ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>

            {/* Find in Document Button (Ctrl+F) */}
            <button
              onClick={() => setShowFindBar((prev) => !prev)}
              className={`p-1.5 rounded-lg border transition-colors ${
                showFindBar
                  ? 'bg-cme-primary text-white border-cme-primary shadow-sm'
                  : 'border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover'
              }`}
              title="Find in document (Ctrl+F)"
              data-testid="reader-find-toggle-btn"
            >
              <Search className="w-3.5 h-3.5" />
              <span className="sr-only">Find in document</span>
            </button>

            {/* Review Overlay Toggle */}
            <button
              onClick={handleToggleReviews}
              className={`relative p-1.5 rounded-lg border transition-colors ${
                showReviews
                  ? 'bg-cme-primary text-white border-cme-primary shadow-sm'
                  : 'border-cme-border-base bg-cme-bg-surface text-cme-text-base hover:bg-cme-bg-hover'
              }`}
              data-testid="review-overlay-toggle"
              title={
                showReviews
                  ? 'Reviews: ON (Click to toggle review sidebar & annotations)'
                  : 'Reviews: OFF (Click to show review sidebar & annotations)'
              }
            >
              <MessageSquare className="w-3.5 h-3.5" />
              <span className="sr-only">Reviews: {showReviews ? 'ON' : 'OFF'}</span>
              {openReviewsCount > 0 && (
                <span
                  data-testid="reader-reviews-count"
                  className="absolute -top-1 -right-1 px-1 min-w-[14px] h-3.5 flex items-center justify-center rounded-full text-[9px] font-bold bg-amber-500 text-white"
                >
                  {openReviewsCount}
                </span>
              )}
            </button>

            {/* AI Dialog Sidecar Toggle */}
            <button
              onClick={() => toggleDialogSidecar()}
              className={`p-1.5 rounded-lg border transition-colors ${
                dialogSidecarOpen
                  ? 'bg-cme-primary text-white border-cme-primary shadow-sm'
                  : 'border-cme-border-base bg-cme-bg-surface text-cme-text-base hover:bg-cme-bg-hover'
              }`}
              data-testid="reader-dialog-sidecar-toggle"
              title="Toggle AI Dialog Sidecar (Ctrl+L)"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span className="sr-only">AI Dialog</span>
            </button>

            {/* Refresh Document Button (Issue #19) */}
            <button
              onClick={handleRefresh}
              disabled={isRefreshing}
              className={`relative p-1.5 rounded-lg border transition-all ${
                hasNewVersion
                  ? 'border-amber-500/60 bg-amber-500/10 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20 shadow-xs'
                  : 'border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base'
              }`}
              title={
                hasNewVersion
                  ? refreshReason === 'comments'
                    ? 'New comment responses available — click to reload'
                    : refreshReason === 'content'
                    ? 'New document version available — click to reload'
                    : 'New version or comment responses available — click to reload'
                  : 'Reload document content'
              }
              data-testid="reader-refresh-btn"
              data-has-update={hasNewVersion ? 'true' : 'false'}
              data-refresh-reason={refreshReason || ''}
            >
              <RotateCw
                className={`w-3.5 h-3.5 ${
                  isRefreshing
                    ? 'animate-spin text-cme-primary'
                    : hasNewVersion
                    ? 'text-amber-600 dark:text-amber-400'
                    : ''
                }`}
              />
              <span className="sr-only">Refresh</span>
              {hasNewVersion && (
                <span
                  className="absolute -top-0.5 -right-0.5 flex h-2 w-2"
                  data-testid="reader-refresh-badge"
                  title="Update available"
                >
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500" />
                </span>
              )}
            </button>

            {/* Copy Permalink */}
            <button
              onClick={handleCopyPermalink}
              className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-xs font-medium text-cme-text-muted hover:text-cme-text-base transition-colors"
              title={copiedPermalink ? 'Permalink Copied!' : 'Copy Permalink to Document'}
              data-testid="reader-copy-permalink-btn"
            >
              {copiedPermalink ? (
                <Check className="w-3.5 h-3.5 text-emerald-500" />
              ) : (
                <Link2 className="w-3.5 h-3.5 text-indigo-500" />
              )}
              <span className="sr-only">{copiedPermalink ? 'Copied!' : 'Permalink'}</span>
            </button>

            {/* Select in File Tree */}
            <button
              onClick={() => triggerRevealInFileTree({ path: document.path, id: document.id })}
              className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-xs font-medium text-cme-text-muted hover:text-cme-text-base transition-colors"
              title="Select document in file tree"
              data-testid="reader-select-in-file-tree-btn"
            >
              <FolderTree className="w-3.5 h-3.5" />
              <span className="sr-only">Select in file tree</span>
            </button>

            {/* Revision History */}
            <button
              onClick={() => {
                setHistoryModalOpen(true);
                if (docId) {
                  queryClient.invalidateQueries({ queryKey: ['document-revisions', docId] });
                }
              }}
              className={`p-1.5 rounded-lg border transition-colors ${
                isHistorical
                  ? 'bg-indigo-500/10 border-indigo-500/40 text-indigo-600 dark:text-indigo-400 shadow-xs'
                  : 'border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base'
              }`}
              title={`Revision History (${revisions.length} revision${revisions.length === 1 ? '' : 's'})${
                isHistorical ? ` — Viewing v${selectedRevNumber}` : ''
              }`}
              data-testid="reader-history-btn"
            >
              <History className="w-3.5 h-3.5" />
              <span className="sr-only">Revision History</span>
            </button>

            {/* Switch to Edit Mode */}
            <Link
              to={buildDocumentUrl('documents', document.id, getDocumentDisplayTitle(document.title, document.path))}
              onClick={() => {
                setSelectedRevNumber(null);
                setViewMode('edit');
              }}
              className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-xs font-medium text-cme-text-base transition-colors"
              title={canEdit ? "Open in Collaborative Editor" : "Open in Editor (View / Comment Only)"}
              data-testid="switch-to-editor-btn"
            >
              {canEdit ? (
                <Edit3 className="w-3.5 h-3.5 text-cme-text-muted" />
              ) : (
                <Lock className="w-3.5 h-3.5 text-amber-500" />
              )}
              <span className="sr-only">{canEdit ? 'Edit' : 'View in Editor'}</span>
            </Link>
          </div>
        </div>
      </header>

      {/* In-Document Find Bar */}
      <ReaderFindBar
        isOpen={showFindBar}
        onClose={() => setShowFindBar(false)}
        containerRef={scrollContainerRef}
        contentRootRef={articleRef}
      />

      {/* Main Reading Area with Right Sticky Table of Contents */}
      <div className={`${containerWidthClass} px-4 md:px-8 pt-8 flex gap-8 items-start`}>
        {/* Document Article Body */}
        <main className={`flex-1 min-w-0 ${widthClass} ${isResizingOutline ? '' : 'transition-all'}`}>
          {hasNewVersion && (
            <div
              data-testid="reader-refresh-banner"
              className="mb-6 p-3.5 bg-amber-500/10 border border-amber-500/30 rounded-xl flex items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-200 animate-in fade-in slide-in-from-top-1 duration-200"
            >
              <div className="flex items-center gap-2.5">
                <span className="relative flex h-2.5 w-2.5 flex-shrink-0">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-500" />
                </span>
                <span className="font-medium" data-testid="reader-refresh-banner-message">
                  {refreshReason === 'comments'
                    ? 'New comment responses or review threads were added. Click Refresh to update the page.'
                    : refreshReason === 'content'
                    ? 'The document text has been updated on the server. Click Refresh to reload.'
                    : 'New updates or comment responses available on the server. Click Refresh to reload.'}
                </span>
              </div>
              <button
                type="button"
                onClick={handleRefresh}
                disabled={isRefreshing}
                className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-medium shadow-xs transition-colors cursor-pointer flex-shrink-0 disabled:opacity-50"
                data-testid="reader-banner-refresh-btn"
              >
                <RotateCw className={`w-3 h-3 ${isRefreshing ? 'animate-spin' : ''}`} />
                <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
              </button>
            </div>
          )}

          {isHistorical && (
            <div
              data-testid="historical-revision-banner"
              className="mb-6 p-4 rounded-xl border border-indigo-500/30 bg-indigo-500/5 dark:bg-indigo-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs shadow-xs animate-in fade-in slide-in-from-top-1 duration-200"
            >
              <div className="flex items-start sm:items-center gap-3">
                <div className="p-2 rounded-lg bg-indigo-500/20 text-indigo-600 dark:text-indigo-400 flex-shrink-0">
                  <History className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-cme-text-base text-sm" data-testid="historical-banner-title">
                      Viewing Revision v{selectedRevNumber}
                    </span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 font-medium">
                      Historical Snapshot
                    </span>
                  </div>
                  <p className="text-cme-text-muted mt-0.5 text-xs">
                    Edited by <strong className="text-cme-text-base">{selectedRevisionDetail?.author_name || 'Author'}</strong>
                    {selectedRevisionDetail?.created_at && (
                      <> on {new Date(selectedRevisionDetail.created_at).toLocaleString()}</>
                    )}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                {nextRevNumber !== null && (
                  <label
                    className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface text-cme-text-base text-xs cursor-pointer select-none hover:bg-cme-bg-hover transition-colors"
                    title={`Highlight changes between v${selectedRevNumber} and v${nextRevNumber} inline`}
                  >
                    <input
                      type="checkbox"
                      checked={showNextRevDiff}
                      onChange={(e) => setShowNextRevDiff(e.target.checked)}
                      className="rounded text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                      data-testid="toggle-next-rev-diff"
                    />
                    <span>Show changes to v{nextRevNumber}</span>
                  </label>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedRevNumber(null)}
                  className="px-3 py-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 font-medium text-xs transition-colors cursor-pointer"
                  data-testid="return-to-latest-btn"
                >
                  Return to Latest
                </button>
                <Link
                  to={buildDocumentUrl('documents', document.id, getDocumentDisplayTitle(document.title, document.path))}
                  onClick={() => {
                    setSelectedRevNumber(null);
                    setViewMode('edit');
                  }}
                  className="px-3 py-1.5 rounded-lg bg-cme-primary hover:bg-cme-primary/90 text-white font-medium text-xs transition-colors flex items-center gap-1.5 shadow-xs cursor-pointer"
                  data-testid="edit-latest-from-history-btn"
                  title="Editing is always performed on the latest version"
                >
                  <Edit3 className="w-3 h-3" />
                  <span>Edit Latest Version</span>
                </Link>
              </div>
            </div>
          )}

          <article
            ref={articleRef}
            className={`prose dark:prose-invert max-w-none text-cme-text-base ${fontClass} leading-relaxed`}
            data-testid="reader-article"
          >
            {isLoadingSelectedRevision ? (
              <div className="py-16 flex flex-col items-center justify-center gap-3 text-cme-text-muted" data-testid="revision-loading-spinner">
                <RotateCw className="w-6 h-6 animate-spin text-indigo-500" />
                <span className="text-xs">Loading revision snapshot...</span>
              </div>
            ) : (
              renderedContent
            )}
          </article>
        </main>

        {/* Right Sticky Column: Document Outline (Table of Contents) */}
        <aside
          style={{ width: `${outlineWidth || 288}px` }}
          className="relative hidden md:block sticky top-20 flex-shrink-0 self-start"
          data-testid="reader-outline-sidebar"
        >
          {/* Left-edge Resize Handle */}
          <div
            onMouseDown={handleOutlineResizeStart}
            className={`absolute -left-2 top-0 bottom-0 w-4 cursor-col-resize z-20 flex items-center justify-center transition-colors group select-none`}
            title="Drag to resize outline"
            data-testid="outline-resizer"
          >
            <div
              className={`w-1 h-full rounded-full transition-colors ${
                isResizingOutline ? 'bg-cme-primary' : 'group-hover:bg-cme-primary/50'
              }`}
            />
          </div>
          <div className="border border-cme-border-base rounded-2xl bg-cme-bg-surface overflow-hidden shadow-sm">
            <DocumentOutline
              headings={headings}
              markdown={activeContent}
              onSelectHeading={(id) => {
                const container = scrollContainerRef.current;
                const currentScroll = container ? container.scrollTop : 0;
                useNavigationStore.getState().recordLinkJump(
                  {
                    pathname: typeof window !== 'undefined' ? window.location.pathname : '',
                    search: typeof window !== 'undefined' ? window.location.search : '',
                    hash: typeof window !== 'undefined' ? window.location.hash : '',
                    scrollTop: currentScroll,
                    docId: document?.id,
                    title: document?.title || document?.path,
                  },
                  id
                );
                scrollTarget(id);
              }}
            />
          </div>
        </aside>
      </div>
      </div>

      {/* Floating Back to Previous Location Button (appears after following a link) */}
      {lastLinkJump && (
        <div
          className="fixed bottom-6 right-8 z-30 animate-in fade-in slide-in-from-bottom-2 duration-200"
          data-testid="reader-link-back-container"
        >
          <button
            type="button"
            onClick={handleReturnToPreviousLocation}
            className="flex items-center gap-2 px-3.5 py-2 rounded-full bg-cme-bg-surface/95 backdrop-blur-md border border-cme-border-base shadow-lg hover:shadow-xl text-xs font-medium text-cme-text-base hover:text-cme-primary hover:border-cme-primary/40 transition-all cursor-pointer group"
            title="Go back to where you were before following the link"
            data-testid="reader-link-back-floating-btn"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-cme-primary group-hover:-translate-x-0.5 transition-transform" />
            <span>Back to previous location</span>
            <span
              onClick={(e) => {
                e.stopPropagation();
                clearLastLinkJump();
              }}
              className="ml-1 p-0.5 rounded-full hover:bg-cme-bg-hover text-cme-text-subtle hover:text-cme-text-muted transition-colors cursor-pointer"
              title="Dismiss"
              data-testid="reader-link-back-floating-dismiss"
            >
              <X className="w-3 h-3" />
            </span>
          </button>
        </div>
      )}

      {/* Review Sidebar */}
      {showReviews && isSidebarOpen && (
        <ReviewSidebar
          onScrollToAnchor={handleScrollToAnchorInReader}
          onApplyReplacement={handleApplyReplacementInReader}
        />
      )}

      {/* AI Agent Dialog Sidecar */}
      {dialogSidecarOpen && (
        <DialogSidecar
          documentId={document?.id}
          documentTitle={document?.title}
          documentPath={document?.path}
          documentContent={latestContentRef.current || document?.content}
          onApplyDiff={handleApplyDiffInReader}
          onApplyReplacement={handleApplyReplacementInReader}
          onJumpToEdit={handleJumpToEditInReader}
          onNavigateToDocument={(target) => {
            if (target.documentId && target.documentId !== document?.id) {
              navigate(`/docs/${target.documentId}`);
            } else if (!target.documentId && target.documentPath && target.documentPath !== document?.path) {
              navigate(`/docs/by-path?path=${encodeURIComponent(target.documentPath)}`);
            }
          }}
          onReviewAction={(actionType) => {
            if (actionType === 'accept_suggestion') {
              if (docId) {
                queryClient.invalidateQueries({ queryKey: ['reader-suggestions', docId] });
              }
              queryClient.invalidateQueries({ queryKey: ['doc-reader'] });
            } else {
              setHasNewVersion(true);
              setRefreshReason(actionType.includes('comment') ? 'comments' : 'all');
            }
          }}
        />
      )}

      {/* Floating Suggest / Comment Review Popup */}
      {canComment && floatingMenuPos && (
        <div
          ref={floatingMenuRef}
          style={{
            top: `${floatingMenuPos.top}px`,
            left: `${floatingMenuPos.left}px`,
            transform: 'translateX(-50%)',
          }}
          className="fixed z-40 flex items-center gap-1 p-1 rounded-xl bg-cme-bg-surface border border-cme-border-base shadow-xl animate-in fade-in zoom-in-95 duration-100 select-none backdrop-blur-xs"
          data-testid="reader-floating-review-menu"
        >
          <button
            type="button"
            data-testid="suggest-edit-btn"
            onClick={handleOpenSuggestion}
            className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 rounded-lg transition-colors cursor-pointer"
            title="Suggest an edit to selected text"
          >
            <GitPullRequest className="w-3.5 h-3.5" />
            Suggest Edit
          </button>

          <div className="w-[1px] h-3.5 bg-cme-border-base mx-0.5" />

          <button
            type="button"
            data-testid="add-comment-btn"
            onClick={handleOpenComment}
            className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-cme-primary hover:bg-cme-primary/10 rounded-lg transition-colors cursor-pointer"
            title="Add a comment on selected text"
          >
            <MessageSquare className="w-3.5 h-3.5" />
            Comment
          </button>

          <div className="w-[1px] h-3.5 bg-cme-border-base mx-0.5" />

          <button
            type="button"
            data-testid="reader-ask-agent-btn"
            onClick={() => {
              if (document) {
                useDialogStore.getState().setContextSnapshot({
                  document_id: document.id,
                  document_title: document.title,
                  document_path: document.path,
                  selected_text: readerSelectedText,
                });
                useUIStore.getState().setDialogSidecarOpen(true);
                setFloatingMenuPos(null);
              }
            }}
            className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/50 rounded-lg transition-colors cursor-pointer"
            title="Ask your AI agent about selected text"
          >
            <Sparkles className="w-3.5 h-3.5" />
            Ask Agent
          </button>
        </div>
      )}

      {/* Review Modals */}
      <NewSuggestionModal />
      <NewCommentModal />

      {/* Revision History Modal */}
      {document && (
        <DocumentHistoryModal
          isOpen={historyModalOpen}
          onClose={() => setHistoryModalOpen(false)}
          documentId={document.id}
          documentTitle={document.title || 'Document'}
          revisions={revisions}
          selectedRevisionNumber={selectedRevNumber}
          onSelectRevision={(revNum) => setSelectedRevNumber(revNum)}
          onReturnToLatest={() => setSelectedRevNumber(null)}
          isLoading={isLoadingRevisions}
        />
      )}
    </div>
  );
};

// Markdown block renderer helper with heading slug anchors, KaTeX math, and Mermaid support
export function renderMarkdown(
  content: string,
  onCopyCode: (code: string, id: string) => void = () => {},
  copiedCodeId: string | null = null,
  currentDocTarget: string = '',
  currentDocMarkdown: string = '',
  currentDocPath: string = '',
  numberHeaders: boolean = false,
  comments: CommentRecord[] = [],
  renderCommentCard?: (comment: CommentRecord) => React.ReactNode,
  suggestions: SuggestionRecord[] = [],
  renderSuggestionCard?: (suggestion: SuggestionRecord) => React.ReactNode
): React.ReactNode[] {
  const lines = content.split('\n');
  const lineStarts: number[] = new Array(lines.length);
  let curOffset = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    lineStarts[idx] = curOffset;
    curOffset += lines[idx].length + 1;
  }

  const rootComments = comments
    .filter((c) => !c.parent_id && c.status === 'OPEN')
    .map((c) => {
      let targetPos = -1;
      const reconciled = reconcileAnchor(c.anchor, content);
      if (reconciled?.range) {
        targetPos = reconciled.range.end;
      } else if (c.anchor?.quote?.exact) {
        const q = c.anchor.quote.exact;
        const idx = content.indexOf(q);
        if (idx !== -1) {
          targetPos = idx + q.length;
        }
      } else if (typeof c.anchor?.offset === 'number') {
        targetPos = c.anchor.offset + (c.anchor?.quote?.exact?.length || 0);
      }
      const quote =
        c.anchor?.quote?.exact || (typeof c.anchor?.quote === 'string' ? c.anchor.quote : '');
      return { comment: c, targetPos, quote };
    });

  const activeSuggestions = suggestions
    .filter((s) => s.status === 'PENDING' || s.status === 'REVISION_DIFF')
    .map((s) => {
      let targetPos = -1;
      const reconciled = reconcileAnchor(s.anchor, content);
      if (reconciled?.range) {
        targetPos = reconciled.range.end;
      } else if (s.anchor?.quote?.exact) {
        const q = s.anchor.quote.exact;
        const idx = content.indexOf(q);
        if (idx !== -1) {
          targetPos = idx + q.length;
        }
      } else if (s.original_text) {
        const idx = content.indexOf(s.original_text);
        if (idx !== -1) {
          targetPos = idx + s.original_text.length;
        }
      } else if (typeof s.anchor?.offset === 'number') {
        targetPos = s.anchor.offset + (s.anchor?.quote?.exact?.length || 0);
      }
      const quote =
        s.anchor?.quote?.exact ||
        (typeof s.anchor?.quote === 'string' ? s.anchor.quote : '') ||
        s.original_text ||
        '';
      return { suggestion: s, targetPos, quote };
    });

  const commentQuotes = rootComments
    .map((rc) => rc.quote)
    .filter((q): q is string => Boolean(q && !q.includes('\n') && q.trim().length >= 2));

  const suggestionQuotes = activeSuggestions
    .map((as) => as.quote)
    .filter((q): q is string => Boolean(q && !q.includes('\n') && q.trim().length >= 2));

  const allRawQuotes = [...commentQuotes, ...suggestionQuotes];
  const allStrippedQuotes = allRawQuotes
    .map((q) => stripMarkdownFormatting(q))
    .filter((q): q is string => Boolean(q && q.trim().length >= 2));
  const reviewQuotes = Array.from(new Set([...allRawQuotes, ...allStrippedQuotes]));

  const blockList: { element: React.ReactNode; start: number; end: number }[] = [];
  const addBlock = (el: React.ReactNode, startL: number, endL: number) => {
    const s = lineStarts[startL] ?? 0;
    const e = (lineStarts[endL] ?? s) + (lines[endL]?.length ?? 0);
    const enrichedEl = React.isValidElement(el)
      ? React.cloneElement(el as React.ReactElement<any>, {
          'data-block-start': s,
          'data-block-end': e,
          className: `${(el.props as any)?.className || ''} cme-reader-block`.trim(),
        })
      : el;
    blockList.push({ element: enrichedEl, start: s, end: e });
  };

  let i = 0;
  const slugCounts: Record<string, number> = {};
  const counters: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];

  let activeListIndents: number[] = [0];
  const olCounters = new Map<number, number>();

  const getListLevel = (indentStr: string): number => {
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
  };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced Code Block or Mermaid block (``` or ~~~)
    const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      activeListIndents = [0];
      olCounters.clear();
      const fenceMarker = fenceMatch[1];
      const fenceChar = fenceMarker[0];
      const fenceLen = fenceMarker.length;
      const rawInfo = fenceMatch[2].trim();

      // For backticks, info string cannot contain backticks
      if (!(fenceChar === '`' && rawInfo.includes('`'))) {
        const startBlockLine = i;
        const codeLines: string[] = [];
        i++;
        while (i < lines.length) {
          const closeMatch = lines[i].match(/^[ \t]{0,3}(`{3,}|~{3,})\s*$/);
          if (
            closeMatch &&
            closeMatch[1][0] === fenceChar &&
            closeMatch[1].length >= fenceLen
          ) {
            break;
          }
          codeLines.push(lines[i]);
          i++;
        }
        const endBlockLine = i;
        i++; // skip closing fence
        const code = codeLines.join('\n');
        const codeBlockId = `code-block-${startBlockLine}`;

        if (rawInfo === 'mermaid') {
          addBlock(
            <MermaidBlock key={`mermaid-${startBlockLine}`} source={code} />,
            startBlockLine,
            endBlockLine
          );
        } else if (parseTikzFenceInfo(rawInfo).isTikz) {
          const tikzInfo = parseTikzFenceInfo(rawInfo);
          addBlock(
            <TikzBlock key={`tikz-${startBlockLine}`} source={code} themeMode={tikzInfo.theme} />,
            startBlockLine,
            endBlockLine
          );
        } else if (rawInfo === 'gantt' || rawInfo === 'hierarchical-gantt') {
          addBlock(
            <VegaGanttBlock key={`gantt-${startBlockLine}`} source={code} />,
            startBlockLine,
            endBlockLine
          );
        } else {
          const langLower = (rawInfo || '').toLowerCase().trim();
          const effectiveLang = (langLower === 'none' || langLower === 'text') ? '' : langLower;

          let highlighted = '';
          if (code.length > 0) {
            try {
              if (effectiveLang && hljs.getLanguage(effectiveLang)) {
                highlighted = hljs.highlight(code, { language: effectiveLang, ignoreIllegals: true }).value;
              } else if (effectiveLang) {
                highlighted = hljs.highlightAuto(code).value;
              } else {
                const autoRes = hljs.highlightAuto(code);
                highlighted = autoRes.value || escapeHtml(code);
              }
            } catch {
              highlighted = escapeHtml(code);
            }
          }

          const linesInBlock = code.split('\n');
          const lineCount = code.length === 0 ? 1 : linesInBlock.length;

          addBlock(
            <div
              key={`code-${startBlockLine}`}
              className="my-4 rounded-xl border border-cme-border-base bg-cme-bg-surface overflow-hidden group shadow-sm"
            >
              <div className="flex items-center justify-between px-3.5 py-1.5 bg-cme-bg-subtle text-xs font-mono text-cme-text-muted border-b border-cme-border-base">
                <span>{effectiveLang || 'none'}</span>
                <button
                  onClick={() => onCopyCode(code, codeBlockId)}
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors"
                  title="Copy code"
                >
                  {copiedCodeId === codeBlockId ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-500" />
                      <span className="text-[10px] text-emerald-500">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span className="text-[10px]">Copy</span>
                    </>
                  )}
                </button>
              </div>
              <div className="flex p-4 overflow-x-auto font-mono text-xs leading-6 bg-cme-bg-base/50">
                <div
                  className="line-numbers-gutter select-none text-right pr-3 pl-1 text-cme-text-subtle/50 font-mono text-xs leading-6 border-r border-cme-border-base/40 mr-3 flex-shrink-0"
                  aria-hidden="true"
                >
                  {Array.from({ length: lineCount }, (_, idx) => (
                    <div key={idx}>{idx + 1}</div>
                  ))}
                </div>
                <pre className="font-mono text-xs text-cme-text-base leading-6 flex-1 overflow-x-auto whitespace-pre">
                  <code
                    className={effectiveLang ? `hljs language-${effectiveLang}` : 'hljs'}
                    dangerouslySetInnerHTML={{ __html: highlighted || '\n' }}
                  />
                </pre>
              </div>
            </div>,
            startBlockLine,
            endBlockLine
          );
        }
        continue;
      }
    }

    // Display Math Block $$...$$
    if (line.trim().startsWith('$$')) {
      const startBlockLine = i;
      const mathLines: string[] = [];
      const trimmedLine = line.trim();
      const afterOpen = trimmedLine.slice(2);
      const singleLineEndIdx = afterOpen.indexOf('$$');

      if (singleLineEndIdx !== -1) {
        // Single-line display math: $$...$$ (handles indentation like 3 spaces in lists)
        const formula = afterOpen.slice(0, singleLineEndIdx).trim();
        if (formula.length > 0) {
          mathLines.push(formula);
        }
        i++;
      } else {
        // Multi-line display math block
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
            i++;
            break;
          } else {
            mathLines.push(curLine);
            i++;
          }
        }
      }
      const endBlockLine = i - 1;
      const formula = mathLines.join('\n');
      let renderedHtml = formula;
      try {
        renderedHtml = katex.renderToString(formula, { displayMode: true, throwOnError: false });
      } catch {
        // fallback
      }
      addBlock(
        <div
          key={`math-${startBlockLine}`}
          className="my-4 p-4 rounded-xl bg-cme-bg-subtle border border-cme-border-base text-center overflow-x-auto"
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />,
        startBlockLine,
        endBlockLine
      );
      continue;
    }

    // Headings #, ##, ###, ####, #####, ######
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      activeListIndents = [0];
      olCounters.clear();
      const level = headingMatch[1].length;
      const rawText = headingMatch[2].trim();
      const strippedText = stripHeadingNumberPrefix(rawText) || rawText;
      const baseSlug = slugify(strippedText.replace(/[*_`]/g, ''));
      const count = slugCounts[baseSlug] || 0;
      slugCounts[baseSlug] = count + 1;
      const id = count === 0 ? baseSlug : `${baseSlug}-${count}`;

      counters[level - 1] += 1;
      for (let k = level; k < 6; k++) {
        counters[k] = 0;
      }
      let startIdx = 0;
      while (startIdx < level - 1 && counters[startIdx] === 0) {
        startIdx++;
      }
      const numParts: number[] = [];
      for (let k = startIdx; k < level; k++) {
        numParts.push(counters[k] || 1);
      }
      const numberPrefix =
        numParts.length === 1 ? `${numParts[0]}.` : `${numParts.join('.')}.`;

      const displayText = numberHeaders ? strippedText : rawText;
      const headingContent = renderInlineFormatted(
        displayText,
        currentDocTarget,
        currentDocMarkdown,
        currentDocPath,
        false,
        reviewQuotes
      );

      const numberBadge = numberHeaders ? (
        <span
          className="cme-heading-number select-none mr-2 text-cme-primary/70 font-mono text-[0.88em]"
          data-testid="reader-heading-number"
        >
          {numberPrefix}
        </span>
      ) : null;

      let headingElement: React.ReactNode;
      if (level === 1) {
        headingElement = (
          <h1
            key={`h-${i}`}
            id={id}
            className="text-2xl md:text-3xl font-bold tracking-tight mt-8 mb-4 pt-4 border-b border-cme-border-base pb-2 scroll-mt-20 flex items-center"
          >
            {numberBadge}
            <span>{headingContent}</span>
          </h1>
        );
      } else if (level === 2) {
        headingElement = (
          <h2
            key={`h-${i}`}
            id={id}
            className="text-xl md:text-2xl font-bold tracking-tight mt-6 mb-3 scroll-mt-20 flex items-center"
          >
            {numberBadge}
            <span>{headingContent}</span>
          </h2>
        );
      } else if (level === 3) {
        headingElement = (
          <h3
            key={`h-${i}`}
            id={id}
            className="text-lg md:text-xl font-semibold mt-5 mb-2 scroll-mt-20 flex items-center"
          >
            {numberBadge}
            <span>{headingContent}</span>
          </h3>
        );
      } else {
        headingElement = (
          <h4
            key={`h-${i}`}
            id={id}
            className="text-base font-semibold mt-4 mb-2 scroll-mt-20 text-cme-text-muted flex items-center"
          >
            {numberBadge}
            <span>{headingContent}</span>
          </h4>
        );
      }

      addBlock(headingElement, i, i);
      i++;
      continue;
    }

    // Blockquote >
    if (line.startsWith('>')) {
      activeListIndents = [0];
      olCounters.clear();
      const startBlockLine = i;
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
      const endBlockLine = i - 1;

      const renderQuoteBodyBlocks = (bodyLines: string[], keyPrefix: string): React.ReactNode[] => {
        const innerBlocks: React.ReactNode[] = [];
        let currentPara: string[] = [];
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

        const flushPara = (idx: number) => {
          if (currentPara.length === 0) return;
          const paraText = currentPara.join(' ');
          currentPara = [];
          qActiveIndents = [0];
          qOlCounters.clear();
          innerBlocks.push(
            <p key={`${keyPrefix}-p-${idx}`} className="my-1.5 first:mt-0 last:mb-0 leading-relaxed">
              {renderInlineFormatted(
                paraText,
                currentDocTarget,
                currentDocMarkdown,
                currentDocPath,
                true,
                reviewQuotes
              )}
            </p>
          );
        };

        for (let qIdx = 0; qIdx < bodyLines.length; qIdx++) {
          const qLine = bodyLines[qIdx];

          if (qLine.trim() === '') {
            flushPara(qIdx);
            continue;
          }

          // Task list item inside quote/callout
          const qTaskMatch = qLine.match(/^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/);
          if (qTaskMatch) {
            flushPara(qIdx);
            const level = getQuoteListLevel(qTaskMatch[1]);
            qOlCounters.delete(level);
            const checked = qTaskMatch[2].toLowerCase() === 'x';
            innerBlocks.push(
              <div
                key={`${keyPrefix}-task-${qIdx}`}
                className="flex items-center gap-2 my-1 text-sm"
                style={{ marginLeft: `${level * 1.5}rem` }}
                data-testid="reader-task-item"
                data-level={level}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  readOnly
                  className="rounded text-cme-primary border-cme-border-base focus:ring-0"
                />
                <span className={checked ? 'line-through text-cme-text-muted' : ''}>
                  {renderInlineFormatted(
                    qTaskMatch[3],
                    currentDocTarget,
                    currentDocMarkdown,
                    currentDocPath,
                    true,
                    reviewQuotes
                  )}
                </span>
              </div>
            );
            continue;
          }

          // Ordered list item inside quote/callout
          const qOlMatch = qLine.match(/^(\s*)(\d+)[.)](?:\s+(.*))?$/);
          if (qOlMatch) {
            flushPara(qIdx);
            const level = getQuoteListLevel(qOlMatch[1]);
            const parsedNum = parseInt(qOlMatch[2], 10);
            const prevCount = qOlCounters.get(level) || 0;
            let effectiveNum: number;
            if (prevCount === 0) {
              effectiveNum = isNaN(parsedNum) ? 1 : parsedNum;
            } else if (!isNaN(parsedNum) && parsedNum > 1 && parsedNum !== prevCount) {
              effectiveNum = parsedNum;
            } else {
              effectiveNum = prevCount + 1;
            }
            qOlCounters.set(level, effectiveNum);

            const olStyleType =
              level % 3 === 1 ? 'lower-alpha' : level % 3 === 2 ? 'lower-roman' : 'decimal';
            const marginRem = 1.25 + level * 1.5;

            innerBlocks.push(
              <li
                key={`${keyPrefix}-ol-${qIdx}`}
                className={`text-sm my-0.5 ${level === 0 ? 'ml-5 list-decimal' : ''}`}
                style={{
                  marginLeft: `${marginRem}rem`,
                  listStyleType: olStyleType,
                  counterSet: `list-item ${effectiveNum}`,
                }}
                value={effectiveNum}
                data-testid="reader-list-item"
                data-list-type="ordered"
                data-level={level}
              >
                {renderInlineFormatted(
                  qOlMatch[3] || '',
                  currentDocTarget,
                  currentDocMarkdown,
                  currentDocPath,
                  true,
                  reviewQuotes
                )}
              </li>
            );
            continue;
          }

          // Unordered list item inside quote/callout
          const qUlMatch = qLine.match(/^(\s*)([-*+])(?:\s+(.*))?$/);
          if (qUlMatch) {
            flushPara(qIdx);
            const level = getQuoteListLevel(qUlMatch[1]);
            qOlCounters.delete(level);
            const ulStyleType =
              level % 3 === 1 ? 'circle' : level % 3 === 2 ? 'square' : 'disc';
            const marginRem = 1.0 + level * 1.5;

            innerBlocks.push(
              <li
                key={`${keyPrefix}-ul-${qIdx}`}
                className={`text-sm my-0.5 ${level === 0 ? 'ml-4 list-disc' : ''}`}
                style={{
                  marginLeft: `${marginRem}rem`,
                  listStyleType: ulStyleType,
                }}
                data-testid="reader-list-item"
                data-list-type="unordered"
                data-level={level}
              >
                {renderInlineFormatted(
                  qUlMatch[3] || '',
                  currentDocTarget,
                  currentDocMarkdown,
                  currentDocPath,
                  true,
                  reviewQuotes
                )}
              </li>
            );
            continue;
          }

          currentPara.push(qLine);
        }

        flushPara(bodyLines.length);
        return innerBlocks;
      };

      // Check if this blockquote is a GFM Alert / Obsidian Callout (e.g. > [!NOTE])
      const calloutMeta = quoteLines.length > 0 ? parseCalloutHeader(quoteLines[0]) : null;
      if (calloutMeta) {
        const CalloutIcon = getCalloutReactIcon(calloutMeta.type);
        const contentBlocks = renderQuoteBodyBlocks(quoteLines.slice(1), `callout-${startBlockLine}`);

        addBlock(
          <div
            key={`callout-${startBlockLine}`}
            data-callout={calloutMeta.type}
            className={`cme-callout cme-callout-${calloutMeta.type} my-4 rounded-lg border-l-4 p-4 shadow-xs`}
          >
            <div className="cme-callout-title flex items-center gap-2 font-semibold text-base mb-2">
              <CalloutIcon className="w-5 h-5 flex-shrink-0" />
              <span>
                {renderInlineFormatted(
                  calloutMeta.title,
                  currentDocTarget,
                  currentDocMarkdown,
                  currentDocPath,
                  true,
                  reviewQuotes
                )}
              </span>
            </div>
            {contentBlocks.length > 0 && (
              <div className="cme-callout-content space-y-2 text-sm leading-relaxed">
                {contentBlocks}
              </div>
            )}
          </div>,
          startBlockLine,
          endBlockLine
        );
        continue;
      }

      const quoteBlocks = renderQuoteBodyBlocks(quoteLines, `quote-${startBlockLine}`);

      addBlock(
        <blockquote
          key={`quote-${startBlockLine}`}
          className="my-3 pl-4 border-l-4 border-cme-primary italic text-cme-text-muted bg-cme-primary/5 py-2 rounded-r-lg space-y-2"
        >
          {quoteBlocks.length > 0 ? (
            quoteBlocks
          ) : (
            <p className="my-1.5 first:mt-0 last:mb-0 leading-relaxed">&nbsp;</p>
          )}
        </blockquote>,
        startBlockLine,
        endBlockLine
      );
      continue;
    }

    // GFM Table: | Header 1 | Header 2 | followed by delimiter row | --- | --- |
    const curTrimmed = line.trim();
    if (curTrimmed.includes('|') && i + 1 < lines.length) {
      const nextTrimmed = lines[i + 1].trim();
      const isDelimiter = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?$/.test(nextTrimmed);
      if (isDelimiter) {
        activeListIndents = [0];
        olCounters.clear();
        const startBlockLine = i;
        const tableLines: string[] = [curTrimmed, nextTrimmed];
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

        addBlock(
          <div
            key={`table-${startBlockLine}`}
            className="cme-table-block-node my-4 overflow-x-auto rounded-xl border border-cme-border-base bg-cme-bg-surface shadow-sm"
          >
            <table className="w-full text-left text-sm border-collapse">
              <thead className="bg-cme-bg-subtle/80 text-cme-text-base border-b border-cme-border-base font-semibold">
                <tr>
                  {headerCells.map((header, colIdx) => (
                    <th
                      key={colIdx}
                      className="px-4 py-2.5 text-xs font-semibold tracking-wider border-r border-cme-border-base/40 last:border-r-0 whitespace-nowrap"
                      style={{ textAlign: alignments[colIdx] || 'left' }}
                    >
                      {renderInlineFormatted(header, currentDocTarget, currentDocMarkdown, currentDocPath, false, reviewQuotes)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-cme-border-base/40 text-cme-text-base">
                {dataRows.map((rowCells, rIdx) => (
                  <tr
                    key={rIdx}
                    className={
                      rIdx % 2 === 1
                        ? 'bg-cme-bg-subtle/20 hover:bg-cme-bg-hover/40'
                        : 'hover:bg-cme-bg-hover/40'
                    }
                  >
                    {headerCells.map((_, colIdx) => (
                      <td
                        key={colIdx}
                        className="px-4 py-2 text-xs border-r border-cme-border-base/40 last:border-r-0"
                        style={{ textAlign: alignments[colIdx] || 'left' }}
                      >
                        {renderInlineFormatted(rowCells[colIdx] || '', currentDocTarget, currentDocMarkdown, currentDocPath, false, reviewQuotes)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
          startBlockLine,
          curIdx - 1
        );

        i = curIdx;
        continue;
      }
    }

    // Horizontal Rule / Divider (---, ***, ___, - - -, * * *, etc.)
    if (/^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line.trim())) {
      activeListIndents = [0];
      olCounters.clear();
      addBlock(
        <hr
          key={`hr-${i}`}
          className="my-6 border-0 border-t border-cme-border-base"
          data-testid="markdown-hr"
        />,
        i,
        i
      );
      i++;
      continue;
    }

    // Task list / Checkbox (- [ ], * [ ], + [ ], 1. [ ], etc. with optional indentation)
    const taskMatch = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/);
    if (taskMatch) {
      const level = getListLevel(taskMatch[1]);
      olCounters.delete(level);
      const checked = taskMatch[2].toLowerCase() === 'x';
      addBlock(
        <div
          key={`task-${i}`}
          className="flex items-center gap-2 my-1 text-sm"
          style={{ marginLeft: `${level * 1.5}rem` }}
          data-testid="reader-task-item"
          data-level={level}
        >
          <input
            type="checkbox"
            checked={checked}
            readOnly
            className="rounded text-cme-primary border-cme-border-base focus:ring-0"
          />
          <span className={checked ? 'line-through text-cme-text-muted' : ''}>
            {renderInlineFormatted(taskMatch[3], currentDocTarget, currentDocMarkdown, currentDocPath, false, reviewQuotes)}
          </span>
        </div>,
        i,
        i
      );
      i++;
      continue;
    }

    // Ordered List (\d+\. or \d+\) with optional indentation)
    const olMatch = line.match(/^(\s*)(\d+)[.)](?:\s+(.*))?$/);
    if (olMatch) {
      const level = getListLevel(olMatch[1]);
      const parsedNum = parseInt(olMatch[2], 10);
      const prevCount = olCounters.get(level) || 0;
      let effectiveNum: number;
      if (prevCount === 0) {
        effectiveNum = isNaN(parsedNum) ? 1 : parsedNum;
      } else {
        if (!isNaN(parsedNum) && parsedNum > 1 && parsedNum !== prevCount) {
          effectiveNum = parsedNum;
        } else {
          effectiveNum = prevCount + 1;
        }
      }
      olCounters.set(level, effectiveNum);

      const olStyleType =
        level % 3 === 1 ? 'lower-alpha' : level % 3 === 2 ? 'lower-roman' : 'decimal';
      const marginRem = 1.25 + level * 1.5;

      addBlock(
        <li
          key={`ol-${i}`}
          className={`text-sm my-0.5 ${level === 0 ? 'ml-5 list-decimal' : ''}`}
          style={{
            marginLeft: `${marginRem}rem`,
            listStyleType: olStyleType,
            counterSet: `list-item ${effectiveNum}`,
          }}
          value={effectiveNum}
          data-testid="reader-list-item"
          data-list-type="ordered"
          data-level={level}
        >
          {renderInlineFormatted(olMatch[3] || '', currentDocTarget, currentDocMarkdown, currentDocPath, false, reviewQuotes)}
        </li>,
        i,
        i
      );
      i++;
      continue;
    }

    // Unordered List (- or * or + with optional indentation)
    const ulMatch = line.match(/^(\s*)([-*+])(?:\s+(.*))?$/);
    if (ulMatch) {
      const level = getListLevel(ulMatch[1]);
      olCounters.delete(level);
      const ulStyleType =
        level % 3 === 1 ? 'circle' : level % 3 === 2 ? 'square' : 'disc';
      const marginRem = 1.0 + level * 1.5;

      addBlock(
        <li
          key={`li-${i}`}
          className={`text-sm my-0.5 ${level === 0 ? 'ml-4 list-disc' : ''}`}
          style={{
            marginLeft: `${marginRem}rem`,
            listStyleType: ulStyleType,
          }}
          data-testid="reader-list-item"
          data-list-type="unordered"
          data-level={level}
        >
          {renderInlineFormatted(ulMatch[3] || '', currentDocTarget, currentDocMarkdown, currentDocPath, false, reviewQuotes)}
        </li>,
        i,
        i
      );
      i++;
      continue;
    }

    // Empty line
    if (line.trim() === '') {
      i++;
      continue;
    }

    // Normal Paragraph
    activeListIndents = [0];
    olCounters.clear();
    addBlock(
      <p key={`p-${i}`} className="my-2 text-sm leading-relaxed">
        {renderInlineFormatted(line, currentDocTarget, currentDocMarkdown, currentDocPath, false, reviewQuotes)}
      </p>,
      i,
      i
    );
    i++;
  }

  const hasComments = rootComments.length > 0 && Boolean(renderCommentCard);
  const hasSuggestions = activeSuggestions.length > 0 && Boolean(renderSuggestionCard);

  if (!hasComments && !hasSuggestions) {
    return blockList.map((b) => b.element);
  }

  if (blockList.length === 0) {
    return [
      <div
        key="inline-comments-empty-doc"
        className="cme-inline-comments-container my-3 space-y-2 select-text"
        data-testid="inline-comments-container"
      >
        {[
          ...(hasComments ? rootComments.map((rc) => renderCommentCard!(rc.comment)) : []),
          ...(hasSuggestions ? activeSuggestions.map((as) => renderSuggestionCard!(as.suggestion)) : []),
        ]}
      </div>,
    ];
  }

  const commentsByBlock: Record<number, CommentRecord[]> = {};
  if (hasComments) {
    for (const rc of rootComments) {
      let assignedBlock = blockList.length - 1;
      if (rc.targetPos >= 0) {
        if (rc.targetPos <= blockList[0].end) {
          assignedBlock = 0;
        } else {
          for (let b = 0; b < blockList.length - 1; b++) {
            if (rc.targetPos >= blockList[b].start && rc.targetPos < blockList[b + 1].start) {
              assignedBlock = b;
              break;
            }
          }
        }
      }
      if (!commentsByBlock[assignedBlock]) {
        commentsByBlock[assignedBlock] = [];
      }
      commentsByBlock[assignedBlock].push(rc.comment);
    }
  }

  const suggestionsByBlock: Record<number, SuggestionRecord[]> = {};
  if (hasSuggestions) {
    for (const as of activeSuggestions) {
      let assignedBlock = blockList.length - 1;
      if (as.targetPos >= 0) {
        if (as.targetPos <= blockList[0].end) {
          assignedBlock = 0;
        } else {
          for (let b = 0; b < blockList.length - 1; b++) {
            if (as.targetPos >= blockList[b].start && as.targetPos < blockList[b + 1].start) {
              assignedBlock = b;
              break;
            }
          }
        }
      }
      if (!suggestionsByBlock[assignedBlock]) {
        suggestionsByBlock[assignedBlock] = [];
      }
      suggestionsByBlock[assignedBlock].push(as.suggestion);
    }
  }

  const finalElements: React.ReactNode[] = [];
  for (let b = 0; b < blockList.length; b++) {
    finalElements.push(blockList[b].element);
    const blockComments = commentsByBlock[b];
    const blockSuggestions = suggestionsByBlock[b];
    if (
      (blockComments && blockComments.length > 0) ||
      (blockSuggestions && blockSuggestions.length > 0)
    ) {
      finalElements.push(
        <div
          key={`inline-comments-${b}`}
          className="cme-inline-comments-container my-3 space-y-2 select-text"
          data-testid="inline-comments-container"
        >
          {[
            ...(blockComments && renderCommentCard ? blockComments.map((c) => renderCommentCard(c)) : []),
            ...(blockSuggestions && renderSuggestionCard ? blockSuggestions.map((s) => renderSuggestionCard(s)) : []),
          ]}
        </div>
      );
    }
  }

  return finalElements;
}

// Inline formatting helper: Bold, Italic, Strikethrough, Inline Code, Inline Math ($...$), Display Math ($$...$$), WikiLinks ([[target]]), Standard Markdown Links ([label](target)), and Embedded Images (![alt](src))
function renderInlineFormatted(
  text: string,
  currentDocTarget: string = '',
  currentDocMarkdown: string = '',
  currentDocPath: string = '',
  inQuote: boolean = false,
  commentQuotes: string[] = []
): React.ReactNode {
  if (!text) return null;

  // Split on:
  // 1. Inline code: `...`
  // 1b. Linked images: [![alt](src)](target) or [![[target]]](target)
  // 2. Embedded images: ![alt](url)
  // 3. WikiLinks: [[target]] or [[target|label]]
  // 4. Custom Pills: [pill:color|label], [pill:label], [status:...], [priority:...]
  // 5. Standard Markdown Links: [label](target)
  // 6. Display Math: $$...$$
  // 7. Inline Math: $...$
  // 8. Strikethrough: ~~...~~
  // 9. Bold Italic: ***...*** or ___...___
  // 10. Bold: **...** or __...__
  // 11. Italic: *...* or _..._
  const parts = text.split(
    /((?<!`)(?:`+).*?(?:`+)(?!`)|(?<!!)\[!\[[^\]]*\]\([^)\n]+\)\]\((?:[^)\n]+)\)|(?<!!)\[!\[\[[^\]]+\]\]\]\((?:[^)\n]+)\)|!\[[^\]]*\]\([^)\n]+\)|!\[\[[^\]]+\]\]|(?<!\!)\[\[[^\]]+\]\]|(?<!!)\[(?:pill|status|priority):(?:[a-zA-Z0-9#_-]+\|)?[^\]\n]+\]|(?<!!)\[[^\]]+\]\([^)\n]+\)|\$\$[^\$\n]+\$\$|\$(?!\s)[^$\n]+(?<!\s)\$|~~[^~\n]+~~|\*\*\*+[^*\n]+\*\*\*+|___+[^_\n]+___+|\*\*(?!\s)(?:[^\*\n]|\*[^\*\n]+?\*)+?\*\*(?!\*)|(?<![a-zA-Z0-9_])__(?!\s)(?:[^_\n]|_[^_\n]+?_)+?__(?![a-zA-Z0-9_])|(?<!\*)\*(?!\s)(?:[^\*\n]|\*\*[^\*\n]+?\*\*)+?(?<!\s)\*(?!\*)|(?<![a-zA-Z0-9_])_(?!\s)(?:[^_\n]|__[^\n]+?__|\*\*[^\n]+?\*\*)+?(?<!\s)_(?![a-zA-Z0-9_]))/g
  );

  let currentOffset = 0;

  return parts.map((part, idx) => {
    const matchOffset = text.indexOf(part, currentOffset);
    if (matchOffset !== -1) {
      currentOffset = matchOffset + part.length;
    }

    // Helper to check if match at matchOffset is enclosed by quotes on this line
    const isMathInQuote = (): boolean => {
      if (inQuote) return true;
      if (matchOffset === -1) return false;
      const beforeChar = matchOffset > 0 ? text[matchOffset - 1] : '';
      const afterChar = matchOffset + part.length < text.length ? text[matchOffset + part.length] : '';
      if ((beforeChar === '"' && afterChar === '"') || (beforeChar === "'" && afterChar === "'")) {
        return true;
      }
      const prefix = text.slice(0, matchOffset);
      const suffix = text.slice(matchOffset + part.length);
      const doubleQuotesBefore = (prefix.match(/"/g) || []).length;
      const doubleQuotesAfter = (suffix.match(/"/g) || []).length;
      if (doubleQuotesBefore % 2 === 1 && doubleQuotesAfter >= 1) {
        return true;
      }
      const singleQuotesBefore = (prefix.match(/'/g) || []).length;
      const singleQuotesAfter = (suffix.match(/'/g) || []).length;
      if (singleQuotesBefore % 2 === 1 && singleQuotesAfter >= 1) {
        return true;
      }
      return false;
    };

    // 1. Inline Code `...` or ``...`` - check first so pills/math inside code are never parsed
    const codeMatch = part.match(/^(?<!`)(`+)(.*?)\1(?!`)$/);
    if (codeMatch) {
      const codeContent = codeMatch[2];
      let renderedCode: React.ReactNode = codeContent;
      if (commentQuotes && commentQuotes.length > 0) {
        for (const q of commentQuotes) {
          if (q && q.length >= 2 && codeContent.includes(q)) {
            const subparts = codeContent.split(q);
            renderedCode = (
              <>
                {subparts.map((sp, sidx) => (
                  <React.Fragment key={sidx}>
                    {sp}
                    {sidx < subparts.length - 1 && (
                      <mark
                        className="cme-review-comment-anchor bg-yellow-400/25 border-b-2 border-yellow-500 rounded-xs text-inherit"
                        data-testid="reader-comment-anchor"
                      >
                        {q}
                      </mark>
                    )}
                  </React.Fragment>
                ))}
              </>
            );
            break;
          }
        }
      }
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 rounded bg-cme-bg-subtle font-mono text-[0.88em] text-pink-600 dark:text-pink-400 border border-cme-border-base"
        >
          {renderedCode}
        </code>
      );
    }

    // 1b. Linked Standard Images: [![alt](src)](href)
    const linkedImgMatch = part.match(/^(?<!!)\[!\[([^\]]*)\]\(([^)\n]+)\)\]\(([^)\n]+)\)$/);
    if (linkedImgMatch) {
      const rawAlt = linkedImgMatch[1].trim();
      const rawSrc = linkedImgMatch[2].trim();
      const rawHref = linkedImgMatch[3].trim();
      const parsed = parseImageDimensionAndAlt(rawAlt, rawSrc);
      const targetInfo = parseImageTarget(rawSrc);
      const cleanSrc = targetInfo.cleanSrc;
      const displayAlt = parsed.altText || targetInfo.title || cleanSrc;
      const resolvedSrc = isExternalUrl(cleanSrc) || cleanSrc.startsWith('data:') || cleanSrc.startsWith('blob:')
        ? (cleanSrc.includes(' ') ? encodeURI(cleanSrc) : cleanSrc)
        : getWorkspaceFileUrl(cleanSrc, currentDocPath);
      const { imgStyle } = getImageStyles(parsed);

      const imgNode = (
        <img
          src={resolvedSrc}
          alt={displayAlt}
          className="block align-middle"
          style={imgStyle}
          onError={(e) => {
            const el = e.currentTarget;
            el.style.display = 'none';
            const parent = el.parentElement;
            if (parent && !parent.querySelector('.broken-image-fallback')) {
              const fallback = document.createElement('span');
              fallback.className = 'broken-image-fallback inline-flex items-center gap-1.5 px-2 py-1 text-xs font-mono rounded border border-rose-500/40 bg-rose-500/10 text-rose-500';
              fallback.innerHTML = `🖼⚠ Image not found: <span class="underline font-semibold">${cleanSrc}</span>`;
              parent.appendChild(fallback);
            }
          }}
        />
      );

      const cleanHref = rawHref.trim();
      const external = isExternalUrl(cleanHref) || cleanHref.startsWith('mailto:');
      if (external) {
        return (
          <a
            key={idx}
            href={cleanHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block my-0.5 mx-0.5 rounded overflow-hidden align-middle hover:opacity-80 transition-opacity max-w-full"
            title={`${displayAlt} (Click to open ${cleanHref})`}
          >
            {imgNode}
          </a>
        );
      }

      const hashIdx = cleanHref.indexOf('#');
      const rawFile = hashIdx >= 0 ? cleanHref.slice(0, hashIdx).trim() : cleanHref;
      const anchor = hashIdx >= 0 ? cleanHref.slice(hashIdx + 1).trim() : '';
      const anchorSlug = anchor ? slugify(anchor) : '';
      const resolvedDoc = findWorkspacePath(rawFile, currentDocPath) || rawFile;
      const isSameDoc = currentDocPath && (resolvedDoc.toLowerCase() === currentDocPath.toLowerCase() || `${resolvedDoc.toLowerCase()}.md` === currentDocPath.toLowerCase());
      const hashHref = anchorSlug ? `#${anchorSlug}` : '';

      if (isSameDoc && anchorSlug) {
        return (
          <a
            key={idx}
            href={hashHref}
            className="inline-block my-0.5 mx-0.5 rounded overflow-hidden align-middle hover:opacity-80 transition-opacity max-w-full"
            title={`${displayAlt} (Click to jump to #${anchorSlug})`}
            onClick={(e) => {
              e.preventDefault();
              const container = typeof document !== 'undefined' ? document.getElementById('reader-scroll-container') : null;
              const currentScroll = container ? container.scrollTop : 0;
              useNavigationStore.getState().recordLinkJump(
                {
                  pathname: typeof window !== 'undefined' ? window.location.pathname : '',
                  search: typeof window !== 'undefined' ? window.location.search : '',
                  hash: typeof window !== 'undefined' ? window.location.hash : '',
                  scrollTop: currentScroll,
                  docId: currentDocTarget,
                  title: currentDocPath,
                },
                anchor || anchorSlug
              );
              const el = findHeadingElement(anchor || anchorSlug);
              if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          >
            {imgNode}
          </a>
        );
      }

      const docLink = `/docs/by-path?path=${encodeURIComponent(resolvedDoc)}${hashHref}`;
      return (
        <Link
          key={idx}
          to={docLink}
          className="inline-block my-0.5 mx-0.5 rounded overflow-hidden align-middle hover:opacity-80 transition-opacity max-w-full"
          title={`${displayAlt} (Click to view ${cleanHref}, Ctrl+Click to edit)`}
          onClick={(e) => {
            const container = typeof document !== 'undefined' ? document.getElementById('reader-scroll-container') : null;
            const currentScroll = container ? container.scrollTop : 0;
            if (currentDocTarget) useNavigationStore.getState().saveScrollPosition(currentDocTarget, currentScroll);
            if (currentDocPath) useNavigationStore.getState().saveScrollPosition(currentDocPath, currentScroll);
            useNavigationStore.getState().recordLinkJump(
              {
                pathname: typeof window !== 'undefined' ? window.location.pathname : '',
                search: typeof window !== 'undefined' ? window.location.search : '',
                hash: typeof window !== 'undefined' ? window.location.hash : '',
                scrollTop: currentScroll,
                docId: currentDocTarget,
                title: currentDocPath,
              },
              resolvedDoc
            );
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              window.dispatchEvent(
                new CustomEvent('cme-open-wikilink', {
                  detail: { target: resolvedDoc, anchor: anchorSlug },
                })
              );
            }
          }}
        >
          {imgNode}
        </Link>
      );
    }

    // 1c. Linked Obsidian Embeds: [![[target]]](href)
    const linkedEmbMatch = part.match(/^(?<!!)\[!\[\[([^\]]+)\]\]\]\(([^)\n]+)\)$/);
    if (linkedEmbMatch) {
      const inner = linkedEmbMatch[1].trim();
      const rawHref = linkedEmbMatch[2].trim();
      const pipeIdx = inner.indexOf('|');
      const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
      const altOrSize = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : '').trim();
      const parsed = parseImageDimensionAndAlt(altOrSize);
      const targetInfo = parseImageTarget(rawTarget);
      const cleanSrc = targetInfo.cleanSrc;
      const displayAlt = parsed.altText || targetInfo.title || cleanSrc;
      const resolvedSrc = isExternalUrl(cleanSrc) || cleanSrc.startsWith('data:') || cleanSrc.startsWith('blob:')
        ? (cleanSrc.includes(' ') ? encodeURI(cleanSrc) : cleanSrc)
        : getWorkspaceFileUrl(cleanSrc, currentDocPath);
      const { imgStyle } = getImageStyles(parsed);

      const imgNode = (
        <img
          src={resolvedSrc}
          alt={displayAlt}
          className="block align-middle"
          style={imgStyle}
          onError={(e) => {
            const el = e.currentTarget;
            el.style.display = 'none';
            const parent = el.parentElement;
            if (parent && !parent.querySelector('.broken-image-fallback')) {
              const fallback = document.createElement('span');
              fallback.className = 'broken-image-fallback inline-flex items-center gap-1.5 px-2 py-1 text-xs font-mono rounded border border-rose-500/40 bg-rose-500/10 text-rose-500';
              fallback.innerHTML = `🖼⚠ Image not found: <span class="underline font-semibold">${cleanSrc}</span>`;
              parent.appendChild(fallback);
            }
          }}
        />
      );

      const cleanHref = rawHref.trim();
      const external = isExternalUrl(cleanHref) || cleanHref.startsWith('mailto:');
      if (external) {
        return (
          <a
            key={idx}
            href={cleanHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block my-0.5 mx-0.5 rounded overflow-hidden align-middle hover:opacity-80 transition-opacity max-w-full"
            title={`${displayAlt} (Click to open ${cleanHref})`}
          >
            {imgNode}
          </a>
        );
      }

      const hashIdx = cleanHref.indexOf('#');
      const rawFile = hashIdx >= 0 ? cleanHref.slice(0, hashIdx).trim() : cleanHref;
      const anchor = hashIdx >= 0 ? cleanHref.slice(hashIdx + 1).trim() : '';
      const anchorSlug = anchor ? slugify(anchor) : '';
      const resolvedDoc = findWorkspacePath(rawFile, currentDocPath) || rawFile;
      const isSameDoc = currentDocPath && (resolvedDoc.toLowerCase() === currentDocPath.toLowerCase() || `${resolvedDoc.toLowerCase()}.md` === currentDocPath.toLowerCase());
      const hashHref = anchorSlug ? `#${anchorSlug}` : '';

      if (isSameDoc && anchorSlug) {
        return (
          <a
            key={idx}
            href={hashHref}
            className="inline-block my-0.5 mx-0.5 rounded overflow-hidden align-middle hover:opacity-80 transition-opacity max-w-full"
            title={`${displayAlt} (Click to jump to #${anchorSlug})`}
            onClick={(e) => {
              e.preventDefault();
              const container = typeof document !== 'undefined' ? document.getElementById('reader-scroll-container') : null;
              const currentScroll = container ? container.scrollTop : 0;
              useNavigationStore.getState().recordLinkJump(
                {
                  pathname: typeof window !== 'undefined' ? window.location.pathname : '',
                  search: typeof window !== 'undefined' ? window.location.search : '',
                  hash: typeof window !== 'undefined' ? window.location.hash : '',
                  scrollTop: currentScroll,
                  docId: currentDocTarget,
                  title: currentDocPath,
                },
                anchor || anchorSlug
              );
              const el = findHeadingElement(anchor || anchorSlug);
              if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          >
            {imgNode}
          </a>
        );
      }

      const docLink = `/docs/by-path?path=${encodeURIComponent(resolvedDoc)}${hashHref}`;
      return (
        <Link
          key={idx}
          to={docLink}
          className="inline-block my-0.5 mx-0.5 rounded overflow-hidden align-middle hover:opacity-80 transition-opacity max-w-full"
          title={`${displayAlt} (Click to view ${cleanHref}, Ctrl+Click to edit)`}
          onClick={(e) => {
            const container = typeof document !== 'undefined' ? document.getElementById('reader-scroll-container') : null;
            const currentScroll = container ? container.scrollTop : 0;
            if (currentDocTarget) useNavigationStore.getState().saveScrollPosition(currentDocTarget, currentScroll);
            if (currentDocPath) useNavigationStore.getState().saveScrollPosition(currentDocPath, currentScroll);
            useNavigationStore.getState().recordLinkJump(
              {
                pathname: typeof window !== 'undefined' ? window.location.pathname : '',
                search: typeof window !== 'undefined' ? window.location.search : '',
                hash: typeof window !== 'undefined' ? window.location.hash : '',
                scrollTop: currentScroll,
                docId: currentDocTarget,
                title: currentDocPath,
              },
              resolvedDoc
            );
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              window.dispatchEvent(
                new CustomEvent('cme-open-wikilink', {
                  detail: { target: resolvedDoc, anchor: anchorSlug },
                })
              );
            }
          }}
        >
          {imgNode}
        </Link>
      );
    }

    // 2a. Obsidian Embeds: ![[target]] or ![[target|alt]] or ![[target|alt|size]]
    if (part.startsWith('![[') && part.endsWith(']]')) {
      const inner = part.slice(3, -2);
      const pipeIdx = inner.indexOf('|');
      const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
      const altOrSize = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : '').trim();
      const parsed = parseImageDimensionAndAlt(altOrSize);
      const targetInfo = parseImageTarget(rawTarget);
      const cleanSrc = targetInfo.cleanSrc;
      const displayAlt = parsed.altText || targetInfo.title || cleanSrc;
      const resolvedSrc = isExternalUrl(cleanSrc)
        ? (cleanSrc.includes(' ') ? encodeURI(cleanSrc) : cleanSrc)
        : getWorkspaceFileUrl(cleanSrc, currentDocPath);
      const { linkStyle, imgStyle } = getImageStyles(parsed);

      return (
        <a
          key={idx}
          href={resolvedSrc}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block my-1 rounded border border-cme-border-base bg-cme-bg-surface overflow-hidden align-middle hover:border-cme-primary transition-colors max-w-full"
          title={`${displayAlt} (Click to open)`}
          style={linkStyle}
        >
          <img
            src={resolvedSrc}
            alt={displayAlt}
            className="block align-middle"
            style={imgStyle}
            onError={(e) => {
              const el = e.currentTarget;
              el.style.display = 'none';
              const parent = el.parentElement;
              if (parent && !parent.querySelector('.broken-image-fallback')) {
                const fallback = document.createElement('span');
                fallback.className = 'broken-image-fallback inline-flex items-center gap-1.5 px-2 py-1 text-xs font-mono rounded border border-rose-500/40 bg-rose-500/10 text-rose-500';
                fallback.innerHTML = `🖼⚠ Image not found: <span class="underline font-semibold">${cleanSrc}</span>`;
                parent.appendChild(fallback);
              }
            }}
          />
        </a>
      );
    }

    // 2b. Standard Embedded images: ![alt](src)
    if (part.startsWith('![') && part.includes('](') && part.endsWith(')')) {
      const imgMatch = part.match(/^!\[([^\]]*)\]\(([^)\n]+)\)$/);
      if (imgMatch) {
        const rawAlt = imgMatch[1].trim();
        const rawSrc = imgMatch[2].trim();
        const parsed = parseImageDimensionAndAlt(rawAlt, rawSrc);
        const targetInfo = parseImageTarget(rawSrc);
        const cleanSrc = targetInfo.cleanSrc;
        const displayAlt = parsed.altText || targetInfo.title || cleanSrc;
        const resolvedSrc = isExternalUrl(cleanSrc)
          ? (cleanSrc.includes(' ') ? encodeURI(cleanSrc) : cleanSrc)
          : getWorkspaceFileUrl(cleanSrc, currentDocPath);
        const { linkStyle, imgStyle } = getImageStyles(parsed);

        return (
          <a
            key={idx}
            href={resolvedSrc}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block my-1 rounded border border-cme-border-base bg-cme-bg-surface overflow-hidden align-middle hover:border-cme-primary transition-colors max-w-full"
            title={`${displayAlt} (Click to open)`}
            style={linkStyle}
          >
            <img
              src={resolvedSrc}
              alt={displayAlt}
              className="block align-middle"
              style={imgStyle}
              onError={(e) => {
                const el = e.currentTarget;
                el.style.display = 'none';
                const parent = el.parentElement;
                if (parent && !parent.querySelector('.broken-image-fallback')) {
                  const fallback = document.createElement('span');
                  fallback.className = 'broken-image-fallback inline-flex items-center gap-1.5 px-2 py-1 text-xs font-mono rounded border border-rose-500/40 bg-rose-500/10 text-rose-500';
                  fallback.innerHTML = `🖼⚠ Image not found: <span class="underline font-semibold">${cleanSrc}</span>`;
                  parent.appendChild(fallback);
                }
              }}
            />
          </a>
        );
      }
    }

    // 2c. Custom Pills & Badges: [pill:color|label], [pill:label], [status:...], [priority:...]
    const parsedPill = parsePillSyntax(part);
    if (parsedPill) {
      const style = resolvePillStyle(parsedPill.color);
      const isHex = parsedPill.isCustomHex;
      const customStyle = isHex
        ? {
            backgroundColor: `${parsedPill.color}20`,
            borderColor: `${parsedPill.color}40`,
            color: parsedPill.color,
          }
        : undefined;
      const dotBg = isHex ? parsedPill.color : style.dotColor;

      return (
        <span
          key={idx}
          className={`cme-pill inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium border align-baseline select-none my-0.5 mx-0.5 ${style.bgClass} ${style.textClass} ${style.borderClass}`}
          style={customStyle}
          data-testid="cme-pill"
          data-color={parsedPill.color}
          title={part}
        >
          <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ backgroundColor: dotBg }} />
          <span>{parsedPill.label}</span>
        </span>
      );
    }

    // 3. WikiLinks [[target]] or [[target|label]]
    // 4. Standard Markdown Links [label](target)
    const isWiki = part.startsWith('[[') && part.endsWith(']]');
    const mdMatch = !isWiki ? part.match(/^\[([^\]]+)\]\(([^)\n]+)\)$/) : null;

    if (isWiki || mdMatch) {
      let cleanTarget = '';
      let label = '';
      if (isWiki) {
        const inner = part.slice(2, -2);
        const [target, alias] = inner.split('|');
        cleanTarget = (target || '').trim();
        label = (alias || '').trim();
      } else if (mdMatch) {
        label = mdMatch[1].trim();
        cleanTarget = parseImageTarget(mdMatch[2]).cleanSrc;
      }

      const external = isExternalUrl(cleanTarget);
      const hashIndex = cleanTarget.indexOf('#');
      const targetDoc = !external && hashIndex >= 0 ? cleanTarget.slice(0, hashIndex).trim() : cleanTarget;
      const rawAnchor = !external && hashIndex >= 0 ? cleanTarget.slice(hashIndex + 1).trim() : '';
      let isSameDoc = !external && (cleanTarget.startsWith('#') || targetDoc === '');
      let effectiveAnchor = rawAnchor;
      if (!external && !isSameDoc && targetDoc && currentDocMarkdown) {
        const headings = extractDocumentHeadings(currentDocMarkdown);
        if (headings.some((h) => matchesHeadingTarget(h.rawText, targetDoc))) {
          isSameDoc = true;
          effectiveAnchor = rawAnchor || targetDoc;
        }
      }
      const resolvedWorkspaceDoc = !external && !isSameDoc && targetDoc ? findWorkspacePath(targetDoc, currentDocPath) : '';
      const effectiveTargetDoc = resolvedWorkspaceDoc || targetDoc;
      const strippedAnchor = stripHeadingNumberPrefix(effectiveAnchor);
      const anchorSlug = effectiveAnchor ? slugify(strippedAnchor || effectiveAnchor) : '';
      const isNonMarkdownAsset = !external && !isSameDoc && !isMarkdownPath(effectiveTargetDoc);

      const displayLabel = label || (isSameDoc ? (effectiveAnchor ? `#${effectiveAnchor}` : cleanTarget) : cleanTarget);

      let renderedLabel: React.ReactNode = displayLabel;
      if (commentQuotes && commentQuotes.length > 0) {
        for (const q of commentQuotes) {
          if (q && q.length >= 2 && displayLabel.includes(q)) {
            const subparts = displayLabel.split(q);
            renderedLabel = (
              <>
                {subparts.map((sp, sidx) => (
                  <React.Fragment key={sidx}>
                    {sp}
                    {sidx < subparts.length - 1 && (
                      <mark
                        className="cme-review-comment-anchor bg-yellow-400/25 border-b-2 border-yellow-500 rounded-xs text-inherit"
                        data-testid="reader-comment-anchor"
                      >
                        {q}
                      </mark>
                    )}
                  </React.Fragment>
                ))}
              </>
            );
            break;
          }
        }
      }

      // Validate link target
      const validation = validateLinkTarget(cleanTarget, currentDocMarkdown, currentDocPath);
      const isValid = validation.valid;
      const invalidReason = validation.reason || 'Target file or heading does not exist';

      if (!isValid) {
        return (
          <span
            key={idx}
            className="broken-link-span inline-flex items-center gap-1 font-mono text-xs px-1.5 py-0.5 rounded-md border border-rose-500/50 bg-rose-500/10 text-rose-600 dark:text-rose-400"
            data-testid="broken-link-item"
            title={`Broken link: ${invalidReason}`}
          >
            <span
              className="broken-link-sign text-rose-600 dark:text-rose-400 font-bold"
              data-testid="broken-link-indicator"
              title={invalidReason}
            >
              ⚠
            </span>
            <span className="font-medium underline decoration-rose-500/60 underline-offset-2">
              {renderedLabel}
            </span>
          </span>
        );
      }

      if (external) {
        return (
          <a
            key={idx}
            href={cleanTarget}
            target="_blank"
            rel="noopener noreferrer"
            className="text-cme-primary hover:underline font-medium inline-flex items-center gap-0.5 cursor-pointer"
            title={`External link: ${cleanTarget} (Click to open)`}
          >
            <span>{renderedLabel}</span>
            <span className="text-[10px] opacity-70">↗</span>
          </a>
        );
      }

      if (isSameDoc) {
        const hashHref = `#${anchorSlug}`;
        return (
          <a
            key={idx}
            href={hashHref}
            className="text-cme-primary hover:underline font-medium inline-flex items-center gap-0.5 cursor-pointer"
            title={`Heading link: ${cleanTarget} (Click to jump to heading, Ctrl+Click to edit)`}
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                window.dispatchEvent(
                  new CustomEvent('cme-open-wikilink', {
                    detail: { target: currentDocTarget, anchor: anchorSlug },
                  })
                );
                return;
              }
              e.preventDefault();
              const container = typeof document !== 'undefined' ? document.getElementById('reader-scroll-container') : null;
              const currentScroll = container ? container.scrollTop : 0;
              useNavigationStore.getState().recordLinkJump(
                {
                  pathname: typeof window !== 'undefined' ? window.location.pathname : '',
                  search: typeof window !== 'undefined' ? window.location.search : '',
                  hash: typeof window !== 'undefined' ? window.location.hash : '',
                  scrollTop: currentScroll,
                  docId: currentDocTarget,
                  title: currentDocPath,
                },
                anchorSlug
              );
              const targetCandidate = effectiveAnchor || anchorSlug;
              const tryScroll = () => {
                const el = findHeadingElement(targetCandidate);
                if (el) {
                  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  return true;
                }
                return false;
              };
              if (!tryScroll()) {
                [60, 120, 240].forEach((delay) => setTimeout(tryScroll, delay));
              }
              try {
                window.history.pushState(null, '', hashHref);
              } catch {
                // ignore
              }
            }}
          >
            <span>{renderedLabel}</span>
            <span className="text-[10px] opacity-70">↓</span>
          </a>
        );
      }

      if (isNonMarkdownAsset) {
        const assetUrl = getWorkspaceFileUrl(effectiveTargetDoc, currentDocPath);
        return (
          <a
            key={idx}
            href={assetUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-cme-primary hover:underline font-medium inline-flex items-center gap-0.5 cursor-pointer"
            title={`Open file: ${cleanTarget} in new tab`}
          >
            <span>{renderedLabel}</span>
            <span className="text-[10px] opacity-70">↗</span>
          </a>
        );
      }

      const docLink = `/docs/${encodeURIComponent(effectiveTargetDoc)}${anchorSlug ? `#${anchorSlug}` : ''}`;
      return (
        <Link
          key={idx}
          to={docLink}
          className="text-cme-primary hover:underline font-medium inline-flex items-center gap-0.5 cursor-pointer"
          title={`Link: ${cleanTarget} (Click to view, Ctrl+Click to edit)`}
          onClick={(e) => {
            const container = typeof document !== 'undefined' ? document.getElementById('reader-scroll-container') : null;
            const currentScroll = container ? container.scrollTop : 0;
            if (currentDocTarget) useNavigationStore.getState().saveScrollPosition(currentDocTarget, currentScroll);
            if (currentDocPath) useNavigationStore.getState().saveScrollPosition(currentDocPath, currentScroll);
            useNavigationStore.getState().recordLinkJump(
              {
                pathname: typeof window !== 'undefined' ? window.location.pathname : '',
                search: typeof window !== 'undefined' ? window.location.search : '',
                hash: typeof window !== 'undefined' ? window.location.hash : '',
                scrollTop: currentScroll,
                docId: currentDocTarget,
                title: currentDocPath,
              },
              effectiveTargetDoc
            );
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              window.dispatchEvent(
                new CustomEvent('cme-open-wikilink', {
                  detail: { target: effectiveTargetDoc, anchor: anchorSlug },
                })
              );
            }
          }}
        >
          <span>{renderedLabel}</span>
          <span className="text-[10px] opacity-70">↗</span>
        </Link>
      );
    }

    // 5. Display Math $$...$$ on a line
    if (part.startsWith('$$') && part.endsWith('$$') && part.length > 4) {
      if (isMathInQuote()) {
        return (
          <code
            key={idx}
            className="cme-live-code font-mono text-xs px-1.5 py-0.5 rounded bg-cme-bg-subtle border border-cme-border-base font-normal not-italic text-cme-text-base"
          >
            {part}
          </code>
        );
      }
      const latex = part.slice(2, -2);
      try {
        const html = katex.renderToString(latex, { displayMode: true, throwOnError: false });
        return (
          <span
            key={idx}
            className="katex-display-inline"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      } catch {
        return <code key={idx} className="font-mono text-xs">{part}</code>;
      }
    }

    // 6. Inline Math $...$
    if (part.startsWith('$') && part.endsWith('$') && part.length > 2) {
      const latex = part.slice(1, -1);
      if (/^\d+(?:\.\d+)?$/.test(latex)) {
        return <span key={idx}>{part}</span>;
      }
      if (isMathInQuote()) {
        return (
          <code
            key={idx}
            className="cme-live-code font-mono text-xs px-1.5 py-0.5 rounded bg-cme-bg-subtle border border-cme-border-base font-normal not-italic text-cme-text-base"
          >
            {part}
          </code>
        );
      }
      try {
        const html = katex.renderToString(latex, { displayMode: false, throwOnError: false });
        return (
          <span
            key={idx}
            className="katex-inline"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      } catch {
        return <code key={idx} className="font-mono text-xs">{part}</code>;
      }
    }

    // 7. Strikethrough ~~...~~
    if (part.startsWith('~~') && part.endsWith('~~') && part.length > 4) {
      return (
        <del key={idx} className="line-through text-cme-text-muted">
          {renderInlineFormatted(
            part.slice(2, -2),
            currentDocTarget,
            currentDocMarkdown,
            currentDocPath,
            inQuote,
            commentQuotes
          )}
        </del>
      );
    }

    // 8. Bold Italic: ***...*** or ___...___
    if (
      (((part.startsWith('***') && part.endsWith('***')) ||
        (part.startsWith('___') && part.endsWith('___'))) &&
        part.length > 6)
    ) {
      return (
        <strong key={idx} className="font-bold font-black">
          <em className="italic">
            {renderInlineFormatted(
              part.slice(3, -3),
              currentDocTarget,
              currentDocMarkdown,
              currentDocPath,
              inQuote,
              commentQuotes
            )}
          </em>
        </strong>
      );
    }

    // 9. Bold: **...** or __...__
    if (
      (((part.startsWith('**') && part.endsWith('**')) ||
        (part.startsWith('__') && part.endsWith('__'))) &&
        part.length > 4)
    ) {
      return (
        <strong key={idx} className="font-bold font-black">
          {renderInlineFormatted(
            part.slice(2, -2),
            currentDocTarget,
            currentDocMarkdown,
            currentDocPath,
            inQuote,
            commentQuotes
          )}
        </strong>
      );
    }

    // 10. Italic: *...* or _..._
    if (
      (((part.startsWith('*') && part.endsWith('*')) ||
        (part.startsWith('_') && part.endsWith('_'))) &&
        part.length > 2)
    ) {
      return (
        <em key={idx} className="italic">
          {renderInlineFormatted(
            part.slice(1, -1),
            currentDocTarget,
            currentDocMarkdown,
            currentDocPath,
            inQuote,
            commentQuotes
          )}
        </em>
      );
    }

    if (commentQuotes && commentQuotes.length > 0) {
      for (const q of commentQuotes) {
        if (q && q.length >= 2 && part.includes(q)) {
          const subparts = part.split(q);
          return (
            <React.Fragment key={idx}>
              {subparts.map((sp, sidx) => (
                <React.Fragment key={sidx}>
                  {sp}
                  {sidx < subparts.length - 1 && (
                    <mark
                      className="cme-review-comment-anchor bg-yellow-400/25 border-b-2 border-yellow-500 rounded-xs text-inherit"
                      data-testid="reader-comment-anchor"
                    >
                      {q}
                    </mark>
                  )}
                </React.Fragment>
              ))}
            </React.Fragment>
          );
        }
      }
    }

    // Mention rendering: @username
    if (/(?:^|\s)@[a-zA-Z0-9_\-\.]+/.test(part)) {
      const mentionParts = part.split(/(?<=\s|^)(@[a-zA-Z0-9_\-\.]+)/g);
      if (mentionParts.length > 1) {
        return (
          <React.Fragment key={idx}>
            {mentionParts.map((mp, midx) => {
              if (mp.startsWith('@')) {
                return (
                  <span
                    key={midx}
                    className="inline-flex items-center px-1.5 py-0.5 rounded-md font-medium text-xs bg-cme-primary/10 text-cme-primary border border-cme-primary/20 align-baseline"
                    title={`Mention: ${mp}`}
                  >
                    {mp}
                  </span>
                );
              }
              return mp;
            })}
          </React.Fragment>
        );
      }
    }

    // Tag rendering: #tag or #project/subtag
    if (/(?:^|\s)#[a-zA-Z0-9_\-\/]+/.test(part)) {
      const tagParts = part.split(/(?<=\s|^)(#[a-zA-Z0-9_\-\/]+)/g);
      if (tagParts.length > 1) {
        return (
          <React.Fragment key={idx}>
            {tagParts.map((tp, tidx) => {
              if (tp.startsWith('#') && /[a-zA-Z_]/.test(tp)) {
                const tagRaw = tp.slice(1);
                return (
                  <Link
                    key={tidx}
                    to={`/tags/${encodeURIComponent(tagRaw)}`}
                    className="inline-flex items-center px-1.5 py-0.5 rounded-md font-medium text-xs bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 align-baseline hover:underline"
                    title={`Tag: ${tp}`}
                  >
                    {tp}
                  </Link>
                );
              }
              return tp;
            })}
          </React.Fragment>
        );
      }
    }

    return part;
  });
}

// Mermaid diagram interactive container
export const MermaidBlock: React.FC<{ source: string }> = ({ source }) => {
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const isDark = resolvedTheme === 'dark';

  useEffect(() => {
    let active = true;
    renderMermaidSvg(source, isDark)
      .then((res) => {
        if (active) {
          setSvg(res);
          setError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err.message || 'Mermaid syntax error');
        }
      });

    return () => {
      active = false;
    };
  }, [source, isDark]);

  if (error) {
    return (
      <div className="my-4 p-4 border border-rose-500/20 bg-rose-500/10 rounded-xl text-xs text-rose-500 font-mono">
        Failed to render diagram: {error}
      </div>
    );
  }

  return (
    <div
      className="mermaid-svg-container my-6 p-4 rounded-xl border border-cme-border-base bg-cme-bg-surface overflow-x-auto flex justify-center"
      data-testid="mermaid-viewer"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
};

// TikZ diagram container (renders cached server-compiled SVG via sandboxed <img>)
export const TikzBlock: React.FC<{ source: string; themeMode?: TikzThemeMode }> = ({
  source,
  themeMode = 'invert',
}) => {
  const initialCached = getCachedTikzResult(source);
  const [svgUrl, setSvgUrl] = useState<string>(initialCached?.url || '');
  const [loading, setLoading] = useState<boolean>(!initialCached);
  const [error, setError] = useState<{ message: string; details: string } | null>(null);

  useEffect(() => {
    let active = true;
    const cached = getCachedTikzResult(source);
    if (cached) {
      setSvgUrl(cached.url);
      setLoading(false);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    renderTikzDiagram(source)
      .then((res) => {
        if (active) {
          setSvgUrl(res.url);
          setLoading(false);
          setError(null);
        }
      })
      .catch((err) => {
        if (active) {
          const message = err instanceof Error ? err.message : 'TikZ compilation failed';
          const details = err instanceof TikzRenderError ? err.details : '';
          setError({ message, details });
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [source]);

  if (error) {
    return (
      <div
        className="my-4 p-4 border border-rose-500/20 bg-rose-500/10 rounded-xl text-xs text-rose-500 font-mono space-y-1.5"
        data-testid="tikz-error"
      >
        <div className="font-semibold">Failed to render TikZ diagram: {error.message}</div>
        {error.details && error.details !== error.message && (
          <pre className="text-[11px] whitespace-pre-wrap opacity-85 bg-rose-500/5 p-2 rounded border border-rose-500/20 overflow-x-auto">
            {error.details}
          </pre>
        )}
      </div>
    );
  }

  return (
    <div
      className={`tikz-svg-container my-6 p-4 rounded-xl border border-cme-border-base overflow-x-auto flex justify-center ${
        themeMode === 'paper' ? 'bg-white' : 'bg-cme-bg-surface'
      }`}
      data-testid="tikz-viewer"
    >
      {loading || !svgUrl ? (
        <div className="py-6 text-xs font-mono text-cme-text-muted animate-pulse">
          Compiling TikZ diagram...
        </div>
      ) : (
        <img
          src={svgUrl}
          alt="TikZ diagram"
          className={`max-w-full h-auto block${
            themeMode === 'invert' ? ' dark:invert dark:hue-rotate-180' : ''
          }`}
        />
      )}
    </div>
  );
};

// Hierarchical Gantt interactive container
const VegaGanttBlock: React.FC<{ source: string }> = ({ source }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const vegaViewRef = useRef<any>(null);
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const isDark = resolvedTheme === 'dark';

  const model = useMemo(() => parseGanttMarkdown(source), [source]);

  useEffect(() => {
    if (!containerRef.current) return;
    if (model.errors.length > 0) {
      setError(model.errors.join('; '));
      return;
    }
    setError(null);
    let viewResult: any = null;
    let isCancelled = false;

    renderVegaGantt(containerRef.current, model, isDark)
      .then((res) => {
        if (isCancelled) {
          res.finalize();
        } else {
          viewResult = res;
          vegaViewRef.current = res;
        }
      })
      .catch((err) => {
        if (!isCancelled) setError(err?.message || 'Failed to render Gantt chart');
      });

    return () => {
      isCancelled = true;
      vegaViewRef.current = null;
      if (viewResult) viewResult.finalize();
    };
  }, [model, isDark]);

  const handleCopyPng = async () => {
    if (!vegaViewRef.current) return;
    const ok = await copyGanttAsPng(vegaViewRef.current, model.title || 'gantt-chart');
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  if (error) {
    return (
      <div className="my-4 p-4 border border-rose-500/20 bg-rose-500/10 rounded-xl text-xs text-rose-500 font-mono">
        Failed to render Gantt chart: {error}
      </div>
    );
  }

  return (
    <div
      className="my-6 rounded-xl border border-cme-border-base bg-transparent overflow-hidden shadow-sm"
      data-testid="gantt-viewer"
    >
      <div className="flex items-center justify-between px-3.5 py-1.5 border-b border-cme-border-base bg-transparent text-xs">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-[11px] text-cme-text-muted">Gantt Chart</span>
          {model.title && (
            <span className="text-[11px] font-medium text-cme-text-base">{model.title}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyPng}
            className="copy-png-btn px-2 py-0.5 rounded text-[11px] font-medium border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base flex items-center gap-1 transition-colors"
            title="Copy as PNG"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-500" />
                <span className="text-emerald-500 font-semibold">Copied!</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy PNG</span>
              </>
            )}
          </button>
        </div>
      </div>
      <div
        ref={containerRef}
        className="p-3 flex items-start justify-start w-full overflow-hidden min-h-[100px] vega-gantt-container bg-transparent"
      />
    </div>
  );
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

