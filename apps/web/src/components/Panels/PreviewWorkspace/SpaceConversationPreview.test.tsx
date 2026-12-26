// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/_client';
import { ChatInput } from '@/components/Panels/ChatPanel/ChatInput';
import { ChatSessionProvider } from '@/hooks/useChatSession';
import { selectThreadDraft, useChatStore } from '@/store/chatStore';
import {
  conversationOwnerKey,
  refreshConversationOwner,
  useRemoteConversationOwnerStore,
} from '@/store/remoteConversationOwner';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { SpaceConversationPreview } from './SpaceConversationPreview';

import type { ChatSession } from '@/hooks/useChatSession';
import type {
  CanvasSyncEvent,
  AgentConversationOwnerEvent,
  AgentConversationOwnerResponse,
} from '@huabu/shared';

const mocks = vi.hoisted(() => ({
  getOwner: vi.fn(),
  navigate: vi.fn(),
  chat: vi.fn(),
  invalidateTitle: vi.fn(),
  sync: undefined as ((event: CanvasSyncEvent) => void) | undefined,
  canvasId: 'parent',
  realComposer: false,
  submit: vi.fn(),
}));
vi.mock('../ChatPanel/ChatContextSources', () => ({
  ChatContextSources: () => null,
}));
vi.mock('../ChatPanel/ContextUsageRing', () => ({
  ContextUsageRing: () => null,
}));
vi.mock('../ChatPanel/useNodeMentionTypeahead', () => ({
  useNodeMentionTypeahead: () => ({
    open: false,
    handleKeyDown: () => false,
    syncCaret: vi.fn(),
  }),
}));
vi.mock('@/store/conversationTitleStore', () => ({
  invalidateConversationTitle: mocks.invalidateTitle,
}));
vi.mock('@/api/agent', () => ({
  getAgentConversationOwner: mocks.getOwner,
  streamAgentConversationOwner: (
    canvasId: string,
    threadId: string,
    receive: (event: AgentConversationOwnerEvent) => void,
    signal: AbortSignal,
  ) =>
    new Promise<void>((resolve, reject) => {
      let revision = 0;
      const refresh = () => {
        void mocks.getOwner(canvasId, threadId, signal).then(
          (owner: AgentConversationOwnerResponse) => {
            if (!signal.aborted)
              receive({
                type: 'snapshot',
                data: {
                  streamId: 'test',
                  revision: ++revision,
                  value: { state: 'ready', owner },
                },
              });
          },
          (error: unknown) => {
            if (signal.aborted) return;
            if (
              error instanceof ApiError &&
              error.status < 500 &&
              error.status !== 429
            ) {
              receive({
                type: 'snapshot',
                data: {
                  streamId: 'test',
                  revision: ++revision,
                  value: {
                    state: 'unavailable',
                    status: error.status,
                    error: { message: error.message, code: error.code },
                  },
                },
              });
            } else reject(error);
          },
        );
      };
      mocks.sync = refresh;
      signal.addEventListener(
        'abort',
        () => {
          if (mocks.sync === refresh) mocks.sync = undefined;
          resolve();
        },
        { once: true },
      );
      refresh();
    }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) =>
      options?.name ? `${key}: ${options.name}` : key,
  }),
}));
vi.mock('@/store/canvasStore', () => ({
  default: (
    select: (state: {
      canvasId: string;
      nodes: Array<{ id: string; type: string; data: { threadId: string } }>;
    }) => unknown,
  ) =>
    select({
      canvasId: mocks.canvasId,
      nodes: [{ id: 'agent', type: 'question', data: { threadId: 'thread' } }],
    }),
}));
vi.mock('../ChatPanel', () => ({
  ChatPanel: ({
    session,
    ownerUnavailable,
    ownerStreamUnavailable,
  }: {
    session: ChatSession;
    ownerUnavailable?: boolean;
    ownerStreamUnavailable?: boolean;
  }) => {
    mocks.chat(session);
    const draft = useChatStore((state) =>
      selectThreadDraft(state, session.threadId),
    );
    useEffect(() => {
      useChatStore.getState().setHistoryLoaded(session.threadId, true);
    }, [session.threadId, ownerUnavailable]);
    return (
      <div
        data-chat-thread={session.threadId}
        data-unavailable={ownerUnavailable}
        data-stream-unavailable={ownerStreamUnavailable}
      >
        Original conversation
        {mocks.realComposer ? (
          <ChatSessionProvider value={session}>
            <ChatInput
              value={draft}
              onChange={(value) =>
                useChatStore.getState().setDraft(session.threadId, value)
              }
              onSubmit={(event) => {
                event.preventDefault();
                mocks.submit(session.threadId, draft);
              }}
              onStop={vi.fn()}
              mode="ask"
              submitDisabled={ownerUnavailable}
            />
          </ChatSessionProvider>
        ) : (
          <input aria-label="Draft" />
        )}
      </div>
    );
  },
}));

const target = {
  kind: 'conversation',
  canvasId: 'child',
  nodeId: 'agent',
  threadId: 'thread',
} as const;
const owner = {
  ...target,
  spaceTitle: 'Child Space',
  source: { agentBinding: { kind: 'internal' }, status: 'done' },
};
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.canvasId = 'parent';
  mocks.realComposer = false;
  useChatStore.setState({ threadsById: {} });
  useRemoteConversationOwnerStore.setState({ entries: {} });
  useWorkspaceStore.setState({
    workspaceId: 'workspace',
    spaceTitles: {},
    isReady: true,
    isSyncing: false,
  });
  mocks.getOwner.mockResolvedValue(owner);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});
async function render() {
  await act(async () => {
    root.render(
      <SpaceConversationPreview target={target} previewTabId="tab" />,
    );
  });
}

it('restores two real send buttons after independent timeouts without new SSE events or replaying drafts', async () => {
  vi.useFakeTimers();
  mocks.realComposer = true;
  const secondTarget = {
    ...target,
    nodeId: 'agent-two',
    threadId: 'thread-two',
  };
  const read = async (_canvas: string, threadId: string) => ({
    ...owner,
    nodeId: threadId === 'thread' ? 'agent' : 'agent-two',
    threadId,
  });
  mocks.getOwner.mockImplementation(read);
  const chat = useChatStore.getState();
  chat.setDraft('thread', 'First unsent draft');
  chat.setDraft('thread-two', 'Second unsent draft');
  await act(async () =>
    root.render(
      <>
        <SpaceConversationPreview target={target} previewTabId="one" />
        <SpaceConversationPreview target={secondTarget} previewTabId="two" />
      </>,
    ),
  );
  const firstPanel = host.querySelector('[data-chat-thread="thread"]');
  const secondPanel = host.querySelector('[data-chat-thread="thread-two"]');
  assert(firstPanel && secondPanel);
  const firstDraft = firstPanel.querySelector('textarea');
  const secondDraft = secondPanel.querySelector('textarea');
  const firstSend = firstPanel.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  );
  const secondSend = secondPanel.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  );
  assert(firstDraft && secondDraft && firstSend && secondSend);
  expect(firstSend.disabled).toBe(false);
  expect(secondSend.disabled).toBe(false);
  const message =
    'Unable to refresh the conversation: the status query timed out';
  mocks.getOwner.mockRejectedValue(new ApiError(408, {}, message));
  await act(async () => {
    await expect(
      refreshConversationOwner('child', 'agent', 'thread'),
    ).rejects.toMatchObject({ status: 408 });
  });
  expect(firstSend.disabled).toBe(true);
  expect(secondSend.disabled).toBe(false);
  await act(async () => {
    await expect(
      refreshConversationOwner('child', 'agent-two', 'thread-two'),
    ).rejects.toMatchObject({ status: 408 });
  });
  expect(secondSend.disabled).toBe(true);
  expect(firstDraft.disabled).toBe(false);
  expect(secondDraft.disabled).toBe(false);
  expect(host.textContent).toContain(message);
  act(() => {
    firstSend.click();
    firstDraft.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    firstPanel
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(mocks.submit).not.toHaveBeenCalled();
  mocks.getOwner.mockImplementation(read);
  await act(async () => vi.advanceTimersByTimeAsync(499));
  expect(firstSend.disabled).toBe(true);
  expect(secondSend.disabled).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(firstSend.disabled).toBe(false);
  expect(secondSend.disabled).toBe(false);
  expect(firstPanel.querySelector('textarea')).toBe(firstDraft);
  expect(secondPanel.querySelector('textarea')).toBe(secondDraft);
  expect(firstDraft.value).toBe('First unsent draft');
  expect(secondDraft.value).toBe('Second unsent draft');
  expect(mocks.submit).not.toHaveBeenCalled();
  act(() => firstSend.click());
  expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
    'thread',
    'First unsent draft',
  );
});

it('centers loading feedback with an inline information icon and no Retry', async () => {
  let resolveOwner!: (value: typeof owner) => void;
  mocks.getOwner.mockReturnValueOnce(
    new Promise<typeof owner>((resolve) => {
      resolveOwner = resolve;
    }),
  );
  await render();
  const status = host.querySelector('[role="status"]');
  expect(status?.classList.contains('grid-rows-[1fr_auto_2fr]')).toBe(true);
  expect(status?.querySelector('p')?.textContent).toBe(
    'remoteConversation.loading',
  );
  expect(
    status
      ?.querySelector('p')
      ?.previousElementSibling?.querySelector('svg.lucide-info'),
  ).not.toBeNull();
  expect(status?.querySelector('button')).toBeNull();
  await act(async () => resolveOwner(owner));
  expect(host.querySelector('[data-chat-thread="thread"]')).not.toBeNull();
});

it('opens only after validating the owner and preserves the original session address', async () => {
  await render();
  expect(mocks.getOwner).toHaveBeenCalledWith(
    'child',
    'thread',
    expect.any(AbortSignal),
  );
  expect(mocks.chat).toHaveBeenLastCalledWith({
    canvasId: 'parent',
    ownerCanvasId: 'child',
    threadId: 'thread',
    conversationView: {
      presentationAnchor: { canvasId: 'child', nodeId: 'agent' },
      conversationOwner: {
        canvasId: 'child',
        nodeId: 'agent',
        threadId: 'thread',
      },
    },
  });

  expect(host.textContent).toContain('Child Space');
  expect(mocks.navigate).not.toHaveBeenCalled();
  const open = host.querySelector<HTMLButtonElement>('button');
  expect(open?.textContent).toBe('Child Space');
  expect(open?.getAttribute('aria-label')).toBe(
    'Child Space: remoteConversation.openSpace',
  );
  act(() => open?.click());
  expect(mocks.navigate).toHaveBeenCalledWith('/canvas/child?node=agent', {
    state: { returnToSpace: 'parent', workspaceId: 'workspace' },
  });
});

it('refreshes immediately on returning to a visible document without a focus event', async () => {
  vi.useFakeTimers();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  try {
    await render();
    expect(mocks.getOwner).not.toHaveBeenCalled();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    expect(mocks.getOwner).toHaveBeenCalledExactlyOnceWith(
      'child',
      'thread',
      expect.any(AbortSignal),
    );
  } finally {
    vi.restoreAllMocks();
  }
});

it('shows unavailable ownership explicitly and retries without creating a replacement conversation', async () => {
  vi.useFakeTimers();
  mocks.getOwner.mockRejectedValueOnce(new Error('Source Space was deleted'));
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'Source Space was deleted',
  );
  expect(mocks.chat).not.toHaveBeenCalled();
  const retry = [...host.querySelectorAll('button')].find(
    (button) => button.textContent === 'remoteConversation.retry',
  );
  await act(async () => retry?.click());
  expect(mocks.getOwner).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(host.querySelector('[data-chat-thread="thread"]')).not.toBeNull();
});

it('cancels outgoing native drags before cards build payloads without blocking incoming drops', async () => {
  await render();
  const chat = host.querySelector('[data-chat-thread]');
  assert(chat);
  const payloadHandler = vi.fn();
  chat.addEventListener('dragstart', payloadHandler);
  for (const tag of ['img', 'a', 'span']) {
    const source = document.createElement(tag);
    chat.append(source);
    const drag = new Event('dragstart', { bubbles: true, cancelable: true });
    source.dispatchEvent(drag);
    expect(drag.defaultPrevented).toBe(true);
  }
  expect(payloadHandler).not.toHaveBeenCalled();

  const input = host.querySelector('input');
  assert(input);
  const dropHandler = vi.fn();
  input.addEventListener('drop', dropHandler);
  const drop = new Event('drop', { bubbles: true, cancelable: true });
  input.dispatchEvent(drop);
  expect(dropHandler).toHaveBeenCalledOnce();
  expect(drop.defaultPrevented).toBe(false);
});

it('refuses a replacement owner rather than silently retargeting the tab', async () => {
  mocks.getOwner.mockResolvedValue({ ...owner, nodeId: 'different-agent' });
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'owner changed',
  );
  expect(mocks.chat).not.toHaveBeenCalled();
});

it('shows a neutral missing-owner status with the remembered Space name and no Retry', async () => {
  await render();
  expect(host.querySelector('[data-chat-thread="thread"]')).not.toBeNull();
  mocks.getOwner.mockRejectedValueOnce(
    new ApiError(404, { code: 'conversation_owner_missing' }, 'Owner missing'),
  );
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(host.querySelector('[data-chat-thread]')).toBeNull();
  expect(host.querySelector('[role="status"]')?.textContent).toBe(
    'remoteConversation.sourceNodeMissing',
  );
  expect(
    host.querySelector('[role="status"] [aria-hidden] svg'),
  ).not.toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain('remoteConversation.retry');
  expect(host.querySelector('button')?.textContent).toBe('Child Space');
});

it.each(['Renamed Space', null, ''])(
  'prefers the refreshed Space title %s over a retained missing owner',
  async (title) => {
    await render();
    mocks.getOwner.mockRejectedValueOnce(
      new ApiError(404, { code: 'conversation_owner_missing' }, 'Missing'),
    );
    await act(async () => mocks.sync?.({ type: 'invalidate', data: {} }));
    act(() => useWorkspaceStore.getState().setSpaceTitle('child', title));
    expect(host.querySelector('button')?.textContent).toBe(
      title || 'spacePreview.untitledSpace',
    );
  },
);

it('retains cached history read-only until the reopened tab receives a baseline', async () => {
  useChatStore
    .getState()
    .setMessages('thread', [
      { id: 'history', role: 'user', content: 'Preserved' },
    ]);
  useRemoteConversationOwnerStore.setState({
    entries: {
      [conversationOwnerKey('child', 'agent', 'thread')]: {
        owner: {
          ...owner,
          source: {
            ...owner.source,
            status: 'done',
            agentBinding: { kind: 'internal' },
            hasAuthoredContent: true,
          },
        },
      },
    },
  });
  let finish!: (value: typeof owner) => void;
  mocks.getOwner.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  expect(
    host.querySelector('[data-chat-thread]')?.getAttribute('data-unavailable'),
  ).toBe('true');
  expect(
    host
      .querySelector('[data-chat-thread]')
      ?.getAttribute('data-stream-unavailable'),
  ).toBe('true');
  await act(async () => finish(owner));
  expect(
    host.querySelector('[data-chat-thread]')?.getAttribute('data-unavailable'),
  ).toBe('false');
  expect(
    host
      .querySelector('[data-chat-thread]')
      ?.getAttribute('data-stream-unavailable'),
  ).toBe('false');
});

it.each([
  ['Saved Space', 'Saved Space'],
  [null, 'spacePreview.untitledSpace'],
  [undefined, 'child'],
])(
  'uses the cached Space title %s before an owner has been loaded',
  async (title, expected) => {
    if (title !== undefined)
      useWorkspaceStore.getState().setSpaceTitle('child', title);
    mocks.getOwner.mockRejectedValueOnce(
      new ApiError(
        404,
        { code: 'conversation_owner_missing' },
        'Owner missing',
      ),
    );
    await render();
    expect(host.querySelector('[role="status"] p')?.textContent).toBe(
      'remoteConversation.sourceNodeMissing',
    );
    expect(host.querySelector('button')?.textContent).toBe(expected);
    expect(host.textContent).not.toContain('remoteConversation.retry');
    expect(host.querySelector('[data-chat-thread]')).toBeNull();
  },
);

it('can recover a missing owner on a notification without a Retry button', async () => {
  vi.useFakeTimers();
  await render();
  mocks.getOwner.mockRejectedValueOnce(
    new ApiError(404, { code: 'conversation_owner_missing' }, 'Owner missing'),
  );
  await act(async () => mocks.sync?.({ type: 'invalidate', data: {} }));
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  expect(host.querySelector('[data-chat-thread]')).toBeNull();
  await act(async () => mocks.sync?.({ type: 'invalidate', data: {} }));
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.querySelector('[data-chat-thread="thread"]')).not.toBeNull();
});

it.each([
  ['missing_node_content', 'sourceNodeContentUnavailable'],
  ['canvas_not_found', 'sourceSpaceUnavailable'],
])(
  'explains %s on notification and recovers on Retry without idle polling',
  async (code, message) => {
    vi.useFakeTimers();
    await render();
    mocks.getOwner.mockRejectedValueOnce(
      new ApiError(404, { code }, 'Internal lookup details'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4999);
    });
    expect(mocks.getOwner).toHaveBeenCalledTimes(1);
    expect(
      host
        .querySelector('[data-chat-thread]')
        ?.getAttribute('data-unavailable'),
    ).toBe('false');
    await act(async () => {
      mocks.sync?.({ type: 'invalidate', data: {} });
    });
    expect(mocks.getOwner).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-chat-thread]')).toBeNull();
    expect(host.querySelector('[role="alert"] p')?.textContent).toBe(
      `remoteConversation.${message}`,
    );
    const retry = host.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    );
    assert(retry);
    await act(async () => retry.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[data-chat-thread="thread"]')).not.toBeNull();
    expect(
      Object.values(useRemoteConversationOwnerStore.getState().entries)[0],
    ).not.toHaveProperty('errorCode');
  },
);

it('does not label an unrelated lookup failure as a deleted source', async () => {
  mocks.getOwner.mockRejectedValueOnce(
    new ApiError(404, {}, 'Lookup route unavailable'),
  );
  await render();
  expect(host.querySelector('[role="alert"] p')?.textContent).toBe(
    'Lookup route unavailable',
  );
});

it('centers a blocking workspace error using the same empty state and keeps Retry', async () => {
  const message =
    'Workspace has not been configured yet. Please set a workspace path first.';
  mocks.getOwner.mockRejectedValueOnce(new ApiError(503, {}, message));
  await render();
  const alert = host.querySelector('[role="alert"]');
  expect(alert?.classList.contains('grid-rows-[1fr_auto_2fr]')).toBe(true);
  expect(alert?.querySelector('svg.lucide-info')).not.toBeNull();
  expect(alert?.querySelector('p')?.textContent).toBe(message);
  expect(alert?.querySelector('button')?.textContent).toBe(
    'remoteConversation.retry',
  );
  expect(mocks.chat).not.toHaveBeenCalled();
});

it.each([
  new TypeError('Failed to fetch'),
  new ApiError(503, {}, 'Temporarily unavailable'),
])(
  'retains the mounted conversation and focused draft on transient failure: %s',
  async (error) => {
    vi.useFakeTimers();
    await render();
    const input = host.querySelector('input');
    assert(input);
    input.value = 'Unsent draft';
    input.focus();
    mocks.getOwner.mockRejectedValueOnce(error);
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(host.querySelector('input')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Unsent draft');
    expect(
      host
        .querySelector('[data-chat-thread]')
        ?.getAttribute('data-stream-unavailable'),
    ).toBe('false');
    expect(
      host
        .querySelector('[data-chat-thread]')
        ?.getAttribute('data-unavailable'),
    ).toBe('true');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(
      host.querySelector('[role="alert"]')?.classList.contains('shrink-0'),
    ).toBe(true);
    await act(async () => window.dispatchEvent(new Event('focus')));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(host.querySelector('input')).toBe(input);
    expect(
      host
        .querySelector('[data-chat-thread]')
        ?.getAttribute('data-unavailable'),
    ).toBe('false');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  },
);

it.each(['parent', 'child'])(
  'uses the unavailable empty state for an invalid owner with no history in %s',
  async (canvasId) => {
    mocks.canvasId = canvasId;
    await render();
    mocks.getOwner.mockRejectedValueOnce(
      new ApiError(404, { code: 'conversation_owner_missing' }, 'Missing'),
    );
    await act(async () => mocks.sync?.({ type: 'invalidate', data: {} }));
    expect(host.querySelector('input')).toBeNull();
    expect(
      host
        .querySelector('[role="status"]')
        ?.classList.contains('grid-rows-[1fr_auto_2fr]'),
    ).toBe(true);
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      'remoteConversation.sourceNodeMissing',
    );
  },
);

it.each(['parent', 'child'])(
  'retains history and the composer but disables actions after ownership disappears in %s',
  async (canvasId) => {
    mocks.canvasId = canvasId;
    useChatStore
      .getState()
      .setMessages('thread', [
        { id: 'old', role: 'user', content: 'Keep this history' },
      ]);
    await render();
    const input = host.querySelector('input');
    assert(input);
    input.value = 'Keep draft';
    input.focus();
    mocks.getOwner.mockRejectedValueOnce(
      new ApiError(404, { code: 'conversation_owner_missing' }, 'Missing'),
    );
    await act(async () => mocks.sync?.({ type: 'invalidate', data: {} }));
    expect(host.querySelector('input')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(
      host
        .querySelector('[data-chat-thread]')
        ?.getAttribute('data-unavailable'),
    ).toBe('true');
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      'remoteConversation.sourceNodeMissing',
    );
    expect(
      useChatStore.getState().threadsById.thread.messages[0],
    ).toMatchObject({ content: 'Keep this history' });
  },
);

it('invalidates the shared title when source metadata changes', async () => {
  await render();
  mocks.getOwner.mockResolvedValue({
    ...owner,
    source: { ...owner.source, label: 'Renamed' },
  });
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(mocks.invalidateTitle).toHaveBeenCalledWith('child', 'thread');
});
