// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { nodeRevisionOf } from '@huabu/shared/canvas-engine';

import { ApiError } from '@/api/_client';
import { agentApi } from '@/api/agent';
import { getRecentCanvasConversation } from '@/api/canvas';
import { ToastContainer } from '@/components/Common/Toast';
import { SelectionCommentAction } from '@/components/Messages/SelectionCommentAction';
import {
  createMilkdown,
  type MilkdownInstance,
} from '@/components/Milkdown/createMilkdown';
import { hasAgentStreamClaim } from '@/hooks/agentStreamCoordinator';
import { resetAgentTurnAcceptanceObserversForTests } from '@/hooks/agentTurnController';
import { useAgentStream } from '@/hooks/useAgentStream';
import { i18n } from '@/i18n';
import { useAcpThreadChangesStore } from '@/store/acpThreadChangesStore';
import useCanvasStore from '@/store/canvasStore';
import {
  useChatStore,
  selectThreadIsLoading,
  selectThreadQuotedComments,
} from '@/store/chatStore';
import { useCommentDestinationMemory } from '@/store/commentDestinationMemory';
import { usePanelStore } from '@/store/panelStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

import { NoteCommentActions } from './NoteCommentActions';

import type * as AgentApi from '@/api/agent';
import type * as CanvasApi from '@/api/canvas';
import type * as CanvasStoreModule from '@/store/canvasStore';
import type * as ConversationOwnerModule from '@/store/conversationOwner';

vi.mock('@/api/agent', async (original) => {
  const actual = await original<typeof AgentApi>();
  return {
    ...actual,
    agentApi: {
      ...actual.agentApi,
      streamMessage: vi.fn(),
    },
  };
});
vi.mock('@/api/conversationTitles', () => ({
  queryConversationTitles: vi.fn(async () => ({ titles: {} })),
  setConversationTitle: vi.fn(),
}));
vi.mock('@/api/canvas', async (original) => ({
  ...(await original<typeof CanvasApi>()),
  getRecentCanvasConversation: vi.fn(),
  putNodeContent: vi.fn(async () => ({ revision: 'rev-1' })),
}));
vi.mock('@/store/canvasStore', async (original) => ({
  ...(await original<typeof CanvasStoreModule>()),
  saveCanvasForSubmission: vi.fn(async () => {}),
}));
vi.mock('@/store/conversationOwner', async (original) => ({
  ...(await original<typeof ConversationOwnerModule>()),
  awaitConversationDraft: vi.fn(async () => {}),
}));
vi.mock('@/hooks/useAcpProfiles', () => ({
  useAcpProfiles: () => ({
    profiles: [],
    loaded: true,
    error: null,
    refresh: vi.fn(),
  }),
}));
let editor: MilkdownInstance;
let editorRoot: HTMLDivElement;
let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  resetAgentTurnAcceptanceObserversForTests();
  vi.mocked(agentApi.streamMessage).mockReset();
  vi.spyOn(useAcpThreadChangesStore.getState(), 'load').mockResolvedValue(
    undefined,
  );
  vi.mocked(getRecentCanvasConversation).mockResolvedValue({
    conversation: null,
  });
  useCanvasStore.setState({
    canvasId: 'space',
    pendingForkThreadIds: {},
    flushCanvasEvents: vi.fn(async () => {}),
    nodes: [
      {
        id: 'note',
        type: 'note',
        position: { x: 0, y: 0 },
        data: { content: 'original' },
      },
      {
        id: 'agent',
        type: 'question',
        position: { x: 0, y: 0 },
        data: {
          label: 'Reader',
          threadId: 'thread',
          agentMode: 'ask',
          status: 'running',
        },
      },
    ],
  });
  useChatStore.setState({ threadsById: {} });
  useChatStore.getState().setDraft('thread', 'Keep my instructions');
  useCommentDestinationMemory.setState({
    lastComment: null,
    lastPreview: null,
  });
  usePanelStore.setState({
    isRightCollapsed: false,
    focusChatInputRequest: null,
  });
  usePreviewWorkspaceStore.setState({
    canvasId: 'space',
    workspace: createEmptyWorkspace('group'),
  });
  usePreviewWorkspaceStore
    .getState()
    .openPreviewTarget({ kind: 'node', canvasId: 'space', nodeId: 'note' });
  editorRoot = document.createElement('div');
  document.body.append(editorRoot);
  editor = await createMilkdown({
    root: editorRoot,
    initialMarkdown: 'Before **selected** after.\n\nSecond paragraph.',
    toolbarMode: 'none',
  });
  editor.__selectTextBetweenForTest?.('selected', 'selected');
  vi.spyOn(editor, 'getSelectionClientRect').mockReturnValue(
    new DOMRect(20, 20, 100, 20),
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  act(() => root.unmount());
  await editor.destroy();
  editorRoot.remove();
  host.remove();
  act(() => useCanvasStore.setState({ canvasId: '', nodes: [] }));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function render(mode: 'edit' | 'selection' = 'edit') {
  await act(async () =>
    root.render(
      <>
        <NoteCommentActions
          editor={editor}
          surfaceRef={{ current: editorRoot }}
          canvasId="space"
          nodeId="note"
          mode={mode}
        />
        <ToastContainer />
      </>,
    ),
  );
}
function commentButton() {
  const found = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Comment on selection"]',
  );
  if (!found) throw new Error('Missing comment action');
  return found;
}
function addButton() {
  const found = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Add to input"]',
  );
  if (!found) throw new Error('Missing add action');
  return found;
}
function writeComment() {
  const input = document.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Comment"]',
  );
  if (!input) throw new Error('Missing comment editor');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set?.call(input, 'Explain this');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
it.each(['edit', 'selection'] as const)(
  'stages captured Note evidence only after a written comment is confirmed in %s mode',
  async (mode) => {
    await render(mode);
    const revision = nodeRevisionOf({ content: editor.getMarkdown() });
    const nodes = useCanvasStore.getState().nodes;
    expect(document.querySelectorAll('.canvas-context-toolbar')).toHaveLength(
      mode === 'edit' ? 2 : 1,
    );
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.querySelector('.ink-agent-destination-trigger')).toBeNull();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(async () => commentButton().click());
    expect(
      selectThreadQuotedComments(useChatStore.getState(), 'thread'),
    ).toHaveLength(0);
    expect(addButton().disabled).toBe(true);
    writeComment();
    act(() => addButton().click());
    expect(
      selectThreadQuotedComments(useChatStore.getState(), 'thread'),
    ).toMatchObject([
      {
        quote: 'selected',
        comment: 'Explain this',
        contextBefore: 'Before ',
        contextAfter: ' after. Second paragraph.',
        source: {
          kind: 'note',
          canvasId: 'space',
          nodeId: 'note',
          snapshotRevision: revision,
        },
      },
    ]);
    expect(useChatStore.getState().threadsById.thread.draft).toBe(
      'Keep my instructions',
    );
    expect(useChatStore.getState().threadsById.thread.messages).toEqual([]);
    expect(useCanvasStore.getState().nodes).toBe(nodes);
    expect(usePanelStore.getState().focusChatInputRequest).toBeNull();
    expect(usePreviewWorkspaceStore.getState().workspace.groups).toHaveLength(
      1,
    );
    const viewInputButton = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((item) => item.textContent?.trim() === 'View input');
    expect(viewInputButton).toBeDefined();
    act(() => viewInputButton?.click());
    expect(usePanelStore.getState().focusChatInputRequest?.threadId).toBe(
      'thread',
    );
    const activeTabId =
      usePreviewWorkspaceStore.getState().workspace.groups[0]?.activeTabId;
    expect(
      activeTabId
        ? usePreviewWorkspaceStore.getState().workspace.tabs[activeTabId]
            ?.target
        : undefined,
    ).toEqual({ kind: 'node', canvasId: 'space', nodeId: 'agent' });
  },
);

it('blocks pending forks in the on-demand destination menu', async () => {
  await render();
  await act(async () => commentButton().click());
  act(() =>
    useCanvasStore.setState({
      pendingForkThreadIds: { thread: true },
    }),
  );
  writeComment();
  expect(addButton().disabled).toBe(true);
  expect(selectThreadQuotedComments(useChatStore.getState(), 'thread')).toEqual(
    [],
  );
});

it('hides the toolbar during selection and restores it on release outside the Note', async () => {
  await render();
  expect(commentButton()).toBeTruthy();
  act(() => {
    editorRoot.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    document.dispatchEvent(new Event('selectionchange'));
  });
  expect(
    document.querySelector('[aria-label="Comment on selection"]'),
  ).toBeNull();
  await act(async () =>
    document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })),
  );
  expect(commentButton()).toBeTruthy();
});

it.each(['node', 'conversation'] as const)(
  'reuses an already-visible %s destination without duplicating its tab',
  async (kind) => {
    const preview = usePreviewWorkspaceStore.getState();
    const destinationTab = preview.openPreviewTarget(
      kind === 'node'
        ? { kind, canvasId: 'space', nodeId: 'agent' }
        : { kind, canvasId: 'space', nodeId: 'agent', threadId: 'thread' },
      { openToSide: true },
    );
    const tabIds = Object.keys(
      usePreviewWorkspaceStore.getState().workspace.tabs,
    );
    await render();
    await act(async () => commentButton().click());
    writeComment();
    act(() => addButton().click());
    const state = usePreviewWorkspaceStore.getState();
    expect(Object.keys(state.workspace.tabs)).toEqual(tabIds);
    expect(state.chatOpenRequest?.tabId).toBe(destinationTab);
    expect(
      selectThreadQuotedComments(useChatStore.getState(), 'thread'),
    ).toHaveLength(1);
  },
);

it.each(['metaKey', 'ctrlKey'])(
  'does not edit the Note link from a comment with %s+K',
  async (modifier) => {
    const linkEditRequested = vi.fn();
    editor.onLinkEditRequested(linkEditRequested);
    await render();
    await act(async () => commentButton().click());
    writeComment();
    const input = document.querySelector('textarea[aria-label="Comment"]');
    if (!input) throw new Error('Missing comment editor');
    act(() =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          [modifier]: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(linkEditRequested).not.toHaveBeenCalled();
    expect(
      document.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Comment"]',
      )?.value,
    ).toBe('Explain this');
  },
);

it('captures the quote when opening the menu rather than when choosing a destination', async () => {
  await render();
  await act(async () => commentButton().click());
  vi.spyOn(editor, 'getTextSelection').mockReturnValue(null);
  vi.spyOn(editor, 'getSelectionText').mockReturnValue('');
  vi.spyOn(editor, 'getSelectionClientRect').mockReturnValue(null);
  act(() => document.dispatchEvent(new Event('selectionchange')));
  writeComment();
  act(() => addButton().click());
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread')[0]?.quote,
  ).toBe('selected');
});

it('does not create a new conversation until a written comment is confirmed', async () => {
  await render();
  await act(async () => commentButton().click());
  act(() =>
    document
      .querySelector<HTMLButtonElement>('.ink-agent-destination-trigger')
      ?.click(),
  );
  // The menu opens on Continue; a new Agent is on the New tab.
  act(() =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((tab) => tab.textContent === 'New')
      ?.click(),
  );
  const next = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((item) => item.textContent?.includes('Agent'));
  if (!next) throw new Error('Missing new Agent choice');
  act(() => next.click());
  expect(Object.keys(useChatStore.getState().threadsById)).toEqual(['thread']);
  expect(addButton().disabled).toBe(true);
  writeComment();
  expect(Object.keys(useChatStore.getState().threadsById)).toEqual(['thread']);
  act(() => addButton().click());
  const newThreads = Object.values(useChatStore.getState().threadsById).filter(
    (thread) => thread.pendingQuotedComments.length > 0,
  );
  expect(newThreads).toHaveLength(1);
  expect(newThreads[0]?.pendingQuotedComments[0]?.comment).toBe('Explain this');
  expect(newThreads[0]?.messages).toEqual([]);
  expect(useCommentDestinationMemory.getState().lastComment?.kind).toBe(
    'temporary',
  );
});

it('leaves drafts untouched when cancelling after choosing a destination', async () => {
  await render();
  await act(async () => commentButton().click());
  writeComment();
  act(() =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  expect(document.querySelector('textarea[aria-label="Comment"]')).toBeNull();
  expect(selectThreadQuotedComments(useChatStore.getState(), 'thread')).toEqual(
    [],
  );
  expect(useChatStore.getState().threadsById.thread.draft).toBe(
    'Keep my instructions',
  );
});

it('keeps the original editing controls directly accessible without a conversation label', async () => {
  await render();
  expect(document.querySelector('button[aria-label="Bold"]')).not.toBeNull();
  expect(document.querySelector('button[aria-label="More"]')).toBeNull();
  expect(
    document.querySelector('button.selection-block-trigger'),
  ).not.toBeNull();
  expect(
    document.querySelector('button[aria-label="Text color"]'),
  ).not.toBeNull();
  expect(
    document.querySelector('button[aria-label="Inline math"]'),
  ).not.toBeNull();
  expect(document.querySelector('.ink-agent-destination-trigger')).toBeNull();
  expect(document.querySelector('button[aria-label="Copy"]')).toBeNull();
  expect(document.querySelector('button[aria-label="Add as note"]')).toBeNull();
});

it.each(['ctrlKey', 'metaKey'] as const)(
  'sends only the current comment with %s+Enter while keeping composer drafts and the active tab intact',
  async (modifier) => {
    vi.mocked(agentApi.streamMessage).mockImplementation(
      async (_content, threadId, _mode, callbacks, options) => {
        callbacks.onAccepted?.({
          threadId,
          turnStartSeq: 1,
          requestId: options?.requestId,
        });
        callbacks.onComplete();
      },
    );
    useChatStore.getState().addQuotedComment('thread', {
      quote: 'earlier quote',
      contextBefore: '',
      contextAfter: '',
      comment: 'Keep staged comment',
    });
    useCanvasStore.setState((state) => ({
      nodes: state.nodes.map((node) =>
        node.id === 'agent' || node.id === 'note'
          ? { ...node, selected: true }
          : node,
      ),
    }));
    const initialWorkspace = usePreviewWorkspaceStore.getState().workspace;

    await render();
    await act(async () => commentButton().click());
    writeComment();
    const input = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Comment"]',
    );
    if (!input) throw new Error('Missing comment editor');
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          [modifier]: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await vi.waitFor(() => {
      expect(agentApi.streamMessage).toHaveBeenCalledOnce();
      expect(selectThreadIsLoading(useChatStore.getState(), 'thread')).toBe(
        false,
      );
      expect(hasAgentStreamClaim('space', 'thread')).toBe(false);
    });

    const [content, calledThreadId, calledMode, , options] =
      vi.mocked(agentApi.streamMessage).mock.calls[0] ?? [];
    expect(content).toBe('');
    expect(calledThreadId).toBe('thread');
    expect(calledMode).toBe('ask');
    expect(options).toMatchObject({
      canvasId: 'space',
      quotedComments: [
        {
          quote: 'selected',
          comment: 'Explain this',
          source: { kind: 'note', canvasId: 'space', nodeId: 'note' },
        },
      ],
    });
    expect(options?.canvasContext?.selectedNodes ?? []).toEqual([]);
    expect(useChatStore.getState().threadsById.thread.draft).toBe(
      'Keep my instructions',
    );
    expect(
      selectThreadQuotedComments(useChatStore.getState(), 'thread').map(
        (item) => item.comment,
      ),
    ).toEqual(['Keep staged comment']);
    expect(usePreviewWorkspaceStore.getState().workspace).toEqual(
      initialWorkspace,
    );
    expect(document.body.textContent).toContain('Comment sent to Reader.');
    const viewConversation = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((item) => item.textContent?.trim() === 'View conversation');
    expect(viewConversation).toBeDefined();
    act(() => viewConversation?.click());
    const activeTabId =
      usePreviewWorkspaceStore.getState().workspace.groups[0]?.activeTabId;
    expect(
      activeTabId
        ? usePreviewWorkspaceStore.getState().workspace.tabs[activeTabId]
            ?.target
        : undefined,
    ).toEqual({ kind: 'node', canvasId: 'space', nodeId: 'agent' });
  },
);

it('keeps a rejected direct comment on one bubble and retries its original quote once', async () => {
  vi.mocked(agentApi.streamMessage).mockImplementationOnce(
    async (_content, _threadId, _mode, callbacks) => {
      callbacks.onError(new ApiError(400, {}, 'Invalid request'));
    },
  );
  await render();
  await act(async () => commentButton().click());
  writeComment();
  const input = document.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Comment"]',
  );
  if (!input) throw new Error('Missing comment editor');
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await vi.waitFor(() => {
    expect(agentApi.streamMessage).toHaveBeenCalledOnce();
    expect(selectThreadIsLoading(useChatStore.getState(), 'thread')).toBe(
      false,
    );
    expect(hasAgentStreamClaim('space', 'thread')).toBe(false);
  });
  const users = () =>
    useChatStore
      .getState()
      .threadsById.thread.messages.filter((message) => message.role === 'user');
  const quote = vi.mocked(agentApi.streamMessage).mock.calls[0][4]
    ?.quotedComments;
  expect(quote).toMatchObject([
    {
      quote: 'selected',
      comment: 'Explain this',
      source: { kind: 'note', canvasId: 'space', nodeId: 'note' },
    },
  ]);
  expect(users()).toMatchObject([
    { delivery: 'undelivered', quotedComments: quote },
  ]);
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread'),
  ).toHaveLength(0);
  expect(document.body.textContent).not.toContain(
    'Comment added to Reader input.',
  );

  let stream!: ReturnType<typeof useAgentStream>;
  function RetryHarness() {
    stream = useAgentStream({
      canvasId: 'space',
      ownerCanvasId: 'space',
      threadId: 'thread',
      conversationView: null,
    });
    return null;
  }
  vi.mocked(agentApi.streamMessage).mockImplementationOnce(
    async (_content, threadId, _mode, callbacks, options) => {
      callbacks.onAccepted?.({
        threadId,
        turnStartSeq: 1,
        requestId: options?.requestId,
      });
      callbacks.onComplete();
    },
  );
  await act(async () => root.render(<RetryHarness />));
  await act(async () => stream.retryStream(users()[0], 'ask'));
  expect(agentApi.streamMessage).toHaveBeenCalledTimes(2);
  expect(
    vi.mocked(agentApi.streamMessage).mock.calls[1][4]?.quotedComments,
  ).toEqual(quote);
  expect(users()).toMatchObject([{ quotedComments: quote }]);
  expect(users()[0].delivery).toBeUndefined();
});

it('supports Ctrl/Cmd+Enter isolated direct send inside a Chat conversation without showing a hidden-destination toast', async () => {
  vi.mocked(agentApi.streamMessage).mockImplementation(
    async (_content, threadId, _mode, callbacks, options) => {
      callbacks.onAccepted?.({
        threadId,
        turnStartSeq: 1,
        requestId: options?.requestId,
      });
      callbacks.onComplete();
    },
  );
  await act(async () =>
    root.render(
      <>
        <SelectionCommentAction
          canvasId="space"
          threadId="thread"
          capture={() => ({
            quote: 'assistant passage',
            contextBefore: 'before ',
            contextAfter: ' after',
            source: {
              kind: 'chat',
              canvasId: 'space',
              threadId: 'thread',
              messageId: 'm-1',
            },
          })}
          onDismiss={() => {}}
          onEditingChange={() => {}}
        />
        <ToastContainer />
      </>,
    ),
  );
  await act(async () => commentButton().click());
  writeComment();
  const input = document.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Comment"]',
  );
  if (!input) throw new Error('Missing comment editor');
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await vi.waitFor(() => {
    expect(agentApi.streamMessage).toHaveBeenCalledOnce();
    expect(selectThreadIsLoading(useChatStore.getState(), 'thread')).toBe(
      false,
    );
    expect(hasAgentStreamClaim('space', 'thread')).toBe(false);
  });
  const [content, calledThreadId, , , options] =
    vi.mocked(agentApi.streamMessage).mock.calls[0] ?? [];
  expect(content).toBe('');
  expect(calledThreadId).toBe('thread');
  expect(options).toMatchObject({
    quotedComments: [
      {
        quote: 'assistant passage',
        comment: 'Explain this',
      },
    ],
  });
  expect(useChatStore.getState().threadsById.thread.draft).toBe(
    'Keep my instructions',
  );
  expect(document.body.textContent).not.toContain('Comment sent to');
});
