/**
 * Zustand store for CME Dialogs & Local Agent Subsystem.
 * Manages active dialog threads, real-time WebSocket event streaming,
 * context snapshots, and local agent presence.
 */

import { create } from 'zustand';
import {
  Dialog,
  DialogDocumentTarget,
  DialogMessage,
  AgentStatus,
  ContextSnapshot,
  DiffProposal,
  AgentAction,
} from '../types/dialog';
import * as dialogApi from '../api/dialogs';
import * as reviewApi from '../api/reviews';
import { fetchDocument } from '../api/documents';
import { createQuoteSelector } from '../review/textAnchoring';
import { useReviewStore } from './reviewStore';
import { TOKEN_STORAGE_KEY } from '../api/client';

export const sortDialogMessages = (messages: DialogMessage[]): DialogMessage[] => {
  return [...messages].sort((a, b) => {
    const timeA = new Date(a.created_at).getTime() || 0;
    const timeB = new Date(b.created_at).getTime() || 0;
    if (timeA !== timeB) return timeA - timeB;
    // When timestamps match (e.g. same second), user messages always precede assistant responses
    if (a.role === 'user' && b.role !== 'user') return -1;
    if (a.role !== 'user' && b.role === 'user') return 1;
    return (a.id || '').localeCompare(b.id || '');
  });
};

export type DialogWsStatus = 'connected' | 'connecting' | 'disconnected';

export interface PendingDialogState {
  startedAt: number;
  lastActivityAt: number;
  streamingContent: string;
  activeToolActivity: { tool: string; status: string } | null;
}

export interface LastSeenDialogInfo {
  messageId?: string;
  timestamp?: number;
  messageCount?: number;
}

const LAST_SEEN_STORAGE_KEY = 'cme_dialog_last_seen_v1';
const MODEL_PREFS_STORAGE_KEY = 'cme_dialog_model_prefs_v1';

interface StoredModelPrefs {
  defaultSelectedModel: string | null;
  selectedModelByDialog: Record<string, string>;
}

const loadModelPrefsStorage = (): StoredModelPrefs => {
  if (typeof localStorage === 'undefined') {
    return { defaultSelectedModel: null, selectedModelByDialog: {} };
  }
  try {
    const raw = localStorage.getItem(MODEL_PREFS_STORAGE_KEY);
    if (!raw) return { defaultSelectedModel: null, selectedModelByDialog: {} };
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        defaultSelectedModel:
          typeof parsed.defaultSelectedModel === 'string' ? parsed.defaultSelectedModel : null,
        selectedModelByDialog:
          parsed.selectedModelByDialog && typeof parsed.selectedModelByDialog === 'object'
            ? (parsed.selectedModelByDialog as Record<string, string>)
            : {},
      };
    }
  } catch {
    // ignore storage errors
  }
  return { defaultSelectedModel: null, selectedModelByDialog: {} };
};

const saveModelPrefsStorage = (prefs: StoredModelPrefs): void => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(MODEL_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
};

export const resolveSelectedModel = (
  agentStatus: AgentStatus,
  selectedModelByDialog: Record<string, string>,
  defaultSelectedModel: string | null,
  dialogId?: string | null
): string | undefined => {
  const models = agentStatus.models || [];
  if (models.length === 0) {
    return (
      (dialogId ? selectedModelByDialog[dialogId] : undefined) ||
      defaultSelectedModel ||
      agentStatus.default_model ||
      undefined
    );
  }
  const validIds = new Set(models.map((m) => m.id));
  if (dialogId && selectedModelByDialog[dialogId] && validIds.has(selectedModelByDialog[dialogId])) {
    return selectedModelByDialog[dialogId];
  }
  if (defaultSelectedModel && validIds.has(defaultSelectedModel)) {
    return defaultSelectedModel;
  }
  if (agentStatus.default_model && validIds.has(agentStatus.default_model)) {
    return agentStatus.default_model;
  }
  return models[0].id;
};

const parseTimestampMs = (iso?: string | null): number | undefined => {
  if (!iso) return undefined;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : undefined;
};

const loadLastSeenStorage = (): Record<string, LastSeenDialogInfo> => {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(LAST_SEEN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, LastSeenDialogInfo>;
    }
  } catch {
    // ignore storage errors
  }
  return {};
};

const saveLastSeenStorage = (map: Record<string, LastSeenDialogInfo>): void => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(LAST_SEEN_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
};

const hasNewerMessageThanSeen = (
  dialog: Dialog,
  seen: LastSeenDialogInfo | undefined
): { isUnread: boolean; delta: number } => {
  if (!seen) return { isUnread: false, delta: 0 };
  const latestId = dialog.last_message_id ?? undefined;
  const latestTs = parseTimestampMs(dialog.last_message_at);
  const latestCount = typeof dialog.message_count === 'number' ? dialog.message_count : undefined;

  if (latestId) {
    if (seen.messageId && latestId === seen.messageId) {
      return { isUnread: false, delta: 0 };
    }
    if (seen.timestamp !== undefined && latestTs !== undefined && latestTs < seen.timestamp) {
      return { isUnread: false, delta: 0 };
    }
    const delta =
      latestCount !== undefined && seen.messageCount !== undefined && latestCount > seen.messageCount
        ? latestCount - seen.messageCount
        : 1;
    return { isUnread: true, delta };
  }

  if (latestCount !== undefined && seen.messageCount !== undefined && latestCount > seen.messageCount) {
    return { isUnread: true, delta: latestCount - seen.messageCount };
  }

  return { isUnread: false, delta: 0 };
};

let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let isExplicitDisconnect = false;
let pollIntervalTimer: ReturnType<typeof setInterval> | null = null;
let suppressedDocSync: { docKey: string; expiresAt: number } | null = null;
const executingBackgroundActionIds = new Set<string>();
const ackedEventIds = new Set<string>();
export const PROMPT_TIMEOUT_MS = 600_000; // 10 minutes (600 seconds)
const POLL_INTERVAL_MS = 3_000;

export const BACKGROUND_REVIEW_ACTIONS = new Set<string>([
  'add_suggestion',
  'add_comment',
  'reply_comment',
  'reject_suggestion',
  'remove_suggestion',
]);

export const resetDialogEventTrackingForTesting = () => {
  executingBackgroundActionIds.clear();
  ackedEventIds.clear();
};

export const isBackgroundActionExecuting = (actionId: string): boolean => {
  return executingBackgroundActionIds.has(actionId);
};

export const executeBackgroundReviewAction = async (action: AgentAction): Promise<void> => {
  if (!BACKGROUND_REVIEW_ACTIONS.has(action.action)) return;
  if (executingBackgroundActionIds.has(action.id) || ackedEventIds.has(action.id)) return;

  const existing = (useDialogStore.getState().agentActionsByDialog[action.dialog_id] || []).find(
    (a) => a.id === action.id
  );
  if (existing && existing.status === 'applied') return;

  executingBackgroundActionIds.add(action.id);
  try {
    const payload = action.payload || {};
    const targetDocId = action.document_id;

    switch (action.action) {
      case 'add_suggestion': {
        if (!targetDocId) {
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'failed', 'No target document ID for suggestion', action.dialog_id);
          return;
        }
        const orig = payload.original_text || '';
        const sugg = payload.suggested_text || '';
        let anchor: any = payload.anchor;
        if (!anchor) {
          let docText = '';
          try {
            const doc = await fetchDocument(targetDocId);
            docText = doc?.content || '';
          } catch {
            docText = '';
          }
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
          if (useReviewStore.getState().documentId === targetDocId) {
            useReviewStore.setState((state) => ({
              suggestions: [created, ...state.suggestions.filter((s) => s.id !== created.id)],
            }));
          }
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'applied', undefined, action.dialog_id);
        } else {
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'failed', 'Failed to create suggestion', action.dialog_id);
        }
        break;
      }

      case 'add_comment': {
        if (!targetDocId) {
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'failed', 'No target document ID for comment', action.dialog_id);
          return;
        }
        const commentContent = payload.content || '';
        const target = payload.target_text || '';
        let anchor: any = payload.anchor;
        if (!anchor) {
          let docText = '';
          try {
            const doc = await fetchDocument(targetDocId);
            docText = doc?.content || '';
          } catch {
            docText = '';
          }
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
          if (useReviewStore.getState().documentId === targetDocId) {
            useReviewStore.setState((state) => ({
              comments: [created, ...state.comments.filter((c) => c.id !== created.id)],
            }));
          }
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'applied', undefined, action.dialog_id);
        } else {
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'failed', 'Failed to create comment', action.dialog_id);
        }
        break;
      }

      case 'reply_comment': {
        const commentId = payload.comment_id;
        const replyText = payload.content || '';
        if (commentId && replyText) {
          const reply = await reviewApi.replyComment(commentId, replyText);
          if (reply && useReviewStore.getState().comments.some((c) => c.id === commentId)) {
            useReviewStore.setState((state) => ({
              comments: state.comments.map((c) =>
                c.id === commentId
                  ? { ...c, replies: [...(c.replies || []).filter((r) => r.id !== reply.id), reply] }
                  : c
              ),
            }));
          }
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'applied', undefined, action.dialog_id);
        } else {
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'failed', 'Missing comment_id or content', action.dialog_id);
        }
        break;
      }

      case 'reject_suggestion':
      case 'remove_suggestion': {
        const suggId = payload.suggestion_id;
        if (suggId) {
          const updated = await reviewApi.rejectSuggestion(suggId);
          if (updated && useReviewStore.getState().suggestions.some((s) => s.id === suggId)) {
            useReviewStore.setState((state) => ({
              suggestions: state.suggestions.map((s) => (s.id === suggId ? updated : s)),
            }));
          }
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'applied', undefined, action.dialog_id);
        } else {
          useDialogStore
            .getState()
            .updateAgentActionStatus(action.id, 'failed', 'No suggestion_id provided', action.dialog_id);
        }
        break;
      }
    }
  } catch (err: any) {
    console.warn('[DialogStore] Error executing background review action:', err);
    useDialogStore
      .getState()
      .updateAgentActionStatus(action.id, 'failed', err?.message || String(err), action.dialog_id);
  } finally {
    executingBackgroundActionIds.delete(action.id);
  }
};

export const extractLastDialogDocument = (
  dialog?: Dialog | null,
  messages?: DialogMessage[]
): DialogDocumentTarget | null => {
  if (dialog) {
    if (dialog.last_document_id) {
      return {
        documentId: dialog.last_document_id,
        documentPath: dialog.last_document_path || undefined,
        documentTitle: dialog.last_document_title || undefined,
      };
    }
    if (dialog.last_document_path) {
      return {
        documentPath: dialog.last_document_path,
        documentTitle: dialog.last_document_title || undefined,
      };
    }
    // If backend explicitly resolved last_document_id to null (no document or deleted),
    // do not fall back to potentially stale deleted IDs in raw snapshots.
    if (dialog.last_document_id === null) {
      return null;
    }
  }

  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const snap = messages[i]?.context_snapshot;
      if (!snap) continue;
      const docId =
        (typeof snap.document_id === 'string' && snap.document_id.trim()) ||
        (typeof snap.active_document?.id === 'string' && snap.active_document.id.trim()) ||
        undefined;
      const docPath =
        (typeof snap.document_path === 'string' && snap.document_path.trim()) || undefined;
      const docTitle =
        (typeof snap.document_title === 'string' && snap.document_title.trim()) ||
        (typeof snap.active_document?.title === 'string' && snap.active_document.title.trim()) ||
        undefined;
      if (docId || docPath) {
        return {
          documentId: docId,
          documentPath: docPath,
          documentTitle: docTitle,
        };
      }
    }
  }

  return null;
};

export const switchDialogWithDocumentContext = async (
  targetDialogId: string,
  options: {
    currentDocumentId?: string;
    currentDocumentPath?: string;
    onNavigateToDocument?: (target: DialogDocumentTarget) => void;
  } = {}
): Promise<DialogDocumentTarget | null> => {
  const { currentDocumentId, currentDocumentPath, onNavigateToDocument } = options;
  const store = useDialogStore.getState();
  const dialogMeta = store.dialogs.find((d) => d.id === targetDialogId);
  let targetDoc = extractLastDialogDocument(dialogMeta);

  await store.selectDialog(targetDialogId);

  if (!targetDoc && dialogMeta?.last_document_id === undefined) {
    targetDoc = extractLastDialogDocument(dialogMeta, useDialogStore.getState().messages);
  }

  const shouldNavigate = Boolean(
    onNavigateToDocument &&
      targetDoc &&
      ((targetDoc.documentId && targetDoc.documentId !== currentDocumentId) ||
        (!targetDoc.documentId && targetDoc.documentPath && targetDoc.documentPath !== currentDocumentPath))
  );

  if (shouldNavigate && targetDoc && onNavigateToDocument) {
    const suppressKey = targetDoc.documentId || targetDoc.documentPath;
    if (suppressKey) {
      useDialogStore.getState().suppressNextDocumentDialogSync(suppressKey);
    }
    if (targetDoc.documentId) {
      void dialogApi.setDocumentDialog(targetDoc.documentId, targetDialogId);
    }
    onNavigateToDocument(targetDoc);
    return targetDoc;
  }

  if (currentDocumentId) {
    void dialogApi.setDocumentDialog(currentDocumentId, targetDialogId);
  }
  return null;
};

export const stopPendingPromptPolling = () => {
  if (pollIntervalTimer) {
    clearInterval(pollIntervalTimer);
    pollIntervalTimer = null;
  }
};

export const startPendingPromptPolling = (dialogId: string) => {
  stopPendingPromptPolling();

  pollIntervalTimer = setInterval(async () => {
    const state = useDialogStore.getState();
    if (!state.isGenerating || state.activeDialogId !== dialogId) {
      stopPendingPromptPolling();
      return;
    }

    const now = Date.now();
    const lastActive = state.lastActivityTime || state.generatingStartTime || now;

    // Timeout check: visible error in conversation if completely inactive for PROMPT_TIMEOUT_MS
    if (now - lastActive > PROMPT_TIMEOUT_MS) {
      stopPendingPromptPolling();
      const minutes = Math.round(PROMPT_TIMEOUT_MS / 60_000);
      const timeoutMsg: DialogMessage = {
        id: `timeout-error-${Date.now()}`,
        dialog_id: dialogId,
        user_id: '',
        role: 'assistant',
        content:
          `⚠️ **Request Timed Out:** The AI agent did not respond within ${minutes} minutes. Please check that your local agent companion is running and connected, then try again.`,
        created_at: new Date().toISOString(),
      };
      useDialogStore.setState((s) => {
        const nextPending = { ...s.pendingDialogs };
        delete nextPending[dialogId];
        return {
          messages: sortDialogMessages([...s.messages, timeoutMsg]),
          isGenerating: false,
          generatingStartTime: null,
          lastActivityTime: null,
          activeToolActivity: null,
          streamingContent: '',
          pendingDialogs: nextPending,
          dialogs: s.dialogs.map((d) =>
            d.id === dialogId ? { ...d, is_generating: false, generating_started_at: null } : d
          ),
        };
      });
      return;
    }

    // Fallback polling tick: fetch and reconcile
    await useDialogStore.getState().reconcileMessages(dialogId);
  }, POLL_INTERVAL_MS);
};

export const scheduleReconnect = (dialogId: string) => {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  useDialogStore.setState({ wsStatus: 'connecting' });
  const baseDelay = Math.min(1000 * Math.pow(1.5, reconnectAttempts), 15000);
  const jitter = Math.random() * 300;
  const delay = baseDelay + jitter;
  reconnectAttempts++;

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!isExplicitDisconnect && useDialogStore.getState().activeDialogId === dialogId) {
      useDialogStore.getState().connectDialogWs(dialogId);
    }
  }, delay);
};

interface DialogState {
  dialogs: Dialog[];
  activeDialogId: string | null;
  messages: DialogMessage[];
  isLoading: boolean;
  isSending: boolean;
  isGenerating: boolean;
  generatingStartTime: number | null;
  lastActivityTime: number | null;
  pendingDialogs: Record<string, PendingDialogState>;
  unreadCounts: Record<string, number>;
  lastSeenByDialog: Record<string, LastSeenDialogInfo>;
  selectedModelByDialog: Record<string, string>;
  defaultSelectedModel: string | null;
  agentStatus: AgentStatus;
  streamingContent: string;
  activeToolActivity: { tool: string; status: string } | null;
  diffProposals: DiffProposal[];
  agentActions: AgentAction[];
  diffProposalsByDialog: Record<string, DiffProposal[]>;
  agentActionsByDialog: Record<string, AgentAction[]>;
  contextSnapshot: ContextSnapshot | null;
  pairingModalOpen: boolean;
  ws: WebSocket | null;
  wsStatus: DialogWsStatus;
  hasMoreEarlierMessages: boolean;
  isLoadingEarlier: boolean;

  // Actions
  loadDialogs: () => Promise<void>;
  selectDialog: (dialogId: string, docIdToPersist?: string) => Promise<void>;
  createAndSelectDialog: (title?: string, docIdToPersist?: string) => Promise<Dialog>;
  renameDialog: (dialogId: string, newTitle: string) => Promise<void>;
  deleteDialog: (dialogId: string) => Promise<void>;
  sendMessage: (content: string, overrideSnapshot?: ContextSnapshot, overrideModel?: string) => Promise<void>;
  setSelectedModel: (modelId: string, dialogId?: string) => void;
  reconcileMessages: (dialogId: string) => Promise<void>;
  loadEarlierMessages: () => Promise<void>;
  loadAllEarlierMessages: () => Promise<void>;
  resetDialogToMessage: (messageId: string, inclusive?: boolean) => Promise<void>;
  forkDialog: (upToMessageId?: string, customTitle?: string) => Promise<Dialog | null>;
  setContextSnapshot: (snapshot: ContextSnapshot | null) => void;
  clearContextSnapshot: () => void;
  updateAgentActionStatus: (
    actionId: string,
    status: 'applied' | 'failed',
    error?: string,
    dialogId?: string
  ) => void;
  markDiffProposalApplied: (proposalId: string, dialogId?: string) => void;
  ackDialogEvent: (dialogId: string, eventId: string) => void;
  refreshAgentStatus: () => Promise<void>;
  setPairingModalOpen: (open: boolean) => void;
  connectDialogWs: (dialogId: string) => void;
  disconnectDialogWs: () => void;
  stopGeneration: (targetDialogId?: string) => Promise<void>;
  markDialogSeen: (dialogId: string, info?: LastSeenDialogInfo) => void;
  suppressNextDocumentDialogSync: (docKey: string) => void;
  syncDocumentDialogPreference: (documentId: string) => Promise<void>;
}

export const useDialogStore = create<DialogState>((set, get) => ({
  dialogs: [],
  activeDialogId: null,
  messages: [],
  isLoading: false,
  isSending: false,
  isGenerating: false,
  generatingStartTime: null,
  lastActivityTime: null,
  pendingDialogs: {},
  unreadCounts: {},
  lastSeenByDialog: loadLastSeenStorage(),
  selectedModelByDialog: loadModelPrefsStorage().selectedModelByDialog,
  defaultSelectedModel: loadModelPrefsStorage().defaultSelectedModel,
  agentStatus: {
    online: false,
    agent_name: '',
    connected_at: null,
    capabilities: [],
    default_model: null,
    models: [],
  },
  streamingContent: '',
  activeToolActivity: null,
  diffProposals: [],
  agentActions: [],
  diffProposalsByDialog: {},
  agentActionsByDialog: {},
  contextSnapshot: null,
  pairingModalOpen: false,
  ws: null,
  wsStatus: 'disconnected',
  hasMoreEarlierMessages: false,
  isLoadingEarlier: false,

  markDialogSeen: (dialogId: string, info?: LastSeenDialogInfo) => {
    if (!dialogId) return;
    set((state) => {
      const dialogMeta = state.dialogs.find((d) => d.id === dialogId);
      const prevSeen = state.lastSeenByDialog[dialogId] || {};
      const nextInfo: LastSeenDialogInfo = {
        messageId: info?.messageId ?? dialogMeta?.last_message_id ?? prevSeen.messageId,
        timestamp:
          info?.timestamp ??
          parseTimestampMs(dialogMeta?.last_message_at) ??
          prevSeen.timestamp ??
          Date.now(),
        messageCount:
          info?.messageCount ??
          (typeof dialogMeta?.message_count === 'number' ? dialogMeta.message_count : prevSeen.messageCount),
      };
      const nextLastSeen = {
        ...state.lastSeenByDialog,
        [dialogId]: nextInfo,
      };
      saveLastSeenStorage(nextLastSeen);
      const nextUnread = { ...state.unreadCounts };
      delete nextUnread[dialogId];
      return {
        lastSeenByDialog: nextLastSeen,
        unreadCounts: nextUnread,
      };
    });
  },

  loadDialogs: async () => {
    try {
      const dialogs = await dialogApi.fetchDialogs();
      const state = get();
      const activeId = state.activeDialogId;

      const nextPending: Record<string, PendingDialogState> = { ...state.pendingDialogs };
      const nextLastSeen: Record<string, LastSeenDialogInfo> = { ...state.lastSeenByDialog };
      const nextUnread: Record<string, number> = { ...state.unreadCounts };
      let lastSeenDirty = false;

      const validIds = new Set(dialogs.map((d) => d.id));
      for (const id of Object.keys(nextPending)) {
        if (!validIds.has(id)) {
          delete nextPending[id];
        }
      }
      for (const id of Object.keys(nextUnread)) {
        if (!validIds.has(id)) {
          delete nextUnread[id];
        }
      }

      for (const d of dialogs) {
        // Reconcile server-reported generating state if provided
        if (typeof d.is_generating === 'boolean') {
          if (d.is_generating) {
            const existing = nextPending[d.id];
            const startedAt = d.generating_started_at ?? existing?.startedAt ?? Date.now();
            nextPending[d.id] = {
              startedAt,
              lastActivityAt: existing?.lastActivityAt ?? startedAt,
              streamingContent: existing?.streamingContent ?? '',
              activeToolActivity: existing?.activeToolActivity ?? null,
            };
          } else {
            delete nextPending[d.id];
          }
        }

        // Reconcile seen / unread state
        const latestTs = parseTimestampMs(d.last_message_at);
        if (d.id === activeId) {
          nextLastSeen[d.id] = {
            messageId: d.last_message_id ?? nextLastSeen[d.id]?.messageId,
            timestamp: latestTs ?? nextLastSeen[d.id]?.timestamp ?? Date.now(),
            messageCount: typeof d.message_count === 'number' ? d.message_count : nextLastSeen[d.id]?.messageCount,
          };
          delete nextUnread[d.id];
          lastSeenDirty = true;
        } else if (!nextLastSeen[d.id]) {
          // Baseline unseen historical dialogs on first load without falsely marking them unread
          nextLastSeen[d.id] = {
            messageId: d.last_message_id ?? undefined,
            timestamp: latestTs ?? parseTimestampMs(d.updated_at) ?? Date.now(),
            messageCount: typeof d.message_count === 'number' ? d.message_count : 0,
          };
          lastSeenDirty = true;
        } else {
          const check = hasNewerMessageThanSeen(d, nextLastSeen[d.id]);
          if (check.isUnread) {
            nextUnread[d.id] = Math.max(nextUnread[d.id] || 0, check.delta);
          }
        }
      }

      if (lastSeenDirty) {
        saveLastSeenStorage(nextLastSeen);
      }

      const activePending = activeId ? nextPending[activeId] : undefined;
      const updates: Partial<DialogState> = {
        dialogs,
        pendingDialogs: nextPending,
        lastSeenByDialog: nextLastSeen,
        unreadCounts: nextUnread,
      };
      if (activeId && activePending && !state.isGenerating) {
        updates.isGenerating = true;
        updates.generatingStartTime = activePending.startedAt;
        updates.lastActivityTime = activePending.lastActivityAt;
        updates.streamingContent = activePending.streamingContent;
        updates.activeToolActivity = activePending.activeToolActivity;
      }

      set(updates);

      if (activeId && activePending) {
        startPendingPromptPolling(activeId);
      }

      // If no active dialog and we have dialogs, select the first one
      if (!get().activeDialogId && dialogs.length > 0) {
        await get().selectDialog(dialogs[0].id);
      }
    } catch (err) {
      console.warn('[DialogStore] Failed to load dialogs:', err);
    }
  },

  selectDialog: async (dialogId: string, docIdToPersist?: string) => {
    const prevState = get();
    if (prevState.activeDialogId === dialogId) {
      return;
    }

    // Preserve outgoing dialog's active generating state before switching away
    const nextPending: Record<string, PendingDialogState> = { ...prevState.pendingDialogs };
    if (prevState.activeDialogId && prevState.isGenerating) {
      const startedAt = prevState.generatingStartTime || Date.now();
      nextPending[prevState.activeDialogId] = {
        startedAt,
        lastActivityAt: prevState.lastActivityTime || startedAt,
        streamingContent: prevState.streamingContent,
        activeToolActivity: prevState.activeToolActivity,
      };
    }

    // Disconnect any existing WS (does NOT cancel background agent execution)
    get().disconnectDialogWs();

    const dialogMeta = prevState.dialogs.find((d) => d.id === dialogId);
    let targetPending = nextPending[dialogId];
    if (!targetPending && dialogMeta?.is_generating) {
      const startedAt = dialogMeta.generating_started_at || Date.now();
      targetPending = {
        startedAt,
        lastActivityAt: startedAt,
        streamingContent: '',
        activeToolActivity: null,
      };
      nextPending[dialogId] = targetPending;
    }

    const isTargetGenerating = Boolean(targetPending);
    const nextUnread = { ...prevState.unreadCounts };
    delete nextUnread[dialogId];

    const nextActionsByDialog: Record<string, AgentAction[]> = { ...prevState.agentActionsByDialog };
    const nextProposalsByDialog: Record<string, DiffProposal[]> = { ...prevState.diffProposalsByDialog };
    if (prevState.activeDialogId) {
      if (prevState.agentActions.length > 0) {
        nextActionsByDialog[prevState.activeDialogId] = prevState.agentActions;
      }
      if (prevState.diffProposals.length > 0) {
        nextProposalsByDialog[prevState.activeDialogId] = prevState.diffProposals;
      }
    }

    const restoredActions = nextActionsByDialog[dialogId] || [];
    const restoredProposals = nextProposalsByDialog[dialogId] || [];

    set({
      activeDialogId: dialogId,
      messages: [],
      streamingContent: targetPending?.streamingContent || '',
      activeToolActivity: targetPending?.activeToolActivity || null,
      diffProposals: restoredProposals,
      agentActions: restoredActions,
      diffProposalsByDialog: nextProposalsByDialog,
      agentActionsByDialog: nextActionsByDialog,
      isLoading: true,
      isGenerating: isTargetGenerating,
      generatingStartTime: targetPending ? targetPending.startedAt : null,
      lastActivityTime: targetPending ? targetPending.lastActivityAt : null,
      pendingDialogs: nextPending,
      unreadCounts: nextUnread,
      hasMoreEarlierMessages: false,
      isLoadingEarlier: false,
    });

    if (isTargetGenerating) {
      startPendingPromptPolling(dialogId);
    }

    try {
      const messages = await dialogApi.fetchMessages(dialogId, 50);
      if (get().activeDialogId !== dialogId) {
        return;
      }

      const sorted = sortDialogMessages(messages);
      const lastMsg = sorted.length > 0 ? sorted[sorted.length - 1] : undefined;

      // If we thought it was pending locally, but an assistant/system reply is already persisted
      // as the latest message (and no newer user message follows), clear generating state.
      let stillGenerating = get().isGenerating;
      if (stillGenerating && lastMsg && (lastMsg.role === 'assistant' || lastMsg.role === 'system')) {
        stillGenerating = false;
      }

      set((s) => {
        const updatedPending = { ...s.pendingDialogs };
        if (!stillGenerating) {
          delete updatedPending[dialogId];
        }
        return {
          messages: sorted,
          isLoading: false,
          hasMoreEarlierMessages: messages.length >= 50,
          isGenerating: stillGenerating,
          generatingStartTime: stillGenerating ? s.generatingStartTime : null,
          lastActivityTime: stillGenerating ? s.lastActivityTime : null,
          streamingContent: stillGenerating ? s.streamingContent : '',
          activeToolActivity: stillGenerating ? s.activeToolActivity : null,
          pendingDialogs: updatedPending,
          dialogs: s.dialogs.map((d) =>
            d.id === dialogId
              ? {
                  ...d,
                  is_generating: stillGenerating,
                  generating_started_at: stillGenerating ? s.generatingStartTime : null,
                  ...(lastMsg
                    ? {
                        last_message_id: lastMsg.id,
                        last_message_role: lastMsg.role,
                        last_message_at: lastMsg.created_at,
                      }
                    : {}),
                }
              : d
          ),
        };
      });

      if (stillGenerating) {
        startPendingPromptPolling(dialogId);
      } else {
        stopPendingPromptPolling();
      }

      // Mark this dialog as seen at its latest message
      get().markDialogSeen(dialogId, {
        messageId: lastMsg?.id,
        timestamp: parseTimestampMs(lastMsg?.created_at) ?? Date.now(),
        messageCount: Math.max(sorted.length, dialogMeta?.message_count ?? 0),
      });

      // Connect real-time WebSocket stream for this dialog
      get().connectDialogWs(dialogId);

      // Persist document association if provided
      if (docIdToPersist) {
        void dialogApi.setDocumentDialog(docIdToPersist, dialogId);
      }
    } catch (err) {
      console.warn(`[DialogStore] Failed to select dialog ${dialogId}:`, err);
      if (get().activeDialogId === dialogId) {
        set({ isLoading: false });
      }
    }
  },

  createAndSelectDialog: async (title?: string, docIdToPersist?: string) => {
    const newDialog = await dialogApi.createDialog(title);
    set((state) => ({
      dialogs: [newDialog, ...state.dialogs],
    }));
    await get().selectDialog(newDialog.id, docIdToPersist);
    return newDialog;
  },

  renameDialog: async (dialogId: string, newTitle: string) => {
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    try {
      const updated = await dialogApi.updateDialog(dialogId, trimmed);
      set((state) => ({
        dialogs: state.dialogs.map((d) => (d.id === dialogId ? { ...d, title: updated.title } : d)),
      }));
    } catch (err) {
      console.warn(`[DialogStore] Failed to rename dialog ${dialogId}:`, err);
    }
  },

  deleteDialog: async (dialogId: string) => {
    try {
      await dialogApi.deleteDialog(dialogId);
      const stateBefore = get();
      const remaining = stateBefore.dialogs.filter((d) => d.id !== dialogId);
      const nextPending = { ...stateBefore.pendingDialogs };
      delete nextPending[dialogId];
      const nextUnread = { ...stateBefore.unreadCounts };
      delete nextUnread[dialogId];
      const nextLastSeen = { ...stateBefore.lastSeenByDialog };
      delete nextLastSeen[dialogId];
      const nextActionsByDialog = { ...stateBefore.agentActionsByDialog };
      delete nextActionsByDialog[dialogId];
      const nextProposalsByDialog = { ...stateBefore.diffProposalsByDialog };
      delete nextProposalsByDialog[dialogId];
      saveLastSeenStorage(nextLastSeen);
      set({
        dialogs: remaining,
        pendingDialogs: nextPending,
        unreadCounts: nextUnread,
        lastSeenByDialog: nextLastSeen,
        agentActionsByDialog: nextActionsByDialog,
        diffProposalsByDialog: nextProposalsByDialog,
      });

      if (get().activeDialogId === dialogId) {
        if (remaining.length > 0) {
          await get().selectDialog(remaining[0].id);
        } else {
          get().disconnectDialogWs();
          set({
            activeDialogId: null,
            messages: [],
            streamingContent: '',
            activeToolActivity: null,
            diffProposals: [],
            agentActions: [],
            isGenerating: false,
            generatingStartTime: null,
            lastActivityTime: null,
          });
        }
      }
    } catch (err) {
      console.warn(`[DialogStore] Failed to delete dialog ${dialogId}:`, err);
    }
  },

  setSelectedModel: (modelId: string, dialogId?: string) => {
    const trimmed = (modelId || '').trim();
    if (!trimmed) return;
    set((state) => {
      const targetId = dialogId ?? state.activeDialogId;
      const nextByDialog = targetId
        ? { ...state.selectedModelByDialog, [targetId]: trimmed }
        : state.selectedModelByDialog;
      saveModelPrefsStorage({
        defaultSelectedModel: trimmed,
        selectedModelByDialog: nextByDialog,
      });
      return {
        defaultSelectedModel: trimmed,
        selectedModelByDialog: nextByDialog,
      };
    });
  },

  sendMessage: async (content: string, overrideSnapshot?: ContextSnapshot, overrideModel?: string) => {
    const activeId = get().activeDialogId;
    if (!activeId || !content.trim()) return;

    const currentState = get();
    const effectiveModel =
      overrideModel ??
      resolveSelectedModel(
        currentState.agentStatus,
        currentState.selectedModelByDialog,
        currentState.defaultSelectedModel,
        activeId
      );
    const baseSnapshot = overrideSnapshot || currentState.contextSnapshot || undefined;
    const snapshot =
      effectiveModel && baseSnapshot
        ? { ...baseSnapshot, model: effectiveModel }
        : baseSnapshot;
    const isOnline = currentState.agentStatus.online;
    const tempId = `temp-user-${Date.now()}`;
    const optimisticMsg: DialogMessage = {
      id: tempId,
      dialog_id: activeId,
      user_id: '',
      role: 'user',
      content,
      context_snapshot: snapshot,
      created_at: new Date().toISOString(),
      agent_dispatched: isOnline,
    };

    const startedAt = isOnline ? Date.now() : null;

    set((state) => {
      const nextPending = { ...state.pendingDialogs };
      if (isOnline && startedAt !== null) {
        nextPending[activeId] = {
          startedAt,
          lastActivityAt: startedAt,
          streamingContent: '',
          activeToolActivity: null,
        };
      }
      return {
        messages: sortDialogMessages([...state.messages, optimisticMsg]),
        isSending: true,
        isGenerating: isOnline,
        generatingStartTime: startedAt,
        lastActivityTime: startedAt,
        streamingContent: '',
        activeToolActivity: null,
        pendingDialogs: nextPending,
        dialogs: state.dialogs.map((d) =>
          d.id === activeId
            ? { ...d, is_generating: isOnline, generating_started_at: startedAt }
            : d
        ),
      };
    });

    if (isOnline) {
      startPendingPromptPolling(activeId);
    }

    try {
      const msg = effectiveModel
        ? await dialogApi.postMessage(activeId, content, snapshot, 'user', effectiveModel)
        : await dialogApi.postMessage(activeId, content, snapshot, 'user');
      set((state) => {
        const filtered = state.messages.filter(
          (m) => m.id !== tempId && m.id !== msg.id
        );
        const shouldGenerate = msg.agent_dispatched ?? state.agentStatus.online;
        const effectiveStart = shouldGenerate
          ? (msg.generating_started_at || state.generatingStartTime || Date.now())
          : null;
        const nextPending = { ...state.pendingDialogs };
        if (shouldGenerate && effectiveStart !== null) {
          nextPending[activeId] = {
            startedAt: effectiveStart,
            lastActivityAt: state.lastActivityTime || effectiveStart,
            streamingContent: state.activeDialogId === activeId ? state.streamingContent : (nextPending[activeId]?.streamingContent || ''),
            activeToolActivity: state.activeDialogId === activeId ? state.activeToolActivity : (nextPending[activeId]?.activeToolActivity || null),
          };
        } else {
          delete nextPending[activeId];
        }

        const isStillActive = state.activeDialogId === activeId;
        if (isStillActive) {
          if (shouldGenerate) {
            startPendingPromptPolling(activeId);
          } else {
            stopPendingPromptPolling();
          }
        }

        const merged = isStillActive ? sortDialogMessages([...filtered, msg]) : state.messages;

        return {
          messages: merged,
          isSending: false,
          ...(isStillActive
            ? {
                isGenerating: shouldGenerate,
                generatingStartTime: effectiveStart,
                lastActivityTime: shouldGenerate ? (state.lastActivityTime || effectiveStart) : null,
              }
            : {}),
          pendingDialogs: nextPending,
          dialogs: state.dialogs.map((d) =>
            d.id === activeId
              ? {
                  ...d,
                  is_generating: shouldGenerate,
                  generating_started_at: effectiveStart,
                  last_message_id: msg.id,
                  last_message_role: msg.role,
                  last_message_at: msg.created_at,
                  ...(snapshot?.document_id
                    ? {
                        last_document_id: snapshot.document_id,
                        last_document_path: snapshot.document_path ?? d.last_document_path,
                        last_document_title: snapshot.document_title ?? d.last_document_title,
                      }
                    : snapshot?.document_path
                    ? {
                        last_document_path: snapshot.document_path,
                        last_document_title: snapshot.document_title ?? d.last_document_title,
                      }
                    : {}),
                  updated_at: msg.created_at,
                  message_count: (d.message_count ?? 0) + 1,
                }
              : d
          ),
        };
      });

      // Record user's own message as seen so if user switches away before reply arrives,
      // the incoming assistant reply will reliably show as unread.
      get().markDialogSeen(activeId, {
        messageId: msg.id,
        timestamp: parseTimestampMs(msg.created_at) ?? Date.now(),
      });
    } catch (err) {
      console.warn('[DialogStore] Failed to send message:', err);
      stopPendingPromptPolling();
      set((state) => {
        const nextPending = { ...state.pendingDialogs };
        delete nextPending[activeId];
        const isStillActive = state.activeDialogId === activeId;
        return {
          messages: isStillActive ? state.messages.filter((m) => m.id !== tempId) : state.messages,
          isSending: false,
          ...(isStillActive
            ? {
                isGenerating: false,
                generatingStartTime: null,
                lastActivityTime: null,
              }
            : {}),
          pendingDialogs: nextPending,
          dialogs: state.dialogs.map((d) =>
            d.id === activeId ? { ...d, is_generating: false, generating_started_at: null } : d
          ),
        };
      });
    }
  },

  reconcileMessages: async (dialogId: string) => {
    try {
      const messages = await dialogApi.fetchMessages(dialogId, 50);
      if (get().activeDialogId !== dialogId) return;

      const sorted = sortDialogMessages(messages);

      let shouldClearGenerating = false;
      const currentState = get();

      if (currentState.isGenerating && sorted.length > 0) {
        const lastMsg = sorted[sorted.length - 1];
        if (lastMsg.role === 'assistant' || lastMsg.role === 'system') {
          shouldClearGenerating = true;
        } else {
          const userMsgs = sorted.filter((m) => m.role === 'user');
          const lastUser = userMsgs[userMsgs.length - 1];
          if (lastUser) {
            const userTime = new Date(lastUser.created_at).getTime() || 0;
            const hasReply = sorted.some(
              (m) =>
                (m.role === 'assistant' || m.role === 'system') &&
                new Date(m.created_at).getTime() >= userTime
            );
            if (hasReply) {
              shouldClearGenerating = true;
            }
          }
        }
      }

      // Preserve any older messages already loaded into state via pagination
      const messageMap = new Map<string, DialogMessage>();
      for (const m of currentState.messages) {
        if (!m.id.startsWith('temp-user-')) {
          messageMap.set(m.id, m);
        }
      }
      for (const m of sorted) {
        messageMap.set(m.id, m);
      }

      // Preserve any pending optimistic user message that has not arrived from backend yet
      const optimistic = currentState.messages.filter(
        (m) => m.id.startsWith('temp-user-') && !sorted.some((s) => s.content === m.content)
      );

      const mergedMessages = sortDialogMessages([...Array.from(messageMap.values()), ...optimistic]);
      const latestMerged = mergedMessages.length > 0 ? mergedMessages[mergedMessages.length - 1] : undefined;

      set((state) => {
        const nextPending = { ...state.pendingDialogs };
        if (shouldClearGenerating) {
          delete nextPending[dialogId];
        }
        return {
          messages: mergedMessages,
          pendingDialogs: nextPending,
          dialogs: state.dialogs.map((d) =>
            d.id === dialogId
              ? {
                  ...d,
                  ...(shouldClearGenerating ? { is_generating: false, generating_started_at: null } : {}),
                  ...(latestMerged && !latestMerged.id.startsWith('temp-user-')
                    ? {
                        last_message_id: latestMerged.id,
                        last_message_role: latestMerged.role,
                        last_message_at: latestMerged.created_at,
                      }
                    : {}),
                }
              : d
          ),
          ...(shouldClearGenerating
            ? {
                isGenerating: false,
                generatingStartTime: null,
                lastActivityTime: null,
                activeToolActivity: null,
                streamingContent: '',
              }
            : {}),
        };
      });

      if (latestMerged && !latestMerged.id.startsWith('temp-user-')) {
        get().markDialogSeen(dialogId, {
          messageId: latestMerged.id,
          timestamp: parseTimestampMs(latestMerged.created_at) ?? Date.now(),
        });
      }

      if (shouldClearGenerating) {
        stopPendingPromptPolling();
      }
    } catch (err) {
      console.warn(`[DialogStore] Failed to reconcile messages for ${dialogId}:`, err);
    }
  },

  loadEarlierMessages: async () => {
    const state = get();
    const dialogId = state.activeDialogId;
    if (!dialogId || state.isLoadingEarlier || !state.hasMoreEarlierMessages) return;

    const oldest = state.messages[0];
    if (!oldest) return;

    set({ isLoadingEarlier: true });
    try {
      const older = await dialogApi.fetchMessages(dialogId, 50, oldest.id);
      const stateNow = get();
      if (stateNow.activeDialogId !== dialogId) return;

      if (older.length === 0) {
        set({ hasMoreEarlierMessages: false, isLoadingEarlier: false });
        return;
      }

      const existingIds = new Set(stateNow.messages.map((m) => m.id));
      const newUniqueOlder = older.filter((m) => !existingIds.has(m.id));

      set({
        messages: sortDialogMessages([...newUniqueOlder, ...stateNow.messages]),
        hasMoreEarlierMessages: older.length >= 50,
        isLoadingEarlier: false,
      });
    } catch (err) {
      console.warn(`[DialogStore] Failed to load earlier messages:`, err);
      set({ isLoadingEarlier: false });
    }
  },

  loadAllEarlierMessages: async () => {
    const state = get();
    const dialogId = state.activeDialogId;
    if (!dialogId || state.isLoadingEarlier) return;

    set({ isLoadingEarlier: true });
    try {
      let hasMore = true;
      while (hasMore) {
        const stateNow = get();
        if (stateNow.activeDialogId !== dialogId) break;
        const oldest = stateNow.messages[0];
        if (!oldest) break;

        const older = await dialogApi.fetchMessages(dialogId, 100, oldest.id);
        if (older.length === 0) {
          hasMore = false;
          break;
        }

        const existingIds = new Set(stateNow.messages.map((m) => m.id));
        const newUniqueOlder = older.filter((m) => !existingIds.has(m.id));
        if (newUniqueOlder.length === 0) {
          hasMore = false;
          break;
        }

        set({
          messages: sortDialogMessages([...newUniqueOlder, ...stateNow.messages]),
          hasMoreEarlierMessages: older.length >= 100,
        });

        if (older.length < 100) {
          hasMore = false;
        }
      }
      set({ hasMoreEarlierMessages: false, isLoadingEarlier: false });
    } catch (err) {
      console.warn(`[DialogStore] Failed to load all earlier messages:`, err);
      set({ isLoadingEarlier: false });
    }
  },

  resetDialogToMessage: async (messageId: string, inclusive: boolean = false) => {
    const activeId = get().activeDialogId;
    if (!activeId) return;
    try {
      const remaining = await dialogApi.truncateDialog(activeId, messageId, inclusive);
      set((state) => {
        const nextActions = { ...state.agentActionsByDialog };
        delete nextActions[activeId];
        const nextProposals = { ...state.diffProposalsByDialog };
        delete nextProposals[activeId];
        return {
          messages: sortDialogMessages(remaining),
          streamingContent: '',
          activeToolActivity: null,
          agentActions: [],
          diffProposals: [],
          agentActionsByDialog: nextActions,
          diffProposalsByDialog: nextProposals,
        };
      });
    } catch (err) {
      console.warn(`[DialogStore] Failed to reset dialog ${activeId} to message ${messageId}:`, err);
    }
  },

  forkDialog: async (upToMessageId?: string, customTitle?: string) => {
    const activeId = get().activeDialogId;
    if (!activeId) return null;
    try {
      const newDialog = await dialogApi.forkDialog(activeId, upToMessageId, customTitle);
      set((state) => ({
        dialogs: [newDialog, ...state.dialogs],
      }));
      await get().selectDialog(newDialog.id);
      return newDialog;
    } catch (err) {
      console.warn(`[DialogStore] Failed to fork dialog ${activeId}:`, err);
      return null;
    }
  },

  setContextSnapshot: (snapshot: ContextSnapshot | null) => {
    set({ contextSnapshot: snapshot });
  },

  clearContextSnapshot: () => {
    set({ contextSnapshot: null });
  },

  ackDialogEvent: (dialogId: string, eventId: string) => {
    if (!dialogId || !eventId) return;
    ackedEventIds.add(eventId);
    const ws = get().ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'ack_dialog_event', dialog_id: dialogId, event_id: eventId }));
      } catch (err) {
        console.warn('[DialogStore] Failed to send ack_dialog_event:', err);
      }
    }
  },

  markDiffProposalApplied: (proposalId: string, dialogId?: string) => {
    const state = get();
    const targetDialogId =
      dialogId ||
      state.diffProposals.find((p) => p.id === proposalId)?.dialog_id ||
      Object.keys(state.diffProposalsByDialog).find((did) =>
        (state.diffProposalsByDialog[did] || []).some((p) => p.id === proposalId)
      ) ||
      state.activeDialogId ||
      '';

    set((s) => {
      const patchList = (list: DiffProposal[]) =>
        list.map((p) => (p.id === proposalId ? { ...p, applied: true } : p));
      const nextByDialog = { ...s.diffProposalsByDialog };
      if (targetDialogId && nextByDialog[targetDialogId]) {
        nextByDialog[targetDialogId] = patchList(nextByDialog[targetDialogId]);
      }
      return {
        diffProposals: patchList(s.diffProposals),
        diffProposalsByDialog: nextByDialog,
      };
    });

    if (targetDialogId) {
      get().ackDialogEvent(targetDialogId, proposalId);
    }
  },

  updateAgentActionStatus: (
    actionId: string,
    status: 'applied' | 'failed',
    error?: string,
    dialogId?: string
  ) => {
    const stateBefore = get();
    const resolvedDialogId =
      dialogId ||
      stateBefore.agentActions.find((a) => a.id === actionId)?.dialog_id ||
      Object.keys(stateBefore.agentActionsByDialog).find((did) =>
        (stateBefore.agentActionsByDialog[did] || []).some((a) => a.id === actionId)
      ) ||
      stateBefore.activeDialogId ||
      '';

    set((state) => {
      const updateList = (list: AgentAction[]) =>
        list.map((a) => {
          if (a.id !== actionId) return a;
          // Never downgrade an already 'applied' action to 'failed'
          if (a.status === 'applied' && status === 'failed') {
            return a;
          }
          return { ...a, status, error };
        });

      const nextByDialog = { ...state.agentActionsByDialog };
      if (resolvedDialogId && nextByDialog[resolvedDialogId]) {
        nextByDialog[resolvedDialogId] = updateList(nextByDialog[resolvedDialogId]);
      }

      return {
        agentActions: updateList(state.agentActions),
        agentActionsByDialog: nextByDialog,
      };
    });

    if (resolvedDialogId) {
      get().ackDialogEvent(resolvedDialogId, actionId);
    }
  },

  refreshAgentStatus: async () => {
    try {
      const status = await dialogApi.fetchAgentStatus();
      set({ agentStatus: status });
    } catch (err) {
      console.warn('[DialogStore] Failed to refresh agent status:', err);
    }
  },

  setPairingModalOpen: (open: boolean) => {
    set({ pairingModalOpen: open });
    if (open) {
      void get().refreshAgentStatus();
    }
  },

  connectDialogWs: (dialogId: string) => {
    if (typeof window === 'undefined') return;

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    isExplicitDisconnect = false;

    // Disconnect any existing WS cleanly without triggering onclose reconnect
    const prevWs = get().ws;
    if (prevWs) {
      try {
        prevWs.onclose = null;
        prevWs.onerror = null;
        prevWs.close();
      } catch {}
      set({ ws: null });
    }

    set({ wsStatus: 'connecting' });

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem(TOKEN_STORAGE_KEY) || '' : '';
    const wsUrl = `${protocol}//${host}/ws/dialog/${dialogId}?token=${encodeURIComponent(token)}`;

    try {
      const ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        set({ wsStatus: 'connected' });
        reconnectAttempts = 0;
        // Reconcile messages after (re)connect
        void get().reconcileMessages(dialogId);
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          const type = data.type;

          if (type === 'connected') {
            set((state) => {
              const nextPending: Record<string, PendingDialogState> = {};
              const serverPending = data.pending_dialogs;
              if (serverPending && typeof serverPending === 'object') {
                for (const [dlgId, info] of Object.entries<any>(serverPending)) {
                  const prev = state.pendingDialogs[dlgId];
                  const startedAt = Number(info?.started_at) || prev?.startedAt || Date.now();
                  const lastActivityAt = Number(info?.last_activity_at) || prev?.lastActivityAt || startedAt;
                  nextPending[dlgId] = {
                    startedAt,
                    lastActivityAt,
                    streamingContent: prev?.streamingContent || '',
                    activeToolActivity: prev?.activeToolActivity || null,
                  };
                }
              } else {
                Object.assign(nextPending, state.pendingDialogs);
              }

              const updates: Partial<DialogState> = {
                pendingDialogs: nextPending,
                dialogs: state.dialogs.map((d) => {
                  const p = nextPending[d.id];
                  return {
                    ...d,
                    is_generating: Boolean(p),
                    generating_started_at: p ? p.startedAt : null,
                  };
                }),
              };

              if (data.dialog_id === state.activeDialogId && typeof data.is_generating === 'boolean') {
                if (data.is_generating) {
                  const startedAt =
                    Number(data.generating_started_at) ||
                    nextPending[data.dialog_id]?.startedAt ||
                    state.generatingStartTime ||
                    Date.now();
                  const lastActivityAt =
                    Number(data.last_activity_at) ||
                    nextPending[data.dialog_id]?.lastActivityAt ||
                    Date.now();
                  const streamText =
                    typeof data.streaming_content === 'string' && data.streaming_content.length > 0
                      ? data.streaming_content
                      : state.streamingContent;
                  const toolAct =
                    data.active_tool_activity && typeof data.active_tool_activity === 'object'
                      ? {
                          tool: data.active_tool_activity.tool || 'local_tool',
                          status: data.active_tool_activity.status || 'running',
                        }
                      : state.activeToolActivity;

                  nextPending[data.dialog_id] = {
                    startedAt,
                    lastActivityAt,
                    streamingContent: streamText,
                    activeToolActivity: toolAct,
                  };
                  updates.isGenerating = true;
                  updates.generatingStartTime = startedAt;
                  updates.lastActivityTime = lastActivityAt;
                  updates.streamingContent = streamText;
                  updates.activeToolActivity = toolAct;
                } else {
                  delete nextPending[data.dialog_id];
                  updates.isGenerating = false;
                  updates.generatingStartTime = null;
                  updates.lastActivityTime = null;
                  updates.streamingContent = '';
                  updates.activeToolActivity = null;
                }
              }

              if (data.dialog_id === state.activeDialogId && Array.isArray(data.queued_events) && data.queued_events.length > 0) {
                const targetId = data.dialog_id as string;
                const existingActions = state.agentActionsByDialog[targetId] || state.agentActions;
                const existingProposals = state.diffProposalsByDialog[targetId] || state.diffProposals;
                const mergedActions = [...existingActions];
                const mergedProposals = [...existingProposals];
                const seenActionIds = new Set(mergedActions.map((a) => a.id));
                const seenProposalIds = new Set(mergedProposals.map((p) => p.id));

                for (const ev of data.queued_events) {
                  if (!ev || typeof ev !== 'object') continue;
                  const evId = typeof ev.id === 'string' && ev.id ? ev.id : '';
                  if (evId && ackedEventIds.has(evId)) continue;
                  if (ev.type === 'agent_action' && ev.action) {
                    const id = evId || `act-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
                    if (!seenActionIds.has(id)) {
                      seenActionIds.add(id);
                      mergedActions.push({
                        id,
                        dialog_id: targetId,
                        document_id: ev.document_id,
                        action: ev.action,
                        payload: ev.payload || {},
                        status: 'pending',
                        timestamp: Number(ev.timestamp) || Date.now(),
                      });
                    }
                  } else if (ev.type === 'diff_proposal' && ev.diff) {
                    const id = evId || `diff-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
                    if (!seenProposalIds.has(id)) {
                      seenProposalIds.add(id);
                      mergedProposals.push({
                        id,
                        dialog_id: targetId,
                        document_id: ev.document_id,
                        diff: ev.diff,
                        applied: false,
                        timestamp: Number(ev.timestamp) || Date.now(),
                      });
                    }
                  }
                }

                updates.agentActions = mergedActions;
                updates.diffProposals = mergedProposals;
                updates.agentActionsByDialog = {
                  ...state.agentActionsByDialog,
                  [targetId]: mergedActions,
                };
                updates.diffProposalsByDialog = {
                  ...state.diffProposalsByDialog,
                  [targetId]: mergedProposals,
                };
              }

              return updates;
            });

            if (data.dialog_id === get().activeDialogId) {
              if (data.is_generating === true) {
                startPendingPromptPolling(data.dialog_id);
              } else if (data.is_generating === false) {
                stopPendingPromptPolling();
              }
            }
          } else if (type === 'dialog_status' || type === 'dialog_activity') {
            const targetId: string | undefined = data.dialog_id;
            if (targetId) {
              const isActive = targetId === get().activeDialogId;
              const isGen = Boolean(data.is_generating);
              const startedAt = Number(data.generating_started_at) || Date.now();
              const latestMsgId: string | undefined =
                typeof data.last_message_id === 'string' && data.last_message_id.length > 0
                  ? data.last_message_id
                  : undefined;
              const latestMsgRole: string | undefined =
                typeof data.last_message_role === 'string' ? data.last_message_role : undefined;
              const latestMsgAt: string | undefined =
                typeof data.last_message_at === 'string' ? data.last_message_at : undefined;

              set((state) => {
                const nextPending = { ...state.pendingDialogs };
                if (isGen) {
                  const prev = nextPending[targetId];
                  nextPending[targetId] = {
                    startedAt: prev?.startedAt || startedAt,
                    lastActivityAt: Date.now(),
                    streamingContent: prev?.streamingContent || '',
                    activeToolActivity: prev?.activeToolActivity || null,
                  };
                } else if (typeof data.is_generating === 'boolean') {
                  delete nextPending[targetId];
                }

                const nextUnread = { ...state.unreadCounts };
                const nextLastSeen = { ...state.lastSeenByDialog };
                let lastSeenChanged = false;

                if (latestMsgId) {
                  if (isActive) {
                    delete nextUnread[targetId];
                    nextLastSeen[targetId] = {
                      ...nextLastSeen[targetId],
                      messageId: latestMsgId,
                      timestamp: parseTimestampMs(latestMsgAt) ?? Date.now(),
                    };
                    lastSeenChanged = true;
                  } else if (type === 'dialog_activity' || (latestMsgRole && latestMsgRole !== 'user')) {
                    if (nextLastSeen[targetId]?.messageId !== latestMsgId) {
                      nextUnread[targetId] = (nextUnread[targetId] || 0) + 1;
                    }
                  }
                }

                if (lastSeenChanged) {
                  saveLastSeenStorage(nextLastSeen);
                }

                const updates: Partial<DialogState> = {
                  pendingDialogs: nextPending,
                  unreadCounts: nextUnread,
                  lastSeenByDialog: nextLastSeen,
                  dialogs: state.dialogs.map((d) =>
                    d.id === targetId
                      ? {
                          ...d,
                          ...(typeof data.is_generating === 'boolean'
                            ? {
                                is_generating: isGen,
                                generating_started_at: isGen ? nextPending[targetId]?.startedAt ?? startedAt : null,
                              }
                            : {}),
                          ...(latestMsgId
                            ? {
                                last_message_id: latestMsgId,
                                last_message_role: latestMsgRole ?? d.last_message_role,
                                last_message_at: latestMsgAt ?? d.last_message_at,
                                updated_at: latestMsgAt ?? d.updated_at,
                                message_count:
                                  d.last_message_id === latestMsgId
                                    ? d.message_count
                                    : (d.message_count ?? 0) + 1,
                              }
                            : {}),
                        }
                      : d
                  ),
                };

                if (isActive && typeof data.is_generating === 'boolean') {
                  if (isGen && !state.isGenerating) {
                    updates.isGenerating = true;
                    updates.generatingStartTime = nextPending[targetId]?.startedAt ?? startedAt;
                    updates.lastActivityTime = Date.now();
                  } else if (!isGen && type === 'dialog_status') {
                    updates.isGenerating = false;
                    updates.generatingStartTime = null;
                    updates.lastActivityTime = null;
                  }
                }

                if (data.dialog_id === state.activeDialogId && Array.isArray(data.queued_events) && data.queued_events.length > 0) {
                const targetId = data.dialog_id as string;
                const existingActions = state.agentActionsByDialog[targetId] || state.agentActions;
                const existingProposals = state.diffProposalsByDialog[targetId] || state.diffProposals;
                const mergedActions = [...existingActions];
                const mergedProposals = [...existingProposals];
                const seenActionIds = new Set(mergedActions.map((a) => a.id));
                const seenProposalIds = new Set(mergedProposals.map((p) => p.id));

                for (const ev of data.queued_events) {
                  if (!ev || typeof ev !== 'object') continue;
                  const evId = typeof ev.id === 'string' && ev.id ? ev.id : '';
                  if (evId && ackedEventIds.has(evId)) continue;
                  if (ev.type === 'agent_action' && ev.action) {
                    const id = evId || `act-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
                    if (!seenActionIds.has(id)) {
                      seenActionIds.add(id);
                      mergedActions.push({
                        id,
                        dialog_id: targetId,
                        document_id: ev.document_id,
                        action: ev.action,
                        payload: ev.payload || {},
                        status: 'pending',
                        timestamp: Number(ev.timestamp) || Date.now(),
                      });
                    }
                  } else if (ev.type === 'diff_proposal' && ev.diff) {
                    const id = evId || `diff-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
                    if (!seenProposalIds.has(id)) {
                      seenProposalIds.add(id);
                      mergedProposals.push({
                        id,
                        dialog_id: targetId,
                        document_id: ev.document_id,
                        diff: ev.diff,
                        applied: false,
                        timestamp: Number(ev.timestamp) || Date.now(),
                      });
                    }
                  }
                }

                updates.agentActions = mergedActions;
                updates.diffProposals = mergedProposals;
                updates.agentActionsByDialog = {
                  ...state.agentActionsByDialog,
                  [targetId]: mergedActions,
                };
                updates.diffProposalsByDialog = {
                  ...state.diffProposalsByDialog,
                  [targetId]: mergedProposals,
                };
              }

              return updates;
              });

              if (isActive && isGen) {
                startPendingPromptPolling(targetId);
              }
            }
          } else if (type === 'agent_status') {
            const online = Boolean(data.online);
            set((state) => {
              const incomingModels = Array.isArray(data.models)
                ? data.models
                : online
                ? state.agentStatus.models || []
                : [];
              const incomingDefaultModel =
                typeof data.default_model === 'string'
                  ? data.default_model
                  : data.default_model === null
                  ? null
                  : online
                  ? state.agentStatus.default_model ?? null
                  : null;
              const updates: Partial<DialogState> = {
                agentStatus: {
                  online,
                  agent_name: data.agent_name || (online ? 'Local Agent' : ''),
                  connected_at: online ? (data.connected_at || new Date().toISOString()) : null,
                  capabilities: Array.isArray(data.capabilities)
                    ? data.capabilities
                    : online
                    ? state.agentStatus.capabilities || []
                    : [],
                  default_model: incomingDefaultModel,
                  models: incomingModels,
                },
              };
              if (!online) {
                stopPendingPromptPolling();
                updates.pendingDialogs = {};
                updates.dialogs = state.dialogs.map((d) => ({
                  ...d,
                  is_generating: false,
                  generating_started_at: null,
                }));
                if (state.isGenerating) {
                  updates.isGenerating = false;
                  updates.generatingStartTime = null;
                  updates.lastActivityTime = null;
                  updates.activeToolActivity = null;
                  updates.streamingContent = '';
                }
              }
              if (data.dialog_id === state.activeDialogId && Array.isArray(data.queued_events) && data.queued_events.length > 0) {
                const targetId = data.dialog_id as string;
                const existingActions = state.agentActionsByDialog[targetId] || state.agentActions;
                const existingProposals = state.diffProposalsByDialog[targetId] || state.diffProposals;
                const mergedActions = [...existingActions];
                const mergedProposals = [...existingProposals];
                const seenActionIds = new Set(mergedActions.map((a) => a.id));
                const seenProposalIds = new Set(mergedProposals.map((p) => p.id));

                for (const ev of data.queued_events) {
                  if (!ev || typeof ev !== 'object') continue;
                  const evId = typeof ev.id === 'string' && ev.id ? ev.id : '';
                  if (evId && ackedEventIds.has(evId)) continue;
                  if (ev.type === 'agent_action' && ev.action) {
                    const id = evId || `act-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
                    if (!seenActionIds.has(id)) {
                      seenActionIds.add(id);
                      mergedActions.push({
                        id,
                        dialog_id: targetId,
                        document_id: ev.document_id,
                        action: ev.action,
                        payload: ev.payload || {},
                        status: 'pending',
                        timestamp: Number(ev.timestamp) || Date.now(),
                      });
                    }
                  } else if (ev.type === 'diff_proposal' && ev.diff) {
                    const id = evId || `diff-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
                    if (!seenProposalIds.has(id)) {
                      seenProposalIds.add(id);
                      mergedProposals.push({
                        id,
                        dialog_id: targetId,
                        document_id: ev.document_id,
                        diff: ev.diff,
                        applied: false,
                        timestamp: Number(ev.timestamp) || Date.now(),
                      });
                    }
                  }
                }

                updates.agentActions = mergedActions;
                updates.diffProposals = mergedProposals;
                updates.agentActionsByDialog = {
                  ...state.agentActionsByDialog,
                  [targetId]: mergedActions,
                };
                updates.diffProposalsByDialog = {
                  ...state.diffProposalsByDialog,
                  [targetId]: mergedProposals,
                };
              }

              return updates;
            });
          } else if (type === 'user_message') {
            if (data.message && data.dialog_id === get().activeDialogId) {
              set((state) => {
                const filtered = state.messages.filter(
                  (m) =>
                    m.id !== data.message.id &&
                    !(m.id.startsWith('temp-user-') && m.content === data.message.content)
                );
                return {
                  messages: sortDialogMessages([...filtered, data.message]),
                };
              });
            }
          } else if (type === 'token_stream') {
            if (data.dialog_id === get().activeDialogId && data.delta) {
              set((state) => {
                const now = Date.now();
                const startedAt = state.generatingStartTime || state.pendingDialogs[data.dialog_id]?.startedAt || now;
                const nextStream = state.streamingContent + data.delta;
                return {
                  isGenerating: true,
                  generatingStartTime: startedAt,
                  streamingContent: nextStream,
                  lastActivityTime: now,
                  pendingDialogs: {
                    ...state.pendingDialogs,
                    [data.dialog_id]: {
                      startedAt,
                      lastActivityAt: now,
                      streamingContent: nextStream,
                      activeToolActivity: state.activeToolActivity,
                    },
                  },
                };
              });
            }
          } else if (type === 'tool_activity') {
            if (data.dialog_id === get().activeDialogId) {
              set((state) => {
                const now = Date.now();
                const startedAt = state.generatingStartTime || state.pendingDialogs[data.dialog_id]?.startedAt || now;
                const toolAct = {
                  tool: data.tool || 'local_tool',
                  status: data.status || 'running',
                };
                return {
                  isGenerating: true,
                  generatingStartTime: startedAt,
                  activeToolActivity: toolAct,
                  lastActivityTime: now,
                  pendingDialogs: {
                    ...state.pendingDialogs,
                    [data.dialog_id]: {
                      startedAt,
                      lastActivityAt: now,
                      streamingContent: state.streamingContent,
                      activeToolActivity: toolAct,
                    },
                  },
                };
              });
            }
          } else if (type === 'diff_proposal') {
            const targetId: string | undefined = data.dialog_id;
            if (targetId && data.diff) {
              const proposalId =
                typeof data.id === 'string' && data.id
                  ? data.id
                  : `diff-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
              if (!ackedEventIds.has(proposalId)) {
                const proposal: DiffProposal & { timestamp?: number } = {
                  id: proposalId,
                  dialog_id: targetId,
                  document_id: data.document_id,
                  diff: data.diff,
                  applied: false,
                  timestamp: Number(data.timestamp) || Date.now(),
                };
                set((state) => {
                  const prevForDialog =
                    state.diffProposalsByDialog[targetId] ||
                    (state.activeDialogId === targetId ? state.diffProposals : []);
                  if (prevForDialog.some((p) => p.id === proposalId)) {
                    return {};
                  }
                  const updatedForDialog = [...prevForDialog, proposal];
                  const isActive = targetId === state.activeDialogId;
                  return {
                    diffProposalsByDialog: {
                      ...state.diffProposalsByDialog,
                      [targetId]: updatedForDialog,
                    },
                    ...(isActive
                      ? {
                          diffProposals: updatedForDialog,
                          lastActivityTime: Date.now(),
                        }
                      : {}),
                  };
                });
              }
            }
          } else if (type === 'agent_action') {
            const targetId: string | undefined = data.dialog_id;
            if (targetId && data.action) {
              const actionId =
                typeof data.id === 'string' && data.id
                  ? data.id
                  : `act-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
              if (!ackedEventIds.has(actionId)) {
                const actionRecord: AgentAction = {
                  id: actionId,
                  dialog_id: targetId,
                  document_id: data.document_id,
                  action: data.action,
                  payload: data.payload || {},
                  status: 'pending',
                  timestamp: Number(data.timestamp) || Date.now(),
                };
                let added = false;
                const isActive = targetId === get().activeDialogId;
                set((state) => {
                  const prevForDialog =
                    state.agentActionsByDialog[targetId] ||
                    (state.activeDialogId === targetId ? state.agentActions : []);
                  if (prevForDialog.some((a) => a.id === actionId)) {
                    return {};
                  }
                  added = true;
                  const updatedForDialog = [...prevForDialog, actionRecord];
                  return {
                    agentActionsByDialog: {
                      ...state.agentActionsByDialog,
                      [targetId]: updatedForDialog,
                    },
                    ...(state.activeDialogId === targetId
                      ? {
                          agentActions: updatedForDialog,
                          lastActivityTime: Date.now(),
                        }
                      : {}),
                  };
                });

                // Execute document-independent review actions (suggestions/comments) immediately even when chat is in background!
                if (added && !isActive && BACKGROUND_REVIEW_ACTIONS.has(actionRecord.action)) {
                  void executeBackgroundReviewAction(actionRecord);
                }
              }
            }
          } else if (type === 'dialog_truncated') {
            if (data.dialog_id === get().activeDialogId) {
              void (async () => {
                const msgs = await dialogApi.fetchMessages(dialogId, 50);
                set((state) => {
                  const nextActions = { ...state.agentActionsByDialog };
                  delete nextActions[dialogId];
                  const nextProposals = { ...state.diffProposalsByDialog };
                  delete nextProposals[dialogId];
                  return {
                    messages: sortDialogMessages(msgs),
                    streamingContent: '',
                    activeToolActivity: null,
                    agentActions: [],
                    diffProposals: [],
                    agentActionsByDialog: nextActions,
                    diffProposalsByDialog: nextProposals,
                  };
                });
              })();
            }
          } else if (type === 'prompt_complete' || type === 'prompt_stopped' || type === 'prompt_failed') {
            const targetId: string | undefined = data.dialog_id;
            const assistantMsg: DialogMessage | undefined = data.message;
            if (targetId === get().activeDialogId) {
              stopPendingPromptPolling();
              // Finalize message turn: clear streaming buffer and refresh message history
              set((state) => {
                const nextPending = { ...state.pendingDialogs };
                if (targetId) delete nextPending[targetId];
                const updated = assistantMsg
                  ? sortDialogMessages([
                      ...state.messages.filter((m) => m.id !== assistantMsg.id),
                      assistantMsg,
                    ])
                  : state.messages;
                return {
                  messages: updated,
                  streamingContent: '',
                  activeToolActivity: null,
                  isGenerating: false,
                  generatingStartTime: null,
                  lastActivityTime: null,
                  pendingDialogs: nextPending,
                  dialogs: state.dialogs.map((d) =>
                    d.id === targetId
                      ? {
                          ...d,
                          is_generating: false,
                          generating_started_at: null,
                          ...(assistantMsg
                            ? {
                                last_message_id: assistantMsg.id,
                                last_message_role: assistantMsg.role,
                                last_message_at: assistantMsg.created_at,
                                updated_at: assistantMsg.created_at,
                              }
                            : {}),
                        }
                      : d
                  ),
                };
              });
              if (targetId && assistantMsg) {
                get().markDialogSeen(targetId, {
                  messageId: assistantMsg.id,
                  timestamp: parseTimestampMs(assistantMsg.created_at) ?? Date.now(),
                });
              }
              void (async () => {
                const msgs = await dialogApi.fetchMessages(dialogId, 50);
                if (get().activeDialogId === dialogId) {
                  const stateNow = get();
                  const messageMap = new Map<string, DialogMessage>();
                  for (const m of stateNow.messages) {
                    if (!m.id.startsWith('temp-user-')) {
                      messageMap.set(m.id, m);
                    }
                  }
                  for (const m of msgs) {
                    messageMap.set(m.id, m);
                  }
                  const sortedFinal = sortDialogMessages(Array.from(messageMap.values()));
                  set({ messages: sortedFinal });
                  const latestFinal = sortedFinal[sortedFinal.length - 1];
                  if (latestFinal) {
                    get().markDialogSeen(dialogId, {
                      messageId: latestFinal.id,
                      timestamp: parseTimestampMs(latestFinal.created_at) ?? Date.now(),
                    });
                  }
                }
              })();
            } else if (targetId) {
              set((state) => {
                const nextPending = { ...state.pendingDialogs };
                delete nextPending[targetId];
                const nextUnread = { ...state.unreadCounts };
                if (assistantMsg && state.lastSeenByDialog[targetId]?.messageId !== assistantMsg.id) {
                  nextUnread[targetId] = (nextUnread[targetId] || 0) + 1;
                }
                return {
                  pendingDialogs: nextPending,
                  unreadCounts: nextUnread,
                  dialogs: state.dialogs.map((d) =>
                    d.id === targetId
                      ? {
                          ...d,
                          is_generating: false,
                          generating_started_at: null,
                          ...(assistantMsg
                            ? {
                                last_message_id: assistantMsg.id,
                                last_message_role: assistantMsg.role,
                                last_message_at: assistantMsg.created_at,
                                updated_at: assistantMsg.created_at,
                              }
                            : {}),
                        }
                      : d
                  ),
                };
              });
            }
          }
        } catch {
          // ignore parsing error
        }
      };

      ws.onerror = (err) => {
        console.warn('[DialogWS] WebSocket error:', err);
      };

      ws.onclose = () => {
        set({ ws: null, wsStatus: 'disconnected' });
        if (!isExplicitDisconnect && get().activeDialogId === dialogId) {
          scheduleReconnect(dialogId);
        }
      };

      set({ ws });
    } catch (err) {
      console.warn('[DialogWS] Failed to initiate WebSocket connection:', err);
      set({ ws: null, wsStatus: 'disconnected' });
      if (!isExplicitDisconnect && get().activeDialogId === dialogId) {
        scheduleReconnect(dialogId);
      }
    }
  },

  disconnectDialogWs: () => {
    isExplicitDisconnect = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectAttempts = 0;
    stopPendingPromptPolling();

    const ws = get().ws;
    if (ws) {
      try {
        ws.onclose = null;
        ws.onerror = null;
        ws.close();
      } catch {}
      set({ ws: null, wsStatus: 'disconnected' });
    } else {
      set({ wsStatus: 'disconnected' });
    }
  },

  stopGeneration: async (targetDialogId?: string) => {
    const activeId = get().activeDialogId;
    const targetId = targetDialogId || activeId;
    if (!targetId) return;

    const isStoppingActive = targetId === activeId;
    if (isStoppingActive) {
      stopPendingPromptPolling();
    }

    // Send stop event over WS immediately if open and targeting active dialog
    const ws = get().ws;
    if (isStoppingActive && ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'stop_prompt', dialog_id: targetId }));
      } catch (err) {
        console.warn('[DialogStore] Failed to send stop_prompt via WS:', err);
      }
    }

    // Call REST endpoint to ensure backend and agent process are halted
    try {
      await dialogApi.stopDialogPrompt(targetId);
    } catch (err) {
      console.warn('[DialogStore] Failed to call stopDialogPrompt API:', err);
    }

    set((state) => {
      const nextPending = { ...state.pendingDialogs };
      delete nextPending[targetId];
      return {
        pendingDialogs: nextPending,
        dialogs: state.dialogs.map((d) =>
          d.id === targetId ? { ...d, is_generating: false, generating_started_at: null } : d
        ),
        ...(state.activeDialogId === targetId
          ? {
              isGenerating: false,
              generatingStartTime: null,
              lastActivityTime: null,
              activeToolActivity: null,
              streamingContent: '',
            }
          : {}),
      };
    });
  },

  suppressNextDocumentDialogSync: (docKey: string) => {
    if (!docKey) return;
    suppressedDocSync = {
      docKey,
      expiresAt: Date.now() + 5_000,
    };
  },

  syncDocumentDialogPreference: async (documentId: string) => {
    if (
      suppressedDocSync &&
      suppressedDocSync.docKey === documentId &&
      Date.now() <= suppressedDocSync.expiresAt
    ) {
      suppressedDocSync = null;
      return;
    }
    try {
      const preferredDialogId = await dialogApi.getDocumentDialog(documentId);
      if (preferredDialogId) {
        await get().selectDialog(preferredDialogId);
      } else if (!get().activeDialogId) {
        // Fallback to loading existing dialogs or creating a default one
        await get().loadDialogs();
      }
    } catch (err) {
      console.warn(`[DialogStore] Failed to sync document dialog preference for ${documentId}:`, err);
    }
  },
}));

// (2) When tab becomes visible or receives window focus, reconnect socket and reconcile messages
if (typeof document !== 'undefined') {
  const handleVisibilityOrFocus = () => {
    if (document.visibilityState === 'visible') {
      const activeId = useDialogStore.getState().activeDialogId;
      if (!activeId) return;

      const ws = useDialogStore.getState().ws;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        useDialogStore.getState().connectDialogWs(activeId);
      }
      void useDialogStore.getState().reconcileMessages(activeId);
    }
  };

  document.addEventListener('visibilitychange', handleVisibilityOrFocus);
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleVisibilityOrFocus);
  }
}
