import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  FileText,
  Clock,
  BookOpen,
  AlertCircle,
  Package,
  X,
  AlignLeft,
  MessageSquare,
  Edit2,
  Shield,
  RefreshCw,
  Link2,
  Check,
  Sparkles,
  Lock,
  FolderTree,
} from 'lucide-react';
import { fetchDocument, moveDocument, updateDocument, convertDocument } from '../../api/documents';
import { fetchNodePermissions } from '../../api/permissions';
import { DocumentRecord } from '../../types/document';
import { fetchCurrentUser } from '../../api/auth';
import { useUIStore } from '../../stores/uiStore';
import { useWorkspaceStore, DEFAULT_DOCUMENT_SIDEBAR_STATE } from '../../stores/workspaceStore';
import { useReviewStore } from '../../stores/reviewStore';
import { Badge } from '../common/Badge';
import { CollaborativeEditor } from '../editor/CollaborativeEditor';
import { EditorView } from '@codemirror/view';
import { CmeCollabProvider, CollabConnectionStatus, ReviewEventPayload } from '../../api/collabProvider';
import { DocumentOutline, findHeadingPosition, findHeadingElement } from '../navigation/DocumentOutline';
import { ReviewSidebar } from '../review/ReviewSidebar';
import { reconcileAnchor } from '../../review/textAnchoring';
import { updateCachedDocumentHeadings } from '../../utils/linkValidator';
import { computeDiffChanges, computeReplacementChange } from '../../utils/diffPatcher';
import { BundleAssetsSidebar } from './BundleAssetsSidebar';
import { AccessControlModal } from './AccessControlModal';
import { DialogSidecar } from '../dialog/DialogSidecar';
import { useDialogStore } from '../../stores/dialogStore';
import {
  buildDocumentUrl,
  getDocumentDisplayTitle,
  isPathnameForDocument,
} from '../../utils/documentUrl';

interface EditorPaneProps {
  documentId: string;
  paneLabel?: string;
  onClosePane?: () => void;
  isPrimary?: boolean;
  isVisible?: boolean;
}

export const EditorPane: React.FC<EditorPaneProps> = ({
  documentId,
  paneLabel,
  onClosePane,
  isPrimary = true,
  isVisible = true,
}) => {
  const setBreadcrumbs = useUIStore((s) => s.setBreadcrumbs);
  const setSyncStatus = useUIStore((s) => s.setSyncStatus);
  const setViewMode = useUIStore((s) => s.setViewMode);
  const numberHeaders = useUIStore((s) => s.numberHeaders);
  const setNumberHeaders = useUIStore((s) => s.setNumberHeaders);
  const dialogSidecarOpen = useUIStore((s) => (isPrimary ? s.dialogSidecarOpen : false));
  const toggleDialogSidecar = useUIStore((s) => s.toggleDialogSidecar);
  const triggerRevealInFileTree = useUIStore((s) => s.triggerRevealInFileTree);

  const updateTabMetadata = useWorkspaceStore((s) => s.updateTabMetadata);
  const closeTab = useWorkspaceStore((s) => s.closeTab);
  const closeAllTabs = useWorkspaceStore((s) => s.closeAllTabs);
  const outlineWidth = useWorkspaceStore((s) => s.outlineWidth);
  const setOutlineWidth = useWorkspaceStore((s) => s.setOutlineWidth);
  const setDocumentSidebarState = useWorkspaceStore((s) => s.setDocumentSidebarState);
  const touchDocumentSidebarState = useWorkspaceStore((s) => s.touchDocumentSidebarState);
  const getDocumentSidebarState = useWorkspaceStore((s) => s.getDocumentSidebarState);
  const showOutline = useWorkspaceStore(
    (s) => s.documentSidebarStates?.[documentId]?.toc ?? DEFAULT_DOCUMENT_SIDEBAR_STATE.toc
  );
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();

  const [isResizingOutline, setIsResizingOutline] = useState<boolean>(false);
  const [editorInstance, setEditorInstance] = useState<any>(null);
  const [liveContent, setLiveContent] = useState<string | undefined>(undefined);
  const [cursorLine, setCursorLine] = useState<number>(1);
  const [showAssets, setShowAssets] = useState<boolean>(false);
  const [showAcl, setShowAcl] = useState<boolean>(false);
  const [copiedPermalink, setCopiedPermalink] = useState<boolean>(false);

  useEffect(() => {
    setLiveContent(undefined);
    setCursorLine(1);
    setEditorInstance(null);
  }, [documentId]);

  useEffect(() => {
    if (!documentId || documentId === 'by-path' || documentId.startsWith('dir:')) return;
    touchDocumentSidebarState(documentId);
    if (isPrimary) {
      const state = getDocumentSidebarState(documentId);
      useReviewStore.getState().setSidebarOpen(state.review);
      useUIStore.getState().setDialogSidecarOpen(state.agent);
    }
  }, [documentId, isPrimary, touchDocumentSidebarState, getDocumentSidebarState]);

  // Re-measure CodeMirror viewport when a previously hidden kept-alive tab becomes visible
  useEffect(() => {
    if (!isVisible || !editorInstance) return;
    const view = editorInstance?.getView?.() || (editorInstance as any)?.view;
    if (view && typeof view.requestMeasure === 'function') {
      const rafId = requestAnimationFrame(() => {
        if (view.dom?.isConnected) {
          view.requestMeasure();
        }
      });
      return () => cancelAnimationFrame(rafId);
    }
  }, [isVisible, editorInstance]);

  const handleOutlineResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startWidth = outlineWidth || 256;
      setIsResizingOutline(true);

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const deltaX = startX - moveEvent.clientX;
        setOutlineWidth(startWidth + deltaX);
      };

      const handleMouseUp = () => {
        setIsResizingOutline(false);
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
      };

      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    },
    [outlineWidth, setOutlineWidth]
  );

  const handleEditorReady = useCallback((ed: any) => {
    setEditorInstance(ed || null);
    const view = ed?.getView?.() || ed?.view;
    if (view?.state?.doc) {
      const currentText = view.state.doc.toString();
      if (currentText) {
        setLiveContent(currentText);
      }
    }
  }, []);

  const scrollToHeading = useCallback(
    (headingTarget: string, lineNumber?: number, focusEditor: boolean = false): boolean => {
      if (!headingTarget && !lineNumber) return false;
      let decoded = headingTarget;
      try {
        decoded = decodeURIComponent(headingTarget);
      } catch {
        // ignore
      }
      const clean = decoded.replace(/^#+/, '').trim();

      if (editorInstance && !editorInstance.isDestroyed) {
        const view = editorInstance.getView?.() || (editorInstance as any).view;
        if (view?.state?.doc && view.state.doc.length > 0) {
          let pos: { from: number; to: number } | null = null;

          // Prefer exact line number from the live outline when it still points to a heading
          if (
            typeof lineNumber === 'number' &&
            lineNumber >= 1 &&
            lineNumber <= view.state.doc.lines
          ) {
            const candidateLine = view.state.doc.line(lineNumber);
            if (/^\s{0,3}#{1,6}\s+/.test(candidateLine.text)) {
              pos = { from: candidateLine.from, to: candidateLine.to };
            }
          }

          if (!pos && clean) {
            pos = findHeadingPosition(view.state.doc, clean);
          }

          if (pos) {
            const targetPos = pos.from;
            view.dispatch({
              selection: { anchor: targetPos },
              effects: EditorView.scrollIntoView(targetPos, { y: 'start', yMargin: 40 }),
            });
            if (focusEditor) {
              view.focus();
            }
            requestAnimationFrame(() => {
              if (!editorInstance.isDestroyed && view?.dom?.isConnected) {
                view.dispatch({
                  effects: EditorView.scrollIntoView(targetPos, { y: 'start', yMargin: 40 }),
                });
                setTimeout(() => {
                  if (!editorInstance.isDestroyed && view?.dom?.isConnected) {
                    view.dispatch({
                      effects: EditorView.scrollIntoView(targetPos, { y: 'start', yMargin: 40 }),
                    });
                  }
                }, 80);
              }
            });
            return true;
          }
        }
      }

      if (clean) {
        const domEl = findHeadingElement(clean);
        if (domEl) {
          domEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return true;
        }
      }
      return false;
    },
    [editorInstance]
  );

  const provider = useMemo(() => {
    if (!documentId || documentId === 'by-path') return null;
    return new CmeCollabProvider(documentId);
  }, [documentId]);

  const [isCollabSynced, setIsCollabSynced] = useState<boolean>(() => {
    if (!provider) return true;
    return provider.isSynced || provider.ydoc.getText('content').length > 0;
  });

  useEffect(() => {
    if (!provider) {
      setIsCollabSynced(true);
      return;
    }
    if (provider.isSynced || provider.ydoc.getText('content').length > 0) {
      setIsCollabSynced(true);
      return;
    }

    setIsCollabSynced(false);
    const unsub = provider.onSync((synced) => {
      if (synced) {
        setIsCollabSynced(true);
      }
    });

    // Safety fallback: don't hold the skeleton for more than 1200ms if WebSocket is delayed/offline
    const timer = setTimeout(() => {
      setIsCollabSynced(true);
    }, 1200);

    return () => {
      unsub();
      clearTimeout(timer);
    };
  }, [provider]);

  const userInteractedRef = useRef<boolean>(false);

  useEffect(() => {
    if (!editorInstance || typeof window === 'undefined' || !window.location.hash) return;
    const target = window.location.hash;
    userInteractedRef.current = false;

    // Retry schedule: immediate and staggered to handle async Yjs sync and Live Preview layout shifts
    const delays = [50, 150, 300, 600, 1000, 1600];
    const timers: NodeJS.Timeout[] = [];
    let settled = false;

    delays.forEach((delay, idx) => {
      const t = setTimeout(() => {
        if (userInteractedRef.current) return;
        if (settled && idx > 2) return;
        const found = scrollToHeading(target);
        if (found) {
          settled = true;
        }
      }, delay);
      timers.push(t);
    });

    const handleUserScroll = () => {
      userInteractedRef.current = true;
    };
    window.addEventListener('wheel', handleUserScroll, { passive: true });
    window.addEventListener('touchmove', handleUserScroll, { passive: true });

    return () => {
      timers.forEach(clearTimeout);
      window.removeEventListener('wheel', handleUserScroll);
      window.removeEventListener('touchmove', handleUserScroll);
    };
  }, [editorInstance, scrollToHeading, isCollabSynced]);

  useEffect(() => {
    const handleHash = () => {
      if (window.location.hash) {
        scrollToHeading(window.location.hash);
      }
    };
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, [scrollToHeading]);

  const initDocument = useReviewStore((s) => s.initDocument);
  const handleWebSocketReviewEvent = useReviewStore((s) => s.handleWebSocketReviewEvent);
  const isSidebarOpen = useReviewStore((s) => (isPrimary ? s.isSidebarOpen : false));
  const setSidebarOpen = useReviewStore((s) => s.setSidebarOpen);
  const openReviewCount = useReviewStore((s) =>
    isPrimary
      ? s.comments.filter((c) => c.status === 'OPEN').length +
        s.suggestions.filter((sg) => sg.status === 'PENDING').length +
        s.tasks.filter((t) => !t.is_completed).length
      : 0
  );

  const { data: user } = useQuery({
    queryKey: ['auth-me'],
    queryFn: fetchCurrentUser,
    retry: false,
  });

  const {
    data: document,
    isLoading,
    isError,
    error,
  } = useQuery({
    queryKey: ['document', documentId],
    queryFn: () => {
      if (!documentId || documentId === 'by-path') {
        return Promise.reject(new Error('Invalid document identifier'));
      }
      return fetchDocument(documentId);
    },
    enabled: Boolean(documentId && documentId !== 'by-path'),
  });

  const { data: nodePermissions } = useQuery({
    queryKey: ['node-permissions', 'DOCUMENT', documentId],
    queryFn: () => fetchNodePermissions({ target_type: 'DOCUMENT', target_id: documentId }),
    enabled: Boolean(documentId && documentId !== 'by-path'),
    retry: false,
    staleTime: 30000,
  });

  const canEdit = useMemo(() => {
    if (!user) return true;
    if (user.is_system_admin || (user as any).is_admin) return true;
    if (document?.owner_user_id && document.owner_user_id === user.id) return true;
    if (nodePermissions) {
      if (nodePermissions.can_manage) return true;
      const eff = (nodePermissions.effective_permission || '').toLowerCase();
      return eff === 'edit' || eff === 'admin';
    }
    return true;
  }, [user, document?.owner_user_id, nodePermissions]);

  const canComment = useMemo(() => {
    if (!user) return false;
    if (user.is_system_admin || (user as any).is_admin) return true;
    if (document?.owner_user_id && document.owner_user_id === user.id) return true;
    if (nodePermissions) {
      if (nodePermissions.can_manage) return true;
      const eff = (nodePermissions.effective_permission || '').toLowerCase();
      return eff === 'comment' || eff === 'edit' || eff === 'admin';
    }
    return false;
  }, [user, document?.owner_user_id, nodePermissions]);

  const handleScrollToAnchor = useCallback(
    (anchor: any) => {
      if (!anchor) return;
      const view = editorInstance?.getView?.() || (editorInstance as any)?.view;
      if (!view || !view.state?.doc) return;

      const doc = view.state.doc;
      const docText = doc.toString();
      const ydoc = provider?.ydoc;

      let targetFrom = -1;
      let targetTo = -1;

      const reconciled = reconcileAnchor(
        anchor,
        ydoc || docText,
        ydoc ? ydoc.getText('content') : undefined
      );

      if (reconciled?.range) {
        targetFrom = Math.max(0, Math.min(reconciled.range.start, doc.length));
        targetTo = Math.max(targetFrom, Math.min(reconciled.range.end, doc.length));
      } else if (anchor.quote?.exact || anchor.exact) {
        const exact = anchor.quote?.exact || anchor.exact;
        const idx = docText.indexOf(exact);
        if (idx !== -1) {
          targetFrom = idx;
          targetTo = idx + exact.length;
        }
      } else if (typeof anchor.offset === 'number') {
        targetFrom = Math.max(0, Math.min(anchor.offset, doc.length));
        targetTo =
          typeof anchor.length === 'number'
            ? Math.min(targetFrom + anchor.length, doc.length)
            : targetFrom;
      } else if (typeof anchor.line === 'number' && anchor.line >= 1 && anchor.line <= doc.lines) {
        const lineInfo = doc.line(anchor.line);
        targetFrom = lineInfo.from;
        targetTo = lineInfo.to;
      }

      if (targetFrom >= 0) {
        view.dispatch({
          selection: { anchor: targetFrom, head: targetTo >= targetFrom ? targetTo : targetFrom },
          effects: EditorView.scrollIntoView(targetFrom, { y: 'center', yMargin: 40 }),
        });
        view.focus();
        requestAnimationFrame(() => {
          if (view?.dom?.isConnected) {
            view.dispatch({
              effects: EditorView.scrollIntoView(targetFrom, { y: 'center', yMargin: 40 }),
            });
          }
        });
      }
    },
    [editorInstance, provider]
  );

  const handleJumpToEdit = useCallback(
    (action: any) => {
      const payload = action?.payload || {};
      const rep = payload.replacement_text;
      const orig = payload.original_text;
      const diff = payload.diff;
      const anchor = payload.anchor;

      const view = editorInstance?.getView?.() || (editorInstance as any)?.view;
      if (!view || !view.state?.doc) return;

      const doc = view.state.doc;
      const docText = doc.toString();

      let targetFrom = -1;
      let targetTo = -1;

      // 1. If replacement_text exists in current doc, find it
      if (rep && typeof rep === 'string' && rep.trim()) {
        const trimmed = rep.trim();
        const idx = docText.indexOf(trimmed);
        if (idx !== -1) {
          targetFrom = idx;
          targetTo = idx + trimmed.length;
        } else {
          const firstLine = trimmed.split('\n')[0].trim();
          if (firstLine.length >= 4) {
            const lIdx = docText.indexOf(firstLine);
            if (lIdx !== -1) {
              targetFrom = lIdx;
              targetTo = lIdx + firstLine.length;
            }
          }
        }
      }

      // 2. If diff exists, extract added lines
      if (targetFrom === -1 && diff && typeof diff === 'string') {
        const addedLines = diff
          .split('\n')
          .filter((l: string) => l.startsWith('+') && !l.startsWith('+++'))
          .map((l: string) => l.slice(1).trim())
          .filter((l: string) => l.length >= 3);
        for (const line of addedLines) {
          const idx = docText.indexOf(line);
          if (idx !== -1) {
            targetFrom = idx;
            targetTo = idx + line.length;
            break;
          }
        }
      }

      // 3. Fall back to anchor if available
      if (targetFrom === -1 && anchor) {
        const reconciled = reconcileAnchor(
          anchor,
          provider?.ydoc || docText,
          provider?.ydoc ? provider.ydoc.getText('content') : undefined
        );
        if (reconciled?.range) {
          targetFrom = Math.max(0, Math.min(reconciled.range.start, doc.length));
          targetTo = Math.max(targetFrom, Math.min(reconciled.range.end, doc.length));
        }
      }

      // 4. Fall back to original_text location
      if (targetFrom === -1 && orig && typeof orig === 'string' && orig.trim()) {
        const idx = docText.indexOf(orig.trim());
        if (idx !== -1) {
          targetFrom = idx;
          targetTo = idx + orig.trim().length;
        }
      }

      if (targetFrom >= 0) {
        view.dispatch({
          selection: { anchor: targetFrom, head: targetTo >= targetFrom ? targetTo : targetFrom },
          effects: EditorView.scrollIntoView(targetFrom, { y: 'center', yMargin: 40 }),
        });
        view.focus();
        requestAnimationFrame(() => {
          if (view?.dom?.isConnected) {
            view.dispatch({
              effects: EditorView.scrollIntoView(targetFrom, { y: 'center', yMargin: 40 }),
            });
          }
        });
      }
    },
    [editorInstance, provider]
  );

  const handleApplyReplacement = useCallback(
    (orig: string, rep: string, anchor?: any): boolean => {
      if (!canEdit) {
        console.warn('[EditorPane] handleApplyReplacement: editing is disabled for this user.');
        return false;
      }
      try {
        const view = editorInstance?.getView?.() || (editorInstance as any)?.view;
        if (!view || !view.state?.doc) return false;

        const doc = view.state.doc;
        const docText = doc.toString();
        let from = -1;
        let to = -1;

        if (anchor) {
          const reconciled = reconcileAnchor(
            anchor,
            provider?.ydoc || docText,
            provider?.ydoc ? provider.ydoc.getText('content') : undefined
          );
          if (reconciled?.range) {
            from = Math.max(0, Math.min(reconciled.range.start, doc.length));
            to = Math.max(from, Math.min(reconciled.range.end, doc.length));
          }
        }

        if (from === -1 && orig) {
          const change = computeReplacementChange(docText, orig, rep);
          if (change) {
            from = change.from;
            to = change.to;
          }
        }

        if (from !== -1 && to !== -1 && from <= to) {
          view.dispatch({
            changes: { from, to, insert: rep },
            selection: { anchor: from + rep.length },
            effects: EditorView.scrollIntoView(from, { y: 'center' }),
          });
          view.focus();
          return true;
        } else {
          // If original text is already replaced by replacement text, treat as applied
          const trimmedOrig = orig ? orig.trim() : '';
          const trimmedRep = rep ? rep.trim() : '';
          if (trimmedRep && docText.includes(trimmedRep) && !docText.includes(trimmedOrig)) {
            console.info('[EditorPane] handleApplyReplacement: text appears already replaced.');
            return true;
          }
          console.warn('[EditorPane] handleApplyReplacement: target text not found in document, skipped to prevent misplacement.');
          return false;
        }
      } catch (e) {
        console.warn('[EditorPane] handleApplyReplacement error:', e);
        return false;
      }
    },
    [editorInstance, provider, canEdit]
  );

  const handleApplyDiff = useCallback(
    (diff: string): boolean => {
      if (!canEdit) {
        console.warn('[EditorPane] handleApplyDiff: editing is disabled for this user.');
        return false;
      }
      try {
        const view = editorInstance?.getView?.() || (editorInstance as any)?.view;
        if (!view || !view.state?.doc) return false;

        const doc = view.state.doc;
        const docText = doc.toString();

        const changes = computeDiffChanges(docText, diff);

        if (changes.length > 0) {
          view.dispatch({
            changes,
            effects: EditorView.scrollIntoView(changes[0].from, { y: 'center' }),
          });
          view.focus();
          return true;
        } else {
          console.warn('[EditorPane] handleApplyDiff: could not match diff hunks to document, skipped to prevent misplacement.');
          return false;
        }
      } catch (err) {
        console.warn('[EditorPane] handleApplyDiff error:', err);
        return false;
      }
    },
    [editorInstance, canEdit]
  );

  useEffect(() => {
    if (isPrimary && documentId && documentId !== 'by-path') {
      initDocument(documentId);
    }
  }, [isPrimary, documentId, initDocument]);

  const getDocumentMarkdown = useCallback((): string => {
    try {
      if (typeof editorInstance?.getText === 'function') {
        const txt = editorInstance.getText();
        if (typeof txt === 'string') return txt;
      }
      const view = editorInstance?.getView?.() || (editorInstance as any)?.view;
      if (view?.state?.doc) {
        return view.state.doc.toString();
      }
      if (typeof liveContent === 'string') {
        return liveContent;
      }
      if (typeof document?.content === 'string') {
        return document.content;
      }
    } catch {
      // ignore
    }
    return typeof document?.content === 'string' ? document.content : '';
  }, [editorInstance, liveContent, document?.content]);

  const syncDocReaderCache = useCallback(
    (latestText?: string) => {
      const textToSync = latestText !== undefined ? latestText : getDocumentMarkdown();
      if (!document?.id) return;

      if (typeof textToSync === 'string') {
        // 1. Update any existing ['doc-reader'] queries matching this document id or path
        queryClient.setQueriesData({ queryKey: ['doc-reader'] }, (old: any) => {
          if (
            old &&
            (old.id === document.id || (document.path && old.path === document.path)) &&
            old.content !== textToSync
          ) {
            return { ...old, content: textToSync };
          }
          return old;
        });

        // 2. Explicitly update document.id and path query keys
        queryClient.setQueryData(['doc-reader', document.id], (old: any) => {
          if (!old || old.content === textToSync) return old;
          return { ...old, content: textToSync };
        });
        if (document.path) {
          queryClient.setQueryData(['doc-reader', document.path], (old: any) => {
            if (!old || old.content === textToSync) return old;
            return { ...old, content: textToSync };
          });
          queryClient.setQueryData(['doc-reader', `workspace/${document.path}`], (old: any) => {
            if (!old || old.content === textToSync) return old;
            return { ...old, content: textToSync };
          });
        }

        // 3. Keep ['document', document.id] updated (only when content actually differs)
        queryClient.setQueryData(['document', document.id], (old: any) => {
          if (!old || old.content === textToSync) return old;
          return { ...old, content: textToSync };
        });
      }

      // Invalidate reader queries so active or next mount refetches from server
      queryClient.invalidateQueries({ queryKey: ['doc-reader'] });
    },
    [document?.id, document?.path, getDocumentMarkdown, queryClient]
  );

  const syncDocReaderCacheRef = useRef(syncDocReaderCache);
  syncDocReaderCacheRef.current = syncDocReaderCache;

  // Synchronize reader cache ONLY on actual unmount or documentId switch (never on keystroke)
  useEffect(() => {
    return () => {
      syncDocReaderCacheRef.current();
    };
  }, [documentId]);

  const handleCopyPermalink = useCallback(() => {
    if (document?.id) {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const hash = typeof window !== 'undefined' ? window.location.hash : '';
      const displayTitle = getDocumentDisplayTitle(document.title, document.path);
      navigator.clipboard?.writeText(
        `${origin}${buildDocumentUrl('documents', document.id, displayTitle, hash)}`
      );
      setCopiedPermalink(true);
      setTimeout(() => setCopiedPermalink(false), 2000);
    }
  }, [document?.id, document?.title, document?.path]);

  const handleSelectInFileTree = useCallback(() => {
    if (document?.path || document?.id) {
      triggerRevealInFileTree({ path: document.path, id: document.id });
    }
  }, [document?.path, document?.id, triggerRevealInFileTree]);

  useEffect(() => {
    if (document?.id) {
      void useDialogStore.getState().syncDocumentDialogPreference(document.id);
    }
  }, [document?.id]);

  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState('');

  const recentsDebounceTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastOptimisticRecentsRef = useRef<number>(0);

  const scheduleRecentsUpdate = useCallback(
    (doc: { id: string; path: string; title?: string; is_bundle?: boolean }) => {
      const now = Date.now();
      // Optimistically push to top of recents cache during active typing (throttled to 2s)
      if (now - lastOptimisticRecentsRef.current > 2000) {
        lastOptimisticRecentsRef.current = now;
        const nowIso = new Date().toISOString();
        queryClient.setQueriesData({ queryKey: ['recent-documents'] }, (old: any) => {
          if (!Array.isArray(old)) return old;
          const existing = old.find((item) => item.id === doc.id);
          const updatedItem = existing
            ? { ...existing, updated_at: nowIso, title: doc.title || existing.title, path: doc.path }
            : {
                id: doc.id,
                path: doc.path,
                title: doc.title || doc.path,
                owner_user_id: '',
                created_at: nowIso,
                updated_at: nowIso,
                is_bundle: Boolean(doc.is_bundle),
              };
          return [updatedItem, ...old.filter((item) => item.id !== doc.id)];
        });
      }

      // Backend persistence worker flushes to DB after 5s idle delay.
      // Schedule refetch at ~5.5s to get authoritative database updated_at.
      if (recentsDebounceTimerRef.current) {
        clearTimeout(recentsDebounceTimerRef.current);
      }
      recentsDebounceTimerRef.current = setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ['recent-documents'] });
        queryClient.invalidateQueries({ queryKey: ['recents'] });
      }, 5500);
    },
    [queryClient]
  );

  useEffect(() => {
    return () => {
      if (recentsDebounceTimerRef.current) {
        clearTimeout(recentsDebounceTimerRef.current);
      }
      queryClient.invalidateQueries({ queryKey: ['recent-documents'] });
      queryClient.invalidateQueries({ queryKey: ['recents'] });
    };
  }, [queryClient]);

  const renameMutation = useMutation({
    mutationFn: ({ id, newPath, title }: { id: string; newPath: string; title?: string }) =>
      moveDocument(id, newPath, title),
    onSuccess: (updatedDoc) => {
      queryClient.invalidateQueries({ queryKey: ['workspace-tree'] });
      queryClient.invalidateQueries({ queryKey: ['recent-documents'] });
      queryClient.invalidateQueries({ queryKey: ['recents'] });
      queryClient.invalidateQueries({ queryKey: ['document'] });
      queryClient.invalidateQueries({ queryKey: ['doc-reader'] });
      queryClient.setQueryData(['document', updatedDoc.id], updatedDoc);
      updateTabMetadata(updatedDoc.id, {
        path: updatedDoc.path,
        title: updatedDoc.title,
        is_bundle: updatedDoc.is_bundle,
      });
      setIsEditingTitle(false);
    },
  });

  const convertMutation = useMutation({
    mutationFn: (id: string) => convertDocument(id),
    onSuccess: (updatedDoc) => {
      queryClient.invalidateQueries({ queryKey: ['workspace-tree'] });
      queryClient.invalidateQueries({ queryKey: ['recent-documents'] });
      queryClient.invalidateQueries({ queryKey: ['recents'] });
      queryClient.invalidateQueries({ queryKey: ['document'] });
      queryClient.invalidateQueries({ queryKey: ['doc-reader'] });
      queryClient.setQueryData(['document', updatedDoc.id], updatedDoc);
      updateTabMetadata(updatedDoc.id, {
        path: updatedDoc.path,
        title: updatedDoc.title,
        is_bundle: updatedDoc.is_bundle,
      });
    },
  });

  const handleTitleSubmit = () => {
    if (!document) return;
    const trimmed = titleInput.trim();
    if (!trimmed || trimmed === document.title) {
      setIsEditingTitle(false);
      return;
    }
    const oldPath = document.path;
    const dir = oldPath.substring(0, oldPath.lastIndexOf('/'));
    const ext = oldPath.endsWith('.bundle') ? '.bundle' : '.md';
    const newName = `${trimmed}${ext}`;
    const newPath = dir ? `${dir}/${newName}` : newName;
    renameMutation.mutate({ id: document.id, newPath, title: trimmed });
  };

  // Keep workspace tabs updated with document metadata (depend on primitive fields, not document object reference)
  useEffect(() => {
    if (document?.id && document?.path !== undefined) {
      updateTabMetadata(document.id, {
        path: document.path,
        title: document.title,
        is_bundle: document.is_bundle,
      });

      if (isPrimary) {
        const parts = document.path.split('/');
        const breadcrumbList = [
          { label: 'Workspaces', path: '/' },
          ...parts.slice(0, -1).map((part, idx) => ({
            label: part,
            path: `/?dir=${parts.slice(0, idx + 1).join('/')}`,
          })),
          { label: document.title || parts[parts.length - 1], isCurrent: true },
        ];
        setBreadcrumbs(breadcrumbList);
      }
    }
  }, [document?.id, document?.path, document?.title, document?.is_bundle, documentId, isPrimary, updateTabMetadata, setBreadcrumbs]);

  // Canonicalize editor URLs to include a readable title slug (e.g. /documents/<id>/<title-slug>)
  useEffect(() => {
    if (!isPrimary || !document?.id) return;
    if (!isPathnameForDocument(location.pathname, document.id)) return;
    const displayTitle = getDocumentDisplayTitle(document.title, document.path);
    const canonicalPathname = buildDocumentUrl('documents', document.id, displayTitle);
    if (location.pathname !== canonicalPathname) {
      navigate(`${canonicalPathname}${location.search}${location.hash}`, { replace: true });
    }
  }, [
    isPrimary,
    document?.id,
    document?.title,
    document?.path,
    location.pathname,
    location.search,
    location.hash,
    navigate,
  ]);

  // Synchronize document-level number_headers metadata into active editor state
  useEffect(() => {
    if (document && document.id === documentId) {
      setNumberHeaders(Boolean(document.number_headers));
    }
  }, [document?.id, document?.number_headers, documentId, setNumberHeaders]);

  const handleToggleNumberHeaders = async () => {
    if (!document) return;
    const next = !numberHeaders;
    setNumberHeaders(next);
    try {
      await updateDocument(document.id, { number_headers: next });
      queryClient.setQueryData<DocumentRecord>(['document', document.id], (old) =>
        old ? { ...old, number_headers: next } : old
      );
    } catch (err) {
      console.error('Failed to update document number_headers metadata', err);
    }
  };

  const isPrimaryRef = useRef(isPrimary);
  useEffect(() => {
    isPrimaryRef.current = isPrimary;
    if (isPrimary && provider) {
      if (provider.status === 'connected') {
        setSyncStatus('live');
      } else if (provider.status === 'connecting') {
        setSyncStatus('syncing');
      } else if (provider.status === 'session-expired') {
        setSyncStatus('expired');
      } else {
        setSyncStatus('offline');
      }
    }
  }, [isPrimary, provider, setSyncStatus]);

  // Manage Collaborative WebSocket Provider
  useEffect(() => {
    if (!provider) return;

    const unsubStatus = provider.onStatus((status: CollabConnectionStatus) => {
      if (isPrimaryRef.current) {
        if (status === 'connected') {
          setSyncStatus('live');
        } else if (status === 'connecting') {
          setSyncStatus('syncing');
        } else if (status === 'session-expired') {
          setSyncStatus('expired');
        } else {
          setSyncStatus('offline');
        }
      }
    });

    const unsubReview = provider.onReviewEvent((event: ReviewEventPayload) => {
      handleWebSocketReviewEvent(event);
      queryClient.invalidateQueries({ queryKey: ['reviews', documentId] });
      queryClient.invalidateQueries({ queryKey: ['document', documentId] });
    });

    provider.connect();

    return () => {
      unsubStatus();
      unsubReview();
      provider.destroy();
      if (isPrimaryRef.current) {
        setSyncStatus('saved');
      }
    };
  }, [provider, documentId, setSyncStatus, queryClient, handleWebSocketReviewEvent]);

  if (isLoading || (!isCollabSynced && provider)) {
    return (
      <div className="p-6 md:p-8 space-y-4 animate-pulse">
        <div className="h-8 bg-cme-bg-subtle rounded-lg w-1/3" />
        <div className="h-4 bg-cme-bg-subtle rounded w-1/4" />
        <div className="h-64 bg-cme-bg-subtle rounded-xl mt-6" />
      </div>
    );
  }

  if (isError || !document) {
    return (
      <div className="m-8 p-6 border border-rose-500/20 bg-rose-500/10 rounded-2xl text-center space-y-3">
        <AlertCircle className="w-8 h-8 text-rose-500 mx-auto" />
        <h2 className="text-base font-semibold text-rose-600 dark:text-rose-400">
          Document Not Found
        </h2>
        <p className="text-xs text-cme-text-muted">
          {(error as any)?.message || 'The requested document does not exist or you lack read access.'}
        </p>
        <div className="pt-2">
          <button
            onClick={() => {
              closeTab(documentId);
              const nextActive = useWorkspaceStore.getState().activeTabId;
              const nextTab = useWorkspaceStore
                .getState()
                .tabs.find((t) => t.id === nextActive);
              if (nextActive) {
                navigate(buildDocumentUrl('documents', nextActive, nextTab?.title));
              } else {
                navigate('/');
              }
            }}
            className="px-3.5 py-1.5 bg-cme-bg-surface hover:bg-cme-bg-hover border border-cme-border-base rounded-lg text-xs font-medium text-cme-text-base transition-colors shadow-sm"
            data-testid="close-not-found-tab-btn"
          >
            Close Tab & Return
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="p-3 md:p-4 space-y-3 w-full h-full flex flex-col min-w-0"
      data-testid={isPrimary ? 'primary-editor-pane' : 'secondary-editor-pane'}
    >
      {/* Pane Header & Metadata Bar */}
      <div className="space-y-2 pb-3 border-b border-cme-border-base flex-shrink-0">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            {paneLabel && (
              <span className="text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-cme-primary/10 text-cme-primary flex-shrink-0">
                {paneLabel}
              </span>
            )}
            {isEditingTitle ? (
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  autoFocus
                  value={titleInput}
                  onChange={(e) => setTitleInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleTitleSubmit();
                    if (e.key === 'Escape') setIsEditingTitle(false);
                  }}
                  onBlur={handleTitleSubmit}
                  className="text-xl md:text-2xl font-bold tracking-tight text-cme-text-base bg-cme-bg-subtle border border-cme-primary rounded-lg px-2 py-0.5 focus:outline-none"
                  data-testid="editor-title-rename-input"
                />
              </div>
            ) : (
              <div className="flex items-center gap-2 group min-w-0">
                <h1 className="text-xl md:text-2xl font-bold tracking-tight text-cme-text-base truncate">
                  {document.title || 'Untitled Document'}
                </h1>
                {canEdit && (
                  <button
                    type="button"
                    onClick={() => {
                      setTitleInput(document.title || '');
                      setIsEditingTitle(true);
                    }}
                    className="opacity-0 group-hover:opacity-100 p-1 rounded hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-opacity flex-shrink-0"
                    title="Rename document"
                    data-testid="editor-title-rename-btn"
                  >
                    <Edit2 className="w-3.5 h-3.5 text-cme-text-subtle hover:text-cme-primary" />
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button
              onClick={() => setDocumentSidebarState(documentId, { toc: !showOutline })}
              className={`p-1.5 rounded-lg border transition-colors ${
                showOutline
                  ? 'bg-cme-primary text-white border-cme-primary shadow-sm'
                  : 'border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover'
              }`}
              title={showOutline ? 'Hide Document Outline' : 'Show Document Outline'}
              data-testid="editor-outline-toggle"
            >
              <AlignLeft className="w-3.5 h-3.5" />
              <span className="sr-only">Outline</span>
            </button>

            <button
              onClick={() => {
                const next = !isSidebarOpen;
                setSidebarOpen(next);
                setDocumentSidebarState(documentId, { review: next });
              }}
              className={`relative p-1.5 rounded-lg border transition-colors ${
                isSidebarOpen
                  ? 'bg-cme-primary text-white border-cme-primary shadow-sm'
                  : 'border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover'
              }`}
              title={isSidebarOpen ? 'Hide Review Panel' : 'Show Review Panel'}
              data-testid="toggle-reviews-btn"
            >
              <MessageSquare className="w-3.5 h-3.5" />
              <span className="sr-only">Review Panel</span>
              {openReviewCount > 0 && (
                <span
                  data-testid="editor-reviews-count"
                  className="absolute -top-1 -right-1 px-1 min-w-[14px] h-3.5 flex items-center justify-center rounded-full text-[9px] font-bold bg-amber-500 text-white"
                >
                  {openReviewCount}
                </span>
              )}
            </button>

            <button
              onClick={() => {
                const next = !dialogSidecarOpen;
                toggleDialogSidecar();
                setDocumentSidebarState(documentId, { agent: next });
              }}
              className={`p-1.5 rounded-lg border transition-colors ${
                dialogSidecarOpen
                  ? 'bg-cme-primary text-white border-cme-primary shadow-sm'
                  : 'border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover'
              }`}
              title="Toggle AI Dialog Sidecar (Ctrl+L)"
              data-testid="toggle-dialog-sidecar-btn"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span className="sr-only">AI Dialog</span>
            </button>

            {document.is_bundle && (
              <button
                onClick={() => setShowAssets(!showAssets)}
                className={`p-1.5 rounded-lg border transition-colors ${
                  showAssets
                    ? 'bg-purple-600 text-white border-purple-600 shadow-sm'
                    : 'border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover'
                }`}
                title="Toggle Bundle Assets Media Drawer"
                data-testid="editor-assets-toggle"
              >
                <Package className="w-3.5 h-3.5" />
                <span className="sr-only">Assets</span>
              </button>
            )}

            <button
              onClick={() => setShowAcl(true)}
              className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover transition-colors"
              title="Manage Document Access Control & Permissions"
              data-testid="editor-access-btn"
            >
              <Shield className="w-3.5 h-3.5 text-blue-500" />
              <span className="sr-only">Access</span>
            </button>

            <button
              onClick={handleCopyPermalink}
              className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-xs font-medium text-cme-text-muted hover:text-cme-text-base transition-colors"
              title={copiedPermalink ? 'Permalink Copied!' : 'Copy Permalink to Document'}
              data-testid="editor-copy-permalink-btn"
            >
              {copiedPermalink ? (
                <Check className="w-3.5 h-3.5 text-emerald-500" />
              ) : (
                <Link2 className="w-3.5 h-3.5 text-indigo-500" />
              )}
              <span className="sr-only">{copiedPermalink ? 'Copied!' : 'Permalink'}</span>
            </button>

            <button
              onClick={handleSelectInFileTree}
              className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-xs font-medium text-cme-text-muted hover:text-cme-text-base transition-colors"
              title="Select Document in File Tree"
              data-testid="select-in-file-tree-btn"
            >
              <FolderTree className="w-3.5 h-3.5" />
              <span className="sr-only">Select in File Tree</span>
            </button>

            <Link
              to={buildDocumentUrl('docs', document.id, getDocumentDisplayTitle(document.title, document.path))}
              onClick={() => {
                syncDocReaderCache();
                setViewMode('read');
                closeAllTabs();
              }}
              className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-cme-text-base transition-colors"
              title="Switch to Reader View"
              data-testid="switch-to-reader-btn"
            >
              <BookOpen className="w-3.5 h-3.5 text-cme-text-muted hover:text-cme-text-base" />
              <span className="sr-only">Reader</span>
            </Link>

            {onClosePane && (
              <button
                onClick={onClosePane}
                className="p-1 rounded-lg border border-cme-border-base bg-cme-bg-surface hover:bg-cme-bg-hover text-cme-text-muted hover:text-rose-500 transition-colors"
                title="Close Split Pane"
                data-testid="close-secondary-pane-btn"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-cme-text-muted font-mono">
          <span className="flex items-center gap-1 truncate max-w-xs">
            {document.is_bundle ? (
              <Package className="w-3.5 h-3.5 text-purple-500 flex-shrink-0" />
            ) : (
              <FileText className="w-3.5 h-3.5 text-cme-text-subtle flex-shrink-0" />
            )}
            <span className="truncate">{document.path}</span>
          </span>
          {document.is_bundle && (
            <Badge variant="primary" size="sm">
              Bundle
            </Badge>
          )}
          {!canEdit && (
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20"
              title="You have comment-only permissions on this document. Direct editing is disabled."
              data-testid="editor-readonly-badge"
            >
              <Lock className="w-3 h-3" />
              {nodePermissions?.effective_permission?.toLowerCase() === 'read' ? 'Read-Only' : 'Comment-Only'}
            </span>
          )}
          {canEdit && (
            <button
              type="button"
              data-testid="convert-document-btn"
              disabled={convertMutation.isPending}
              onClick={() => {
                if (document) {
                  convertMutation.mutate(document.id);
                }
              }}
              className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium text-cme-text-muted hover:text-purple-600 hover:bg-purple-50 dark:hover:bg-purple-950/40 border border-cme-border-base transition-colors"
              title={document.is_bundle ? 'Convert bundle to document' : 'Convert document to bundle'}
            >
              <RefreshCw className={`w-3 h-3 text-purple-500 ${convertMutation.isPending ? 'animate-spin' : ''}`} />
              <span>{document.is_bundle ? 'Convert to Doc' : 'Convert to Bundle'}</span>
            </button>
          )}
          <span className="flex items-center gap-1 text-[11px]">
            <Clock className="w-3 h-3" />
            <span>{new Date(document.updated_at).toLocaleTimeString()}</span>
          </span>
        </div>
      </div>

      {/* Main Workspace Body: Full-Width Collaborative Editor & Right Docked Sidebars */}
      <div className="flex-1 flex overflow-hidden min-h-0 gap-3">
        <div className="flex-1 overflow-hidden min-w-0 flex flex-col h-full">
          <CollaborativeEditor
            key={provider?.ydoc.guid || 'editor'}
            provider={provider}
            user={
              user
                ? {
                    name: user.display_name || user.username,
                    color: user.avatar_color || (isPrimary ? '#3b82f6' : '#8b5cf6'),
                  }
                : undefined
            }
            initialContent={
              document.content || `# ${document.title || 'Document'}\n\nStart writing markdown here...`
            }
            editable={canEdit}
            canComment={canComment}
            onChange={(content) => {
              setLiveContent(content);
              if (document?.path) {
                updateCachedDocumentHeadings(document.path, content);
              }
              if (document?.id && document?.path) {
                scheduleRecentsUpdate({
                  id: document.id,
                  path: document.path,
                  title: document.title,
                  is_bundle: document.is_bundle,
                });
              }
              if (document?.id) {
                queryClient.setQueriesData({ queryKey: ['doc-reader'] }, (old: any) => {
                  if (
                    old &&
                    (old.id === document.id || (document.path && old.path === document.path)) &&
                    old.content !== content
                  ) {
                    return { ...old, content };
                  }
                  return old;
                });
                queryClient.setQueryData(['doc-reader', document.id], (old: any) => {
                  if (!old || old.content === content) return old;
                  return { ...old, content };
                });
                if (document.path) {
                  queryClient.setQueryData(['doc-reader', document.path], (old: any) => {
                    if (!old || old.content === content) return old;
                    return { ...old, content };
                  });
                  queryClient.setQueryData(['doc-reader', `workspace/${document.path}`], (old: any) => {
                    if (!old || old.content === content) return old;
                    return { ...old, content };
                  });
                }
              }
            }}
            onCursorLineChange={setCursorLine}
            onEditorReady={handleEditorReady}
            autoFocus={isPrimary ? 'end' : false}
            documentId={document?.id}
            documentTitle={document?.title}
            documentPath={document?.path}
            onToggleNumberHeaders={handleToggleNumberHeaders}
          />
        </div>

        {/* Right Docked Table of Contents (TOC) Sidebar */}
        {showOutline && (
          <aside
            style={{ width: `${outlineWidth || 256}px` }}
            className="relative border border-cme-border-base rounded-xl bg-cme-bg-surface flex-shrink-0 overflow-hidden flex flex-col shadow-sm"
            data-testid="editor-outline-sidebar"
          >
            {/* Left-edge Resize Handle */}
            <div
              onMouseDown={handleOutlineResizeStart}
              className={`absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-20 transition-colors ${
                isResizingOutline ? 'bg-cme-primary' : 'hover:bg-cme-primary/50'
              }`}
              title="Drag to resize outline"
              data-testid="outline-resizer"
            />
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              <DocumentOutline
                className="h-full flex flex-col"
                markdown={liveContent !== undefined ? liveContent : document.content}
                cursorLine={cursorLine}
                onSelectHeading={(id, item) => {
                  scrollToHeading(id, item?.lineNumber, true);
                }}
                onClose={() => setDocumentSidebarState(documentId, { toc: false })}
              />
            </div>
          </aside>
        )}

        {/* Review Sidebar */}
        {isPrimary && isSidebarOpen && (
          <ReviewSidebar
            onScrollToAnchor={handleScrollToAnchor}
            onApplyReplacement={handleApplyReplacement}
          />
        )}

        {/* Dialog & Local Agent Sidecar */}
        {isPrimary && dialogSidecarOpen && (
          <DialogSidecar
            documentId={document.id}
            documentTitle={document.title}
            documentPath={document.path}
            documentContent={getDocumentMarkdown()}
            onApplyDiff={handleApplyDiff}
            onApplyReplacement={handleApplyReplacement}
            onJumpToEdit={handleJumpToEdit}
            onNavigateToDocument={(target) => {
              if (target.documentId && target.documentId !== document.id) {
                useWorkspaceStore.getState().setDocumentSidebarState(target.documentId, { agent: true });
                useUIStore.getState().setDialogSidecarOpen(true);
                navigate(`/documents/${target.documentId}`);
              } else if (!target.documentId && target.documentPath && target.documentPath !== document.path) {
                useUIStore.getState().setDialogSidecarOpen(true);
                navigate(`/documents/by-path?path=${encodeURIComponent(target.documentPath)}`);
              }
            }}
          />
        )}

        {/* Bundle Assets Drawer */}
        {isPrimary && showAssets && (
          <BundleAssetsSidebar
            documentId={document.id}
            onClose={() => setShowAssets(false)}
            onInsert={(markdown) => {
              try {
                let ed = editorInstance;
                if (!ed || ed.isDestroyed) {
                  const domEl =
                    typeof window !== 'undefined'
                      ? window.document.querySelector('.collaborative-editor-root .ProseMirror')
                      : null;
                  ed = (domEl as any)?.__tiptapEditor;
                }
                if (ed && !ed.isDestroyed) {
                  if (typeof ed.commands?.insertContent === 'function') {
                    ed.commands.insertContent(markdown);
                    ed.commands.focus();
                    return;
                  }
                  const view = ed.getView?.() || (ed as any).view;
                  if (view) {
                    const { from } = view.state.selection.main;
                    view.dispatch({
                      changes: { from, insert: markdown },
                      selection: { anchor: from + markdown.length },
                    });
                    view.focus();
                    return;
                  }
                }
              } catch (e) {
                console.warn('[EditorPane] onInsert asset warning:', e);
              }
            }}
          />
        )}
      </div>

      {/* Access Control Modal */}
      {showAcl && (
        <AccessControlModal
          isOpen={showAcl}
          onClose={() => setShowAcl(false)}
          targetType="DOCUMENT"
          targetId={document.id}
          title={document.title || document.path}
        />
      )}
    </div>
  );
};
