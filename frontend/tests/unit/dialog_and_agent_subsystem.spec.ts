import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useUIStore } from '../../src/stores/uiStore';
import {
  useDialogStore,
  sortDialogMessages,
  extractLastDialogDocument,
  switchDialogWithDocumentContext,
  resetDialogEventTrackingForTesting,
} from '../../src/stores/dialogStore';
import { useReviewStore } from '../../src/stores/reviewStore';
import * as dialogApi from '../../src/api/dialogs';
import * as reviewApi from '../../src/api/reviews';
import * as documentsApi from '../../src/api/documents';
import { DialogMessage } from '../../src/types/dialog';
import { EditorToolbar } from '../../src/components/editor/EditorToolbar';
import { DialogSidecar } from '../../src/components/dialog/DialogSidecar';
import { computeReplacementChange } from '../../src/utils/diffPatcher';

describe('Dialogs & Local Agent Subsystem (Phase 3)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetDialogEventTrackingForTesting();
    useUIStore.setState({
      dialogSidecarOpen: false,
    });
    useDialogStore.setState({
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
      lastSeenByDialog: {},
      selectedModelByDialog: {},
      defaultSelectedModel: null,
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
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('toggles dialogSidecarOpen correctly in UIStore', () => {
    expect(useUIStore.getState().dialogSidecarOpen).toBe(false);

    useUIStore.getState().toggleDialogSidecar();
    expect(useUIStore.getState().dialogSidecarOpen).toBe(true);

    useUIStore.getState().toggleDialogSidecar();
    expect(useUIStore.getState().dialogSidecarOpen).toBe(false);

    useUIStore.getState().setDialogSidecarOpen(true);
    expect(useUIStore.getState().dialogSidecarOpen).toBe(true);
  });

  it('manages context snapshot attachments in DialogStore', () => {
    expect(useDialogStore.getState().contextSnapshot).toBeNull();

    useDialogStore.getState().setContextSnapshot({
      document_id: 'doc-123',
      document_title: 'architecture.md',
      selected_text: 'export interface AgentConfig',
      line_start: 45,
    });

    const snapshot = useDialogStore.getState().contextSnapshot;
    expect(snapshot).not.toBeNull();
    expect(snapshot?.document_title).toBe('architecture.md');
    expect(snapshot?.selected_text).toBe('export interface AgentConfig');
    expect(snapshot?.line_start).toBe(45);

    useDialogStore.getState().clearContextSnapshot();
    expect(useDialogStore.getState().contextSnapshot).toBeNull();
  });

  it('accumulates streaming token deltas and tool activity in DialogStore', () => {
    expect(useDialogStore.getState().streamingContent).toBe('');
    expect(useDialogStore.getState().activeToolActivity).toBeNull();

    // Simulate incoming token stream frames
    useDialogStore.setState((s) => ({ streamingContent: s.streamingContent + 'Hello' }));
    useDialogStore.setState((s) => ({ streamingContent: s.streamingContent + ' world!' }));
    expect(useDialogStore.getState().streamingContent).toBe('Hello world!');

    // Simulate tool activity event
    useDialogStore.setState({
      activeToolActivity: {
        tool: 'git_log',
        status: 'reading commits',
      },
    });
    expect(useDialogStore.getState().activeToolActivity?.tool).toBe('git_log');
    expect(useDialogStore.getState().activeToolActivity?.status).toBe('reading commits');

    // Simulate diff proposal
    useDialogStore.setState((s) => ({
      diffProposals: [
        ...s.diffProposals,
        {
          id: 'diff-1',
          dialog_id: 'dlg-1',
          diff: '--- a/file\n+++ b/file',
        },
      ],
    }));
    expect(useDialogStore.getState().diffProposals).toHaveLength(1);
    expect(useDialogStore.getState().diffProposals[0].id).toBe('diff-1');
  });

  it('loads and selects dialogs and fetches messages', async () => {
    const mockDialogs = [
      {
        id: 'dlg-1',
        user_id: 'u-1',
        title: 'Project Roadmap Chat',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ];
    const mockMessages = [
      {
        id: 'msg-1',
        dialog_id: 'dlg-1',
        user_id: 'u-1',
        role: 'user' as const,
        content: 'What are the main priorities?',
        created_at: new Date().toISOString(),
      },
    ];

    vi.spyOn(dialogApi, 'fetchDialogs').mockResolvedValue(mockDialogs);
    vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue(mockMessages);

    await useDialogStore.getState().loadDialogs();

    expect(useDialogStore.getState().dialogs).toHaveLength(1);
    expect(useDialogStore.getState().dialogs[0].title).toBe('Project Roadmap Chat');
    expect(useDialogStore.getState().activeDialogId).toBe('dlg-1');
    expect(useDialogStore.getState().messages).toHaveLength(1);
    expect(useDialogStore.getState().messages[0].content).toBe('What are the main priorities?');
  });

  it('renames a dialog and updates local state', async () => {
    useDialogStore.setState({
      dialogs: [
        {
          id: 'dlg-1',
          user_id: 'u-1',
          title: 'Old Title',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      activeDialogId: 'dlg-1',
    });

    vi.spyOn(dialogApi, 'updateDialog').mockResolvedValue({
      id: 'dlg-1',
      user_id: 'u-1',
      title: 'New Architecture Discussion',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    await useDialogStore.getState().renameDialog('dlg-1', 'New Architecture Discussion');

    expect(dialogApi.updateDialog).toHaveBeenCalledWith('dlg-1', 'New Architecture Discussion');
    expect(useDialogStore.getState().dialogs[0].title).toBe('New Architecture Discussion');
  });

  it('sends a prompt message and appends it to state', async () => {
    useDialogStore.setState({ activeDialogId: 'dlg-1' });

    const postedMsg = {
      id: 'msg-user-99',
      dialog_id: 'dlg-1',
      user_id: 'u-1',
      role: 'user' as const,
      content: 'Can you refactor this function?',
      created_at: new Date().toISOString(),
      agent_dispatched: true,
    };

    vi.spyOn(dialogApi, 'postMessage').mockResolvedValue(postedMsg);

    await useDialogStore.getState().sendMessage('Can you refactor this function?');

    expect(dialogApi.postMessage).toHaveBeenCalledWith(
      'dlg-1',
      'Can you refactor this function?',
      undefined,
      'user'
    );
    expect(useDialogStore.getState().messages).toHaveLength(1);
    expect(useDialogStore.getState().messages[0].id).toBe('msg-user-99');
  });

  it('prevents writing and sending prompts when no dialog is selected', async () => {
    useDialogStore.setState({ activeDialogId: null });
    const postSpy = vi.spyOn(dialogApi, 'postMessage');

    // Store level: sendMessage does nothing if no activeDialogId
    await useDialogStore.getState().sendMessage('Hello into the void');
    expect(postSpy).not.toHaveBeenCalled();
    expect(useDialogStore.getState().messages).toHaveLength(0);

    // Component level: render DialogSidecar when activeDialogId is null
    const html = renderToStaticMarkup(React.createElement(DialogSidecar, { documentId: 'doc-test' }));
    expect(html).toContain('disabled=""');
    expect(html).toContain('Select or create a dialog to write a prompt...');
    expect(html).toContain('No Dialog Selected');
    expect(html).toContain('Select or create a dialog to start chatting');
  });

  it('manages agent pairing modal state and queries agent presence', async () => {
    expect(useDialogStore.getState().pairingModalOpen).toBe(false);

    vi.spyOn(dialogApi, 'fetchAgentStatus').mockResolvedValue({
      online: true,
      agent_name: 'WorkstationDaemon',
      connected_at: new Date().toISOString(),
      capabilities: ['ollama', 'bash', 'git'],
    });

    useDialogStore.getState().setPairingModalOpen(true);
    expect(useDialogStore.getState().pairingModalOpen).toBe(true);

    await useDialogStore.getState().refreshAgentStatus();
    expect(useDialogStore.getState().agentStatus.online).toBe(true);
    expect(useDialogStore.getState().agentStatus.agent_name).toBe('WorkstationDaemon');
    expect(useDialogStore.getState().agentStatus.capabilities).toContain('ollama');

    useDialogStore.getState().setPairingModalOpen(false);
    expect(useDialogStore.getState().pairingModalOpen).toBe(false);
  });

  it('supports attaching selected text snapshots and toggling dialog sidecar for Reader Mode', () => {
    useUIStore.getState().setDialogSidecarOpen(false);
    expect(useUIStore.getState().dialogSidecarOpen).toBe(false);

    // Simulate clicking "Ask Agent" on text selection in Reader Mode
    useDialogStore.getState().setContextSnapshot({
      document_id: 'doc-reader-1',
      document_title: 'Specification Document',
      document_path: '/docs/spec.md',
      selected_text: '### Section 3: Agentic Architecture',
    });
    useUIStore.getState().setDialogSidecarOpen(true);

    expect(useUIStore.getState().dialogSidecarOpen).toBe(true);
    expect(useDialogStore.getState().contextSnapshot).toEqual({
      document_id: 'doc-reader-1',
      document_title: 'Specification Document',
      document_path: '/docs/spec.md',
      selected_text: '### Section 3: Agentic Architecture',
    });

    // Clear snapshot after dispatch
    useDialogStore.getState().clearContextSnapshot();
    expect(useDialogStore.getState().contextSnapshot).toBeNull();
  });

  it('supports resetting a dialog to an earlier message via resetDialogToMessage', async () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-1',
      messages: [
        {
          id: 'msg-1',
          dialog_id: 'dlg-1',
          user_id: 'u-1',
          role: 'user',
          content: 'First question',
          created_at: new Date().toISOString(),
        },
        {
          id: 'msg-2',
          dialog_id: 'dlg-1',
          user_id: 'u-1',
          role: 'assistant',
          content: 'First answer',
          created_at: new Date().toISOString(),
        },
        {
          id: 'msg-3',
          dialog_id: 'dlg-1',
          user_id: 'u-1',
          role: 'user',
          content: 'Second question',
          created_at: new Date().toISOString(),
        },
      ],
    });

    vi.spyOn(dialogApi, 'truncateDialog').mockResolvedValue([
      {
        id: 'msg-1',
        dialog_id: 'dlg-1',
        user_id: 'u-1',
        role: 'user',
        content: 'First question',
        created_at: new Date().toISOString(),
      },
      {
        id: 'msg-2',
        dialog_id: 'dlg-1',
        user_id: 'u-1',
        role: 'assistant',
        content: 'First answer',
        created_at: new Date().toISOString(),
      },
    ]);

    await useDialogStore.getState().resetDialogToMessage('msg-2');
    expect(dialogApi.truncateDialog).toHaveBeenCalledWith('dlg-1', 'msg-2', false);
    expect(useDialogStore.getState().messages).toHaveLength(2);
    expect(useDialogStore.getState().messages.map((m) => m.id)).toEqual(['msg-1', 'msg-2']);
  });

  it('supports forking a dialog into a new thread via forkDialog', async () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-1',
      dialogs: [
        {
          id: 'dlg-1',
          user_id: 'u-1',
          title: 'Source Dialog',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    });

    const forkedDialog = {
      id: 'dlg-forked-2',
      user_id: 'u-1',
      title: 'Fork of Source Dialog',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    vi.spyOn(dialogApi, 'forkDialog').mockResolvedValue(forkedDialog);
    vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([]);

    const result = await useDialogStore.getState().forkDialog('msg-2', 'Custom Branch');
    expect(dialogApi.forkDialog).toHaveBeenCalledWith('dlg-1', 'msg-2', 'Custom Branch');
    expect(result?.id).toBe('dlg-forked-2');
    expect(useDialogStore.getState().activeDialogId).toBe('dlg-forked-2');
    expect(useDialogStore.getState().dialogs.some((d) => d.id === 'dlg-forked-2')).toBe(true);
  });

  it('tracks isGenerating state and generatingStartTime while awaiting agent response', async () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-1',
      agentStatus: {
        online: true,
        agent_name: 'LocalGemini',
        connected_at: new Date().toISOString(),
        capabilities: ['gemini'],
      },
    });

    expect(useDialogStore.getState().isGenerating).toBe(false);
    expect(useDialogStore.getState().generatingStartTime).toBeNull();

    vi.spyOn(dialogApi, 'postMessage').mockResolvedValue({
      id: 'msg-gen-1',
      dialog_id: 'dlg-1',
      user_id: 'u-1',
      role: 'user',
      content: 'Hello, please review this file',
      created_at: new Date().toISOString(),
      agent_dispatched: true,
    });

    await useDialogStore.getState().sendMessage('Hello, please review this file');

    expect(useDialogStore.getState().isGenerating).toBe(true);
    expect(useDialogStore.getState().generatingStartTime).not.toBeNull();
    expect(typeof useDialogStore.getState().generatingStartTime).toBe('number');
  });

  it('manages agentActions in DialogStore and updates action statuses', () => {
    expect(useDialogStore.getState().agentActions).toEqual([]);

    // Add direct_edit action
    const action1 = {
      id: 'act-1',
      dialog_id: 'dlg-1',
      document_id: 'doc-1',
      action: 'direct_edit',
      payload: { diff: '--- a/doc.md\n+++ b/doc.md\n@@ -1 +1 @@\n-old\n+new' },
      status: 'pending' as const,
      timestamp: Date.now(),
    };

    // Add add_suggestion action
    const action2 = {
      id: 'act-2',
      dialog_id: 'dlg-1',
      document_id: 'doc-1',
      action: 'add_suggestion',
      payload: { original_text: 'old text', suggested_text: 'new suggestion' },
      status: 'pending' as const,
      timestamp: Date.now(),
    };

    useDialogStore.setState({ agentActions: [action1, action2] });
    expect(useDialogStore.getState().agentActions.length).toBe(2);

    // Mark action1 applied
    useDialogStore.getState().updateAgentActionStatus('act-1', 'applied');
    expect(useDialogStore.getState().agentActions[0].status).toBe('applied');

    // Mark action2 failed
    useDialogStore.getState().updateAgentActionStatus('act-2', 'failed', 'Invalid anchor');
    expect(useDialogStore.getState().agentActions[1].status).toBe('failed');
    expect(useDialogStore.getState().agentActions[1].error).toBe('Invalid anchor');
  });

  it('clears agentActions upon selecting or deleting dialogs', async () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-1',
      agentActions: [
        {
          id: 'act-1',
          dialog_id: 'dlg-1',
          action: 'add_comment',
          payload: { content: 'test comment' },
          status: 'applied',
          timestamp: Date.now(),
        },
      ],
    });

    vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([]);
    await useDialogStore.getState().selectDialog('dlg-2');
    expect(useDialogStore.getState().agentActions).toEqual([]);
  });

  it('preserves comments and suggestions inside context snapshot', () => {
    const comments = [
      { id: 'c-1', author: 'Alice', content: 'Consider refactoring', status: 'OPEN', quote: 'function foo()' },
    ];
    const suggestions = [
      { id: 's-1', author: 'Bob', original_text: 'let a = 1', suggested_text: 'const a = 1', status: 'PENDING' },
    ];

    useDialogStore.getState().setContextSnapshot({
      document_id: 'doc-123',
      document_title: 'test.md',
      comments,
      suggestions,
    });

    const snap = useDialogStore.getState().contextSnapshot;
    expect(snap?.comments).toHaveLength(1);
    expect(snap?.comments[0].content).toBe('Consider refactoring');
    expect(snap?.suggestions).toHaveLength(1);
    expect(snap?.suggestions[0].suggested_text).toBe('const a = 1');
  });

  it('sortDialogMessages enforces prompt-before-response ordering on identical timestamps', () => {
    const messages: DialogMessage[] = [
      {
        id: 'msg-assist-1',
        dialog_id: 'dlg-1',
        role: 'assistant',
        content: 'Assistant answer',
        created_at: '2026-10-29T10:00:00.000Z',
      },
      {
        id: 'msg-user-1',
        dialog_id: 'dlg-1',
        role: 'user',
        content: 'User prompt',
        created_at: '2026-10-29T10:00:00.000Z',
      },
      {
        id: 'msg-assist-0',
        dialog_id: 'dlg-1',
        role: 'assistant',
        content: 'Earlier response',
        created_at: '2026-10-29T09:55:00.000Z',
      },
      {
        id: 'msg-user-2',
        dialog_id: 'dlg-1',
        role: 'user',
        content: 'Follow-up question',
        created_at: '2026-10-29T10:05:00.000Z',
      },
    ];

    const sorted = sortDialogMessages(messages);
    expect(sorted.map((m) => m.id)).toEqual([
      'msg-assist-0',
      'msg-user-1',
      'msg-assist-1',
      'msg-user-2',
    ]);
  });

  it('optimistically displays user prompt immediately when sendMessage is called', async () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-test',
      messages: [],
      agentStatus: {
        online: true,
        agent_name: 'test-agent',
        connected_at: '2026-10-29T10:00:00Z',
        capabilities: ['edit'],
      },
    });

    let resolvePostMessage: (msg: DialogMessage) => void;
    const pendingPromise = new Promise<DialogMessage>((res) => {
      resolvePostMessage = res;
    });

    vi.spyOn(dialogApi, 'postMessage').mockReturnValue(pendingPromise);

    const sendCall = useDialogStore.getState().sendMessage('Summarize this document');

    // Immediately after invocation, the optimistic user message must be present in messages
    const stateDuring = useDialogStore.getState();
    expect(stateDuring.isSending).toBe(true);
    expect(stateDuring.isGenerating).toBe(true);
    expect(stateDuring.messages.length).toBe(1);
    expect(stateDuring.messages[0].role).toBe('user');
    expect(stateDuring.messages[0].content).toBe('Summarize this document');
    expect(stateDuring.messages[0].id).toMatch(/^temp-user-/);

    // Now resolve the server response
    resolvePostMessage!({
      id: 'server-msg-101',
      dialog_id: 'dlg-test',
      role: 'user',
      content: 'Summarize this document',
      created_at: new Date().toISOString(),
      agent_dispatched: true,
    });

    await sendCall;

    const stateAfter = useDialogStore.getState();
    expect(stateAfter.isSending).toBe(false);
    expect(stateAfter.messages.length).toBe(1);
    expect(stateAfter.messages[0].id).toBe('server-msg-101');
    expect(stateAfter.messages[0].content).toBe('Summarize this document');
  });

  it('provides Ask Agent in editor selection context and opens AI sidecar', () => {
    expect(useUIStore.getState().dialogSidecarOpen).toBe(false);
    expect(useDialogStore.getState().contextSnapshot).toBeNull();

    // Trigger Ask Agent context snapshot packaging
    useDialogStore.getState().setContextSnapshot({
      document_id: 'doc-456',
      document_title: 'readme.md',
      document_path: '/docs/readme.md',
      selected_text: '# Installation Guide',
    });
    useUIStore.getState().setDialogSidecarOpen(true);

    expect(useUIStore.getState().dialogSidecarOpen).toBe(true);
    expect(useDialogStore.getState().contextSnapshot).toEqual({
      document_id: 'doc-456',
      document_title: 'readme.md',
      document_path: '/docs/readme.md',
      selected_text: '# Installation Guide',
    });

    // Render EditorToolbar to verify toolbar-ask-agent-btn exists
    const mockEditor: any = {
      state: {
        selection: { empty: false, from: 1, to: 10 },
        doc: { textBetween: () => 'some text' },
      },
      on: () => {},
      off: () => {},
      can: () => ({
        undo: () => false,
        redo: () => false,
        chain: () => ({
          focus: () => ({
            undo: () => ({ run: () => false }),
            redo: () => ({ run: () => false }),
          }),
        }),
      }),
      chain: () => ({
        focus: () => ({
          undo: () => ({ run: () => false }),
          redo: () => ({ run: () => false }),
        }),
      }),
      isActive: () => false,
      getText: () => 'some text in editor',
    };

    const html = renderToStaticMarkup(
      React.createElement(EditorToolbar, {
        editor: mockEditor,
        documentId: 'doc-456',
        documentTitle: 'readme.md',
        documentPath: '/docs/readme.md',
      })
    );

    expect(html).toContain('data-testid="toolbar-ask-agent-btn"');
    expect(html).toContain('Ask your AI agent about selected text');
    expect(html).toContain('data-testid="suggesting-mode-toggle"');
    expect(html).toContain('Direct Editing Mode');
    expect(html).toContain('data-testid="toggle-in-text-reviews-btn"');
    expect(html).toContain('Hide Reviews in Text');
  });

  it('stores line_start in context snapshot when Ask Agent is triggered with editor selection', () => {
    useDialogStore.getState().setContextSnapshot({
      document_id: 'doc-1',
      document_title: 'example.md',
      selected_text: 'const a = 1;',
      line_start: 42,
    });

    const snap = useDialogStore.getState().contextSnapshot;
    expect(snap?.line_start).toBe(42);
    expect(snap?.selected_text).toBe('const a = 1;');
  });

  it('verifies direct edit changes are accurately computed without selection fallback', () => {
    const doc = [
      'Line 1',
      'Line 2: error here',
      'Line 3',
    ].join('\n');

    const change = computeReplacementChange(doc, 'Line 2: error here', 'Line 2: fixed here', 2);
    expect(change).not.toBeNull();
    expect(change?.from).toBe(doc.indexOf('Line 2: error here'));
    expect(change?.insert).toBe('Line 2: fixed here');

    const patched = doc.slice(0, change!.from) + change!.insert + doc.slice(change!.to);
    expect(patched).toContain('Line 2: fixed here');
    expect(patched).not.toContain('error here');
  });

  it('parses markdown formatting in AI assistant responses in the chat view', () => {
    const testDialog = {
      id: 'dlg-md-test',
      user_id: 'u1',
      title: 'Markdown Test Dialog',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      message_count: 2,
    };
    const testMessages: any[] = [
      {
        id: 'm-user',
        dialog_id: 'dlg-md-test',
        user_id: 'u1',
        role: 'user',
        content: 'Show me python code and a list',
        created_at: '2026-10-24T00:00:00Z',
      },
      {
        id: 'm-assistant',
        dialog_id: 'dlg-md-test',
        user_id: 'agent',
        role: 'assistant',
        content: 'Here is **bold** text and code:\n```python\nprint("hello")\n```\n- Item 1\n- Item 2',
        created_at: '2026-10-24T00:00:01Z',
      },
    ];

    useDialogStore.setState({
      activeDialogId: 'dlg-md-test',
      dialogs: [testDialog],
      messages: testMessages,
    });

    const html = renderToStaticMarkup(
      React.createElement(DialogSidecar, {
        documentId: 'doc-1',
        documentTitle: 'test.md',
      })
    );

    expect(html).toContain('data-testid="ai-markdown-parsed"');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<pre><code class="language-python">');
    expect(html).toContain('<li><p>Item 1</p></li>');
  });

  it('renders stop-prompt-btn and cancel-waiting-btn when isGenerating is true', () => {
    const testDialog = {
      id: 'dlg-stop-test',
      user_id: 'u1',
      title: 'Stop Test Dialog',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      message_count: 1,
    };

    useDialogStore.setState({
      activeDialogId: 'dlg-stop-test',
      dialogs: [testDialog],
      messages: [],
      isGenerating: true,
      generatingStartTime: Date.now() - 5000,
      agentStatus: {
        online: true,
        agent_name: 'Local Agent',
        connected_at: new Date().toISOString(),
        capabilities: [],
      },
    });

    const html = renderToStaticMarkup(
      React.createElement(DialogSidecar, {
        documentId: 'doc-1',
        documentTitle: 'test.md',
      })
    );

    // Stop button in composer
    expect(html).toContain('data-testid="stop-prompt-btn"');
    expect(html).not.toContain('data-testid="send-prompt-btn"');

    // Cancel waiting button in thinking banner
    expect(html).toContain('data-testid="cancel-waiting-btn"');
    expect(html).toContain('data-testid="agent-waiting-state"');
  });

  it('stopGeneration calls stopDialogPrompt API and resets isGenerating', async () => {
    const stopSpy = vi.spyOn(dialogApi, 'stopDialogPrompt').mockResolvedValue(undefined);

    const mockWs = {
      readyState: 1, // OPEN
      send: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    useDialogStore.setState({
      activeDialogId: 'dlg-stop-call',
      isGenerating: true,
      generatingStartTime: Date.now(),
      streamingContent: 'Partial generation...',
      activeToolActivity: { tool: 'grep', status: 'running' },
      ws: mockWs,
    });

    await useDialogStore.getState().stopGeneration();

    expect(mockWs.send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'stop_prompt', dialog_id: 'dlg-stop-call' })
    );
    expect(stopSpy).toHaveBeenCalledWith('dlg-stop-call');

    const state = useDialogStore.getState();
    expect(state.isGenerating).toBe(false);
    expect(state.generatingStartTime).toBeNull();
    expect(state.streamingContent).toBe('');
    expect(state.activeToolActivity).toBeNull();
  });

  it('resets isGenerating when agent disconnects (agent_status online: false)', () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-disconnect',
      isGenerating: true,
      generatingStartTime: Date.now(),
      streamingContent: 'Waiting for stream...',
      activeToolActivity: { tool: 'local_git', status: 'executing' },
      agentStatus: {
        online: true,
        agent_name: 'Local Agent',
        connected_at: new Date().toISOString(),
        capabilities: [],
      },
    });

    let onMessageHandler: any;
    const mockWs = {
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
      set onmessage(fn: any) {
        onMessageHandler = fn;
      },
      get onmessage() {
        return onMessageHandler;
      },
    };

    const originalWindow = (global as any).window;
    const originalWs = global.WebSocket;
    (global as any).window = {
      location: { protocol: 'http:', host: 'localhost:18080' },
    };
    (global as any).WebSocket = vi.fn().mockImplementation(() => mockWs);

    try {
      useDialogStore.getState().connectDialogWs('dlg-disconnect');

      // Dispatch agent_status { online: false }
      onMessageHandler({
        data: JSON.stringify({
          type: 'agent_status',
          online: false,
          user_id: 'u1',
        }),
      });

      const state = useDialogStore.getState();
      expect(state.agentStatus.online).toBe(false);
      expect(state.isGenerating).toBe(false);
      expect(state.generatingStartTime).toBeNull();
      expect(state.activeToolActivity).toBeNull();
      expect(state.streamingContent).toBe('');
    } finally {
      global.WebSocket = originalWs;
      (global as any).window = originalWindow;
    }
  });

  it('handles prompt_failed and prompt_stopped WebSocket events', () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-failed',
      isGenerating: true,
      generatingStartTime: Date.now(),
      streamingContent: 'Unfinished content',
      messages: [],
    });

    let onMessageHandler: any;
    const mockWs = {
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
      set onmessage(fn: any) {
        onMessageHandler = fn;
      },
      get onmessage() {
        return onMessageHandler;
      },
    };

    const originalWindow = (global as any).window;
    const originalWs = global.WebSocket;
    (global as any).window = {
      location: { protocol: 'http:', host: 'localhost:18080' },
    };
    (global as any).WebSocket = vi.fn().mockImplementation(() => mockWs);

    try {
      useDialogStore.getState().connectDialogWs('dlg-failed');

      // Dispatch prompt_failed event
      onMessageHandler({
        data: JSON.stringify({
          type: 'prompt_failed',
          dialog_id: 'dlg-failed',
          error: 'Agent disconnected while generating response',
          message: {
            id: 'm-fail-1',
            dialog_id: 'dlg-failed',
            role: 'assistant',
            content: '⚠️ Agent disconnected',
            created_at: new Date().toISOString(),
          },
        }),
      });

      const state = useDialogStore.getState();
      expect(state.isGenerating).toBe(false);
      expect(state.generatingStartTime).toBeNull();
      expect(state.streamingContent).toBe('');
      expect(state.messages.some((m) => m.id === 'm-fail-1')).toBe(true);
    } finally {
      global.WebSocket = originalWs;
      (global as any).window = originalWindow;
    }
  });

  it('reconnects dialog WebSocket with backoff when socket closes', () => {
    vi.useFakeTimers();
    let closeHandler: any;
    let openHandler: any;

    let wsInstanceCount = 0;
    const mockWsInstances: any[] = [];

    const mockWsFactory = () => {
      wsInstanceCount++;
      const instance = {
        readyState: 1,
        send: vi.fn(),
        close: vi.fn(),
        set onopen(fn: any) {
          openHandler = fn;
        },
        get onopen() {
          return openHandler;
        },
        set onclose(fn: any) {
          closeHandler = fn;
        },
        get onclose() {
          return closeHandler;
        },
        set onmessage(fn: any) {},
        get onmessage() {
          return () => {};
        },
        set onerror(fn: any) {},
        get onerror() {
          return () => {};
        },
      };
      mockWsInstances.push(instance);
      return instance;
    };

    const originalWindow = (global as any).window;
    const originalWs = global.WebSocket;
    (global as any).window = {
      location: { protocol: 'http:', host: 'localhost:18080' },
    };
    (global as any).WebSocket = vi.fn().mockImplementation(mockWsFactory);

    try {
      useDialogStore.setState({ activeDialogId: 'dlg-recon' });
      useDialogStore.getState().connectDialogWs('dlg-recon');

      expect(wsInstanceCount).toBe(1);
      expect(useDialogStore.getState().wsStatus).toBe('connecting');

      // Trigger socket open
      if (openHandler) openHandler();
      expect(useDialogStore.getState().wsStatus).toBe('connected');

      // Trigger socket drop
      if (closeHandler) closeHandler();
      expect(useDialogStore.getState().wsStatus).toBe('connecting');

      // Advance timers for backoff delay
      vi.advanceTimersByTime(3000);

      // Verify reconnection occurred
      expect(wsInstanceCount).toBe(2);
    } finally {
      useDialogStore.getState().disconnectDialogWs();
      vi.useRealTimers();
      global.WebSocket = originalWs;
      (global as any).window = originalWindow;
    }
  });

  it('reconcileMessages fetches messages and clears isGenerating if assistant reply exists', async () => {
    const userMsg: DialogMessage = {
      id: 'm-user-1',
      dialog_id: 'dlg-rec',
      user_id: 'u1',
      role: 'user',
      content: 'Explain CRDTs',
      created_at: new Date(Date.now() - 5000).toISOString(),
    };
    const assistantMsg: DialogMessage = {
      id: 'm-asst-1',
      dialog_id: 'dlg-rec',
      user_id: '',
      role: 'assistant',
      content: 'CRDTs allow conflict-free replicated edits.',
      created_at: new Date(Date.now() - 1000).toISOString(),
    };

    vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([userMsg, assistantMsg]);

    useDialogStore.setState({
      activeDialogId: 'dlg-rec',
      isGenerating: true,
      generatingStartTime: Date.now() - 5000,
      messages: [userMsg],
      streamingContent: 'partial...',
      activeToolActivity: { tool: 'search', status: 'done' },
    });

    await useDialogStore.getState().reconcileMessages('dlg-rec');

    const state = useDialogStore.getState();
    expect(state.isGenerating).toBe(false);
    expect(state.generatingStartTime).toBeNull();
    expect(state.streamingContent).toBe('');
    expect(state.activeToolActivity).toBeNull();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1].id).toBe('m-asst-1');
  });

  it('reconcileMessages keeps isGenerating true if no assistant reply has arrived yet', async () => {
    const userMsg: DialogMessage = {
      id: 'm-user-2',
      dialog_id: 'dlg-rec-pending',
      user_id: 'u1',
      role: 'user',
      content: 'Thinking in progress...',
      created_at: new Date().toISOString(),
    };

    vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([userMsg]);

    useDialogStore.setState({
      activeDialogId: 'dlg-rec-pending',
      isGenerating: true,
      generatingStartTime: Date.now() - 2000,
      messages: [userMsg],
    });

    await useDialogStore.getState().reconcileMessages('dlg-rec-pending');

    const state = useDialogStore.getState();
    expect(state.isGenerating).toBe(true);
    expect(state.generatingStartTime).not.toBeNull();
    expect(state.messages).toHaveLength(1);
  });

  it('times out pending prompt after timeout period and appends visible error message', async () => {
    vi.useFakeTimers();

    const { startPendingPromptPolling, stopPendingPromptPolling, PROMPT_TIMEOUT_MS } = await import('../../src/stores/dialogStore');

    const pastTime = Date.now() - (PROMPT_TIMEOUT_MS + 5000);
    const userMsg: DialogMessage = {
      id: 'm-user-timeout',
      dialog_id: 'dlg-timeout',
      user_id: 'u1',
      role: 'user',
      content: 'Slow task that hangs',
      created_at: new Date(pastTime).toISOString(),
    };

    vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([userMsg]);

    useDialogStore.setState({
      activeDialogId: 'dlg-timeout',
      isGenerating: true,
      generatingStartTime: pastTime,
      lastActivityTime: pastTime,
      messages: [userMsg],
      agentStatus: { online: true, agent_name: 'TestAgent', connected_at: null, capabilities: [] },
    });

    // Start fallback prompt polling
    startPendingPromptPolling('dlg-timeout');

    // Advance by polling interval (3000ms)
    await vi.advanceTimersByTimeAsync(3500);

    const state = useDialogStore.getState();
    expect(state.isGenerating).toBe(false);
    expect(state.generatingStartTime).toBeNull();
    const timeoutMsg = state.messages.find((m) => m.content.includes('Request Timed Out'));
    expect(timeoutMsg).toBeDefined();
    expect(timeoutMsg?.role).toBe('assistant');

    stopPendingPromptPolling();
    vi.useRealTimers();
  });

  it('keeps waiting and does not time out while agent is actively streaming tokens', async () => {
    vi.useFakeTimers();

    const { startPendingPromptPolling, stopPendingPromptPolling, PROMPT_TIMEOUT_MS } = await import('../../src/stores/dialogStore');

    // Started a long time ago, but recent token stream activity just arrived
    const startedAt = Date.now() - (PROMPT_TIMEOUT_MS + 60000); // 11 mins ago
    const recentActivity = Date.now() - 5000; // 5s ago
    const userMsg: DialogMessage = {
      id: 'm-user-active',
      dialog_id: 'dlg-active',
      user_id: 'u1',
      role: 'user',
      content: 'Long running task with continuous streaming',
      created_at: new Date(startedAt).toISOString(),
    };

    vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([userMsg]);

    useDialogStore.setState({
      activeDialogId: 'dlg-active',
      isGenerating: true,
      generatingStartTime: startedAt,
      lastActivityTime: recentActivity,
      messages: [userMsg],
      agentStatus: { online: true, agent_name: 'LongTaskAgent', connected_at: null, capabilities: [] },
    });

    startPendingPromptPolling('dlg-active');

    // Advance by polling interval (3000ms)
    await vi.advanceTimersByTimeAsync(3500);

    const state = useDialogStore.getState();
    // Still generating because agent was recently active!
    expect(state.isGenerating).toBe(true);
    expect(state.generatingStartTime).toBe(startedAt);
    expect(state.messages.some((m) => m.content.includes('Request Timed Out'))).toBe(false);

    stopPendingPromptPolling();
    vi.useRealTimers();
  });

  it('renders dialog-ws-disconnected-badge and polling text in DialogSidecar when socket is disconnected', () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-offline-ui',
      dialogs: [
        {
          id: 'dlg-offline-ui',
          user_id: 'u1',
          title: 'Offline Test Thread',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      wsStatus: 'disconnected',
      isGenerating: true,
      generatingStartTime: Date.now() - 4000,
      messages: [],
      agentStatus: { online: true, agent_name: 'LocalAgent', connected_at: null, capabilities: [] },
    });

    const html = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(html).toContain('data-testid="dialog-ws-disconnected-badge"');
    expect(html).toContain('Disconnected');
    expect(html).toContain('stream disconnected, polling...');
  });

  it('renders resizable DialogSidecar with custom width and resizer handle', () => {
    useUIStore.getState().setDialogSidecarWidth(500);

    const html = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(html).toContain('data-testid="dialog-sidecar"');
    expect(html).toContain('data-testid="dialog-sidecar-resizer"');
    expect(html).toContain('width:500px');
    expect(html).toContain('cursor-col-resize');
  });

  it('formats elapsed time appropriately for seconds and minutes', async () => {
    const { formatElapsedTime } = await import('../../src/components/dialog/DialogSidecar');
    expect(formatElapsedTime(0)).toBe('0s');
    expect(formatElapsedTime(45)).toBe('45s');
    expect(formatElapsedTime(60)).toBe('1m 00s');
    expect(formatElapsedTime(85)).toBe('1m 25s');
    expect(formatElapsedTime(185)).toBe('3m 05s');
  });

  it('updateAgentActionStatus never downgrades an already applied action to failed', () => {
    const action: AgentAction = {
      id: 'act-applied-protect',
      dialog_id: 'dlg-1',
      document_id: 'doc-1',
      action: 'direct_edit',
      payload: { original_text: 'Old', replacement_text: 'New' },
      status: 'pending',
      timestamp: Date.now(),
    };

    useDialogStore.setState({ agentActions: [action] });
    // First mark applied
    useDialogStore.getState().updateAgentActionStatus('act-applied-protect', 'applied');
    expect(useDialogStore.getState().agentActions[0].status).toBe('applied');

    // Attempt to downgrade to failed (e.g. from a background tab's failure)
    useDialogStore.getState().updateAgentActionStatus('act-applied-protect', 'failed', 'Target replacement text not found in document');
    // Status must remain 'applied'
    expect(useDialogStore.getState().agentActions[0].status).toBe('applied');
    expect(useDialogStore.getState().agentActions[0].error).toBeUndefined();
  });

  it('renders toggle-code-wrap-btn and toggles code wrapping mode in DialogSidecar', () => {
    useUIStore.getState().setAgentCodeWrap(false);
    expect(useUIStore.getState().agentCodeWrap).toBe(false);

    useDialogStore.setState({
      activeDialogId: 'dlg-wrap-test',
      dialogs: [{ id: 'dlg-wrap-test', title: 'Test Wrap', document_id: 'doc-1', created_at: '', updated_at: '' }],
      messages: [{ id: 'm1', dialog_id: 'dlg-wrap-test', user_id: '', role: 'assistant', content: '```js\nconst x = 1;\n```', created_at: new Date().toISOString() }],
    });

    const html1 = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(html1).toContain('data-testid="toggle-code-wrap-btn"');
    expect(html1).toContain('overflow-x-auto');
    expect(html1).toContain('overflow-x-hidden');
    expect(html1).toContain('whitespace-pre');

    useUIStore.getState().toggleAgentCodeWrap();
    expect(useUIStore.getState().agentCodeWrap).toBe(true);

    const html2 = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(html2).toContain('whitespace-pre-wrap');
    expect(html2).toContain('break-words');

    // Reset back to default false
    useUIStore.getState().setAgentCodeWrap(false);
  });

  it('sets hasMoreEarlierMessages in selectDialog when 50 messages are returned', async () => {
    const mock50: DialogMessage[] = Array.from({ length: 50 }, (_, i) => ({
      id: `msg-${i + 1}`,
      dialog_id: 'dlg-pagination',
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Message ${i + 1}`,
      created_at: new Date(Date.now() + i * 1000).toISOString(),
    }));

    const fetchSpy = vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue(mock50);

    await useDialogStore.getState().selectDialog('dlg-pagination');

    expect(fetchSpy).toHaveBeenCalledWith('dlg-pagination', 50);
    expect(useDialogStore.getState().messages.length).toBe(50);
    expect(useDialogStore.getState().hasMoreEarlierMessages).toBe(true);

    fetchSpy.mockRestore();
  });

  it('loadEarlierMessages fetches messages before oldest message id and prepends them', async () => {
    const existingMessages: DialogMessage[] = [
      { id: 'msg-51', dialog_id: 'dlg-p2', role: 'user', content: 'Message 51', created_at: '2026-01-01T10:00:00Z' },
      { id: 'msg-52', dialog_id: 'dlg-p2', role: 'assistant', content: 'Message 52', created_at: '2026-01-01T10:01:00Z' },
    ];

    useDialogStore.setState({
      activeDialogId: 'dlg-p2',
      messages: existingMessages,
      hasMoreEarlierMessages: true,
      isLoadingEarlier: false,
    });

    const earlierMessages: DialogMessage[] = [
      { id: 'msg-49', dialog_id: 'dlg-p2', role: 'user', content: 'Message 49', created_at: '2026-01-01T09:58:00Z' },
      { id: 'msg-50', dialog_id: 'dlg-p2', role: 'assistant', content: 'Message 50', created_at: '2026-01-01T09:59:00Z' },
    ];

    const fetchSpy = vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue(earlierMessages);

    await useDialogStore.getState().loadEarlierMessages();

    expect(fetchSpy).toHaveBeenCalledWith('dlg-p2', 50, 'msg-51');
    const storeMsgs = useDialogStore.getState().messages;
    expect(storeMsgs.length).toBe(4);
    expect(storeMsgs[0].id).toBe('msg-49');
    expect(storeMsgs[1].id).toBe('msg-50');
    expect(storeMsgs[2].id).toBe('msg-51');
    expect(storeMsgs[3].id).toBe('msg-52');
    // Returned 2 (< 50), so hasMoreEarlierMessages should be false
    expect(useDialogStore.getState().hasMoreEarlierMessages).toBe(false);

    fetchSpy.mockRestore();
  });

  it('reconcileMessages preserves earlier messages loaded through pagination instead of discarding them', async () => {
    const pagedMessages: DialogMessage[] = [
      { id: 'msg-1', dialog_id: 'dlg-p3', role: 'user', content: 'Old message 1', created_at: '2026-01-01T08:00:00Z' },
      { id: 'msg-2', dialog_id: 'dlg-p3', role: 'assistant', content: 'Old message 2', created_at: '2026-01-01T08:01:00Z' },
      { id: 'msg-51', dialog_id: 'dlg-p3', role: 'user', content: 'Recent prompt', created_at: '2026-01-01T12:00:00Z' },
    ];

    useDialogStore.setState({
      activeDialogId: 'dlg-p3',
      messages: pagedMessages,
      isGenerating: true,
    });

    // Backend returns the latest 50 messages, which does not contain msg-1 or msg-2, but contains new msg-52
    const latestBatch: DialogMessage[] = [
      { id: 'msg-51', dialog_id: 'dlg-p3', role: 'user', content: 'Recent prompt', created_at: '2026-01-01T12:00:00Z' },
      { id: 'msg-52', dialog_id: 'dlg-p3', role: 'assistant', content: 'Recent answer', created_at: '2026-01-01T12:01:00Z' },
    ];

    const fetchSpy = vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue(latestBatch);

    await useDialogStore.getState().reconcileMessages('dlg-p3');

    const updated = useDialogStore.getState().messages;
    // msg-1 and msg-2 must still exist!
    expect(updated.some((m) => m.id === 'msg-1')).toBe(true);
    expect(updated.some((m) => m.id === 'msg-2')).toBe(true);
    expect(updated.some((m) => m.id === 'msg-51')).toBe(true);
    expect(updated.some((m) => m.id === 'msg-52')).toBe(true);
    expect(useDialogStore.getState().isGenerating).toBe(false);

    fetchSpy.mockRestore();
  });

  it('renders earlier-messages-banner and load buttons in DialogSidecar when hasMoreEarlierMessages is true', () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-render-test',
      dialogs: [{ id: 'dlg-render-test', title: 'Render Test', document_id: 'doc-1', created_at: '', updated_at: '' }],
      messages: [
        { id: 'm51', dialog_id: 'dlg-render-test', user_id: '', role: 'user', content: 'Latest prompt', created_at: new Date().toISOString() },
      ],
      hasMoreEarlierMessages: true,
      isLoadingEarlier: false,
    });

    const html = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(html).toContain('data-testid="earlier-messages-banner"');
    expect(html).toContain('data-testid="load-earlier-messages-btn"');
    expect(html).toContain('data-testid="load-all-messages-btn"');
    expect(html).toContain('Load earlier');
    expect(html).toContain('Load all');
  });

  it('does not violate React Rules of Hooks (React error #300) when activeDialogId transitions to null', () => {
    // 1. Initial render with active dialog
    useDialogStore.setState({
      activeDialogId: 'dlg-hook-test',
      dialogs: [{ id: 'dlg-hook-test', title: 'Hook Test', document_id: 'doc-1', created_at: '', updated_at: '' }],
      messages: [
        { id: 'm1', dialog_id: 'dlg-hook-test', user_id: '', role: 'user', content: 'Prompt in dialog', created_at: new Date().toISOString() },
      ],
    });
    const htmlWithDialog = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(htmlWithDialog).toContain('Prompt in dialog');

    // 2. Dialog is cleared / removed (e.g. dialog deleted or connection dropped)
    useDialogStore.setState({
      activeDialogId: null,
      messages: [],
    });
    const htmlWithoutDialog = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(htmlWithoutDialog).toContain('data-testid="no-dialog-selected-state"');

    // 3. Re-select dialog
    useDialogStore.setState({
      activeDialogId: 'dlg-hook-test',
      dialogs: [{ id: 'dlg-hook-test', title: 'Hook Test', document_id: 'doc-1', created_at: '', updated_at: '' }],
      messages: [
        { id: 'm1', dialog_id: 'dlg-hook-test', user_id: '', role: 'user', content: 'Prompt in dialog', created_at: new Date().toISOString() },
      ],
    });
    const htmlReselected = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(htmlReselected).toContain('Prompt in dialog');
  });

  it('ensures DialogSidecar does not contain React hooks conditionally placed inside JSX', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/components/dialog/DialogSidecar.tsx'),
      'utf-8'
    );

    // Verify there are no React.useMemo calls inside JSX or conditional expressions
    expect(source).not.toMatch(/React\.useMemo/);
    expect(source).not.toMatch(/activeDialogId\s*&&\s*currentDialog\s*&&\s*useMemo/);
  });

  it('preserves running state, timer, and streaming buffer when switching away and back between dialogs', async () => {
    const startTs = Date.now() - 12_000;
    useDialogStore.setState({
      dialogs: [
        { id: 'dlg-a', user_id: 'u-1', title: 'Chat A', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
        { id: 'dlg-b', user_id: 'u-1', title: 'Chat B', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      ],
      activeDialogId: 'dlg-a',
      isGenerating: true,
      generatingStartTime: startTs,
      lastActivityTime: startTs + 5_000,
      streamingContent: 'Partial answer...',
      activeToolActivity: { tool: 'search', status: 'running' },
      pendingDialogs: {
        'dlg-a': {
          startedAt: startTs,
          lastActivityAt: startTs + 5_000,
          streamingContent: 'Partial answer...',
          activeToolActivity: { tool: 'search', status: 'running' },
        },
      },
    });

    const stopSpy = vi.spyOn(dialogApi, 'stopDialogPrompt');
    vi.spyOn(dialogApi, 'fetchMessages').mockImplementation(async (id: string) => {
      if (id === 'dlg-a') {
        return [
          {
            id: 'msg-a1',
            dialog_id: 'dlg-a',
            user_id: 'u-1',
            role: 'user',
            content: 'Still working?',
            created_at: new Date(startTs).toISOString(),
          },
        ];
      }
      return [
        {
          id: 'msg-b1',
          dialog_id: 'dlg-b',
          user_id: 'u-1',
          role: 'assistant',
          content: 'Done in B',
          created_at: '2026-01-01T00:01:00Z',
        },
      ];
    });

    // Switch to Chat B
    await useDialogStore.getState().selectDialog('dlg-b');
    expect(stopSpy).not.toHaveBeenCalled();
    expect(useDialogStore.getState().activeDialogId).toBe('dlg-b');
    expect(useDialogStore.getState().isGenerating).toBe(false);
    expect(useDialogStore.getState().pendingDialogs['dlg-a']).toBeDefined();
    expect(useDialogStore.getState().pendingDialogs['dlg-a'].startedAt).toBe(startTs);

    // Switch back to Chat A while it is still running
    await useDialogStore.getState().selectDialog('dlg-a');
    expect(useDialogStore.getState().activeDialogId).toBe('dlg-a');
    expect(useDialogStore.getState().isGenerating).toBe(true);
    expect(useDialogStore.getState().generatingStartTime).toBe(startTs);
    expect(useDialogStore.getState().streamingContent).toBe('Partial answer...');
    expect(useDialogStore.getState().activeToolActivity).toEqual({ tool: 'search', status: 'running' });

    // Clean up polling timer
    useDialogStore.getState().disconnectDialogWs();
  });

  it('tracks background dialog_activity as unread and clears unread when selecting that dialog', async () => {
    const mockSockets: any[] = [];
    const origWindow = (globalThis as any).window;
    const origWS = (globalThis as any).WebSocket;

    class FakeWS {
      static OPEN = 1;
      static CLOSED = 3;
      static CLOSING = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: ((e: any) => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        mockSockets.push(this);
      }
      send = vi.fn();
      close = vi.fn();
    }

    (globalThis as any).window = {
      location: { protocol: 'http:', host: 'localhost:8080' },
    };
    (globalThis as any).WebSocket = FakeWS;

    try {
      vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([
        {
          id: 'msg-b-reply',
          dialog_id: 'dlg-b',
          user_id: 'u-1',
          role: 'assistant',
          content: 'Finished response in B',
          created_at: '2026-01-01T00:05:00Z',
        },
      ]);

      useDialogStore.setState({
        dialogs: [
          { id: 'dlg-a', user_id: 'u-1', title: 'Chat A', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
          { id: 'dlg-b', user_id: 'u-1', title: 'Chat B', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', is_generating: true },
        ],
        activeDialogId: 'dlg-a',
        pendingDialogs: {
          'dlg-b': {
            startedAt: Date.now() - 5_000,
            lastActivityAt: Date.now() - 5_000,
            streamingContent: '',
            activeToolActivity: null,
          },
        },
        lastSeenByDialog: {
          'dlg-b': { messageId: 'msg-b-user', timestamp: new Date('2026-01-01T00:04:00Z').getTime() },
        },
      });

      useDialogStore.getState().connectDialogWs('dlg-a');
      expect(mockSockets).toHaveLength(1);

      // Server sends connected snapshot confirming dlg-b is running
      mockSockets[0].onmessage?.({
        data: JSON.stringify({
          type: 'connected',
          dialog_id: 'dlg-a',
          is_generating: false,
          pending_dialogs: {
            'dlg-b': { started_at: 1700000000000, last_activity_at: 1700000001000 },
          },
        }),
      });
      expect(useDialogStore.getState().pendingDialogs['dlg-b']?.startedAt).toBe(1700000000000);

      // Background prompt finishes on dlg-b while user is still viewing dlg-a
      mockSockets[0].onmessage?.({
        data: JSON.stringify({
          type: 'dialog_activity',
          dialog_id: 'dlg-b',
          event: 'prompt_complete',
          is_generating: false,
          last_message_id: 'msg-b-reply',
          last_message_role: 'assistant',
          last_message_at: '2026-01-01T00:05:00Z',
        }),
      });

      expect(useDialogStore.getState().pendingDialogs['dlg-b']).toBeUndefined();
      expect(useDialogStore.getState().unreadCounts['dlg-b']).toBe(1);

      // Switching to dlg-b clears its unread indicator
      await useDialogStore.getState().selectDialog('dlg-b');
      expect(useDialogStore.getState().unreadCounts['dlg-b']).toBeUndefined();
      expect(useDialogStore.getState().lastSeenByDialog['dlg-b']?.messageId).toBe('msg-b-reply');
    } finally {
      useDialogStore.getState().disconnectDialogWs();
      (globalThis as any).window = origWindow;
      (globalThis as any).WebSocket = origWS;
    }
  });

  it('hydrates running and unread indicators from loadDialogs without falsely flagging baseline history', async () => {
    const startTs = Date.now() - 8_000;
    useDialogStore.setState({
      activeDialogId: 'dlg-active',
      lastSeenByDialog: {
        'dlg-updated': {
          messageId: 'msg-old',
          timestamp: new Date('2026-01-01T00:01:00Z').getTime(),
          messageCount: 1,
        },
      },
    });

    vi.spyOn(dialogApi, 'fetchDialogs').mockResolvedValue([
      {
        id: 'dlg-active',
        user_id: 'u-1',
        title: 'Active',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:02:00Z',
        message_count: 2,
        last_message_id: 'msg-a2',
        last_message_at: '2026-01-01T00:02:00Z',
        is_generating: false,
      },
      {
        id: 'dlg-updated',
        user_id: 'u-1',
        title: 'Has New Reply',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:05:00Z',
        message_count: 2,
        last_message_id: 'msg-new',
        last_message_role: 'assistant',
        last_message_at: '2026-01-01T00:05:00Z',
        is_generating: false,
      },
      {
        id: 'dlg-running',
        user_id: 'u-1',
        title: 'Still Running',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:06:00Z',
        message_count: 1,
        last_message_id: 'msg-r1',
        last_message_role: 'user',
        last_message_at: '2026-01-01T00:06:00Z',
        is_generating: true,
        generating_started_at: startTs,
      },
    ]);

    await useDialogStore.getState().loadDialogs();

    const state = useDialogStore.getState();
    expect(state.unreadCounts['dlg-updated']).toBe(1);
    expect(state.unreadCounts['dlg-active']).toBeUndefined();
    // Newly discovered dialog without prior lastSeen is baselined rather than falsely marked unread
    expect(state.unreadCounts['dlg-running']).toBeUndefined();
    expect(state.pendingDialogs['dlg-running']?.startedAt).toBe(startTs);
  });

  it('renders running and unread indicators in DialogSidecar selector button and dropdown list', () => {
    const startTs = Date.now() - 4_000;
    useDialogStore.setState({
      activeDialogId: 'dlg-1',
      dialogs: [
        { id: 'dlg-1', user_id: 'u-1', title: 'Current Chat', created_at: '', updated_at: '' },
        { id: 'dlg-2', user_id: 'u-1', title: 'Background Running', created_at: '', updated_at: '', is_generating: true },
        { id: 'dlg-3', user_id: 'u-1', title: 'Unread Reply', created_at: '', updated_at: '' },
      ],
      pendingDialogs: {
        'dlg-2': {
          startedAt: startTs,
          lastActivityAt: startTs,
          streamingContent: '',
          activeToolActivity: null,
        },
      },
      unreadCounts: {
        'dlg-3': 2,
      },
    });

    const html = renderToStaticMarkup(
      React.createElement(DialogSidecar, { initialDropdownOpen: true })
    );

    // Closed-button summary badges for background running + unread dialogs
    expect(html).toContain('data-testid="dialog-selector-other-running"');
    expect(html).toContain('data-testid="dialog-selector-other-unread"');

    // Per-dialog badges inside dropdown menu
    expect(html).toContain('data-testid="dialog-running-indicator-dlg-2"');
    expect(html).toContain('data-testid="dialog-running-badge-dlg-2"');
    expect(html).toContain('Running');
    expect(html).toContain('data-testid="dialog-unread-dot-dlg-3"');
    expect(html).toContain('data-testid="dialog-unread-indicator-dlg-3"');
    expect(html).toContain('2 new');
  });

  it('shows multiple simultaneously running requests in the combo box and summary badge', () => {
    const now = Date.now();
    useDialogStore.setState({
      activeDialogId: 'dlg-1',
      isGenerating: true,
      generatingStartTime: now - 15_000,
      dialogs: [
        { id: 'dlg-1', user_id: 'u-1', title: 'Active Running Chat', created_at: '', updated_at: '', is_generating: true },
        { id: 'dlg-2', user_id: 'u-1', title: 'Second Running Chat', created_at: '', updated_at: '', is_generating: true },
        { id: 'dlg-3', user_id: 'u-1', title: 'Third Running Chat', created_at: '', updated_at: '', is_generating: true },
        { id: 'dlg-4', user_id: 'u-1', title: 'Idle Unread Chat', created_at: '', updated_at: '', is_generating: false },
      ],
      pendingDialogs: {
        'dlg-1': { startedAt: now - 15_000, lastActivityAt: now - 10_000, streamingContent: '', activeToolActivity: null },
        'dlg-2': { startedAt: now - 8_000, lastActivityAt: now - 8_000, streamingContent: '', activeToolActivity: null },
        'dlg-3': { startedAt: now - 3_000, lastActivityAt: now - 3_000, streamingContent: '', activeToolActivity: null },
      },
      unreadCounts: {
        'dlg-4': 1,
      },
    });

    const html = renderToStaticMarkup(
      React.createElement(DialogSidecar, { initialDropdownOpen: true })
    );

    // Closed combo box button shows active spinner + "2" other running + "1" unread
    expect(html).toContain('data-testid="dialog-selector-active-running"');
    expect(html).toMatch(/data-testid="dialog-selector-other-running"[^>]*>.*<span>2<\/span>/);
    expect(html).toMatch(/data-testid="dialog-selector-other-unread"[^>]*>.*<span>1<\/span>/);

    // All three running dialogs show running indicators & badges in the dropdown
    expect(html).toContain('data-testid="dialog-running-indicator-dlg-1"');
    expect(html).toContain('data-testid="dialog-running-badge-dlg-1"');
    expect(html).toContain('data-testid="dialog-running-indicator-dlg-2"');
    expect(html).toContain('data-testid="dialog-running-badge-dlg-2"');
    expect(html).toContain('data-testid="dialog-running-indicator-dlg-3"');
    expect(html).toContain('data-testid="dialog-running-badge-dlg-3"');

    // Non-running dialog does not show a running indicator, only its unread indicator
    expect(html).not.toContain('data-testid="dialog-running-indicator-dlg-4"');
    expect(html).toContain('data-testid="dialog-unread-indicator-dlg-4"');
  });

  it('allows switching away from a running chat, coming back to see timer & Stop button, and canceling only that chat', async () => {
    const startA = Date.now() - 25_000;
    const startC = Date.now() - 10_000;

    useDialogStore.setState({
      dialogs: [
        { id: 'dlg-a', user_id: 'u-1', title: 'Chat A', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', is_generating: true },
        { id: 'dlg-b', user_id: 'u-1', title: 'Chat B', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', is_generating: false },
        { id: 'dlg-c', user_id: 'u-1', title: 'Chat C', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', is_generating: true },
      ],
      activeDialogId: 'dlg-a',
      isGenerating: true,
      generatingStartTime: startA,
      lastActivityTime: startA,
      streamingContent: '',
      pendingDialogs: {
        'dlg-a': { startedAt: startA, lastActivityAt: startA, streamingContent: '', activeToolActivity: null },
        'dlg-c': { startedAt: startC, lastActivityAt: startC, streamingContent: '', activeToolActivity: null },
      },
      agentStatus: {
        online: true,
        agent_name: 'LocalAgent',
        connected_at: new Date().toISOString(),
        capabilities: [],
      },
    });

    const stopSpy = vi.spyOn(dialogApi, 'stopDialogPrompt').mockResolvedValue();
    vi.spyOn(dialogApi, 'fetchMessages').mockImplementation(async (id: string) => {
      if (id === 'dlg-a') {
        return [
          {
            id: 'msg-a-user',
            dialog_id: 'dlg-a',
            user_id: 'u-1',
            role: 'user',
            content: 'Long running task in A',
            created_at: new Date(startA).toISOString(),
          },
        ];
      }
      return [
        {
          id: 'msg-b-done',
          dialog_id: 'dlg-b',
          user_id: 'u-1',
          role: 'assistant',
          content: 'Idle chat B',
          created_at: '2026-01-01T00:00:10Z',
        },
      ];
    });

    // 1. Switch from running Chat A to idle Chat B
    await useDialogStore.getState().selectDialog('dlg-b');
    expect(stopSpy).not.toHaveBeenCalled();
    expect(useDialogStore.getState().isGenerating).toBe(false);
    expect(useDialogStore.getState().pendingDialogs['dlg-a']).toBeDefined();
    expect(useDialogStore.getState().pendingDialogs['dlg-c']).toBeDefined();

    const htmlInB = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(htmlInB).not.toContain('data-testid="agent-waiting-state"');
    expect(htmlInB).not.toContain('data-testid="stop-prompt-btn"');
    expect(htmlInB).toMatch(/data-testid="dialog-selector-other-running"[^>]*>.*<span>2<\/span>/);

    // 2. Switch back to Chat A — waiting timer and Stop buttons must reappear
    await useDialogStore.getState().selectDialog('dlg-a');
    expect(useDialogStore.getState().isGenerating).toBe(true);
    expect(useDialogStore.getState().generatingStartTime).toBe(startA);

    const htmlBackInA = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(htmlBackInA).toContain('data-testid="agent-waiting-state"');
    expect(htmlBackInA).toContain('data-testid="cancel-waiting-btn"');
    expect(htmlBackInA).toContain('data-testid="stop-prompt-btn"');

    // 3. Cancel the running request in Chat A
    await useDialogStore.getState().stopGeneration();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).toHaveBeenCalledWith('dlg-a');
    expect(useDialogStore.getState().isGenerating).toBe(false);
    expect(useDialogStore.getState().pendingDialogs['dlg-a']).toBeUndefined();
    // Chat C must still remain running untouched
    expect(useDialogStore.getState().pendingDialogs['dlg-c']?.startedAt).toBe(startC);

    const htmlAfterStop = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(htmlAfterStop).not.toContain('data-testid="agent-waiting-state"');
    expect(htmlAfterStop).not.toContain('data-testid="stop-prompt-btn"');
    expect(htmlAfterStop).toContain('data-testid="send-prompt-btn"');
    // Only Chat C remains running in the background now
    expect(htmlAfterStop).toMatch(/data-testid="dialog-selector-other-running"[^>]*>.*<span>1<\/span>/);

    useDialogStore.getState().disconnectDialogWs();
  });

  it('extracts last document context from dialog metadata or falls back to latest message snapshot', () => {
    // 1. Authoritative backend metadata takes priority
    const fromMeta = extractLastDialogDocument({
      id: 'dlg-1',
      user_id: 'u-1',
      title: 'Doc Chat',
      created_at: '',
      updated_at: '',
      last_document_id: 'doc-live-uuid',
      last_document_path: 'docs/spec.md',
      last_document_title: 'Spec',
    });
    expect(fromMeta).toEqual({
      documentId: 'doc-live-uuid',
      documentPath: 'docs/spec.md',
      documentTitle: 'Spec',
    });

    // 2. Explicit null from backend (no document or deleted) does NOT fall back to stale message snapshot
    const deletedDoc = extractLastDialogDocument(
      {
        id: 'dlg-deleted',
        user_id: 'u-1',
        title: 'Deleted Doc Chat',
        created_at: '',
        updated_at: '',
        last_document_id: null,
      },
      [
        {
          id: 'm1',
          dialog_id: 'dlg-deleted',
          user_id: 'u-1',
          role: 'user',
          content: 'Old doc',
          context_snapshot: { document_id: 'doc-gone' },
          created_at: '2026-01-01T00:00:00Z',
        },
      ]
    );
    expect(deletedDoc).toBeNull();

    // 3. When last_document_id is undefined, falls back to most recent message with document context (ignoring empty assistant reply)
    const fromMessages = extractLastDialogDocument(
      {
        id: 'dlg-2',
        user_id: 'u-1',
        title: 'Fallback Chat',
        created_at: '',
        updated_at: '',
      },
      [
        {
          id: 'm1',
          dialog_id: 'dlg-2',
          user_id: 'u-1',
          role: 'user',
          content: 'First doc',
          context_snapshot: { document_id: 'doc-old', document_path: 'old.md', document_title: 'Old' },
          created_at: '2026-01-01T00:00:00Z',
        },
        {
          id: 'm2',
          dialog_id: 'dlg-2',
          user_id: 'u-1',
          role: 'user',
          content: 'Second doc',
          context_snapshot: { document_id: 'doc-latest', document_path: 'latest.md', document_title: 'Latest' },
          created_at: '2026-01-01T00:01:00Z',
        },
        {
          id: 'm3',
          dialog_id: 'dlg-2',
          user_id: 'u-1',
          role: 'assistant',
          content: 'Reply without snapshot',
          created_at: '2026-01-01T00:02:00Z',
        },
      ]
    );
    expect(fromMessages).toEqual({
      documentId: 'doc-latest',
      documentPath: 'latest.md',
      documentTitle: 'Latest',
    });
  });

  it('automatically switches to the last document of the target chat without triggering a preference sync loop', async () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-1',
      dialogs: [
        {
          id: 'dlg-1',
          user_id: 'u-1',
          title: 'Chat for Doc A',
          created_at: '',
          updated_at: '',
          last_document_id: 'doc-a',
          last_document_path: 'a.md',
          last_document_title: 'Doc A',
        },
        {
          id: 'dlg-2',
          user_id: 'u-1',
          title: 'Chat for Doc B',
          created_at: '',
          updated_at: '',
          last_document_id: 'doc-b',
          last_document_path: 'b.md',
          last_document_title: 'Doc B',
        },
      ],
    });

    vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([]);
    const setPrefSpy = vi.spyOn(dialogApi, 'setDocumentDialog').mockResolvedValue();
    // Simulate Doc B previously having a different dialog ('dlg-other') saved on backend
    const getPrefSpy = vi.spyOn(dialogApi, 'getDocumentDialog').mockResolvedValue('dlg-other');
    const onNavigateToDocument = vi.fn();

    // Switch from Chat 1 (on Doc A) to Chat 2 (whose last document is Doc B)
    const navigated = await switchDialogWithDocumentContext('dlg-2', {
      currentDocumentId: 'doc-a',
      currentDocumentPath: 'a.md',
      onNavigateToDocument,
    });

    expect(useDialogStore.getState().activeDialogId).toBe('dlg-2');
    expect(navigated).toEqual({
      documentId: 'doc-b',
      documentPath: 'b.md',
      documentTitle: 'Doc B',
    });
    expect(onNavigateToDocument).toHaveBeenCalledWith({
      documentId: 'doc-b',
      documentPath: 'b.md',
      documentTitle: 'Doc B',
    });
    // Persists preference on Doc B (NOT Doc A!)
    expect(setPrefSpy).toHaveBeenCalledWith('doc-b', 'dlg-2');
    expect(setPrefSpy).not.toHaveBeenCalledWith('doc-a', 'dlg-2');

    // When Doc B mounts and runs syncDocumentDialogPreference('doc-b'), suppression prevents switching away from dlg-2!
    await useDialogStore.getState().syncDocumentDialogPreference('doc-b');
    expect(getPrefSpy).not.toHaveBeenCalled();
    expect(useDialogStore.getState().activeDialogId).toBe('dlg-2');

    // Subsequent manual navigation to Doc B (after one-shot suppression is consumed) syncs normally
    await useDialogStore.getState().syncDocumentDialogPreference('doc-b');
    expect(getPrefSpy).toHaveBeenCalledWith('doc-b');
    expect(useDialogStore.getState().activeDialogId).toBe('dlg-other');

    useDialogStore.getState().disconnectDialogWs();
  });

  it('updates dialog last_document metadata when sending a message with document context', async () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-send-ctx',
      dialogs: [
        {
          id: 'dlg-send-ctx',
          user_id: 'u-1',
          title: 'Context Update Chat',
          created_at: '',
          updated_at: '',
          last_document_id: null,
        },
      ],
    });

    vi.spyOn(dialogApi, 'postMessage').mockResolvedValue({
      id: 'msg-ctx-1',
      dialog_id: 'dlg-send-ctx',
      user_id: 'u-1',
      role: 'user',
      content: 'Analyze Doc X',
      context_snapshot: {
        document_id: 'doc-x',
        document_path: 'docs/x.md',
        document_title: 'Doc X',
      },
      created_at: '2026-01-01T00:10:00Z',
      agent_dispatched: false,
    });

    await useDialogStore.getState().sendMessage('Analyze Doc X', {
      document_id: 'doc-x',
      document_path: 'docs/x.md',
      document_title: 'Doc X',
    });

    const dlg = useDialogStore.getState().dialogs.find((d) => d.id === 'dlg-send-ctx');
    expect(dlg?.last_document_id).toBe('doc-x');
    expect(dlg?.last_document_path).toBe('docs/x.md');
    expect(dlg?.last_document_title).toBe('Doc X');
  });

  it('executes background add_suggestion immediately against target document without polluting active document review store', async () => {
    const mockSockets: any[] = [];
    const origWindow = (globalThis as any).window;
    const origWS = (globalThis as any).WebSocket;

    class FakeWS {
      static OPEN = 1;
      static CLOSED = 3;
      static CLOSING = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: ((e: any) => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        mockSockets.push(this);
      }
      send = vi.fn();
      close = vi.fn();
    }

    (globalThis as any).window = {
      location: { protocol: 'http:', host: 'localhost:8080' },
    };
    (globalThis as any).WebSocket = FakeWS;

    try {
      // Currently viewing Doc B in Chat B
      useReviewStore.setState({
        documentId: 'doc-b',
        suggestions: [],
        comments: [],
      });
      useDialogStore.setState({
        activeDialogId: 'dlg-b',
        dialogs: [
          { id: 'dlg-a', user_id: 'u-1', title: 'Chat A', created_at: '', updated_at: '', last_document_id: 'doc-a' },
          { id: 'dlg-b', user_id: 'u-1', title: 'Chat B', created_at: '', updated_at: '', last_document_id: 'doc-b' },
        ],
      });

      const fetchDocSpy = vi.spyOn(documentsApi, 'fetchDocument').mockResolvedValue({
        id: 'doc-a',
        path: 'a.md',
        title: 'Doc A',
        content: 'Intro paragraph.\nOld sentence in Doc A.\nConclusion.',
      } as any);
      const createSuggSpy = vi.spyOn(reviewApi, 'createSuggestion').mockResolvedValue({
        id: 'sugg-created-1',
        document_id: 'doc-a',
        original_text: 'Old sentence in Doc A.',
        suggested_text: 'Improved sentence in Doc A.',
        status: 'PENDING',
        created_at: new Date().toISOString(),
      } as any);
      vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([]);

      useDialogStore.getState().connectDialogWs('dlg-b');
      expect(mockSockets).toHaveLength(1);

      // Background Chat A emits add_suggestion for Doc A while user is viewing Chat B / Doc B
      mockSockets[0].onmessage?.({
        data: JSON.stringify({
          type: 'agent_action',
          id: 'act-bg-sugg-1',
          dialog_id: 'dlg-a',
          document_id: 'doc-a',
          action: 'add_suggestion',
          payload: {
            original_text: 'Old sentence in Doc A.',
            suggested_text: 'Improved sentence in Doc A.',
          },
          timestamp: Date.now(),
        }),
      });

      // Wait for async background review execution
      await vi.waitFor(() => {
        const actionsA = useDialogStore.getState().agentActionsByDialog['dlg-a'] || [];
        expect(actionsA[0]?.status).toBe('applied');
      });

      expect(fetchDocSpy).toHaveBeenCalledWith('doc-a');
      expect(createSuggSpy).toHaveBeenCalledWith(
        'doc-a',
        'Old sentence in Doc A.',
        'Improved sentence in Doc A.',
        expect.objectContaining({
          type: 'dual',
          offset: 'Intro paragraph.\n'.length,
          length: 'Old sentence in Doc A.'.length,
        })
      );
      // Doc B's review store must NOT be polluted with Doc A's suggestion
      expect(useReviewStore.getState().suggestions).toHaveLength(0);
      // Chat B's active action list must remain empty
      expect(useDialogStore.getState().agentActions).toHaveLength(0);
      // Ack must be sent over WS for the applied background action
      expect(mockSockets[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'ack_dialog_event', dialog_id: 'dlg-a', event_id: 'act-bg-sugg-1' })
      );

      // Switching to Chat A restores its applied action card
      await useDialogStore.getState().selectDialog('dlg-a');
      expect(useDialogStore.getState().agentActions).toHaveLength(1);
      expect(useDialogStore.getState().agentActions[0].id).toBe('act-bg-sugg-1');
      expect(useDialogStore.getState().agentActions[0].status).toBe('applied');
    } finally {
      useDialogStore.getState().disconnectDialogWs();
      (globalThis as any).window = origWindow;
      (globalThis as any).WebSocket = origWS;
    }
  });

  it('queues background direct_edit and diff_proposal safely until switching back, and replays unacked queued_events on reconnect', async () => {
    const mockSockets: any[] = [];
    const origWindow = (globalThis as any).window;
    const origWS = (globalThis as any).WebSocket;

    class FakeWS {
      static OPEN = 1;
      static CLOSED = 3;
      static CLOSING = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: ((e: any) => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        mockSockets.push(this);
      }
      send = vi.fn();
      close = vi.fn();
    }

    (globalThis as any).window = {
      location: { protocol: 'http:', host: 'localhost:8080' },
    };
    (globalThis as any).WebSocket = FakeWS;

    try {
      useDialogStore.setState({
        activeDialogId: 'dlg-b',
        dialogs: [
          { id: 'dlg-a', user_id: 'u-1', title: 'Chat A', created_at: '', updated_at: '', last_document_id: 'doc-a' },
          { id: 'dlg-b', user_id: 'u-1', title: 'Chat B', created_at: '', updated_at: '', last_document_id: 'doc-b' },
        ],
      });
      vi.spyOn(dialogApi, 'fetchMessages').mockResolvedValue([]);

      useDialogStore.getState().connectDialogWs('dlg-b');

      // Background Chat A emits a direct_edit and a diff_proposal for Doc A while user is on Chat B
      mockSockets[0].onmessage?.({
        data: JSON.stringify({
          type: 'agent_action',
          id: 'act-bg-edit-1',
          dialog_id: 'dlg-a',
          document_id: 'doc-a',
          action: 'direct_edit',
          payload: { original_text: 'alpha', replacement_text: 'beta' },
          timestamp: 1000,
        }),
      });
      mockSockets[0].onmessage?.({
        data: JSON.stringify({
          type: 'diff_proposal',
          id: 'diff-bg-1',
          dialog_id: 'dlg-a',
          document_id: 'doc-a',
          diff: '--- a/a.md\n+++ b/a.md\n@@ -1 +1 @@\n-alpha\n+beta',
          timestamp: 1001,
        }),
      });

      // Chat B is untouched; Chat A holds both queued items as pending/unapplied
      expect(useDialogStore.getState().agentActions).toHaveLength(0);
      expect(useDialogStore.getState().diffProposals).toHaveLength(0);
      expect(useDialogStore.getState().agentActionsByDialog['dlg-a']).toHaveLength(1);
      expect(useDialogStore.getState().agentActionsByDialog['dlg-a'][0].status).toBe('pending');
      expect(useDialogStore.getState().diffProposalsByDialog['dlg-a']).toHaveLength(1);
      expect(mockSockets[0].send).not.toHaveBeenCalled();

      // Switch back to Chat A -> pending direct_edit & diff_proposal are restored
      await useDialogStore.getState().selectDialog('dlg-a');
      expect(useDialogStore.getState().agentActions).toHaveLength(1);
      expect(useDialogStore.getState().agentActions[0].id).toBe('act-bg-edit-1');
      expect(useDialogStore.getState().agentActions[0].status).toBe('pending');
      expect(useDialogStore.getState().diffProposals).toHaveLength(1);
      expect(useDialogStore.getState().diffProposals[0].id).toBe('diff-bg-1');

      // Connected replay with the same IDs must deduplicate and also add any new missed queued event
      const wsA = mockSockets[mockSockets.length - 1];
      wsA.onmessage?.({
        data: JSON.stringify({
          type: 'connected',
          dialog_id: 'dlg-a',
          is_generating: false,
          pending_dialogs: {},
          queued_events: [
            {
              type: 'agent_action',
              id: 'act-bg-edit-1',
              dialog_id: 'dlg-a',
              document_id: 'doc-a',
              action: 'direct_edit',
              payload: { original_text: 'alpha', replacement_text: 'beta' },
              timestamp: 1000,
            },
            {
              type: 'agent_action',
              id: 'act-replayed-2',
              dialog_id: 'dlg-a',
              document_id: 'doc-a',
              action: 'direct_edit',
              payload: { original_text: 'gamma', replacement_text: 'delta' },
              timestamp: 1002,
            },
          ],
        }),
      });

      expect(useDialogStore.getState().agentActions.map((a) => a.id)).toEqual([
        'act-bg-edit-1',
        'act-replayed-2',
      ]);

      // Applying the edit and diff proposal marks them applied and acks both on WS
      useDialogStore.getState().updateAgentActionStatus('act-bg-edit-1', 'applied');
      useDialogStore.getState().markDiffProposalApplied('diff-bg-1');
      expect(wsA.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'ack_dialog_event', dialog_id: 'dlg-a', event_id: 'act-bg-edit-1' })
      );
      expect(wsA.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'ack_dialog_event', dialog_id: 'dlg-a', event_id: 'diff-bg-1' })
      );
      expect(useDialogStore.getState().diffProposals[0].applied).toBe(true);
    } finally {
      useDialogStore.getState().disconnectDialogWs();
      (globalThis as any).window = origWindow;
      (globalThis as any).WebSocket = origWS;
    }
  });

  it('supports switching models per dialog and sends selected model in postMessage', async () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-1',
      dialogs: [
        { id: 'dlg-1', user_id: 'u-1', title: 'Chat 1', created_at: '', updated_at: '' },
        { id: 'dlg-2', user_id: 'u-1', title: 'Chat 2', created_at: '', updated_at: '' },
      ],
      agentStatus: {
        online: true,
        agent_name: 'MultiAgent',
        connected_at: new Date().toISOString(),
        capabilities: ['git'],
        default_model: 'sonnet',
        models: [
          { id: 'sonnet', label: 'Claude Sonnet', provider: 'anthropic' },
          { id: 'gemini-flash', label: 'Gemini Flash', provider: 'gemini' },
          { id: 'llama3', label: 'Llama 3.1', provider: 'ollama' },
        ],
      },
    });

    const postSpy = vi.spyOn(dialogApi, 'postMessage').mockResolvedValue({
      id: 'm-1',
      dialog_id: 'dlg-1',
      user_id: 'u-1',
      role: 'user',
      content: 'Hi',
      created_at: new Date().toISOString(),
      agent_dispatched: false,
    });

    // Default model ('sonnet') is sent when none explicitly picked yet
    await useDialogStore.getState().sendMessage('Hi');
    expect(postSpy).toHaveBeenLastCalledWith('dlg-1', 'Hi', undefined, 'user', 'sonnet');

    // Switch Chat 1 to 'gemini-flash'
    useDialogStore.getState().setSelectedModel('gemini-flash', 'dlg-1');
    await useDialogStore.getState().sendMessage('Use gemini');
    expect(postSpy).toHaveBeenLastCalledWith('dlg-1', 'Use gemini', undefined, 'user', 'gemini-flash');

    // Switch Chat 2 to 'llama3' without overwriting Chat 1's selection
    useDialogStore.getState().setSelectedModel('llama3', 'dlg-2');
    expect(useDialogStore.getState().selectedModelByDialog['dlg-1']).toBe('gemini-flash');
    expect(useDialogStore.getState().selectedModelByDialog['dlg-2']).toBe('llama3');
  });

  it('renders model selector dropdown when multiple models are advertised and LlmBadge on assistant replies', () => {
    useDialogStore.setState({
      activeDialogId: 'dlg-multi-ui',
      dialogs: [{ id: 'dlg-multi-ui', user_id: 'u-1', title: 'Model UI Chat', created_at: '', updated_at: '' }],
      messages: [
        {
          id: 'm-reply',
          dialog_id: 'dlg-multi-ui',
          user_id: '',
          role: 'assistant',
          content: 'Answer from Gemini',
          context_snapshot: { model: 'gemini-flash', model_label: 'Gemini Flash', provider: 'gemini' },
          created_at: new Date().toISOString(),
        },
      ],
      agentStatus: {
        online: true,
        agent_name: 'MultiAgent',
        connected_at: new Date().toISOString(),
        capabilities: [],
        default_model: 'sonnet',
        models: [
          { id: 'sonnet', label: 'Claude Sonnet', provider: 'anthropic' },
          { id: 'gemini-flash', label: 'Gemini Flash', provider: 'gemini' },
        ],
      },
      selectedModelByDialog: { 'dlg-multi-ui': 'gemini-flash' },
    });

    const html = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(html).toContain('data-testid="agent-model-selector"');
    expect(html).toContain('Claude Sonnet (anthropic)');
    expect(html).toContain('Gemini Flash (gemini)');
    // Assistant message header shows the model badge
    expect(html).toContain('Gemini Flash');

    // Single-model agent renders static badge instead of dropdown
    useDialogStore.setState({
      agentStatus: {
        online: true,
        agent_name: 'SingleAgent',
        connected_at: new Date().toISOString(),
        capabilities: [],
        default_model: 'llama3',
        models: [{ id: 'llama3', label: 'Llama 3.1', provider: 'ollama' }],
      },
    });
    const htmlSingle = renderToStaticMarkup(React.createElement(DialogSidecar, {}));
    expect(htmlSingle).not.toContain('data-testid="agent-model-selector"');
    expect(htmlSingle).toContain('data-testid="agent-model-badge"');
    expect(htmlSingle).toContain('Llama 3.1 (ollama)');
  });
});
