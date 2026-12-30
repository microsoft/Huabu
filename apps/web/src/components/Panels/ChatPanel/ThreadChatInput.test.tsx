// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentApi } from '@/api/agent';
import { agentInboxApi } from '@/api/agentInbox';
import * as turnController from '@/hooks/agentTurnController';
import { refreshServerInbox } from '@/hooks/serverInbox';
import { ChatSessionProvider } from '@/hooks/useChatSession';
import { selectThreadDraft, useChatStore } from '@/store/chatStore';

import { ThreadChatInput } from './ThreadChatInput';

import type { ChatAttachment } from '@huabu/shared';
import type * as ReactI18next from 'react-i18next';

vi.mock('@/api/agentInbox', () => ({
  agentInboxApi: {
    edit: vi.fn(),
    remove: vi.fn(),
    get: vi.fn(async () => ({ paused: false, messages: [] })),
    steer: vi.fn(async () => ({ outcome: 'queued' })),
  },
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, options?: { status?: string }) => options?.status ?? key,
  }),
}));

vi.mock('@/components/Nodes/NodeRef/NodeRef', () => ({
  NodeRef: ({
    nodeId,
    attachment,
    strokeCount,
  }: {
    nodeId?: string;
    attachment?: ChatAttachment;
    strokeCount?: number;
  }) => (
    <span data-node-ref={nodeId} data-stroke-count={strokeCount}>
      {attachment?.label ?? nodeId}
    </span>
  ),
}));

vi.mock('./ChatInput', () => ({
  ChatInput: ({
    value,
    onChange,
    onSubmit,
  }: {
    value: string;
    onChange: (value: string) => void;
    onSubmit: (event: React.FormEvent, mode: 'ask') => void;
  }) => (
    <form onSubmit={(event) => onSubmit(event, 'ask')}>
      <textarea
        aria-label="Thread draft"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <button type="submit">Send</button>
    </form>
  ),
}));

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  useChatStore.setState({ threadsById: {} });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ThreadChatInput', () => {
  it.each([false, true])('rechecks with pending poll: %s', async (overlap) => {
    vi.useFakeTimers();
    const session = {
      threadId: 'receipt',
      ownerCanvasId: 'canvas',
      canvasId: 'canvas',
      conversationView: null,
    };
    const chat = useChatStore.getState();
    chat.setHistoryLoaded(session.threadId, true);
    const row = {
      id: 'a',
      threadId: session.threadId,
      source: 'chat' as const,
      status: 'pending' as const,
      content: 'Queued task',
      createdAt: 1,
      sequence: 1,
    };
    vi.mocked(agentInboxApi.get).mockResolvedValueOnce({
      revision: 1,
      paused: false,
      messages: [row],
    });
    await refreshServerInbox(session);
    chat.promoteQueuedTurnToSteer(session.threadId, 'a');
    chat.markQueuedTurnSteerAmbiguous(session.threadId, 'a');
    const departed = { revision: 2, paused: false, messages: [] };
    vi.mocked(agentInboxApi.get)
      .mockResolvedValueOnce(departed)
      .mockResolvedValueOnce(departed);
    const status = vi.spyOn(agentApi, 'messageStatus');
    const first =
      Promise.withResolvers<
        Awaited<ReturnType<typeof agentApi.messageStatus>>
      >();
    const second =
      Promise.withResolvers<
        Awaited<ReturnType<typeof agentApi.messageStatus>>
      >();
    status
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const identity = {
      threadId: session.threadId,
      requestId: 'a',
      messageId: 'a',
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <ChatSessionProvider value={session}>
          <ThreadChatInput onSubmit={vi.fn()} onStop={vi.fn()} mode="operate" />
        </ChatSessionProvider>,
      ),
    );
    const header = container.querySelector('section [role="status"]');
    expect(header?.textContent).toBe('chat.queueChecking');
    expect(container.querySelector('li')?.textContent).toContain('Queued task');
    await act(async () =>
      first.resolve({ ...identity, status: 'unknown', received: null }),
    );
    expect(header?.textContent).toBe('chat.queueUncertain');
    if (overlap) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(status).toHaveBeenCalledTimes(2);
    }
    const recheck = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'chat.queueCheck',
    );
    await act(async () => recheck?.click());
    expect(header?.textContent).toBe('chat.queueChecking');
    const disclosure = container.querySelector<HTMLButtonElement>(
      'li button[aria-expanded]',
    );
    act(() => disclosure?.click());
    expect(
      container.querySelector('[data-chat-prompt-content]')?.textContent,
    ).toBe('Queued task');
    expect(
      container.querySelector('li textarea, li button:not([aria-expanded])'),
    ).toBeNull();
    await act(async () =>
      second.resolve({ ...identity, status: 'accepted', received: true }),
    );
    expect(container.querySelector('section')).toBeNull();
    expect(status).toHaveBeenCalledTimes(2);
    expect(agentInboxApi.steer).not.toHaveBeenCalled();
  });

  it.each([false, true])('shares polls on failure: %s', async (fails) => {
    vi.useFakeTimers();
    const session = {
      threadId: 'two',
      canvasId: 'canvas',
      ownerCanvasId: 'canvas',
      conversationView: null,
    };
    const chat = useChatStore.getState();
    chat.setHistoryLoaded(session.threadId, true);
    vi.mocked(agentInboxApi.get).mockResolvedValueOnce({
      revision: 1,
      paused: false,
      messages: ['a', 'b'].map((id, sequence) => ({
        id,
        sequence,
        threadId: session.threadId,
        content: id,
        source: 'chat',
        status: 'pending',
        createdAt: 1,
      })),
    });
    await refreshServerInbox(session);
    for (const id of ['a', 'b']) {
      chat.promoteQueuedTurnToSteer(session.threadId, id);
      chat.markQueuedTurnSteerAmbiguous(session.threadId, id);
    }
    vi.mocked(agentInboxApi.get).mockResolvedValueOnce({
      revision: 2,
      paused: false,
      messages: [],
    });
    const gate = Promise.withResolvers<void>();
    const status = vi
      .spyOn(agentApi, 'messageStatus')
      .mockImplementation(async (threadId, _canvas, id) => {
        if (id === 'b') await gate.promise;
        else if (fails) throw new Error('Receipt unavailable');
        return {
          threadId,
          requestId: id,
          messageId: id,
          received: true,
          status: 'accepted',
        } as const;
      });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <ChatSessionProvider value={session}>
          <ThreadChatInput onSubmit={vi.fn()} onStop={vi.fn()} mode="operate" />
        </ChatSessionProvider>,
      ),
    );
    expect(container.querySelectorAll('li')).toHaveLength(fails ? 2 : 1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(status).toHaveBeenCalledTimes(2);
    await act(async () => gate.resolve());
    if (fails) {
      expect(container.textContent).toContain('Receipt unavailable');
      expect(container.querySelectorAll('li')).toHaveLength(1);
    } else expect(container.querySelector('section')).toBeNull();
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('edits a comment-only Chat row in place and serializes changes against the last acknowledgement', async () => {
    const session = {
      threadId: 'edit',
      canvasId: 'canvas',
      ownerCanvasId: 'canvas',
      conversationView: null,
    };
    const chat = useChatStore.getState();
    chat.setDraft(session.threadId, 'independent');
    const snapshot = (revision: number, content: string, comment: string) => ({
      paused: true,
      revision,
      messages: [
        {
          id: 'a',
          sequence: 1,
          threadId: session.threadId,
          source: 'chat' as const,
          status: 'pending' as const,
          createdAt: 1,
          content,
          ...(revision > 1 ? { edited: true as const } : {}),
          request: {
            content,
            quotedComments: [
              {
                quote: 'Keep this quote',
                comment,
                contextBefore: '',
                contextAfter: '',
              },
            ],
          },
        },
      ],
    });
    vi.mocked(agentInboxApi.get).mockResolvedValueOnce(
      snapshot(1, '', 'Original'),
    );
    const response = Promise.withResolvers<ReturnType<typeof snapshot>>();
    const edit = vi
      .mocked(agentInboxApi.edit)
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(snapshot(3, 'Body', 'Revised'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <ChatSessionProvider value={session}>
          <ThreadChatInput onSubmit={vi.fn()} onStop={vi.fn()} mode="operate" />
        </ChatSessionProvider>,
      ),
    );
    const summary = () =>
      container?.querySelector<HTMLButtonElement>('li button[aria-expanded]');
    expect(summary()?.textContent).toContain('Original');
    act(() => summary()?.click());
    act(() =>
      container
        ?.querySelector<HTMLButtonElement>(
          '[aria-label="messages.editQuotedComment"]',
        )
        ?.click(),
    );
    const fill = (selector: string, value: string) => {
      const field = container?.querySelector<HTMLTextAreaElement>(selector);
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(field, value);
      field?.dispatchEvent(new Event('input', { bubbles: true }));
    };
    act(() => fill('textarea[name="quoted-comment"]', 'Revised'));
    act(() => fill('[aria-label="chat.editQueued"]', 'Body'));
    expect(edit).toHaveBeenCalledOnce();
    await act(async () =>
      container?.querySelector<HTMLTextAreaElement>('form textarea')?.focus(),
    );
    act(() => summary()?.click());
    expect(summary()?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => response.resolve(snapshot(2, '', 'Revised')));
    expect(edit).toHaveBeenLastCalledWith('canvas', 'edit', 'a', {
      content: 'Body',
      expectedContent: '',
      expectedComments: ['Revised'],
      comments: [{ index: 0, comment: 'Revised' }],
    });
    expect(summary()?.textContent).toContain('Body');
    act(() => summary()?.click());
    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[aria-label="chat.editQueued"]',
      )?.value,
    ).toBe('Body');
    const thread = useChatStore.getState().threadsById.edit;
    expect(thread.queuedTurns[0].prepared.quotedComments?.[0]).toMatchObject({
      quote: 'Keep this quote',
      comment: 'Revised',
    });
    expect(thread.queuePaused).toBe(true);
    expect(selectThreadDraft(useChatStore.getState(), 'edit')).toBe(
      'independent',
    );
  });

  it.each([
    ['failed', true, 0, 'chat.queuePaused · chat.queueFailed'],
    ['failed', false, 0, 'chat.queueFailed'],
    ['uncertain', false, 0, 'chat.queueUncertain'],
    ['failed', true, 1, 'chat.queuePaused'],
    ['uncertain', true, 1, 'chat.queuePaused'],
  ] as const)(
    'chooses the FIFO action for %s with paused=%s at index %i',
    async (status, paused, index, label) => {
      const session = {
        threadId: 'thread-test',
        canvasId: 'canvas-test',
        ownerCanvasId: 'canvas-test',
        conversationView: null,
      };
      useChatStore.getState().setHistoryLoaded(session.threadId, true);
      vi.mocked(agentInboxApi.get).mockResolvedValueOnce({
        revision: 1,
        paused,
        messages: ['first', 'next'].map((id, sequence) => ({
          id,
          sequence,
          threadId: session.threadId,
          source: 'chat',
          request: { content: id },
          status: sequence === index ? status : 'pending',
          createdAt: 1,
          content: id,
        })),
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <ChatSessionProvider value={session}>
            <ThreadChatInput
              onSubmit={vi.fn()}
              onStop={vi.fn()}
              mode="operate"
            />
          </ChatSessionProvider>,
        );
      });
      expect(
        container.querySelector('section [role="status"]')?.textContent,
      ).toBe(label);
      expect(container.textContent?.includes('chat.resumeQueue')).toBe(
        index === 1,
      );
      if (status === 'failed' && index === 0) {
        act(() =>
          useChatStore.getState().setMessages(session.threadId, [
            {
              id: 'history',
              role: 'user',
              content: 'first',
              requestId: 'first',
              historyTurnId: 'turn',
              delivery: 'undelivered',
            },
          ]),
        );
        expect(container.querySelectorAll('li')).toHaveLength(1);
        expect(
          container.querySelector('section [role="status"]')?.textContent,
        ).toBe(label);
        expect(container.textContent).toContain('chat.queueRetry');
      }
      expect(container.textContent).not.toContain('chat.queuePending');
      expect(container.textContent).toContain('next');
    },
  );

  it('keeps the last sendable local text when only a Skill remains', () => {
    const session = {
      threadId: 'local',
      canvasId: '',
      ownerCanvasId: '',
      conversationView: null,
    };
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'local-row',
      status: 'pending',
      prepared: {
        session,
        inputKind: 'text',
        content: 'Keep',
        mode: 'operate',
        agentBinding: { kind: 'internal' },
        settings: { modelId: null, reasoningEffort: null },
        invokedSkills: ['review'],
        sources: { canvasId: '', canvasContext: { selectedNodes: [] } },
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider value={session}>
          <ThreadChatInput onSubmit={vi.fn()} onStop={vi.fn()} mode="operate" />
        </ChatSessionProvider>,
      ),
    );
    act(() =>
      container
        ?.querySelector<HTMLButtonElement>('li button[aria-expanded]')
        ?.click(),
    );
    const field = container.querySelector<HTMLTextAreaElement>(
      '[aria-label="chat.editQueued"]',
    );
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(field, '');
      field?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'chat.queueEditEmpty',
    );
    expect(
      useChatStore.getState().threadsById.local.queuedTurns[0].prepared.content,
    ).toBe('Keep');
  });

  it('renders queued snapshots as user messages with their full context without a reload warning', () => {
    const session = {
      threadId: 'thread-test',
      canvasId: 'canvas-test',
      ownerCanvasId: 'canvas-test',
      conversationView: null,
    };
    const chat = useChatStore.getState();
    chat.enqueueTurn(session.threadId, {
      id: 'queued-1',
      status: 'pending',
      prepared: {
        session,
        inputKind: 'text',
        content: 'Full queued request\nWith a second line',
        mode: 'operate',
        agentBinding: { kind: 'internal' },
        settings: { modelId: null, reasoningEffort: null },
        invokedSkills: ['review'],
        quotedComments: [
          {
            quote: 'Original passage',
            comment: 'Explain this',
            contextBefore: '',
            contextAfter: '',
          },
        ],
        attachments: [
          {
            type: 'image',
            source: 'upload',
            url: '/image.png',
            label: 'Attached image',
          },
        ],
        sources: {
          canvasId: session.canvasId,
          canvasContext: {
            selectedNodes: [
              {
                id: 'sketch-1',
                type: 'sketch',
                strokeIds: ['stroke-1', 'stroke-2'],
              },
            ],
          },
        },
      },
    });
    const onCommit = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider value={session}>
          <ThreadChatInput
            onSubmit={vi.fn()}
            onStop={vi.fn()}
            onCommit={onCommit}
            mode="operate"
          >
            <div data-change-review>Changes</div>
          </ThreadChatInput>
        </ChatSessionProvider>,
      ),
    );
    const preview = container.querySelector<HTMLButtonElement>(
      'li button[aria-expanded]',
    );
    expect(preview?.getAttribute('aria-expanded')).toBe('false');
    expect(preview?.getAttribute('aria-label')).toContain(
      'chat.expandQueuedMessage: 1 · Full queued request',
    );
    expect(
      container.querySelector('[data-queue-preview]')?.textContent,
    ).toContain('Full queued request');
    expect(container.querySelector('[data-chat-user-message]')).toBeNull();
    act(() => preview?.click());
    expect(preview?.getAttribute('aria-label')).toContain(
      'chat.collapseQueuedMessage: 1 · Full queued request',
    );
    const message = container.querySelector('[data-chat-user-message]');
    expect(
      message?.querySelector('[data-chat-prompt-content]')?.textContent,
    ).toBe('Full queued request\nWith a second line');
    expect(message?.querySelector('blockquote')?.textContent).toBe(
      'Original passage',
    );
    expect(message?.textContent).toContain('Explain this');
    expect(message?.textContent).toContain('/review');
    expect(message?.textContent).toContain('Attached image');
    expect(
      message
        ?.querySelector('[data-node-ref="sketch-1"]')
        ?.getAttribute('data-stroke-count'),
    ).toBe('2');
    expect(container.textContent).not.toContain('chat.queueMemoryOnly');
    const row = container.querySelector('li');
    // The list has one heading even while the follow-up awaits admission.
    expect(
      container.querySelector('section [role="status"]')?.textContent,
    ).toBe('chat.queuePending');
    expect(row?.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).not.toContain('chat.queueCount');
    const queue = container.querySelector('section');
    const changes = container.querySelector('[data-change-review]');
    const input = container.querySelector('form');
    expect(queue?.nextElementSibling).toBe(changes);
    expect(changes?.nextElementSibling).toBe(input);
    expect(
      useChatStore.getState().threadsById[session.threadId].messages,
    ).toEqual([]);
    const removeButton = () =>
      container?.querySelector<HTMLButtonElement>(
        '[aria-label="chat.removeFromQueue"], [title="chat.removeFromQueue"]',
      );
    for (const turnStatus of ['sending', 'pending'] as const) {
      act(() =>
        chat.setQueuedTurnStatus(session.threadId, 'queued-1', turnStatus),
      );
      expect(row?.querySelector('[role="status"]')).toBeNull();
      expect(
        container.querySelector('section [role="status"]')?.textContent,
      ).toBe(
        turnStatus === 'sending' ? 'chat.queueSending' : 'chat.queuePending',
      );
      // Actions only while it waits.
      expect(removeButton()?.disabled).toBe(turnStatus !== 'pending');
    }
    act(() => chat.setThreadStopping(session.threadId, true));
    expect(removeButton()?.disabled).toBe(false);
    act(() => chat.setThreadStopping(session.threadId, false));
    // Once the turn being sent is in the conversation it is not listed twice.
    act(() => {
      chat.setQueuedTurnStatus(session.threadId, 'queued-1', 'sending');
      chat.addMessage(session.threadId, {
        id: 'sent',
        role: 'user',
        content: 'Full queued request',
        queuedTurnId: 'queued-1',
      });
    });
    expect(container.querySelector('section')).toBeNull();
    // Sent back to pending, it is listed again so it can be resumed or removed.
    act(() =>
      chat.setQueuedTurnStatus(session.threadId, 'queued-1', 'pending'),
    );
    expect(container.querySelector('section')).not.toBeNull();
    expect(removeButton()?.disabled).toBe(false);
    act(() => chat.setMessages(session.threadId, []));
    act(() => chat.setQueuePaused(session.threadId, true));
    expect(container.textContent).toContain('chat.queuePaused');
    const resume = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'chat.resumeQueue',
    );
    expect(resume?.disabled).toBe(false);
    act(() =>
      chat.setQueuedTurnStatus(session.threadId, 'queued-1', 'sending'),
    );
    expect(resume?.disabled).toBe(true);
    act(() =>
      chat.setQueuedTurnStatus(session.threadId, 'queued-1', 'pending'),
    );
    // A running turn does not stop the pause from being lifted.
    act(() => chat.setThreadLoading(session.threadId, true));
    expect(resume?.disabled).toBe(false);
    act(() => chat.setThreadLoading(session.threadId, false));
    act(() =>
      container
        ?.querySelector<HTMLButtonElement>(
          '[aria-label="chat.removeFromQueue"]',
        )
        ?.click(),
    );
    expect(onCommit).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-chat-user-message]')).toBeNull();
    expect(container.querySelector('section')).toBeNull();
    expect(container.firstElementChild).toBe(changes);
    expect(changes?.nextElementSibling).toBe(input);
  });

  it('offers a labelled send-now action on each queued message while a turn runs, and lists the queued heading once', () => {
    const steer = vi
      .spyOn(turnController, 'steerAgentTurn')
      .mockResolvedValue(undefined);
    const session = {
      threadId: 'thread-test',
      canvasId: 'canvas-test',
      ownerCanvasId: 'canvas-test',
      conversationView: null,
    };
    const chat = useChatStore.getState();
    for (const id of ['queued-1', 'queued-2']) {
      chat.enqueueTurn(session.threadId, {
        id,
        status: 'pending',
        prepared: {
          session,
          inputKind: 'text',
          content: `Message ${id}`,
          invokedSkills: ['review'],
          mode: 'operate',
          agentBinding: { kind: 'internal' },
          settings: { modelId: null, reasoningEffort: null },
          sources: {
            canvasId: session.canvasId,
            canvasContext: { selectedNodes: [] },
          },
        },
      });
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const render = (isStreaming: boolean) =>
      act(() =>
        root?.render(
          <ChatSessionProvider value={session}>
            <ThreadChatInput
              onSubmit={vi.fn()}
              onStop={vi.fn()}
              mode="operate"
              isStreaming={isStreaming}
            />
          </ChatSessionProvider>,
        ),
      );
    render(false);
    expect(
      container.querySelector('button[aria-label="chat.steerQueuedLabel"]'),
    ).toBeNull();
    render(true);
    const actions = [
      ...container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="chat.steerQueuedLabel"]',
      ),
    ];
    expect(actions).toHaveLength(2);
    const toggleAll = () =>
      container
        ?.querySelector<HTMLButtonElement>(
          'section > div button[aria-expanded]',
        )
        ?.click();
    act(toggleAll);
    expect(container.querySelector('ol')?.hidden).toBe(true);
    act(toggleAll);
    expect(container.querySelector('ol')?.hidden).toBe(false);
    expect(container.querySelectorAll('[data-chat-user-message]')).toHaveLength(
      0,
    );
    // Two queued messages share one "queued" heading.
    expect(container.textContent?.split('chat.queuePending').length).toBe(2);
    act(() => actions[1]?.click());
    // The chosen message moves to the head, marked as a steer.
    expect(
      useChatStore
        .getState()
        .threadsById[
          session.threadId
        ].queuedTurns.map((turn) => [turn.id, turn.steer]),
    ).toEqual([
      ['queued-2', true],
      ['queued-1', undefined],
    ]);
    expect(steer).toHaveBeenCalledWith(session, 'queued-2');
  });

  it('shows a steered message as sending at once and has no hover actions, which return once it is queued again', () => {
    const session = {
      threadId: 'thread-test',
      canvasId: 'canvas-test',
      ownerCanvasId: 'canvas-test',
      conversationView: null,
    };
    const chat = useChatStore.getState();
    chat.enqueueTurn(session.threadId, {
      id: 'queued-1',
      status: 'pending',
      steer: true,
      prepared: {
        session,
        inputKind: 'text',
        content: 'Steered message',
        mode: 'operate',
        agentBinding: { kind: 'internal' },
        settings: { modelId: null, reasoningEffort: null },
        sources: {
          canvasId: session.canvasId,
          canvasContext: { selectedNodes: [] },
        },
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider value={session}>
          <ThreadChatInput
            onSubmit={vi.fn()}
            onStop={vi.fn()}
            mode="operate"
            isStreaming
          />
        </ChatSessionProvider>,
      ),
    );
    expect(container.textContent).toContain('chat.queueSending');
    expect(container.textContent).not.toContain('chat.queuePending');
    // No hover capsule at all: neither send again nor remove.
    expect(
      container.querySelector(
        '[aria-label="chat.steerQueuedLabel"], [aria-label="chat.removeFromQueue"], [title="chat.removeFromQueue"]',
      ),
    ).toBeNull();
    // Not taken after all: an ordinary queued message again.
    act(() =>
      useChatStore
        .getState()
        .clearQueuedTurnSteer(session.threadId, 'queued-1'),
    );
    expect(container.textContent).not.toContain('chat.queueSending');
    expect(container.textContent).toContain('chat.queuePending');
    expect(
      container.querySelector(
        '[aria-label="chat.removeFromQueue"], [title="chat.removeFromQueue"]',
      ),
    ).not.toBeNull();
  });

  it('hides only the dispatching echo owned by a disconnected bubble in this Space', async () => {
    const session = {
      threadId: 'thread-test',
      canvasId: 'canvas-test',
      ownerCanvasId: 'canvas-test',
      conversationView: null,
    };
    const chat = useChatStore.getState();
    chat.setHistoryLoaded(session.threadId, true);
    const bubble = {
      id: 'local',
      role: 'user' as const,
      content: 'Same text',
      requestId: 'a',
      delivery: 'confirming' as const,
      receivedInboxCanvasId: session.ownerCanvasId,
    };
    chat.addMessage(session.threadId, bubble);
    vi.mocked(agentInboxApi.get).mockResolvedValueOnce({
      revision: 5,
      paused: false,
      messages: ['a', 'b'].map((id, sequence) => ({
        id,
        sequence,
        threadId: session.threadId,
        source: 'chat',
        status: 'dispatching',
        createdAt: 1,
        content: bubble.content,
      })),
    });
    await refreshServerInbox(session);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider value={session}>
          <ThreadChatInput onSubmit={vi.fn()} onStop={vi.fn()} mode="operate" />
        </ChatSessionProvider>,
      ),
    );
    expect(container.textContent?.match(/Same text/g)).toHaveLength(1);
    act(() =>
      chat.setMessages(session.threadId, [
        { ...bubble, receivedInboxCanvasId: 'other' },
      ]),
    );
    expect(container.textContent?.match(/Same text/g)).toHaveLength(2);
  });

  it.each(['confirmed', 'failed'])(
    'restores server removal after Stop is %s',
    async (outcome) => {
      const session = {
        threadId: 'thread-test',
        canvasId: 'canvas-test',
        ownerCanvasId: 'canvas-test',
        conversationView: null,
      };
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(session.threadId, true);
      const stop =
        Promise.withResolvers<
          Awaited<ReturnType<typeof agentApi.stopThread>>
        >();
      vi.spyOn(agentApi, 'stopThread').mockReturnValueOnce(stop.promise);
      const remove = vi
        .mocked(agentInboxApi.remove)
        .mockClear()
        .mockResolvedValueOnce({ revision: 2, paused: true, messages: [] });
      vi.mocked(agentInboxApi.get).mockResolvedValueOnce({
        revision: 1,
        paused: false,
        messages: [
          {
            id: 'queued',
            threadId: session.threadId,
            source: 'chat',
            status: 'pending',
            sequence: 1,
            createdAt: 1,
            content: 'Follow up',
          },
        ],
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () =>
        root?.render(
          <ChatSessionProvider value={session}>
            <ThreadChatInput
              onSubmit={vi.fn()}
              onStop={vi.fn()}
              mode="operate"
              isStreaming
            />
          </ChatSessionProvider>,
        ),
      );
      const button = () =>
        container?.querySelector<HTMLButtonElement>(
          '[aria-label="chat.removeFromQueue"]',
        );
      expect(button()?.disabled).toBe(false);
      act(() => turnController.stopAgentTurn(session));
      expect(button()?.disabled).toBe(true);
      act(() => button()?.click());
      expect(remove).not.toHaveBeenCalled();
      await act(async () => {
        if (outcome === 'confirmed')
          stop.resolve({ stopped: true, acceptance: null });
        else stop.reject(new Error('Stop unavailable'));
      });
      expect(button()?.disabled).toBe(false);
      await act(async () => button()?.click());
      expect(remove).toHaveBeenCalledExactlyOnceWith(
        session.ownerCanvasId,
        session.threadId,
        'queued',
      );
      expect(button()).toBeNull();
    },
  );

  it('keeps a departed Steer read-only until its own history arrives', async () => {
    const session = {
      threadId: 'thread-test',
      canvasId: 'canvas-test',
      ownerCanvasId: 'canvas-test',
      conversationView: null,
    };
    const chat = useChatStore.getState();
    chat.setHistoryLoaded(session.threadId, true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <ChatSessionProvider value={session}>
          <ThreadChatInput
            onSubmit={vi.fn()}
            onStop={vi.fn()}
            mode="operate"
            isStreaming
          />
        </ChatSessionProvider>,
      ),
    );
    vi.mocked(agentInboxApi.get).mockResolvedValueOnce({
      revision: 4,
      paused: false,
      messages: [
        {
          id: 'b',
          threadId: session.threadId,
          source: 'chat',
          status: 'pending',
          sequence: 1,
          createdAt: 1,
          content: 'Same text',
          request: {
            content: 'Same text',
            quotedComments: [
              {
                quote: 'Original passage',
                comment: 'Check this',
                contextBefore: '',
                contextAfter: '',
              },
            ],
            attachments: [
              {
                type: 'image',
                source: 'upload',
                url: '/image.png',
                label: 'Attached image',
              },
            ],
          },
        },
      ],
    });
    await act(async () => {
      await refreshServerInbox(session);
    });
    vi.mocked(agentInboxApi.get).mockResolvedValueOnce({
      revision: 8,
      paused: false,
      messages: [],
    });
    await act(async () => {
      chat.promoteQueuedTurnToSteer(session.threadId, 'b');
      await turnController.steerAgentTurn(session, 'b');
    });
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toEqual([]);
    expect(container.textContent?.match(/Same text/g)).toHaveLength(1);
    const preview = container.querySelector<HTMLButtonElement>(
      'li button[aria-expanded]',
    );
    act(() => preview?.click());
    expect(preview?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('li blockquote')?.textContent).toBe(
      'Original passage',
    );
    expect(container.textContent).toContain('Check this');
    expect(container.textContent).toContain('Attached image');
    expect(
      container.querySelector(
        'li textarea, li [aria-label="chat.steerQueuedLabel"], li [title="chat.removeFromQueue"]',
      ),
    ).toBeNull();
    act(() => preview?.click());
    expect(container.querySelector('[data-chat-user-message]')).toBeNull();
    const user = {
      id: 'a:0',
      historyTurnId: 'a',
      role: 'user' as const,
      requestId: 'a',
      content: 'Same text',
    };
    act(() => {
      chat.setMessages(session.threadId, [user]);
      chat.setHistoryLoaded(session.threadId, true);
    });
    expect(container.textContent).toContain('Same text');
    act(() => {
      chat.setMessages(session.threadId, [
        user,
        { ...user, id: 'b:0', historyTurnId: 'b', requestId: 'b' },
      ]);
      chat.setHistoryLoaded(session.threadId, true);
    });
    expect(container.textContent).not.toContain('Same text');
    expect(agentInboxApi.steer).toHaveBeenCalledOnce();
  });

  it('updates its thread draft without rerendering its parent', () => {
    let parentRenderCount = 0;
    const onSubmit = vi.fn();

    function Parent() {
      parentRenderCount++;
      return (
        <ThreadChatInput onSubmit={onSubmit} onStop={vi.fn()} mode="ask" />
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider
          value={{
            threadId: 'thread-test',
            canvasId: 'canvas-test',
            ownerCanvasId: 'canvas-test',
            conversationView: null,
          }}
        >
          <Parent />
        </ChatSessionProvider>,
      ),
    );

    const textarea = container.querySelector('textarea');
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      valueSetter?.call(textarea, 'thread-local draft');
      textarea?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(parentRenderCount).toBe(1);
    expect(selectThreadDraft(useChatStore.getState(), 'thread-test')).toBe(
      'thread-local draft',
    );
    expect(textarea?.value).toBe('thread-local draft');

    act(() => {
      container
        ?.querySelector('form')
        ?.dispatchEvent(new SubmitEvent('submit', { bubbles: true }));
    });
    expect(onSubmit).toHaveBeenCalledWith(
      expect.anything(),
      'ask',
      'thread-local draft',
      undefined,
    );
  });
});
