import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useWorkspaceStore } from '../../src/stores/workspaceStore';
import { useUIStore } from '../../src/stores/uiStore';
import { TabBar } from '../../src/components/workspace/TabBar';
import { EditorPage } from '../../src/pages/EditorPage';
import { ErrorBoundary } from '../../src/components/common/ErrorBoundary';

vi.mock('../../src/components/workspace/EditorPane', () => ({
  EditorPane: ({
    documentId,
    paneLabel,
    isPrimary,
  }: {
    documentId: string;
    paneLabel?: string;
    isPrimary?: boolean;
  }) => (
    <div
      data-testid={isPrimary ? 'mock-primary-pane' : 'mock-secondary-pane'}
      data-doc-id={documentId}
      data-pane-label={paneLabel || ''}
    >
      {paneLabel}: {documentId}
    </div>
  ),
}));

describe('Split-View Mechanic (VS Code Style Split Right)', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    useWorkspaceStore.setState({
      tabs: [],
      activeTabId: null,
      splitMode: 'none',
      secondaryTabId: null,
      splitRatio: 0.5,
      maxOpenTabs: 5,
      userTabLimits: {},
    });
    useUIStore.setState({
      viewMode: 'edit',
    });
  });

  it('splits the active tab into the right pane even when another tab is open', () => {
    const ws = useWorkspaceStore.getState();
    ws.openTab({ id: 'doc-a', path: 'doc-a.md', title: 'Doc A' });
    ws.openTab({ id: 'doc-b', path: 'doc-b.md', title: 'Doc B' });
    ws.setActiveTabId('doc-a');

    // Right-click active Tab A -> Split Right
    ws.setSplitMode('vertical', 'doc-a');

    const state = useWorkspaceStore.getState();
    expect(state.splitMode).toBe('vertical');
    expect(state.activeTabId).toBe('doc-a');
    expect(state.secondaryTabId).toBe('doc-a');

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/documents/doc-a']}>
          <Routes>
            <Route path="/documents/:id" element={<EditorPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(html).toContain('data-testid="mock-primary-pane" data-doc-id="doc-a" data-pane-label="Left Pane"');
    expect(html).toContain('data-testid="mock-secondary-pane" data-doc-id="doc-a" data-pane-label="Right Pane"');
    expect(html).toContain('data-testid="tab-pane-badge-doc-a"');
    expect(html).toContain('>L·R<');
  });

  it('splits an inactive tab into the right pane while keeping the active tab on the left', () => {
    const ws = useWorkspaceStore.getState();
    ws.openTab({ id: 'doc-a', path: 'doc-a.md', title: 'Doc A' });
    ws.openTab({ id: 'doc-b', path: 'doc-b.md', title: 'Doc B' });
    ws.setActiveTabId('doc-a');

    // Right-click inactive Tab B -> Split Right
    ws.setSplitMode('vertical', 'doc-b');

    const state = useWorkspaceStore.getState();
    expect(state.splitMode).toBe('vertical');
    expect(state.activeTabId).toBe('doc-a');
    expect(state.secondaryTabId).toBe('doc-b');

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/documents/doc-a']}>
          <Routes>
            <Route path="/documents/:id" element={<EditorPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(html).toContain('data-testid="mock-primary-pane" data-doc-id="doc-a" data-pane-label="Left Pane"');
    expect(html).toContain('data-testid="mock-secondary-pane" data-doc-id="doc-b" data-pane-label="Right Pane"');
    expect(html).toContain('data-testid="tab-pane-badge-doc-a"');
    expect(html).toContain('>L<');
    expect(html).toContain('data-testid="tab-pane-badge-doc-b"');
    expect(html).toContain('>R<');
  });

  it('keeps the right pane pinned to its assigned tab when switching the left pane to that tab', () => {
    const ws = useWorkspaceStore.getState();
    ws.openTab({ id: 'doc-a', path: 'doc-a.md', title: 'Doc A' });
    ws.openTab({ id: 'doc-b', path: 'doc-b.md', title: 'Doc B' });
    ws.openTab({ id: 'doc-c', path: 'doc-c.md', title: 'Doc C' });
    ws.setActiveTabId('doc-a');
    ws.setSplitMode('vertical', 'doc-b');

    // User clicks Tab B in TabBar -> Left pane becomes Doc B, Right pane stays Doc B (does not jump to Doc A or C)
    ws.setActiveTabId('doc-b');

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/documents/doc-b']}>
          <Routes>
            <Route path="/documents/:id" element={<EditorPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(html).toContain('data-testid="mock-primary-pane" data-doc-id="doc-b" data-pane-label="Left Pane"');
    expect(html).toContain('data-testid="mock-secondary-pane" data-doc-id="doc-b" data-pane-label="Right Pane"');
  });

  it('preserves the secondary pane tab when opening a new tab at maxOpenTabs limit', () => {
    useWorkspaceStore.setState({ maxOpenTabs: 2 });
    const ws = useWorkspaceStore.getState();
    ws.openTab({ id: 'doc-a', path: 'doc-a.md', title: 'Doc A' });
    ws.openTab({ id: 'doc-b', path: 'doc-b.md', title: 'Doc B' });
    ws.setActiveTabId('doc-a');
    ws.setSplitMode('vertical', 'doc-b');

    // Open Doc C -> should replace Doc A in left pane and keep Doc B in right pane
    ws.openTab({ id: 'doc-c', path: 'doc-c.md', title: 'Doc C' });

    const state = useWorkspaceStore.getState();
    expect(state.tabs.map((t) => t.id)).toContain('doc-c');
    expect(state.tabs.map((t) => t.id)).toContain('doc-b');
    expect(state.tabs).toHaveLength(2);
    expect(state.activeTabId).toBe('doc-c');
    expect(state.secondaryTabId).toBe('doc-b');
    expect(state.splitMode).toBe('vertical');
  });

  it('cleans up secondaryTabId when closeTabsToRight removes the secondary tab', () => {
    const ws = useWorkspaceStore.getState();
    ws.openTab({ id: 'doc-a', path: 'doc-a.md', title: 'Doc A' });
    ws.openTab({ id: 'doc-b', path: 'doc-b.md', title: 'Doc B' });
    // tabs order: [doc-b, doc-a]
    ws.setActiveTabId('doc-b');
    ws.setSplitMode('vertical', 'doc-a');

    ws.closeTabsToRight('doc-b');

    const state = useWorkspaceStore.getState();
    expect(state.tabs.map((t) => t.id)).toEqual(['doc-b']);
    expect(state.splitMode).toBe('none');
    expect(state.secondaryTabId).toBeNull();
  });

  it('renders horizontal split pane badges (T, B, T·B) in TabBar', () => {
    const ws = useWorkspaceStore.getState();
    ws.openTab({ id: 'doc-a', path: 'doc-a.md', title: 'Doc A' });
    ws.openTab({ id: 'doc-b', path: 'doc-b.md', title: 'Doc B' });
    ws.setActiveTabId('doc-a');
    ws.setSplitMode('horizontal', 'doc-a');

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/documents/doc-a']}>
        <TabBar />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="tab-pane-badge-doc-a"');
    expect(html).toContain('>T·B<');
  });

  it('keeps all open tabs mounted in unified container across single-pane and split modes', () => {
    const ws = useWorkspaceStore.getState();
    ws.openTab({ id: 'doc-a', path: 'doc-a.md', title: 'Doc A' });
    ws.openTab({ id: 'doc-b', path: 'doc-b.md', title: 'Doc B' });
    ws.openTab({ id: 'doc-c', path: 'doc-c.md', title: 'Doc C' });
    ws.setActiveTabId('doc-a');
    ws.setSplitMode('vertical', 'doc-b');

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/documents/doc-a']}>
          <Routes>
            <Route path="/documents/*" element={<EditorPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    // Primary pane (order:1), splitter (order:2), secondary pane (order:3), and background tab doc-c all stay mounted in the same container
    expect(html).toContain('data-testid="split-view-container"');
    expect(html).toContain('data-testid="mock-primary-pane" data-doc-id="doc-a" data-pane-label="Left Pane"');
    expect(html).toContain('data-testid="mock-secondary-pane" data-doc-id="doc-b" data-pane-label="Right Pane"');
    expect(html).toContain('data-testid="mock-secondary-pane" data-doc-id="doc-c" data-pane-label=""');
    expect(html).toContain('order:1');
    expect(html).toContain('order:2');
    expect(html).toContain('order:3');
  });

  it('ErrorBoundary resets error state when resetKey changes without requiring remount', () => {
    const boundary = new ErrorBoundary({ children: null, resetKey: '/documents/doc-a' });
    const setStateSpy = vi.spyOn(boundary, 'setState').mockImplementation(() => {});

    // No error -> resetKey change does not call setState
    boundary.state = { hasError: false, error: null };
    boundary.props = { children: null, resetKey: '/documents/doc-b' };
    boundary.componentDidUpdate({ children: null, resetKey: '/documents/doc-a' });
    expect(setStateSpy).not.toHaveBeenCalled();

    // Error active -> resetKey change clears error state
    boundary.state = { hasError: true, error: new Error('boom') };
    boundary.props = { children: null, resetKey: '/documents/doc-c' };
    boundary.componentDidUpdate({ children: null, resetKey: '/documents/doc-b' });
    expect(setStateSpy).toHaveBeenCalledWith({ hasError: false, error: null });
  });

  it('prevents React #185 loops: updateTabMetadata and setBreadcrumbs are referential no-ops when unchanged', () => {
    const ws = useWorkspaceStore.getState();
    ws.openTab({ id: 'doc-a', path: 'notes/a.md', title: 'Doc A' });

    const tabsBefore = useWorkspaceStore.getState().tabs;
    let wsNotifications = 0;
    const unsubWs = useWorkspaceStore.subscribe(() => {
      wsNotifications++;
    });

    // Calling updateTabMetadata with identical values must not notify subscribers or rebuild tabs
    ws.updateTabMetadata('doc-a', { path: 'notes/a.md', title: 'Doc A', is_bundle: false });
    expect(wsNotifications).toBe(0);
    expect(useWorkspaceStore.getState().tabs).toBe(tabsBefore);

    // Calling updateTabMetadata with a real change updates tabs once
    ws.updateTabMetadata('doc-a', { title: 'Doc A Renamed' });
    expect(wsNotifications).toBe(1);
    expect(useWorkspaceStore.getState().tabs[0].title).toBe('Doc A Renamed');
    unsubWs();

    // Same for uiStore.setBreadcrumbs
    const ui = useUIStore.getState();
    const crumbs = [
      { label: 'Workspaces', path: '/' },
      { label: 'Doc A Renamed', isCurrent: true },
    ];
    ui.setBreadcrumbs(crumbs);
    const crumbsRef = useUIStore.getState().breadcrumbs;

    let uiNotifications = 0;
    const unsubUi = useUIStore.subscribe(() => {
      uiNotifications++;
    });

    ui.setBreadcrumbs([
      { label: 'Workspaces', path: '/' },
      { label: 'Doc A Renamed', isCurrent: true },
    ]);
    expect(uiNotifications).toBe(0);
    expect(useUIStore.getState().breadcrumbs).toBe(crumbsRef);
    unsubUi();
  });
});
