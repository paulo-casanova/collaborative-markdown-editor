import React, { useEffect, useRef } from 'react';
import { useParams, useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle } from 'lucide-react';
import { fetchDocumentByPath, fetchDirectoryDashboard } from '../api/documents';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { TabBar } from '../components/workspace/TabBar';
import { EditorPane } from '../components/workspace/EditorPane';
import { DirectoryView } from '../components/workspace/DirectoryView';

export const EditorPage: React.FC = () => {
  const params = useParams<{ id?: string; '*'?: string }>();
  const id = params.id || params['*'];
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const {
    tabs,
    activeTabId,
    splitMode,
    secondaryTabId,
    splitRatio,
    openTab,
    closeTab,
    setSplitRatio,
    closeSplit,
  } = useWorkspaceStore();

  const isDraggingSplitter = useRef(false);

  const pathParam = searchParams.get('path');
  const isByPath =
    location.pathname === '/documents/by-path' ||
    location.pathname.startsWith('/documents/by-path/') ||
    id === 'by-path';

  // If accessed via /documents/by-path?path=..., resolve document from backend
  const {
    data: docByPath,
    isLoading: isLoadingByPath,
    isError: isErrorByPath,
    error: errorByPath,
  } = useQuery({
    queryKey: ['doc-by-path', pathParam],
    queryFn: async () => {
      if (!pathParam) {
        return Promise.reject(new Error("Query parameter 'path' is required"));
      }
      const cleanPath = pathParam.split('#')[0].trim();
      if (cleanPath.startsWith('dir:')) {
        const raw = cleanPath.replace(/^dir:/, '').replace(/^\/+/, '').replace(/\/+$/, '');
        const segs = raw.split('/').filter(Boolean);
        return {
          id: `dir:${raw}`,
          path: raw,
          title: segs.length > 0 ? segs[segs.length - 1] : 'Root',
          is_directory: true,
          is_bundle: false,
        };
      }
      try {
        const doc = await fetchDocumentByPath(cleanPath);
        return doc;
      } catch (docErr) {
        try {
          const norm = cleanPath.replace(/^\/+/, '').replace(/\/+$/, '');
          await fetchDirectoryDashboard(norm);
          const segs = norm.split('/').filter(Boolean);
          return {
            id: `dir:${norm}`,
            path: norm,
            title: segs.length > 0 ? segs[segs.length - 1] : 'Root',
            is_directory: true,
            is_bundle: false,
          };
        } catch {
          throw docErr;
        }
      }
    },
    enabled: isByPath && Boolean(pathParam),
    retry: 1,
  });

  // When document is resolved by path, register tab and replace URL with real UUID
  useEffect(() => {
    if (isByPath && docByPath?.id) {
      const isDir = Boolean((docByPath as any).is_directory);
      const hashPart = pathParam && pathParam.includes('#')
        ? `#${pathParam.split('#')[1].trim()}`
        : (location.hash || '');
      openTab({
        id: docByPath.id,
        path: docByPath.path,
        title: docByPath.title || (isDir ? 'Directory' : 'Document'),
        is_bundle: docByPath.is_bundle,
        is_directory: isDir,
      });
      queryClient.invalidateQueries({ queryKey: ['workspace-tree'] });
      navigate(`/documents/${docByPath.id}${hashPart}`, { replace: true });
    }
  }, [isByPath, docByPath, openTab, queryClient, navigate, pathParam, location.hash]);

  // Clean up any stale 'by-path' tab in workspaceStore
  useEffect(() => {
    if (tabs.some((t) => t.id === 'by-path')) {
      closeTab('by-path');
    }
  }, [tabs, closeTab]);

  // If a document ID or directory ID is provided in the route (and not 'by-path'), ensure it's registered in open tabs
  useEffect(() => {
    if (id && id !== 'by-path') {
      if (id.startsWith('dir:')) {
        const dirPath = id.replace(/^dir:/, '');
        const segments = dirPath.split('/').filter(Boolean);
        const title = segments.length > 0 ? segments[segments.length - 1] : 'Root';
        openTab({
          id,
          path: dirPath,
          title,
          is_directory: true,
        });
      } else {
        openTab({
          id,
          path: id,
          title: 'Document',
        });
      }
    }
  }, [id, openTab]);

  // Primary pane uses route id or fallback to activeTabId (filtering out 'by-path')
  const validTabs = tabs.filter((t) => t.id && t.id !== 'by-path');
  const routeDocId = id && id !== 'by-path' ? id : null;
  const storeActiveId = activeTabId && activeTabId !== 'by-path' ? activeTabId : null;
  const primaryDocId = routeDocId || storeActiveId || (validTabs.length > 0 ? validTabs[0].id : null);

  // Secondary pane respects secondaryTabId (including splitting the active tab into both panes)
  const validSecondaryId =
    secondaryTabId &&
    secondaryTabId !== 'by-path' &&
    validTabs.some((t) => t.id === secondaryTabId)
      ? secondaryTabId
      : null;
  const secondaryDocId =
    validSecondaryId || validTabs.find((t) => t.id !== primaryDocId)?.id || primaryDocId;

  const renderPane = (docId: string, label?: string, onClose?: () => void, isPrimary = true) => {
    if (docId.startsWith('dir:')) {
      const dirPath = docId.replace(/^dir:/, '');
      return <DirectoryView path={dirPath} />;
    }
    return (
      <EditorPane
        documentId={docId}
        paneLabel={label}
        onClosePane={onClose}
        isPrimary={isPrimary}
      />
    );
  };

  // Splitter drag resize logic
  const handleMouseDown = () => {
    isDraggingSplitter.current = true;
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingSplitter.current) return;
      if (splitMode === 'vertical') {
        const ratio = e.clientX / window.innerWidth;
        setSplitRatio(ratio);
      } else if (splitMode === 'horizontal') {
        const ratio = (e.clientY - 56 - 40) / (window.innerHeight - 56 - 40);
        setSplitRatio(ratio);
      }
    };
    const handleMouseUp = () => {
      isDraggingSplitter.current = false;
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  const isSplitActive = splitMode !== 'none' && Boolean(secondaryDocId);

  return (
    <div className="flex flex-col h-[calc(100vh-3.5rem)] overflow-hidden bg-cme-bg-base">
      {/* Multi-Document Tab Bar */}
      <TabBar />

      {/* Main Editor Work Area */}
      <div className="flex-1 overflow-hidden relative">
        {isByPath ? (
          !pathParam ? (
            <div className="m-8 p-6 border border-rose-500/20 bg-rose-500/10 rounded-2xl text-center space-y-3">
              <AlertCircle className="w-8 h-8 text-rose-500 mx-auto" />
              <h2 className="text-base font-semibold text-rose-600 dark:text-rose-400">
                Document Not Found
              </h2>
              <p className="text-xs text-cme-text-muted">
                Query parameter 'path' is required
              </p>
            </div>
          ) : isErrorByPath ? (
            <div className="m-8 p-6 border border-rose-500/20 bg-rose-500/10 rounded-2xl text-center space-y-3">
              <AlertCircle className="w-8 h-8 text-rose-500 mx-auto" />
              <h2 className="text-base font-semibold text-rose-600 dark:text-rose-400">
                Document Not Found
              </h2>
              <p className="text-xs text-cme-text-muted">
                {(errorByPath as any)?.message || `Could not find document at path: ${pathParam}`}
              </p>
            </div>
          ) : isLoadingByPath ? (
            <div className="p-6 md:p-8 space-y-4 animate-pulse">
              <div className="h-8 bg-cme-bg-subtle rounded-lg w-1/3" />
              <div className="h-4 bg-cme-bg-subtle rounded w-1/4" />
              <div className="h-64 bg-cme-bg-subtle rounded-xl mt-6" />
            </div>
          ) : (
            <div className="p-6 md:p-8 space-y-4 animate-pulse">
              <div className="h-8 bg-cme-bg-subtle rounded-lg w-1/3" />
              <div className="h-4 bg-cme-bg-subtle rounded w-1/4" />
              <div className="h-64 bg-cme-bg-subtle rounded-xl mt-6" />
            </div>
          )
        ) : !primaryDocId ? (
          <div className="h-full flex items-center justify-center p-8 text-center text-xs text-cme-text-muted">
            No document selected. Open a file from the workspace explorer.
          </div>
        ) : !isSplitActive ? (
          // Single-Pane View: keep all open tabs mounted so their WebSockets stay synchronized
          <div className="h-full overflow-hidden relative">
            {validTabs.map((tab) => {
              const isPrimary = tab.id === primaryDocId;
              return (
                <div
                  key={tab.id}
                  className={isPrimary ? 'h-full overflow-hidden' : 'hidden'}
                  aria-hidden={!isPrimary}
                >
                  {renderPane(tab.id, undefined, undefined, isPrimary)}
                </div>
              );
            })}
          </div>
        ) : splitMode === 'vertical' ? (
          // Dual-Pane Vertical Split (Side-by-Side)
          <div
            className="h-full flex flex-row overflow-hidden"
            data-testid="split-view-container"
          >
            {/* Primary Left Pane */}
            <div
              style={{ width: `${splitRatio * 100}%` }}
              className="h-full overflow-hidden border-r border-cme-border-base"
              data-testid="primary-pane-wrapper"
            >
              {renderPane(primaryDocId, 'Left Pane', undefined, true)}
            </div>

            {/* Splitter Resizer */}
            <div
              onMouseDown={handleMouseDown}
              className="w-1.5 hover:w-2 bg-cme-border-base/60 hover:bg-cme-primary cursor-col-resize transition-all flex-shrink-0 z-20"
              title="Drag to resize split panes"
              data-testid="vertical-splitter"
            />

            {/* Secondary Right Pane */}
            <div
              className="flex-1 h-full overflow-hidden"
              data-testid="secondary-pane-wrapper"
            >
              {renderPane(secondaryDocId!, 'Right Pane', closeSplit, false)}
            </div>

            {/* Background tabs keeping WebSockets synchronized */}
            <div className="hidden" aria-hidden="true">
              {validTabs
                .filter((t) => t.id !== primaryDocId && t.id !== secondaryDocId)
                .map((tab) => (
                  <div key={tab.id}>
                    {renderPane(tab.id, undefined, undefined, false)}
                  </div>
                ))}
            </div>
          </div>
        ) : (
          // Dual-Pane Horizontal Split (Top-and-Bottom)
          <div
            className="h-full flex flex-col overflow-hidden"
            data-testid="split-view-container"
          >
            {/* Primary Top Pane */}
            <div
              style={{ height: `${splitRatio * 100}%` }}
              className="w-full overflow-y-auto border-b border-cme-border-base"
              data-testid="primary-pane-wrapper"
            >
              {renderPane(primaryDocId, 'Top Pane', undefined, true)}
            </div>

            {/* Splitter Resizer */}
            <div
              onMouseDown={handleMouseDown}
              className="h-1.5 hover:h-2 bg-cme-border-base/60 hover:bg-cme-primary cursor-row-resize transition-all flex-shrink-0 z-20"
              title="Drag to resize split panes"
              data-testid="horizontal-splitter"
            />

            {/* Secondary Bottom Pane */}
            <div
              className="flex-1 w-full overflow-y-auto"
              data-testid="secondary-pane-wrapper"
            >
              {renderPane(secondaryDocId!, 'Bottom Pane', closeSplit, false)}
            </div>

            {/* Background tabs keeping WebSockets synchronized */}
            <div className="hidden" aria-hidden="true">
              {validTabs
                .filter((t) => t.id !== primaryDocId && t.id !== secondaryDocId)
                .map((tab) => (
                  <div key={tab.id}>
                    {renderPane(tab.id, undefined, undefined, false)}
                  </div>
                ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
