import React, { useEffect } from 'react';
import { Outlet, useNavigate, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { Header } from './Header';
import { Sidebar } from './Sidebar';
import { LoginModal } from '../auth/LoginModal';
import { TokensModal } from '../auth/TokensModal';
import { SearchModal } from '../search/SearchModal';
import { GoToPermalinkModal } from '../navigation/GoToPermalinkModal';
import { AgentPairingModal } from '../dialog/AgentPairingModal';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { useThemeStore } from '../../stores/themeStore';
import { useUIStore } from '../../stores/uiStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { RELOAD_KEY } from '../../api/client';
import { fetchCurrentUser, getStoredAuthnProvider } from '../../api/auth';
import { fetchHealthStatus } from '../../api/health';
import {
  buildDocumentUrl,
  formatBrowserTabTitle,
  getErrorBoundaryKey,
} from '../../utils/documentUrl';

export const AppShell: React.FC = () => {
  const { initThemeListener } = useThemeStore();
  const { setViewMode, isSessionExpired, setLoginModalOpen, breadcrumbs } = useUIStore();
  const hasDirtyTabs = useWorkspaceStore((state) => state.tabs.some((t) => t.isDirty));
  const navigate = useNavigate();
  const location = useLocation();

  const { data: user } = useQuery({
    queryKey: ['auth-me'],
    queryFn: fetchCurrentUser,
    retry: false,
  });

  const { data: health } = useQuery({
    queryKey: ['system-health'],
    queryFn: fetchHealthStatus,
    staleTime: 30000,
  });

  const isDelegated = (user?.authn_provider || health?.authn_provider || getStoredAuthnProvider()) === 'delegated';

  const handleReload = () => {
    if (hasDirtyTabs) {
      if (
        !confirm(
          'You have unsaved changes that may be lost on reload. Continue to reload?'
        )
      ) {
        return;
      }
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(RELOAD_KEY, Date.now().toString());
    }
    if (typeof window !== 'undefined' && window.location) {
      window.location.reload();
    }
  };

  useEffect(() => {
    const cleanup = initThemeListener();
    return cleanup;
  }, [initThemeListener]);

  // Keep browser tab title synchronized with the active document or page name
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const currentCrumb =
      breadcrumbs.find((b) => b.isCurrent) ||
      breadcrumbs[breadcrumbs.length - 1];
    document.title = formatBrowserTabTitle(currentCrumb?.label);
  }, [breadcrumbs]);

  // Load user tab limit preference
  useEffect(() => {
    if (user) {
      const userKey = user.id || user.user_id || user.username || '';
      useWorkspaceStore.getState().loadUserTabLimit(userKey);
    } else {
      useWorkspaceStore.getState().loadUserTabLimit(null);
    }
  }, [user]);

  // Keep global viewMode ('edit' vs 'read') synchronized with route changes
  // and ensure all editing tabs are closed when entering reader mode
  useEffect(() => {
    if (location.pathname.startsWith('/docs/') || location.pathname.startsWith('/docs')) {
      setViewMode('read');
      useWorkspaceStore.getState().closeAllTabs();
    } else if (
      location.pathname.startsWith('/documents/') ||
      location.pathname.startsWith('/doc/') ||
      location.pathname.startsWith('/d/')
    ) {
      setViewMode('edit');
    }
  }, [location.pathname, setViewMode]);

  // Global keyboard shortcut: Ctrl+W / Cmd+W (or Alt+W) to close the current active tab
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey || e.altKey) && e.key.toLowerCase() === 'w') {
        const { activeTabId, tabs, closeTab } = useWorkspaceStore.getState();
        if (!activeTabId) return;

        e.preventDefault();
        e.stopPropagation();

        const tabToClose = tabs.find((t) => t.id === activeTabId);
        if (tabToClose?.isDirty) {
          if (!confirm(`Document "${tabToClose.title}" has unsaved edits. Close anyway?`)) {
            return;
          }
        }

        closeTab(activeTabId);

        const nextActive = useWorkspaceStore.getState().activeTabId;
        const nextTab = useWorkspaceStore
          .getState()
          .tabs.find((t) => t.id === nextActive);
        const isRead =
          useUIStore.getState().viewMode === 'read' ||
          window.location.pathname.startsWith('/docs/');
        if (nextActive) {
          navigate(buildDocumentUrl(isRead ? 'docs' : 'documents', nextActive, nextTab?.title));
        } else {
          navigate('/');
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [navigate]);

  // Global keyboard shortcut: Ctrl+L / Cmd+L to toggle AI Dialog Sidecar
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        e.stopPropagation();
        const next = !useUIStore.getState().dialogSidecarOpen;
        useUIStore.getState().setDialogSidecarOpen(next);
        const activeTabId = useWorkspaceStore.getState().activeTabId;
        if (activeTabId && !activeTabId.startsWith('dir:') && activeTabId !== 'by-path') {
          useWorkspaceStore.getState().setDocumentSidebarState(activeTabId, { agent: next });
        }
      } else if (
        (e.altKey && (e.key === 'p' || e.key === 'P')) ||
        ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'p' || e.key === 'P'))
      ) {
        e.preventDefault();
        e.stopPropagation();
        useUIStore.getState().toggleGoToPermalinkModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, []);

  // Global wikilink navigation listener
  useEffect(() => {
    const handleOpenWikiLink = (e: Event) => {
      const customEvent = e as CustomEvent<{ target: string; anchor?: string }>;
      const target = customEvent.detail?.target;
      const anchor = customEvent.detail?.anchor;
      if (target) {
        useNavigationStore.getState().recordLinkJump(
          {
            pathname: window.location.pathname,
            search: window.location.search,
            hash: window.location.hash,
          },
          target
        );
        window.dispatchEvent(new Event('cme-wikilink-handled'));
        let cleanTarget = target.trim();
        let effectiveAnchor = anchor || '';
        if (cleanTarget.includes('#')) {
          const parts = cleanTarget.split('#');
          cleanTarget = parts[0].trim();
          if (!effectiveAnchor) {
            effectiveAnchor = parts.slice(1).join('#').trim();
          }
        }
        const hash = effectiveAnchor ? `#${effectiveAnchor}` : '';
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanTarget);
        const isRead =
          useUIStore.getState().viewMode === 'read' ||
          window.location.pathname.startsWith('/docs/');
        const baseRoute = isRead ? '/docs' : '/documents';
        if (isUuid) {
          navigate(`${baseRoute}/${cleanTarget}${hash}`);
        } else {
          navigate(`${baseRoute}/by-path?path=${encodeURIComponent(cleanTarget)}${hash}`);
        }
      } else if (anchor) {
        useNavigationStore.getState().recordLinkJump(
          {
            pathname: window.location.pathname,
            search: window.location.search,
            hash: window.location.hash,
          },
          `#${anchor}`
        );
        window.dispatchEvent(new Event('cme-wikilink-handled'));
        window.location.hash = anchor;
      }
    };
    window.addEventListener('cme-open-wikilink', handleOpenWikiLink as EventListener);
    return () => {
      window.removeEventListener('cme-open-wikilink', handleOpenWikiLink as EventListener);
    };
  }, [navigate]);

  // Global history navigation shortcut: Alt+Left / Alt+Right
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.key === 'ArrowLeft') {
        const active = document.activeElement;
        const isInput =
          active &&
          (active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.getAttribute('contenteditable') === 'true');
        if (!isInput) {
          e.preventDefault();
          window.history.back();
        }
      } else if (e.altKey && e.key === 'ArrowRight') {
        const active = document.activeElement;
        const isInput =
          active &&
          (active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.getAttribute('contenteditable') === 'true');
        if (!isInput) {
          e.preventDefault();
          window.history.forward();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  return (
    <div className="h-screen flex flex-col bg-cme-bg-base text-cme-text-base overflow-hidden">
      <Header />
      {isSessionExpired && (
        <div
          data-testid="session-expired-banner"
          className="bg-rose-600 text-white px-4 py-2 flex items-center justify-between text-xs font-medium z-50 shadow-md transition-all shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0 text-white" />
            <span className="truncate">
              {hasDirtyTabs
                ? 'Your authentication session has expired and you have unsaved changes. Please copy your edits before reloading.'
                : isDelegated
                  ? 'Your session has expired. Reload the page to sign in via your identity provider.'
                  : 'Your authentication session has expired. Sign in again to restore access.'}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0 ml-3">
            {isDelegated ? (
              <button
                onClick={handleReload}
                className="px-3 py-1 bg-white text-rose-600 rounded font-semibold hover:bg-rose-50 transition-colors shadow-sm cursor-pointer flex items-center gap-1.5"
                data-testid="session-reload-btn"
                title="Reload page to re-authenticate with your identity provider"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reload</span>
              </button>
            ) : (
              <>
                <button
                  onClick={() => {
                    setLoginModalOpen(true);
                  }}
                  className="px-2.5 py-1 bg-white text-rose-600 rounded font-semibold hover:bg-rose-50 transition-colors shadow-sm cursor-pointer"
                  data-testid="session-signin-btn"
                >
                  Sign In
                </button>
                <button
                  onClick={handleReload}
                  className="px-2 py-1 bg-rose-700 hover:bg-rose-800 text-white rounded text-xs transition-colors cursor-pointer"
                  data-testid="session-reload-btn"
                  title="Reload page"
                >
                  Reload
                </button>
              </>
            )}
          </div>
        </div>
      )}
      <div className="flex-1 flex overflow-hidden min-h-0">
        <Sidebar />
        <main
          className={`flex-1 bg-cme-bg-base min-h-0 relative ${
            location.pathname.startsWith('/documents') ||
            location.pathname.startsWith('/docs') ||
            location.pathname.startsWith('/doc/') ||
            location.pathname.startsWith('/d/')
              ? 'overflow-hidden'
              : 'overflow-y-auto'
          }`}
        >
          <ErrorBoundary
            key={getErrorBoundaryKey(location.pathname)}
            resetKey={getErrorBoundaryKey(location.pathname)}
          >
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>

      {/* Global Modals */}
      <LoginModal />
      <TokensModal />
      <SearchModal />
      <GoToPermalinkModal />
      <AgentPairingModal />
    </div>
  );
};
