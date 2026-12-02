import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { BreadcrumbItem } from '../types/document';

export type SyncStatus = 'saved' | 'syncing' | 'offline' | 'live' | 'expired';
export type ViewMode = 'edit' | 'read';

interface UIState {
  sidebarOpen: boolean;
  sidebarWidth: number;
  reviewSidebarOpen: boolean;
  dialogSidecarOpen: boolean;
  dialogSidecarWidth: number;
  viewMode: ViewMode;
  breadcrumbs: BreadcrumbItem[];
  syncStatus: SyncStatus;
  isSessionExpired: boolean;
  setSessionExpired: (expired: boolean) => void;
  loginModalOpen: boolean;
  tokensModalOpen: boolean;
  searchModalOpen: boolean;
  searchTitleOnly: boolean;
  goToPermalinkModalOpen: boolean;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  toggleReviewSidebar: () => void;
  setReviewSidebarOpen: (open: boolean) => void;
  toggleDialogSidecar: () => void;
  setDialogSidecarOpen: (open: boolean) => void;
  setDialogSidecarWidth: (width: number) => void;
  setViewMode: (mode: ViewMode) => void;
  setBreadcrumbs: (breadcrumbs: BreadcrumbItem[]) => void;
  setSyncStatus: (status: SyncStatus) => void;
  setLoginModalOpen: (open: boolean) => void;
  setTokensModalOpen: (open: boolean) => void;
  setSearchModalOpen: (open: boolean, titleOnly?: boolean) => void;
  setSearchTitleOnly: (titleOnly: boolean) => void;
  toggleSearchModal: (titleOnly?: boolean) => void;
  setGoToPermalinkModalOpen: (open: boolean) => void;
  toggleGoToPermalinkModal: () => void;
  numberHeaders: boolean;
  setNumberHeaders: (enabled: boolean) => void;
  toggleNumberHeaders: () => void;
  lineNumbers: boolean;
  setLineNumbers: (enabled: boolean) => void;
  toggleLineNumbers: () => void;
  agentCodeWrap: boolean;
  setAgentCodeWrap: (wrap: boolean) => void;
  toggleAgentCodeWrap: () => void;
  revealInFileTree: { path?: string; id?: string; timestamp: number } | null;
  triggerRevealInFileTree: (target: { path?: string; id?: string }) => void;
}

const getInitialSidebarWidth = (): number => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = Number(window.localStorage.getItem('cme_sidebar_width'));
      if (!Number.isNaN(saved) && saved >= 180 && saved <= 600) {
        return saved;
      }
    }
  } catch {
    // ignore storage errors
  }
  return 256;
};

const getInitialDialogSidecarWidth = (): number => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = Number(window.localStorage.getItem('cme_dialog_sidecar_width'));
      if (!Number.isNaN(saved) && saved >= 280 && saved <= 900) {
        return saved;
      }
    }
  } catch {
    // ignore storage errors
  }
  return 384;
};

const getInitialNumberHeaders = (): boolean => {
  return false;
};

const getInitialLineNumbers = (): boolean => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem('cme_line_numbers');
      if (saved !== null) {
        return saved === 'true';
      }
    }
  } catch {
    // ignore storage errors
  }
  return false;
};

const getInitialAgentCodeWrap = (): boolean => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem('cme_agent_code_wrap');
      if (saved !== null) {
        return saved === 'true';
      }
    }
  } catch {
    // ignore storage errors
  }
  return false;
};

const uiStore = createStore<UIState>((set) => ({
  sidebarOpen: true,
  sidebarWidth: getInitialSidebarWidth(),
  reviewSidebarOpen: true,
  dialogSidecarOpen: false,
  dialogSidecarWidth: getInitialDialogSidecarWidth(),
  viewMode:
    typeof window !== 'undefined' &&
    (window.location.pathname.startsWith('/documents/') ||
      window.location.pathname.startsWith('/doc/') ||
      window.location.pathname.startsWith('/d/'))
      ? 'edit'
      : 'read',
  breadcrumbs: [{ label: 'Workspaces', path: '/' }],
  syncStatus: 'saved',
  isSessionExpired: false,
  setSessionExpired: (expired) =>
    set((state) => ({
      isSessionExpired: expired,
      syncStatus: expired ? 'expired' : state.syncStatus === 'expired' ? 'saved' : state.syncStatus,
    })),
  loginModalOpen: false,
  tokensModalOpen: false,
  searchModalOpen: false,
  searchTitleOnly: false,
  goToPermalinkModalOpen: false,
  numberHeaders: getInitialNumberHeaders(),
  lineNumbers: getInitialLineNumbers(),
  agentCodeWrap: getInitialAgentCodeWrap(),
  revealInFileTree: null,
  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
  setSidebarOpen: (open) =>
    set((state) => (state.sidebarOpen === open ? state : { sidebarOpen: open })),
  setSidebarWidth: (width) => {
    const clamped = Math.min(600, Math.max(180, Math.round(width)));
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('cme_sidebar_width', String(clamped));
      }
    } catch {
      // ignore storage errors
    }
    set({ sidebarWidth: clamped });
  },
  toggleReviewSidebar: () => set((state) => ({ reviewSidebarOpen: !state.reviewSidebarOpen })),
  setReviewSidebarOpen: (open) =>
    set((state) => (state.reviewSidebarOpen === open ? state : { reviewSidebarOpen: open })),
  toggleDialogSidecar: () => set((state) => ({ dialogSidecarOpen: !state.dialogSidecarOpen })),
  setDialogSidecarOpen: (open) =>
    set((state) => (state.dialogSidecarOpen === open ? state : { dialogSidecarOpen: open })),
  setDialogSidecarWidth: (width) => {
    const clamped = Math.min(900, Math.max(280, Math.round(width)));
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('cme_dialog_sidecar_width', String(clamped));
      }
    } catch {
      // ignore storage errors
    }
    set({ dialogSidecarWidth: clamped });
  },
  setViewMode: (viewMode) =>
    set((state) => (state.viewMode === viewMode ? state : { viewMode })),
  setBreadcrumbs: (breadcrumbs) =>
    set((state) => {
      if (
        state.breadcrumbs.length === breadcrumbs.length &&
        state.breadcrumbs.every(
          (b, i) =>
            b.label === breadcrumbs[i].label &&
            b.path === breadcrumbs[i].path &&
            Boolean(b.isCurrent) === Boolean(breadcrumbs[i].isCurrent)
        )
      ) {
        return state;
      }
      return { breadcrumbs };
    }),
  setSyncStatus: (syncStatus) =>
    set((state) => (state.syncStatus === syncStatus ? state : { syncStatus })),
  setLoginModalOpen: (loginModalOpen) => set({ loginModalOpen }),
  setTokensModalOpen: (tokensModalOpen) => set({ tokensModalOpen }),
  setSearchModalOpen: (searchModalOpen, titleOnly) =>
    set((state) => ({
      searchModalOpen,
      searchTitleOnly: titleOnly !== undefined ? titleOnly : state.searchTitleOnly,
    })),
  setSearchTitleOnly: (searchTitleOnly) => set({ searchTitleOnly }),
  toggleSearchModal: (titleOnly) =>
    set((state) => ({
      searchModalOpen: !state.searchModalOpen,
      searchTitleOnly: titleOnly !== undefined ? titleOnly : state.searchTitleOnly,
    })),
  setGoToPermalinkModalOpen: (goToPermalinkModalOpen) => set({ goToPermalinkModalOpen }),
  toggleGoToPermalinkModal: () =>
    set((state) => ({ goToPermalinkModalOpen: !state.goToPermalinkModalOpen })),
  setNumberHeaders: (enabled) => {
    set((state) => (state.numberHeaders === enabled ? state : { numberHeaders: enabled }));
  },
  toggleNumberHeaders: () =>
    set((state) => ({ numberHeaders: !state.numberHeaders })),
  setLineNumbers: (enabled) => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('cme_line_numbers', String(enabled));
      }
    } catch {
      // ignore storage errors
    }
    set({ lineNumbers: enabled });
  },
  toggleLineNumbers: () =>
    set((state) => {
      const next = !state.lineNumbers;
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem('cme_line_numbers', String(next));
        }
      } catch {
        // ignore storage errors
      }
      return { lineNumbers: next };
    }),
  setAgentCodeWrap: (enabled) => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('cme_agent_code_wrap', String(enabled));
      }
    } catch {
      // ignore storage errors
    }
    set({ agentCodeWrap: enabled });
  },
  toggleAgentCodeWrap: () =>
    set((state) => {
      const next = !state.agentCodeWrap;
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem('cme_agent_code_wrap', String(next));
        }
      } catch {
        // ignore storage errors
      }
      return { agentCodeWrap: next };
    }),
  triggerRevealInFileTree: (target) =>
    set({
      sidebarOpen: true,
      revealInFileTree: { ...target, timestamp: Date.now() },
    }),
}));

(uiStore as any).getServerState = () => uiStore.getState();

export const useUIStore = Object.assign(
  (selector?: any, equalityFn?: any) => useStore(uiStore, selector, equalityFn),
  uiStore
) as typeof uiStore & (<T = UIState>(selector?: (state: UIState) => T, equalityFn?: (a: T, b: T) => boolean) => T);
