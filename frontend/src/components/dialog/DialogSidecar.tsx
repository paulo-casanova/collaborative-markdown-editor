import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  MessageSquare,
  Plus,
  Send,
  X,
  Bot,
  User,
  Zap,
  Paperclip,
  ChevronDown,
  Trash2,
  Pencil,
  Check,
  Sparkles,
  AlertCircle,
  GitFork,
  RotateCcw,
  Loader2,
  Clock,
  Square,
  WifiOff,
  WrapText,
  ArrowUp,
  Cpu,
} from 'lucide-react';
import {
  useDialogStore,
  switchDialogWithDocumentContext,
  isBackgroundActionExecuting,
  resolveSelectedModel,
} from '../../stores/dialogStore';
import { LlmBadge } from '../common/LlmBadge';
import { useUIStore } from '../../stores/uiStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { useReviewStore } from '../../stores/reviewStore';
import * as reviewApi from '../../api/reviews';
import { createQuoteSelector } from '../../review/textAnchoring';
import { DiffProposalCard } from './DiffProposalCard';
import { AgentActionCard } from './AgentActionCard';
import { ContextSnapshot, DialogDocumentTarget } from '../../types/dialog';
import { parseMarkdownToHtml } from '../../utils/markdownToHtml';

interface DialogSidecarProps {
  documentId?: string;
  documentTitle?: string;
  documentPath?: string;
  documentContent?: string;
  onApplyDiff?: (diff: string) => Promise<boolean | void> | boolean | void;
  onApplyReplacement?: (orig: string, rep: string, anchor?: any) => Promise<boolean | void> | boolean | void;
  onReviewAction?: (actionType: string, payload: any) => void;
  onJumpToEdit?: (action: any) => void;
  onNavigateToDocument?: (target: DialogDocumentTarget) => void;
  initialDropdownOpen?: boolean;
}

export function formatElapsedTime(totalSeconds: number): string {
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}m ${secs < 10 ? '0' : ''}${secs}s`;
}

export const DialogSidecar: React.FC<DialogSidecarProps> = ({
  documentId,
  documentTitle,
  documentPath,
  documentContent,
  onApplyDiff,
  onApplyReplacement,
  onReviewAction,
  onJumpToEdit,
  onNavigateToDocument,
  initialDropdownOpen = false,
}) => {
  const {
    setDialogSidecarOpen,
    dialogSidecarWidth,
    setDialogSidecarWidth,
    agentCodeWrap,
    toggleAgentCodeWrap,
  } = useUIStore();
  const storeState = useDialogStore();
  // Fall back to getState() in SSR / unit test static render when initial snapshot is empty
  const isServer = typeof window === 'undefined';
  const effectiveStore =
    isServer && !storeState.activeDialogId && useDialogStore.getState().activeDialogId
      ? useDialogStore.getState()
      : storeState;

  const dialogs = effectiveStore.dialogs;
  const activeDialogId = effectiveStore.activeDialogId;
  const messages = effectiveStore.messages;
  const isLoading = effectiveStore.isLoading;
  const isSending = effectiveStore.isSending;
  const isGenerating = effectiveStore.isGenerating;
  const generatingStartTime = effectiveStore.generatingStartTime;
  const pendingDialogs = effectiveStore.pendingDialogs || {};
  const unreadCounts = effectiveStore.unreadCounts || {};
  const selectedModelByDialog = effectiveStore.selectedModelByDialog || {};
  const defaultSelectedModel = effectiveStore.defaultSelectedModel ?? null;
  const setSelectedModel = effectiveStore.setSelectedModel;
  const agentStatus = effectiveStore.agentStatus;
  const streamingContent = effectiveStore.streamingContent;
  const activeToolActivity = effectiveStore.activeToolActivity;
  const diffProposals = effectiveStore.diffProposals;
  const agentActions = effectiveStore.agentActions;
  const contextSnapshot = effectiveStore.contextSnapshot;
  const clearContextSnapshot = effectiveStore.clearContextSnapshot;
  const loadDialogs = effectiveStore.loadDialogs;
  const createAndSelectDialog = effectiveStore.createAndSelectDialog;
  const renameDialog = effectiveStore.renameDialog;
  const deleteDialog = effectiveStore.deleteDialog;
  const resetDialogToMessage = effectiveStore.resetDialogToMessage;
  const forkDialog = effectiveStore.forkDialog;
  const sendMessage = effectiveStore.sendMessage;
  const updateAgentActionStatus = effectiveStore.updateAgentActionStatus;
  const markDiffProposalApplied = effectiveStore.markDiffProposalApplied;
  const setPairingModalOpen = effectiveStore.setPairingModalOpen;
  const refreshAgentStatus = effectiveStore.refreshAgentStatus;
  const stopGeneration = effectiveStore.stopGeneration;
  const wsStatus = effectiveStore.wsStatus;
  const hasMoreEarlierMessages = effectiveStore.hasMoreEarlierMessages;
  const isLoadingEarlier = effectiveStore.isLoadingEarlier;
  const loadEarlierMessages = effectiveStore.loadEarlierMessages;
  const loadAllEarlierMessages = effectiveStore.loadAllEarlierMessages;

  const [inputPrompt, setInputPrompt] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(initialDropdownOpen);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [editingDialogId, setEditingDialogId] = useState<string | null>(null);
  const [editingTitleText, setEditingTitleText] = useState('');
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(() => {
    if (isGenerating && generatingStartTime) {
      return Math.max(1, Math.round((Date.now() - generatingStartTime) / 1000));
    }
    return 0;
  });
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const isPrependingRef = useRef(false);
  const scrollSnapshotRef = useRef<{ scrollHeight: number; scrollTop: number }>({ scrollHeight: 0, scrollTop: 0 });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [isResizing, setIsResizing] = useState(false);

  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startWidth = dialogSidecarWidth || 384;
      setIsResizing(true);

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const deltaX = startX - moveEvent.clientX;
        setDialogSidecarWidth(startWidth + deltaX);
      };

      const handleMouseUp = () => {
        setIsResizing(false);
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
      };

      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    },
    [dialogSidecarWidth, setDialogSidecarWidth]
  );

  // Live elapsed response timer when agent is generating/responding
  useEffect(() => {
    if (!isGenerating || !generatingStartTime) {
      setElapsedSeconds(0);
      return;
    }
    const update = () => {
      setElapsedSeconds(Math.max(1, Math.round((Date.now() - generatingStartTime) / 1000)));
    };
    update();
    const interval = setInterval(update, 500);
    return () => clearInterval(interval);
  }, [isGenerating, generatingStartTime]);

  const handleStartRename = (e: React.MouseEvent, id: string, currentTitle: string) => {
    e.stopPropagation();
    setEditingDialogId(id);
    setEditingTitleText(currentTitle);
  };

  const handleSaveRename = async (id: string) => {
    if (editingTitleText.trim()) {
      await renameDialog(id, editingTitleText.trim());
    }
    setEditingDialogId(null);
  };

  const handleRenameKeyDown = (e: React.KeyboardEvent, id: string) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleSaveRename(id);
    } else if (e.key === 'Escape') {
      setEditingDialogId(null);
    }
  };

  const handleCreateNewDialog = async () => {
    if (isCreatingNew) return;
    setIsCreatingNew(true);
    try {
      await createAndSelectDialog(
        documentTitle ? `Chat: ${documentTitle}` : 'New Dialog',
        documentId
      );
      setDropdownOpen(false);
      setTimeout(() => {
        textareaRef.current?.focus();
      }, 50);
    } finally {
      setIsCreatingNew(false);
    }
  };

  const handleSwitchDialog = useCallback(
    async (targetDialogId: string) => {
      await switchDialogWithDocumentContext(targetDialogId, {
        currentDocumentId: documentId,
        currentDocumentPath: documentPath,
        onNavigateToDocument,
      });
    },
    [documentId, documentPath, onNavigateToDocument]
  );

  useEffect(() => {
    void loadDialogs();
    void refreshAgentStatus();

    // Poll periodically while sidecar is open so agent presence updates immediately
    const interval = setInterval(() => {
      void refreshAgentStatus();
    }, 3000);

    return () => clearInterval(interval);
  }, []);

  const handleLoadEarlier = async () => {
    if (messagesContainerRef.current) {
      scrollSnapshotRef.current = {
        scrollHeight: messagesContainerRef.current.scrollHeight,
        scrollTop: messagesContainerRef.current.scrollTop,
      };
      isPrependingRef.current = true;
    }
    await loadEarlierMessages();
  };

  const handleLoadAll = async () => {
    if (messagesContainerRef.current) {
      scrollSnapshotRef.current = {
        scrollHeight: messagesContainerRef.current.scrollHeight,
        scrollTop: messagesContainerRef.current.scrollTop,
      };
      isPrependingRef.current = true;
    }
    await loadAllEarlierMessages();
  };

  // Auto-scroll to bottom of conversation or preserve scroll offset on prepend
  useEffect(() => {
    if (isPrependingRef.current && messagesContainerRef.current) {
      const newScrollHeight = messagesContainerRef.current.scrollHeight;
      const heightDiff = newScrollHeight - scrollSnapshotRef.current.scrollHeight;
      messagesContainerRef.current.scrollTop = scrollSnapshotRef.current.scrollTop + heightDiff;
      isPrependingRef.current = false;
      return;
    }
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamingContent, activeToolActivity, isGenerating]);

  const handleSend = async () => {
    if (!activeDialogId) return;
    if (!inputPrompt.trim() || isSending || isGenerating) return;
    const content = inputPrompt;
    setInputPrompt('');

    const sanitizeContent = (val: any): string | undefined => {
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed && trimmed !== '[object Object]') {
          return val;
        }
      }
      return undefined;
    };

    const cleanContent =
      sanitizeContent(contextSnapshot?.document_content) || sanitizeContent(documentContent);

    // Package active review comments and suggestions so the assistant can reference them
    const reviewState = useReviewStore.getState();
    const commentsSnapshot = reviewState.comments.map((c) => ({
      id: c.id,
      author: c.author?.display_name || c.author?.username || 'User',
      status: c.status,
      content: c.content,
      quote: c.anchor?.quote?.exact || '',
      replies: (c.replies || []).map((r) => ({
        id: r.id,
        author: r.author?.display_name || r.author?.username || 'User',
        content: r.content,
      })),
    }));

    const suggestionsSnapshot = reviewState.suggestions.map((s) => ({
      id: s.id,
      author: s.author?.display_name || s.author?.username || 'User',
      status: s.status,
      original_text: s.original_text,
      suggested_text: s.suggested_text,
    }));

    const effectiveSnapshot: ContextSnapshot | undefined = contextSnapshot
      ? {
          ...contextSnapshot,
          document_id: contextSnapshot.document_id || documentId,
          document_title: contextSnapshot.document_title || documentTitle,
          document_path: contextSnapshot.document_path || documentPath,
          document_content: cleanContent,
          comments: commentsSnapshot,
          suggestions: suggestionsSnapshot,
        }
      : (documentId || documentPath || documentTitle
          ? {
              document_id: documentId,
              document_title: documentTitle,
              document_path: documentPath,
              document_content: cleanContent,
              comments: commentsSnapshot,
              suggestions: suggestionsSnapshot,
            }
          : undefined);

    await sendMessage(content, effectiveSnapshot);
    clearContextSnapshot();
    if (textareaRef.current) {
      textareaRef.current.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!activeDialogId) return;
      void handleSend();
    }
  };

  const isExecutingActionsRef = useRef(false);
  const executingActionIdsRef = useRef<Set<string>>(new Set());
  const isUnmountedRef = useRef(false);
  const onApplyReplacementRef = useRef(onApplyReplacement);
  onApplyReplacementRef.current = onApplyReplacement;
  const onApplyDiffRef = useRef(onApplyDiff);
  onApplyDiffRef.current = onApplyDiff;
  const onReviewActionRef = useRef(onReviewAction);
  onReviewActionRef.current = onReviewAction;
  const documentContentRef = useRef(documentContent);
  documentContentRef.current = documentContent;
  const documentIdRef = useRef(documentId);
  documentIdRef.current = documentId;
  const documentPathRef = useRef(documentPath);
  documentPathRef.current = documentPath;

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
    };
  }, []);

  // Automatically execute pending agent actions sequentially as they arrive (or when switching back to target document)
  useEffect(() => {
    const hasPending = agentActions.some(
      (a) =>
        a.status === 'pending' &&
        !executingActionIdsRef.current.has(a.id) &&
        !isBackgroundActionExecuting(a.id) &&
        (!a.document_id || !documentIdRef.current || a.document_id === documentIdRef.current)
    );
    if (!hasPending || isExecutingActionsRef.current || isUnmountedRef.current) return;

    const processActionsSequentially = async () => {
      isExecutingActionsRef.current = true;
      try {
        while (!isUnmountedRef.current) {
          const act = useDialogStore
            .getState()
            .agentActions.find(
              (a) =>
                a.status === 'pending' &&
                !executingActionIdsRef.current.has(a.id) &&
                !isBackgroundActionExecuting(a.id) &&
                (!a.document_id || !documentIdRef.current || a.document_id === documentIdRef.current)
            );
          if (!act) break;

          executingActionIdsRef.current.add(act.id);
          try {
            const payload = act.payload || {};
            const docText = documentContentRef.current || '';
            const targetDocId = act.document_id || documentIdRef.current;
            const currentPath = documentPathRef.current;

            switch (act.action) {
              case 'direct_edit': {
                const orig = payload.original_text;
                const rep = payload.replacement_text;
                const diff = payload.diff;

                if (orig && rep !== undefined && onApplyReplacementRef.current) {
                  const res = await onApplyReplacementRef.current(orig, rep, payload.anchor);
                  if (res === false) {
                    updateAgentActionStatus(act.id, 'failed', 'Target replacement text not found in document');
                  } else {
                    updateAgentActionStatus(act.id, 'applied');
                  }
                } else if (diff && onApplyDiffRef.current) {
                  const res = await onApplyDiffRef.current(diff);
                  if (res === false) {
                    updateAgentActionStatus(act.id, 'failed', 'Diff could not be applied');
                  } else {
                    updateAgentActionStatus(act.id, 'applied');
                  }
                } else if (orig && rep !== undefined && onApplyDiffRef.current) {
                  const origLines = orig.split('\n');
                  const repLines = rep.split('\n');
                  const formattedDiff =
                    `--- a/${currentPath || 'document.md'}\n` +
                    `+++ b/${currentPath || 'document.md'}\n` +
                    `@@ -1,${origLines.length} +1,${repLines.length} @@\n` +
                    origLines.map((l: string) => `-${l}`).join('\n') + '\n' +
                    repLines.map((l: string) => `+${l}`).join('\n') + '\n';
                  const res = await onApplyDiffRef.current(formattedDiff);
                  if (res === false) {
                    updateAgentActionStatus(act.id, 'failed', 'Diff could not be applied');
                  } else {
                    updateAgentActionStatus(act.id, 'applied');
                  }
                } else {
                  updateAgentActionStatus(act.id, 'failed', 'No diff or replacement text in action payload');
                }
                break;
              }

              case 'add_suggestion': {
                if (!targetDocId) {
                  updateAgentActionStatus(act.id, 'failed', 'No active document ID for suggestion');
                  break;
                }
                const orig = payload.original_text || '';
                const sugg = payload.suggested_text || '';
                let anchor: any = payload.anchor;
                if (!anchor) {
                  const idx = orig ? docText.indexOf(orig) : -1;
                  const start = idx >= 0 ? idx : 0;
                  const end = idx >= 0 ? idx + orig.length : 0;
                  anchor = {
                    type: 'dual',
                    quote: createQuoteSelector(docText, start, end),
                    offset: start,
                    length: end - start,
                  };
                }
                const created = await reviewApi.createSuggestion(targetDocId, orig, sugg, anchor);
                if (created) {
                  useReviewStore.setState((state) => ({
                    suggestions: [created, ...state.suggestions.filter((s) => s.id !== created.id)],
                    isSidebarOpen: true,
                    activeItemId: created.id,
                  }));
                  updateAgentActionStatus(act.id, 'applied');
                  onReviewActionRef.current?.(act.action, payload);
                } else {
                  updateAgentActionStatus(act.id, 'failed', 'Failed to create suggestion');
                }
                break;
              }

              case 'reject_suggestion':
              case 'remove_suggestion': {
                const suggId = payload.suggestion_id;
                if (suggId) {
                  await useReviewStore.getState().rejectSuggestion(suggId);
                  updateAgentActionStatus(act.id, 'applied');
                  onReviewActionRef.current?.(act.action, payload);
                } else {
                  updateAgentActionStatus(act.id, 'failed', 'No suggestion_id provided');
                }
                break;
              }

              case 'accept_suggestion': {
                const suggId = payload.suggestion_id;
                if (suggId) {
                  const targetSugg = useReviewStore.getState().suggestions.find((s) => s.id === suggId);
                  if (targetSugg && onApplyDiffRef.current) {
                    const diff = `--- a/${currentPath || 'document.md'}\n+++ b/${currentPath || 'document.md'}\n@@ -1,1 +1,1 @@\n-${targetSugg.original_text}\n+${targetSugg.suggested_text}\n`;
                    await onApplyDiffRef.current(diff);
                  }
                  await useReviewStore.getState().acceptSuggestion(suggId);
                  updateAgentActionStatus(act.id, 'applied');
                  onReviewActionRef.current?.(act.action, payload);
                } else {
                  updateAgentActionStatus(act.id, 'failed', 'No suggestion_id provided');
                }
                break;
              }

              case 'add_comment': {
                if (!targetDocId) {
                  updateAgentActionStatus(act.id, 'failed', 'No active document ID for comment');
                  break;
                }
                const commentContent = payload.content || '';
                const target = payload.target_text || '';
                let anchor: any = payload.anchor;
                if (!anchor) {
                  const idx = target ? docText.indexOf(target) : -1;
                  const start = idx >= 0 ? idx : 0;
                  const end = idx >= 0 ? idx + target.length : 0;
                  anchor = {
                    type: 'dual',
                    quote: createQuoteSelector(docText, start, end),
                    offset: start,
                    length: end - start,
                  };
                }
                const created = await reviewApi.createComment(targetDocId, commentContent, anchor);
                if (created) {
                  useReviewStore.setState((state) => ({
                    comments: [created, ...state.comments.filter((c) => c.id !== created.id)],
                    isSidebarOpen: true,
                    activeItemId: created.id,
                  }));
                  updateAgentActionStatus(act.id, 'applied');
                  onReviewActionRef.current?.(act.action, payload);
                } else {
                  updateAgentActionStatus(act.id, 'failed', 'Failed to create comment');
                }
                break;
              }

              case 'reply_comment': {
                const commentId = payload.comment_id;
                const replyText = payload.content || '';
                if (commentId && replyText) {
                  await useReviewStore.getState().postReply(commentId, replyText);
                  updateAgentActionStatus(act.id, 'applied');
                  onReviewActionRef.current?.(act.action, payload);
                } else {
                  updateAgentActionStatus(act.id, 'failed', 'Missing comment_id or content');
                }
                break;
              }

              default:
                updateAgentActionStatus(act.id, 'applied');
                break;
            }
          } catch (err: any) {
            console.warn('[DialogSidecar] Error executing agent action:', err);
            updateAgentActionStatus(act.id, 'failed', err?.message || String(err));
          } finally {
            executingActionIdsRef.current.delete(act.id);
          }
        }
      } finally {
        isExecutingActionsRef.current = false;
        if (!isUnmountedRef.current) {
          const hasRemaining = useDialogStore
            .getState()
            .agentActions.some(
              (a) =>
                a.status === 'pending' &&
                !executingActionIdsRef.current.has(a.id) &&
                !isBackgroundActionExecuting(a.id) &&
                (!a.document_id || !documentIdRef.current || a.document_id === documentIdRef.current)
            );
          if (hasRemaining) {
            void processActionsSequentially();
          }
        }
      }
    };

    void processActionsSequentially();
  }, [agentActions, updateAgentActionStatus, documentId]);

  const currentDialog = dialogs.find((d) => d.id === activeDialogId);
  const availableModels = agentStatus.models || [];
  const selectedModelId = resolveSelectedModel(
    agentStatus,
    selectedModelByDialog,
    defaultSelectedModel,
    activeDialogId
  );
  const isDialogRunning = useCallback(
    (dialogId: string) => Boolean(pendingDialogs[dialogId] || (dialogId === activeDialogId && isGenerating)),
    [pendingDialogs, activeDialogId, isGenerating]
  );
  const activeDialogRunning = activeDialogId ? isDialogRunning(activeDialogId) : false;
  const otherRunningCount = useMemo(
    () => dialogs.filter((d) => d.id !== activeDialogId && isDialogRunning(d.id)).length,
    [dialogs, activeDialogId, isDialogRunning]
  );
  const otherUnreadCount = useMemo(
    () => dialogs.filter((d) => d.id !== activeDialogId && (unreadCounts[d.id] || 0) > 0).length,
    [dialogs, activeDialogId, unreadCounts]
  );

  type TimelineItem =
    | { kind: 'message'; data: (typeof messages)[0]; timestamp: number }
    | { kind: 'action'; data: (typeof agentActions)[0]; timestamp: number }
    | { kind: 'diff'; data: (typeof diffProposals)[0]; timestamp: number };

  const timelineItems = useMemo<TimelineItem[]>(() => {
    if (!activeDialogId || !currentDialog) {
      return [];
    }

    const items: TimelineItem[] = [];

    for (const m of messages) {
      items.push({
        kind: 'message',
        data: m,
        timestamp: new Date(m.created_at).getTime() || 0,
      });
    }

    for (const act of agentActions) {
      items.push({
        kind: 'action',
        data: act,
        timestamp: act.timestamp || 0,
      });
    }

    for (const dp of diffProposals) {
      const ts =
        dp.timestamp ||
        parseInt(dp.id.replace('diff-', ''), 10) ||
        0;
      items.push({
        kind: 'diff',
        data: dp,
        timestamp: ts,
      });
    }

    return items.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      if (a.kind === 'message' && b.kind !== 'message') return -1;
      if (a.kind !== 'message' && b.kind === 'message') return 1;
      return 0;
    });
  }, [activeDialogId, currentDialog, messages, agentActions, diffProposals]);

  return (
    <aside
      className="relative flex-shrink-0 border-l border-cme-border-base bg-cme-bg-surface flex flex-col h-full shadow-lg z-20 select-text max-w-full"
      style={{ width: `${dialogSidecarWidth || 384}px` }}
      data-testid="dialog-sidecar"
    >
      {/* Left-edge Resize Handle */}
      <div
        onMouseDown={handleResizeStart}
        onDoubleClick={() => setDialogSidecarWidth(384)}
        className={`absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-30 transition-colors ${
          isResizing ? 'bg-cme-primary' : 'hover:bg-cme-primary/50'
        }`}
        title="Drag to resize AI chat (double-click to reset)"
        data-testid="dialog-sidecar-resizer"
      />
      {isResizing && (
        <div className="fixed inset-0 z-50 cursor-col-resize select-none pointer-events-auto" />
      )}

      {/* Sidecar Top Bar */}
      <div className="p-3 border-b border-cme-border-base bg-cme-bg-subtle flex items-center justify-between gap-2 shrink-0">
        {/* Dialog Selector or Active Rename Field */}
        {editingDialogId === activeDialogId && activeDialogId ? (
          <div className="flex-1 flex items-center gap-1 min-w-0" onClick={(e) => e.stopPropagation()}>
            <input
              type="text"
              autoFocus
              value={editingTitleText}
              onChange={(e) => setEditingTitleText(e.target.value)}
              onKeyDown={(e) => handleRenameKeyDown(e, activeDialogId)}
              onBlur={() => void handleSaveRename(activeDialogId)}
              className="flex-1 px-2 py-1 text-xs bg-cme-bg-base border border-cme-primary rounded text-cme-text-base focus:outline-none"
              placeholder="Dialog Title"
              data-testid="active-dialog-rename-input"
            />
            <button
              onClick={() => void handleSaveRename(activeDialogId)}
              className="p-1 rounded text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 transition-colors"
              title="Save Title"
            >
              <Check className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setEditingDialogId(null)}
              className="p-1 rounded text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover transition-colors"
              title="Cancel"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <div className="flex-1 flex items-center gap-1.5 min-w-0">
            {/* Dialog Selector Dropdown */}
            <div className="relative flex-1 min-w-0">
              <button
                onClick={() => {
                  const nextOpen = !dropdownOpen;
                  setDropdownOpen(nextOpen);
                  if (nextOpen) {
                    void loadDialogs();
                  }
                }}
                className="w-full flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg border border-cme-border-base bg-cme-bg-base hover:bg-cme-bg-hover text-xs font-medium text-cme-text-base transition-colors truncate"
                title="Switch Dialog Thread"
                data-testid="dialog-selector-btn"
              >
                <div className="flex items-center gap-1.5 truncate min-w-0">
                  {activeDialogRunning ? (
                    <Loader2
                      className="w-3.5 h-3.5 text-cme-primary animate-spin shrink-0"
                      data-testid="dialog-selector-active-running"
                    />
                  ) : (
                    <MessageSquare className="w-3.5 h-3.5 text-cme-primary shrink-0" />
                  )}
                  <span className="truncate">{currentDialog ? currentDialog.title : 'Select Dialog...'}</span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {otherRunningCount > 0 && (
                    <span
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-cme-primary/15 text-cme-primary text-[10px] font-semibold"
                      title={`${otherRunningCount} other ${otherRunningCount === 1 ? 'dialog is' : 'dialogs are'} running`}
                      data-testid="dialog-selector-other-running"
                    >
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                      <span>{otherRunningCount}</span>
                    </span>
                  )}
                  {otherUnreadCount > 0 && (
                    <span
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-[10px] font-semibold"
                      title={`${otherUnreadCount} other ${otherUnreadCount === 1 ? 'dialog has' : 'dialogs have'} new messages`}
                      data-testid="dialog-selector-other-unread"
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      <span>{otherUnreadCount}</span>
                    </span>
                  )}
                  <ChevronDown className="w-3.5 h-3.5 text-cme-text-muted shrink-0" />
                </div>
              </button>

              {/* Dialog List Dropdown Menu */}
              {dropdownOpen && (
                <div
                  className="absolute left-0 top-full mt-1 w-full bg-cme-bg-surface border border-cme-border-base rounded-lg shadow-xl z-50 overflow-hidden py-1 max-h-64 overflow-y-auto"
                  onMouseLeave={() => setDropdownOpen(false)}
                  data-testid="dialog-selector-menu"
                >
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-cme-text-muted">
                    Your Dialog Threads
                  </div>

                  {dialogs.map((d) => {
                    const isRunning = isDialogRunning(d.id);
                    const unreadCount = d.id === activeDialogId ? 0 : (unreadCounts[d.id] || 0);
                    return (
                    <div
                      key={d.id}
                      onClick={async () => {
                        if (editingDialogId === d.id) return;
                        setDropdownOpen(false);
                        await handleSwitchDialog(d.id);
                      }}
                      className={`flex items-center justify-between px-2.5 py-1.5 text-xs cursor-pointer hover:bg-cme-bg-hover transition-colors ${
                        d.id === activeDialogId
                          ? 'bg-cme-primary/10 text-cme-primary font-medium'
                          : unreadCount > 0
                          ? 'text-cme-text-base font-semibold'
                          : 'text-cme-text-base'
                      }`}
                      data-testid={`dialog-option-${d.id}`}
                    >
                      {editingDialogId === d.id ? (
                        <div
                          className="flex-1 flex items-center gap-1 min-w-0 mr-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="text"
                            autoFocus
                            value={editingTitleText}
                            onChange={(e) => setEditingTitleText(e.target.value)}
                            onKeyDown={(e) => handleRenameKeyDown(e, d.id)}
                            onBlur={() => void handleSaveRename(d.id)}
                            className="flex-1 px-1.5 py-0.5 text-xs bg-cme-bg-base border border-cme-primary rounded text-cme-text-base focus:outline-none"
                          />
                          <button
                            onClick={() => void handleSaveRename(d.id)}
                            className="p-1 rounded text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
                            title="Save"
                          >
                            <Check className="w-3 h-3" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-center gap-1.5 min-w-0 flex-1 mr-2">
                            {isRunning ? (
                              <span
                                className="inline-flex items-center shrink-0"
                                title="Request running"
                                data-testid={`dialog-running-indicator-${d.id}`}
                              >
                                <Loader2 className="w-3 h-3 text-cme-primary animate-spin" />
                              </span>
                            ) : unreadCount > 0 ? (
                              <span
                                className="w-2 h-2 rounded-full bg-emerald-500 shrink-0"
                                title="New messages since last viewed"
                                data-testid={`dialog-unread-dot-${d.id}`}
                              />
                            ) : null}
                            <span
                              className="truncate"
                              title={d.last_document_title ? `${d.title} — ${d.last_document_title}` : d.title}
                            >
                              {d.title}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {isRunning && (
                              <span
                                className="px-1.5 py-0.5 rounded-full bg-cme-primary/15 text-cme-primary text-[10px] font-medium"
                                title="Agent request is currently running"
                                data-testid={`dialog-running-badge-${d.id}`}
                              >
                                Running
                              </span>
                            )}
                            {unreadCount > 0 && (
                              <span
                                className="px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-[10px] font-semibold"
                                title={`${unreadCount} new ${unreadCount === 1 ? 'message' : 'messages'} since last viewed`}
                                data-testid={`dialog-unread-indicator-${d.id}`}
                              >
                                {unreadCount > 1 ? `${unreadCount} new` : 'New'}
                              </span>
                            )}
                            <button
                              onClick={(e) => handleStartRename(e, d.id, d.title)}
                              className="p-1 rounded text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-subtle transition-colors"
                              title="Rename Dialog"
                              data-testid={`rename-dialog-btn-${d.id}`}
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              onClick={async (e) => {
                                e.stopPropagation();
                                await deleteDialog(d.id);
                              }}
                              className="p-1 rounded text-cme-text-muted hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition-colors"
                              title="Delete Dialog"
                              data-testid={`delete-dialog-btn-${d.id}`}
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                    );
                  })}

                  <div className="border-t border-cme-border-base mt-1 pt-1">
                    <button
                      onClick={handleCreateNewDialog}
                      disabled={isCreatingNew}
                      className="w-full flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-cme-primary hover:bg-cme-bg-hover transition-colors font-medium cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>{isCreatingNew ? 'Creating...' : '+ New Dialog'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Quick Rename Button for Active Dialog */}
            {activeDialogId && currentDialog && (
              <>
                <button
                  onClick={(e) => handleStartRename(e, activeDialogId, currentDialog.title)}
                  className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-base hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors shrink-0"
                  title="Rename current dialog"
                  data-testid="rename-active-dialog-btn"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={async () => {
                    await forkDialog();
                  }}
                  className="p-1.5 rounded-lg border border-cme-border-base bg-cme-bg-base hover:bg-cme-bg-hover text-cme-text-muted hover:text-cme-text-base transition-colors shrink-0"
                  title="Fork dialog into a new thread"
                  data-testid="fork-active-dialog-btn"
                >
                  <GitFork className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        )}

        {/* Stream Reconnecting / Disconnected Pill */}
        {activeDialogId && wsStatus !== 'connected' && (
          <span
            className="flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400 shrink-0"
            title={
              wsStatus === 'connecting'
                ? 'Dialog stream reconnecting...'
                : 'Dialog stream disconnected. Reconnecting with fallback polling...'
            }
            data-testid="dialog-ws-disconnected-badge"
          >
            <WifiOff className="w-3 h-3 animate-pulse" />
            <span className="hidden sm:inline">
              {wsStatus === 'connecting' ? 'Reconnecting...' : 'Disconnected'}
            </span>
          </span>
        )}

        {/* Agent Presence Pill */}
        <button
          onClick={() => setPairingModalOpen(true)}
          className={`flex items-center gap-1.5 px-2 py-1 rounded-full border text-[11px] font-medium transition-colors shrink-0 ${
            agentStatus.online
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
              : 'border-cme-border-base bg-cme-bg-base text-cme-text-muted hover:text-cme-text-base'
          }`}
          title={
            agentStatus.online
              ? `Connected: ${agentStatus.agent_name} (Click to manage)`
              : 'Agent offline (Click to pair local agent)'
          }
          data-testid="agent-status-badge"
        >
          <span
            className={`w-2 h-2 rounded-full ${
              agentStatus.online ? 'bg-emerald-500 animate-pulse' : 'bg-zinc-400'
            }`}
          />
          <span className="hidden sm:inline">
            {agentStatus.online ? agentStatus.agent_name : 'Pair Agent'}
          </span>
        </button>

        {/* Code Wrap Toggle */}
        <button
          type="button"
          onClick={toggleAgentCodeWrap}
          className={`p-1.5 rounded-lg text-xs transition-colors shrink-0 ${
            agentCodeWrap
              ? 'bg-cme-primary/15 text-cme-primary border border-cme-primary/30'
              : 'text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover'
          }`}
          title={
            agentCodeWrap
              ? 'Code wrapping enabled (click to scroll code horizontally)'
              : 'Code horizontal scrolling enabled (click to wrap lines)'
          }
          data-testid="toggle-code-wrap-btn"
        >
          <WrapText className="w-4 h-4" />
        </button>

        {/* Close Sidecar */}
        <button
          onClick={() => {
            setDialogSidecarOpen(false);
            const activeTabId = useWorkspaceStore.getState().activeTabId;
            if (activeTabId && !activeTabId.startsWith('dir:') && activeTabId !== 'by-path') {
              useWorkspaceStore.getState().setDocumentSidebarState(activeTabId, { agent: false });
            }
          }}
          className="p-1.5 rounded-lg text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover transition-colors shrink-0"
          title="Close AI Assistant Sidecar"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Messages Thread Container */}
      <div
        ref={messagesContainerRef}
        className="flex-1 overflow-y-auto overflow-x-hidden p-4 space-y-4 text-xs min-w-0"
      >
        {!activeDialogId || !currentDialog ? (
          <div
            className="h-full flex flex-col items-center justify-center text-center p-6 text-cme-text-muted space-y-3"
            data-testid="no-dialog-selected-state"
          >
            <div className="p-3 rounded-2xl bg-cme-bg-subtle border border-cme-border-base text-cme-primary">
              <MessageSquare className="w-6 h-6" />
            </div>
            <div className="font-semibold text-cme-text-base text-sm">
              No Dialog Selected
            </div>
            <p className="text-xs leading-relaxed text-cme-text-subtle max-w-xs">
              Select an existing dialog thread from the menu above or create a new one to start collaborating with the AI agent.
            </p>
            <button
              onClick={handleCreateNewDialog}
              disabled={isCreatingNew}
              className="mt-2 px-3.5 py-1.5 rounded-lg bg-cme-primary text-white text-xs font-medium hover:opacity-90 disabled:opacity-50 transition-opacity flex items-center gap-1.5 shadow-sm cursor-pointer"
              data-testid="create-dialog-empty-btn"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{isCreatingNew ? 'Creating...' : 'Create New Dialog'}</span>
            </button>
            {dialogs.length > 0 && (
              <div className="pt-2">
                <span className="text-[11px] text-cme-text-muted">Or pick a previous thread:</span>
                <div className="mt-1 flex flex-wrap gap-1 justify-center max-w-xs">
                  {dialogs.slice(0, 3).map((d) => (
                    <button
                      key={d.id}
                      onClick={() => void handleSwitchDialog(d.id)}
                      className="px-2 py-1 rounded border border-cme-border-base bg-cme-bg-base hover:bg-cme-bg-hover text-[11px] text-cme-text-base truncate max-w-[140px] cursor-pointer"
                      title={d.last_document_title ? `${d.title} — ${d.last_document_title}` : d.title}
                    >
                      {d.title}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : messages.length === 0 && !streamingContent && !isLoading ? (
          <div className="h-full flex flex-col items-center justify-center text-center p-6 text-cme-text-muted space-y-3">
            <div className="p-3 rounded-2xl bg-cme-bg-subtle border border-cme-border-base text-cme-primary">
              <Sparkles className="w-6 h-6" />
            </div>
            <div className="font-semibold text-cme-text-base text-sm">
              Local AI Agent Assistant
            </div>
            <p className="text-xs leading-relaxed text-cme-text-subtle">
              Ask questions, highlight text in your document to attach context, or request
              refactoring. Requests route securely to your local agent daemon.
            </p>
            {!agentStatus.online && (
              <button
                onClick={() => setPairingModalOpen(true)}
                className="mt-2 px-3 py-1.5 rounded-lg bg-cme-primary text-white text-xs font-medium hover:opacity-90 transition-opacity"
              >
                Connect Local Agent
              </button>
            )}
          </div>
        ) : null}

        {/* Earlier Messages Pagination Banner */}
        {activeDialogId && currentDialog && hasMoreEarlierMessages && (
          <div
            className="flex items-center justify-between gap-2 p-2 bg-cme-bg-subtle/80 border border-cme-border-base rounded-lg text-xs"
            data-testid="earlier-messages-banner"
          >
            <div className="text-[11px] text-cme-text-muted truncate">
              Showing latest interactions
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleLoadEarlier()}
                disabled={isLoadingEarlier}
                className="px-2.5 py-1 text-[11px] font-medium rounded bg-cme-bg-base hover:bg-cme-bg-hover text-cme-text-base border border-cme-border-base transition-colors flex items-center gap-1 cursor-pointer disabled:opacity-50"
                data-testid="load-earlier-messages-btn"
              >
                {isLoadingEarlier ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin text-cme-primary" />
                    <span>Loading...</span>
                  </>
                ) : (
                  <>
                    <ArrowUp className="w-3 h-3" />
                    <span>Load earlier</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleLoadAll()}
                disabled={isLoadingEarlier}
                className="px-2 py-1 text-[11px] rounded text-cme-text-subtle hover:text-cme-text-base hover:bg-cme-bg-hover transition-colors cursor-pointer disabled:opacity-50"
                title="Load entire conversation from start"
                data-testid="load-all-messages-btn"
              >
                <span>Load all</span>
              </button>
            </div>
          </div>
        )}

        {/* Render Conversation Timeline (Messages, Actions, and Diffs in Chronological Order) */}
        {activeDialogId &&
          currentDialog &&
          timelineItems.map((item) => {
          if (item.kind === 'action') {
            return (
              <AgentActionCard
                key={item.data.id}
                action={item.data}
                onJumpToEdit={onJumpToEdit}
              />
            );
          }
          if (item.kind === 'diff') {
            return (
              <DiffProposalCard
                key={item.data.id}
                proposal={item.data}
                onApply={async (diff) => {
                  const res = await onApplyDiff?.(diff);
                  if (res !== false) {
                    markDiffProposalApplied?.(item.data.id, item.data.dialog_id);
                  }
                }}
              />
            );
          }

          const m = item.data;
          const isUser = m.role === 'user';
          return (
            <div
              key={m.id}
              className={`group flex flex-col space-y-1.5 w-full min-w-0 ${
                isUser ? 'items-end' : 'items-start'
              }`}
            >
              {/* Header Pill */}
              <div className="flex items-center gap-1.5 text-[11px] text-cme-text-subtle px-1 max-w-full">
                {isUser ? (
                  <>
                    <span className="font-medium">You</span>
                    <User className="w-3 h-3 text-cme-text-muted" />
                  </>
                ) : (
                  <>
                    <Bot className="w-3 h-3 text-cme-primary" />
                    <span className="font-medium text-cme-primary">
                      {agentStatus.agent_name || 'Agent'}
                    </span>
                    {(m.context_snapshot?.model_label || m.context_snapshot?.model) && (
                      <LlmBadge
                        model={String(m.context_snapshot.model_label || m.context_snapshot.model)}
                      />
                    )}
                  </>
                )}
                <span className="text-[10px]">
                  {new Date(m.created_at).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>

                {/* Message Hover Actions: Fork thread from here & Reset dialog to here */}
                <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 ml-1 transition-opacity">
                  <button
                    onClick={async (e) => {
                      e.stopPropagation();
                      await forkDialog(m.id);
                    }}
                    className="p-1 rounded text-cme-text-muted hover:text-cme-primary hover:bg-cme-bg-subtle transition-colors"
                    title="Fork conversation thread from this message"
                    data-testid={`fork-from-msg-${m.id}`}
                  >
                    <GitFork className="w-3 h-3" />
                  </button>
                  <button
                    onClick={async (e) => {
                      e.stopPropagation();
                      if (
                        window.confirm(
                           'Reset conversation to this message? Subsequent messages in this dialog will be deleted.'
                        )
                      ) {
                        await resetDialogToMessage(m.id);
                      }
                    }}
                    className="p-1 rounded text-cme-text-muted hover:text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-950/30 transition-colors"
                    title="Reset conversation to this message (rewind)"
                    data-testid={`reset-to-msg-${m.id}`}
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                </div>
              </div>

              {/* Context Attachment Badge if message included a snapshot */}
              {m.context_snapshot &&
                (m.context_snapshot.selected_text ||
                  m.context_snapshot.document_title ||
                  m.context_snapshot.document_path) && (
                  <div className="max-w-[85%] px-2.5 py-1 rounded bg-cme-bg-subtle border border-cme-border-base text-[11px] text-cme-text-muted flex items-center gap-1.5 truncate">
                    <Paperclip className="w-3 h-3 text-cme-primary shrink-0" />
                    <span className="font-medium text-cme-text-base shrink-0">
                      {m.context_snapshot.document_title ||
                        m.context_snapshot.document_path ||
                        'Document'}
                    </span>
                    {m.context_snapshot.selected_text ? (
                      <span className="truncate italic">
                        "{m.context_snapshot.selected_text.trim()}"
                      </span>
                    ) : (
                      <span className="text-[10px] text-cme-text-subtle shrink-0">
                        (active document context)
                      </span>
                    )}
                  </div>
                )}

              {/* Message Content Bubble */}
              <div
                className={`max-w-[95%] min-w-0 rounded-xl px-3.5 py-2.5 leading-relaxed text-xs shadow-sm break-words ${
                  isUser
                    ? 'bg-cme-primary text-white whitespace-pre-wrap'
                    : 'bg-cme-bg-base border border-cme-border-base text-cme-text-base prose prose-xs dark:prose-invert max-w-none w-full min-w-0'
                }`}
              >
                {isUser ? (
                  m.content
                ) : (
                  <div
                    className={`cme-ai-markdown-content prose prose-xs dark:prose-invert max-w-none text-xs leading-relaxed space-y-1.5 min-w-0 [&_pre]:bg-cme-bg-surface [&_pre]:p-2.5 [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-cme-border-base [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_code]:text-[11px] [&_p]:my-1 ${
                      agentCodeWrap
                        ? '[&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_code]:break-words'
                        : '[&_pre]:whitespace-pre'
                    }`}
                    data-testid="ai-markdown-parsed"
                    dangerouslySetInnerHTML={{ __html: parseMarkdownToHtml(m.content || '') }}
                  />
                )}
              </div>
            </div>
          );
        })}

        {/* Transient Local Tool Activity Notice */}
        {activeToolActivity && (
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 text-xs animate-pulse">
            <Zap className="w-3.5 h-3.5 shrink-0" />
            <span className="font-medium">{activeToolActivity.tool}</span>
            <span className="text-[11px] text-cme-text-muted truncate">
              ({activeToolActivity.status})
            </span>
          </div>
        )}

        {/* Waiting / Generating State with Live Timer */}
        {isGenerating && !streamingContent && (
          <div className="flex flex-col space-y-1.5 items-start" data-testid="agent-waiting-state">
            <div className="flex items-center gap-1.5 text-[11px] text-cme-primary px-1">
              <Loader2 className="w-3.5 h-3.5 text-cme-primary animate-spin shrink-0" />
              <span className="font-medium text-cme-primary">
                {agentStatus.agent_name || 'Agent'} is thinking...
              </span>
              <span className="flex items-center gap-1 text-[10px] text-cme-text-muted px-1.5 py-0.5 rounded-full bg-cme-bg-subtle border border-cme-border-base font-mono">
                <Clock className="w-2.5 h-2.5 text-cme-primary/70" />
                {formatElapsedTime(elapsedSeconds)}
              </span>
              {wsStatus !== 'connected' && (
                <span className="text-[10px] text-amber-600 dark:text-amber-400 font-normal">
                  (stream disconnected, polling...)
                </span>
              )}
              <button
                type="button"
                onClick={() => void stopGeneration()}
                className="ml-2 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 rounded border border-rose-500/20 transition-colors flex items-center gap-1 cursor-pointer"
                title="Stop request"
                data-testid="cancel-waiting-btn"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                Stop
              </button>
            </div>
            <div className="flex items-center gap-2.5 max-w-[90%] rounded-xl px-4 py-2.5 bg-cme-bg-base border border-cme-border-base text-cme-text-muted shadow-sm">
              <span className="flex gap-1 items-center">
                <span className="w-1.5 h-1.5 rounded-full bg-cme-primary animate-bounce [animation-delay:-0.3s]" />
                <span className="w-1.5 h-1.5 rounded-full bg-cme-primary animate-bounce [animation-delay:-0.15s]" />
                <span className="w-1.5 h-1.5 rounded-full bg-cme-primary animate-bounce" />
              </span>
              <span className="text-xs text-cme-text-muted">
                Formulating response...
              </span>
            </div>
          </div>
        )}

        {/* Streaming Assistant Response Buffer */}
        {streamingContent && (
          <div className="flex flex-col space-y-1.5 items-start w-full min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] text-cme-primary px-1 max-w-full">
              <Bot className="w-3 h-3 text-cme-primary" />
              <span className="font-medium">
                {agentStatus.agent_name || 'Agent'} (responding...)
              </span>
              {elapsedSeconds > 0 && (
                <span className="flex items-center gap-1 text-[10px] text-cme-text-muted px-1.5 py-0.5 rounded-full bg-cme-bg-subtle border border-cme-border-base font-mono">
                  <Clock className="w-2.5 h-2.5 text-cme-primary/70" />
                  {formatElapsedTime(elapsedSeconds)}
                </span>
              )}
              {isGenerating && (
                <button
                  type="button"
                  onClick={() => void stopGeneration()}
                  className="ml-2 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 rounded border border-rose-500/20 transition-colors flex items-center gap-1 cursor-pointer"
                  title="Stop request"
                  data-testid="cancel-streaming-btn"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  Stop
                </button>
              )}
            </div>
            <div className="max-w-[95%] w-full min-w-0 rounded-xl px-3.5 py-2.5 bg-cme-bg-base border border-cme-border-base text-cme-text-base shadow-sm text-xs leading-relaxed break-words prose prose-xs dark:prose-invert max-w-none">
              <div
                className={`cme-ai-markdown-content prose prose-xs dark:prose-invert max-w-none text-xs leading-relaxed space-y-1.5 min-w-0 [&_pre]:bg-cme-bg-surface [&_pre]:p-2.5 [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-cme-border-base [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_code]:text-[11px] [&_p]:my-1 inline ${
                  agentCodeWrap
                    ? '[&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_code]:break-words'
                    : '[&_pre]:whitespace-pre'
                }`}
                data-testid="ai-markdown-streaming"
                dangerouslySetInnerHTML={{ __html: parseMarkdownToHtml(streamingContent || '') }}
              />
              <span className="inline-block w-1.5 h-3.5 ml-1 bg-cme-primary animate-pulse align-middle" />
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Composer Section */}
      <div className="p-3 border-t border-cme-border-base bg-cme-bg-subtle shrink-0 space-y-2">
        {/* Banner if no active dialog */}
        {!activeDialogId ? (
          <div
            className="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-cme-primary/10 border border-cme-primary/20 text-[11px] text-cme-primary"
            data-testid="no-dialog-banner"
          >
            <div className="flex items-center gap-1.5 truncate">
              <MessageSquare className="w-3.5 h-3.5 shrink-0 text-cme-primary" />
              <span className="truncate">Select or create a dialog to start chatting</span>
            </div>
            <button
              onClick={handleCreateNewDialog}
              disabled={isCreatingNew}
              className="underline font-semibold hover:opacity-80 shrink-0 ml-1 cursor-pointer"
            >
              + New
            </button>
          </div>
        ) : !agentStatus.online ? (
          <div className="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-amber-500/10 border border-amber-500/20 text-[11px] text-amber-700 dark:text-amber-300">
            <div className="flex items-center gap-1.5 truncate">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 text-amber-500" />
              <span className="truncate">Agent offline: responses will queue</span>
            </div>
            <button
              onClick={() => setPairingModalOpen(true)}
              className="underline font-semibold hover:opacity-80 shrink-0 ml-1"
            >
              Pair
            </button>
          </div>
        ) : null}

        {/* Context Snapshot Attachment Pill */}
        {contextSnapshot && (
          <div className="flex items-center justify-between px-2.5 py-1 rounded bg-cme-bg-base border border-cme-border-base text-xs text-cme-text-base">
            <div className="flex items-center gap-1.5 truncate">
              <Paperclip className="w-3 h-3 text-cme-primary shrink-0" />
              <span className="font-semibold truncate">
                {contextSnapshot.document_title || 'Document Context'}
              </span>
              {contextSnapshot.selected_text && (
                <span className="text-[11px] text-cme-text-muted truncate">
                  ("{contextSnapshot.selected_text.trim()}")
                </span>
              )}
            </div>
            <button
              onClick={clearContextSnapshot}
              className="p-0.5 rounded text-cme-text-muted hover:text-cme-text-base hover:bg-cme-bg-hover ml-1 shrink-0"
              title="Remove context attachment"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Active Document Context Pill when no custom snippet is selected */}
        {!contextSnapshot && (documentTitle || documentPath) && (
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-cme-bg-base/70 border border-cme-border-base text-xs text-cme-text-muted truncate">
            <Paperclip className="w-3 h-3 text-cme-primary shrink-0" />
            <span className="font-semibold text-cme-text-base truncate">
              {documentTitle || documentPath}
            </span>
            <span className="text-[10px] text-cme-text-subtle shrink-0">
              (active document attached)
            </span>
          </div>
        )}

        {/* Model / Provider Selector Row */}
        {activeDialogId && agentStatus.online && availableModels.length > 0 && (
          <div className="flex items-center justify-between gap-2 text-[11px] text-cme-text-muted">
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <Cpu className="w-3 h-3 text-cme-primary shrink-0" />
              {availableModels.length > 1 ? (
                <select
                  value={selectedModelId || availableModels[0].id}
                  onChange={(e) => setSelectedModel(e.target.value, activeDialogId)}
                  disabled={isSending || isGenerating}
                  className="flex-1 min-w-0 max-w-full px-2 py-1 text-[11px] bg-cme-bg-base border border-cme-border-base rounded-md text-cme-text-base focus:outline-none focus:ring-1 focus:ring-cme-primary disabled:opacity-50 cursor-pointer truncate"
                  title="Select AI model / provider for next prompt"
                  data-testid="agent-model-selector"
                >
                  {availableModels.map((m) => {
                    const showProv =
                      m.provider &&
                      !m.label.toLowerCase().includes(`(${m.provider.toLowerCase()})`);
                    return (
                      <option key={m.id} value={m.id}>
                        {showProv ? `${m.label} (${m.provider})` : m.label}
                      </option>
                    );
                  })}
                </select>
              ) : (
                <span
                  className="px-2 py-0.5 rounded-md bg-cme-bg-base border border-cme-border-base text-[11px] text-cme-text-base truncate"
                  data-testid="agent-model-badge"
                  title={`Active model: ${availableModels[0].label}`}
                >
                  {availableModels[0].label}
                  {availableModels[0].provider &&
                  !availableModels[0].label
                    .toLowerCase()
                    .includes(`(${availableModels[0].provider.toLowerCase()})`)
                    ? ` (${availableModels[0].provider})`
                    : ''}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Composer Textarea & Send Button */}
        <div className="flex gap-2 items-end">
          <textarea
            ref={textareaRef}
            rows={2}
            value={inputPrompt}
            onChange={(e) => setInputPrompt(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={!activeDialogId || isSending || isGenerating}
            placeholder={
              !activeDialogId
                ? 'Select or create a dialog to write a prompt...'
                : agentStatus.online
                ? 'Ask your local agent or request edits (Enter to send)...'
                : 'Type prompt to save to dialog...'
            }
            className="flex-1 resize-none px-3 py-2 text-xs bg-cme-bg-base border border-cme-border-base rounded-lg focus:outline-none focus:ring-1 focus:ring-cme-primary text-cme-text-base leading-relaxed disabled:opacity-50 disabled:cursor-not-allowed disabled:bg-cme-bg-subtle"
            data-testid="dialog-prompt-input"
          />
          {isGenerating ? (
            <button
              onClick={() => void stopGeneration()}
              className="p-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white transition-all shrink-0 flex items-center justify-center cursor-pointer shadow-sm"
              title="Stop generating"
              data-testid="stop-prompt-btn"
            >
              <Square className="w-4 h-4 fill-current" />
            </button>
          ) : (
            <button
              onClick={handleSend}
              disabled={!activeDialogId || !inputPrompt.trim() || isSending}
              className="p-2 rounded-lg bg-cme-primary text-white hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-all shrink-0 flex items-center justify-center"
              title={
                !activeDialogId
                  ? 'Select or create a dialog first'
                  : 'Send prompt (Enter)'
              }
              data-testid="send-prompt-btn"
            >
              <Send className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
};
