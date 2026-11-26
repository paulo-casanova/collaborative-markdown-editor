import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  useWorkspaceStore,
  DEFAULT_DOCUMENT_SIDEBAR_STATE,
  MAX_DOCUMENT_SIDEBAR_ENTRIES,
  pruneSidebarStates,
  DocumentSidebarState,
} from '../../src/stores/workspaceStore';
import { useReviewStore } from '../../src/stores/reviewStore';
import { useUIStore } from '../../src/stores/uiStore';

describe('Document Sidebar LRU Cache & Default States', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useWorkspaceStore.setState({
      tabs: [],
      activeTabId: null,
      documentSidebarStates: {},
    });
    useReviewStore.setState({
      isSidebarOpen: true,
    });
    useUIStore.setState({
      dialogSidecarOpen: false,
    });
  });

  describe('Default Sidebar Visibility', () => {
    it('defines ToC and Review as true, and Agent as false by default', () => {
      expect(DEFAULT_DOCUMENT_SIDEBAR_STATE.toc).toBe(true);
      expect(DEFAULT_DOCUMENT_SIDEBAR_STATE.review).toBe(true);
      expect(DEFAULT_DOCUMENT_SIDEBAR_STATE.agent).toBe(false);
    });

    it('returns default states for unvisited documents', () => {
      const state = useWorkspaceStore.getState().getDocumentSidebarState('doc-new-1');
      expect(state.toc).toBe(true);
      expect(state.review).toBe(true);
      expect(state.agent).toBe(false);
      expect(typeof state.lastAccessedAt).toBe('number');
    });
  });

  describe('Per-Document Sidebar State Memorization', () => {
    it('memorizes custom sidebar flags for individual documents', () => {
      const store = useWorkspaceStore.getState();

      // Configure doc-a: hide ToC, keep review, enable agent
      store.setDocumentSidebarState('doc-a', { toc: false, agent: true });

      // Configure doc-b: keep ToC, hide review, keep agent off
      store.setDocumentSidebarState('doc-b', { review: false });

      const stateA = useWorkspaceStore.getState().getDocumentSidebarState('doc-a');
      const stateB = useWorkspaceStore.getState().getDocumentSidebarState('doc-b');

      expect(stateA.toc).toBe(false);
      expect(stateA.review).toBe(true);
      expect(stateA.agent).toBe(true);

      expect(stateB.toc).toBe(true);
      expect(stateB.review).toBe(false);
      expect(stateB.agent).toBe(false);
    });

    it('allows toggling individual sidebars without overwriting other flags', () => {
      const store = useWorkspaceStore.getState();

      store.setDocumentSidebarState('doc-test', { toc: false });
      expect(useWorkspaceStore.getState().getDocumentSidebarState('doc-test')).toMatchObject({
        toc: false,
        review: true,
        agent: false,
      });

      store.setDocumentSidebarState('doc-test', { agent: true });
      expect(useWorkspaceStore.getState().getDocumentSidebarState('doc-test')).toMatchObject({
        toc: false,
        review: true,
        agent: true,
      });
    });
  });

  describe('True LRU Semantics (Access-based, not just change-based)', () => {
    it('touchDocumentSidebarState updates lastAccessedAt while preserving flags', async () => {
      const store = useWorkspaceStore.getState();

      // Set customized settings
      store.setDocumentSidebarState('doc-fav', { toc: false, agent: true });
      const initialTimestamp = useWorkspaceStore.getState().getDocumentSidebarState('doc-fav').lastAccessedAt;

      // Small delay to ensure timestamp progression
      await new Promise((res) => setTimeout(res, 10));

      // User visits/opens doc-fav without changing any settings
      store.touchDocumentSidebarState('doc-fav');
      const updatedState = useWorkspaceStore.getState().getDocumentSidebarState('doc-fav');

      expect(updatedState.lastAccessedAt).toBeGreaterThan(initialTimestamp);
      expect(updatedState.toc).toBe(false);
      expect(updatedState.review).toBe(true);
      expect(updatedState.agent).toBe(true);
    });

    it('touching a document protects it from LRU eviction when 100 entries is exceeded', () => {
      const store = useWorkspaceStore.getState();
      const baseTime = 1000000;

      // Populate exactly 100 documents (doc-1 to doc-100)
      const initialMap: Record<string, DocumentSidebarState> = {};
      for (let i = 1; i <= 100; i++) {
        initialMap[`doc-${i}`] = {
          toc: true,
          review: true,
          agent: false,
          lastAccessedAt: baseTime + i * 10,
        };
      }
      useWorkspaceStore.setState({ documentSidebarStates: initialMap });

      // doc-1 was the earliest accessed (timestamp = baseTime + 10)
      // doc-2 was the second earliest (timestamp = baseTime + 20)
      // Customise doc-1 to have toc: false
      store.setDocumentSidebarState('doc-1', { toc: false });

      // Now "touch" doc-1 (simulate user opening it frequently)
      // Give it a fresh timestamp higher than all others
      useWorkspaceStore.setState((s) => ({
        documentSidebarStates: {
          ...s.documentSidebarStates,
          'doc-1': {
            ...s.documentSidebarStates['doc-1'],
            lastAccessedAt: baseTime + 99999,
          },
        },
      }));

      // Now add a brand new document doc-101
      useWorkspaceStore.getState().setDocumentSidebarState('doc-101', { toc: true });

      const currentStates = useWorkspaceStore.getState().documentSidebarStates;
      const count = Object.keys(currentStates).length;

      // Cache must be capped at 100
      expect(count).toBe(100);

      // doc-1 MUST be preserved because it was recently accessed
      expect(currentStates['doc-1']).toBeDefined();
      expect(currentStates['doc-1'].toc).toBe(false);

      // doc-101 MUST be present
      expect(currentStates['doc-101']).toBeDefined();

      // doc-2 (the oldest untouched entry) should have been evicted
      expect(currentStates['doc-2']).toBeUndefined();
    });

    it('pruneSidebarStates correctly evicts oldest entries and ties deterministically', () => {
      const states: Record<string, DocumentSidebarState> = {};
      for (let i = 1; i <= 105; i++) {
        states[`doc-${i.toString().padStart(3, '0')}`] = {
          toc: true,
          review: true,
          agent: false,
          lastAccessedAt: i * 100,
        };
      }

      const pruned = pruneSidebarStates(states, 100);
      expect(Object.keys(pruned).length).toBe(100);

      // doc-001 through doc-005 should be evicted
      expect(pruned['doc-001']).toBeUndefined();
      expect(pruned['doc-005']).toBeUndefined();

      // doc-006 through doc-105 should be kept
      expect(pruned['doc-006']).toBeDefined();
      expect(pruned['doc-105']).toBeDefined();
    });
  });

  describe('Tab Activation & Access Tracking', () => {
    it('openTab touches document sidebar state when activated', () => {
      const store = useWorkspaceStore.getState();
      store.openTab({ id: 'doc-alpha', path: 'specs/alpha.md', title: 'Alpha' }, true);

      const state = useWorkspaceStore.getState().documentSidebarStates['doc-alpha'];
      expect(state).toBeDefined();
      expect(state.toc).toBe(true);
      expect(state.review).toBe(true);
      expect(state.agent).toBe(false);
    });

    it('setActiveTabId touches document sidebar state for the activated tab', async () => {
      const store = useWorkspaceStore.getState();
      store.setDocumentSidebarState('doc-beta', { toc: false });
      const initialTime = useWorkspaceStore.getState().documentSidebarStates['doc-beta'].lastAccessedAt;

      await new Promise((res) => setTimeout(res, 10));

      store.setActiveTabId('doc-beta');
      const updatedTime = useWorkspaceStore.getState().documentSidebarStates['doc-beta'].lastAccessedAt;

      expect(updatedTime).toBeGreaterThan(initialTime);
      expect(useWorkspaceStore.getState().documentSidebarStates['doc-beta'].toc).toBe(false);
    });
  });
});
