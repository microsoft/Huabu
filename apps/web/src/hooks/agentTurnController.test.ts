// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentTurnFailedError, ApiError } from '@/api/_client';
import { getAgentConversationOwner } from '@/api/agent';
import { ThreadChatInput } from '@/components/Panels/ChatPanel/ThreadChatInput';
import { ChatSessionProvider } from '@/hooks/useChatSession';
import { useAcpThreadChangesStore } from '@/store/acpThreadChangesStore';
import useCanvasStore from '@/store/canvasStore';
import { keepUnsentMessages } from '@/store/chatHistoryCache';
import {
  selectThreadExcludeCanvasSelection,
  selectThreadIsLoading,
  selectThreadMessages,
  selectThreadTurnPhase,
  useChatStore,
} from '@/store/chatStore';
import { resolveConversationPreparation } from '@/store/conversationPreparation';
import { useGesturePreviewStore } from '@/store/gesturePreviewStore';
import {
  conversationOwnerKey,
  useRemoteConversationOwnerStore,
} from '@/store/remoteConversationOwner';
import { createPageLifecycle, pageLifecycle } from '@/utils/pageLifecycle';

import {
  claimAgentStream,
  hasAgentStreamClaim,
} from './agentStreamCoordinator';
import {
  captureAgentTurnSources,
  dispatchAgentTurn,
  handleStreamEvent,
  observeAgentTurnAcceptance,
  prepareAgentTurn,
  prepareAgentTurnRetry,
  hasUnreconciledAgentTurn,
  reconcileAgentTurnAfterReconnect,
  holdAgentTurnQueue,
  steerAgentTurn,
  resetAgentTurnAcceptanceObserversForTests,
  resumeAgentTurnQueue,
  settleAgentTurnQueue,
  isTurnInFlight,
  mustQueueNewSend,
  stopAgentTurn,
} from './agentTurnController';
import { pauseAgentTurnQueueAfterFailure } from './agentTurnQueue';
import { isSteering } from './agentTurnSteer';
import { useAgentStream, type UseAgentStreamReturn } from './useAgentStream';
import { useChatHistory } from './useChatHistory';

import type { ChatSession } from './useChatSession';
import type { AgentStreamCallbacks } from '@/api/agent';
import type * as CanvasStoreModule from '@/store/canvasStore';
import type * as ConversationOwnerModule from '@/store/conversationOwner';
import type { ChatAttachment, AgentMessageStatus } from '@huabu/shared';

const mocks = vi.hoisted(() => ({
  stream: vi.fn(),
  stop: vi.fn(),
  lookup: vi.fn(),
  steerAcp: vi.fn(),
  save: vi.fn(),
  validate: vi.fn(),
  draft: vi.fn(),
  history: vi.fn(),
  reconnect: vi.fn(),
}));

function lookupResult(
  requestId: string,
  accepted: boolean,
): AgentMessageStatus {
  const identity = {
    threadId: session.threadId,
    messageId: requestId,
    requestId,
  };
  return accepted
    ? { ...identity, received: true, status: 'accepted', turnAccepted: true }
    : { ...identity, received: null, status: 'unknown' };
}

vi.mock('react-i18next', async (original) => ({
  ...((await original()) as object),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/Panels/ChatPanel/ContextUsageRing', () => ({
  ContextUsageRing: () => null,
}));
vi.mock('@/components/Panels/ChatPanel/ChatContextSources', () => ({
  ChatContextSources: () => null,
}));
vi.mock('@/components/Panels/ChatPanel/useSlashCommandTypeahead', () => ({
  useSlashCommandTypeahead: () => ({
    slashState: null,
    slashMenuRef: { current: null },
    syncCaret: vi.fn(),
    acceptSlashCommand: vi.fn(),
    handleKeyDown: () => false,
  }),
}));

vi.mock('@/api/agent', () => ({
  streamAgentConversationOwner: vi.fn(() => Promise.resolve()),
  getAgentConversationOwner: vi.fn(
    async (canvasId: string, threadId: string) => ({
      canvasId,
      threadId,
      nodeId: 'question-1',
      spaceTitle: 'Original Space',
      source: { agentBinding: { kind: 'internal' } },
    }),
  ),
  agentApi: {
    streamMessage: mocks.stream,
    stopThread: mocks.stop,
    messageStatus: mocks.lookup,
    fetchHistoryPage: mocks.history,
    reconnectStream: mocks.reconnect,
  },
}));
vi.mock('@/api/acp', async (original) => ({
  ...((await original()) as object),
  steerAcpThread: mocks.steerAcp,
}));
// Keep coverage of the retained transient queue/steer engine. Space-owned
// delivery and its server projection are exercised in serverInbox.test.ts.
vi.mock('./serverInbox', () => ({
  hasServerInbox: () => false,
  refreshServerInbox: vi.fn(async () => {}),
}));
vi.mock('@/api/conversationTitles', () => ({
  queryConversationTitles: vi.fn(async () => ({ titles: {} })),
  setConversationTitle: vi.fn(),
}));
vi.mock('@/store/canvasStore', async (original) => ({
  ...((await original()) as object),
  saveCanvasForSubmission: mocks.save,
}));
vi.mock('@/store/conversationOwner', async (original) => ({
  ...((await original()) as object),
  validateConversationView: mocks.validate,
  awaitConversationDraft: mocks.draft,
}));

const session: ChatSession = {
  canvasId: 'canvas-1',
  ownerCanvasId: 'canvas-1',
  threadId: 'thread-1',
  conversationView: null,
};
const questionSession: ChatSession = {
  ...session,
  conversationView: {
    presentationAnchor: { canvasId: 'canvas-1', nodeId: 'question-1' },
    conversationOwner: {
      canvasId: 'canvas-1',
      nodeId: 'question-1',
      threadId: 'thread-1',
    },
  },
};
let root: Root | undefined;
let container: HTMLDivElement | undefined;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function request(
  inputKind: 'text' | 'ink-intent' | 'selection-intent' = 'text',
  owner = session,
) {
  return prepareAgentTurn({
    session: owner,
    inputKind,
    content: inputKind === 'text' ? 'Hello' : '',
    mode: 'operate',
    sources: captureAgentTurnSources(owner),
  });
}

describe('steering a running turn', () => {
  const external = {
    kind: 'external' as const,
    profileId: 'profile-1',
    alias: 'Agent',
  };

  function queueSteer(content = 'Change course', plain = true) {
    const prepared = {
      ...request(),
      content,
      agentBinding: external,
      sources: {
        canvasId: session.canvasId,
        canvasContext: { selectedNodes: [] },
      },
      ...(plain ? {} : { attachments: [{ id: 'a' } as never] }),
    };
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'steer-1',
      prepared,
      status: 'pending',
      steer: true,
    });
  }

  it('hands the message to an agent that takes it in place, without interrupting', async () => {
    mocks.steerAcp.mockResolvedValueOnce({ outcome: 'injected' });
    queueSteer();
    await steerAgentTurn(session, 'steer-1');
    expect(mocks.steerAcp).toHaveBeenCalledWith(
      session.threadId,
      { text: 'Change course' },
      session.ownerCanvasId,
    );
    expect(mocks.stop).not.toHaveBeenCalled();
    const thread = useChatStore.getState().threadsById[session.threadId];
    expect(thread.queuedTurns).toEqual([]);
    expect(thread.messages).toEqual([]);
    expect(thread.historyLoaded).toBe(false);
  });

  it('shows the stream echo of an in-place steer once, and answers after it', async () => {
    mocks.steerAcp.mockResolvedValueOnce({ outcome: 'injected' });
    queueSteer();
    await steerAgentTurn(session, 'steer-1');
    const ctx = { threadId: session.threadId, assistantId: 'assistant-before' };
    handleStreamEvent(
      { type: 'user_steer', data: { content: 'Change course' } },
      ctx,
    );
    const users = () =>
      useChatStore
        .getState()
        .threadsById[
          session.threadId
        ].messages.filter((message) => message.role === 'user' && message.content === 'Change course');
    expect(users()).toHaveLength(1);
    expect(ctx.assistantId).not.toBe('assistant-before');
    // A steer sent from elsewhere has no local copy and is shown.
    handleStreamEvent(
      { type: 'user_steer', data: { content: 'From another tab' } },
      ctx,
    );
    expect(
      useChatStore
        .getState()
        .threadsById[
          session.threadId
        ].messages.some((message) => message.role === 'user' && message.content === 'From another tab'),
    ).toBe(true);
  });

  it('reads output after a steer below it, across the events of one stream', async () => {
    mocks.stream.mockImplementation(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
        callbacks.onEvent({ type: 'text_delta', data: { content: 'Before' } });
        callbacks.onEvent({
          type: 'user_steer',
          data: { content: 'Change course' },
        });
        callbacks.onEvent({ type: 'text_delta', data: { content: 'After' } });
        callbacks.onEvent({ type: 'done', data: { message: 'Done' } });
        callbacks.onComplete();
      },
    );
    await dispatchAgentTurn(request());
    const messages = selectThreadMessages(
      useChatStore.getState(),
      session.threadId,
    ).slice(-4);
    expect(
      messages.map((message) =>
        message.role === 'assistant'
          ? `assistant:${message.segments.map((s) => ('text' in s ? s.text : '')).join('')}`
          : `${message.role}:${'content' in message ? message.content : ''}`,
      ),
    ).toEqual([
      'user:Hello',
      'assistant:Before',
      'user:Change course',
      'assistant:After',
    ]);
  });

  it('shows a steered message once when the stream echo arrives before the response', async () => {
    let finishSteer!: () => void;
    mocks.steerAcp.mockReturnValueOnce(
      new Promise((resolve) => {
        finishSteer = () => resolve({ outcome: 'injected' });
      }),
    );
    queueSteer();
    const steering = steerAgentTurn(session, 'steer-1');
    const ctx = { threadId: session.threadId, assistantId: 'assistant-before' };
    handleStreamEvent(
      { type: 'user_steer', data: { content: 'Change course' } },
      ctx,
    );
    finishSteer();
    await steering;
    expect(
      useChatStore
        .getState()
        .threadsById[
          session.threadId
        ].messages.filter((message) => message.role === 'user' && message.content === 'Change course'),
    ).toHaveLength(1);
  });

  it('shows a steered message once when the response arrives after the stream has finished', async () => {
    let finishSteer!: () => void;
    mocks.steerAcp.mockReturnValueOnce(
      new Promise((resolve) => {
        finishSteer = () => resolve({ outcome: 'injected' });
      }),
    );
    queueSteer();
    const steering = steerAgentTurn(session, 'steer-1');
    const ctx = { threadId: session.threadId, assistantId: 'assistant-before' };
    handleStreamEvent(
      { type: 'user_steer', data: { content: 'Change course' } },
      ctx,
    );
    handleStreamEvent({ type: 'done', data: { message: 'Done' } }, ctx);
    finishSteer();
    await steering;
    expect(
      useChatStore
        .getState()
        .threadsById[
          session.threadId
        ].messages.filter((message) => message.role === 'user' && message.content === 'Change course'),
    ).toHaveLength(1);
  });

  it('steers a queued message once however often it is clicked', async () => {
    let finishSteer!: () => void;
    mocks.steerAcp.mockReturnValue(
      new Promise((resolve) => {
        finishSteer = () => resolve({ outcome: 'injected' });
      }),
    );
    queueSteer();
    const first = steerAgentTurn(session, 'steer-1');
    const second = steerAgentTurn(session, 'steer-1');
    finishSteer();
    await Promise.all([first, second]);
    expect(mocks.steerAcp).toHaveBeenCalledOnce();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it('keeps updating a tool call in the message it started in after a steer', () => {
    const ctx = { threadId: session.threadId, assistantId: 'assistant-before' };
    handleStreamEvent(
      {
        type: 'tool_call',
        data: { toolCallId: 'tool-1', title: 'Run', status: 'in_progress' },
      },
      ctx,
    );
    handleStreamEvent(
      { type: 'user_steer', data: { content: 'Change course' } },
      ctx,
    );
    handleStreamEvent(
      {
        type: 'tool_call_update',
        data: { toolCallId: 'tool-1', status: 'completed' },
      },
      ctx,
    );
    const tools = selectThreadMessages(
      useChatStore.getState(),
      session.threadId,
    ).flatMap((message) =>
      message.role === 'assistant'
        ? message.segments.filter((segment) => segment.kind === 'tool')
        : [],
    );
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolCallId: 'tool-1',
      status: 'completed',
    });
  });

  it('forgets an interrupting steer that was removed before the Stop settled', async () => {
    mocks.stop.mockReturnValue(new Promise(() => {}));
    queueSteer('With a file', false);
    await steerAgentTurn(session, 'steer-1');
    // The user takes it back; nothing is left for the flag to belong to.
    act(() =>
      useChatStore.getState().removeQueuedTurn(session.threadId, 'steer-1'),
    );
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'later',
      status: 'pending',
      prepared: request(),
    });
    useChatStore.getState().setQueuePaused(session.threadId, false);
    // A later failure must pause the queue as it always does.
    pauseAgentTurnQueueAfterFailure(session.threadId);
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(true);
  });

  it('does not attribute identical anonymous echoes to a steer with a lost receipt or resend it', async () => {
    mocks.steerAcp.mockRejectedValueOnce(new Error('connection lost'));
    queueSteer();
    // A turn is running: the message keeps waiting rather than being sent.
    const running = holdAgentTurnQueue(session);
    await steerAgentTurn(session, 'steer-1');
    expect(mocks.stop).not.toHaveBeenCalled();
    const queued = () =>
      useChatStore.getState().threadsById[session.threadId].queuedTurns;
    expect(queued()).toMatchObject([
      { id: 'steer-1', status: 'pending', steerAmbiguous: true },
    ]);
    expect(queued()[0]?.steer).toBe(false);
    // Neither event identifies the pending request.
    handleStreamEvent(
      { type: 'user_steer', data: { content: 'Change course' } },
      { threadId: session.threadId, assistantId: 'assistant-before' },
    );
    handleStreamEvent(
      { type: 'user_steer', data: { content: 'Change course' } },
      { threadId: session.threadId, assistantId: 'assistant-before' },
    );
    expect(queued()).toMatchObject([{ steerAmbiguous: true }]);
    running();
    await Promise.resolve();
    expect(mocks.steerAcp).toHaveBeenCalledOnce();
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(
      useChatStore
        .getState()
        .threadsById[
          session.threadId
        ].messages.filter((message) => message.role === 'user' && message.content === 'Change course'),
    ).toHaveLength(2);
  });

  it('keeps an unanswered steer separate from an earlier anonymous echo', async () => {
    let fail!: (error: Error) => void;
    mocks.steerAcp.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    queueSteer();
    const steering = steerAgentTurn(session, 'steer-1');
    handleStreamEvent(
      { type: 'user_steer', data: { content: 'Change course' } },
      { threadId: session.threadId, assistantId: 'assistant-before' },
    );
    fail(new Error('connection lost'));
    await steering;
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toMatchObject([{ steerAmbiguous: true }]);
  });

  it.each([
    ['the agent cannot take input mid-turn', { outcome: 'unsupported' }],
    ['no turn is running', { outcome: 'not_running' }],
  ])('interrupts the turn instead when %s', async (_name, response) => {
    mocks.steerAcp.mockResolvedValueOnce(response);
    mocks.stop.mockResolvedValueOnce({ stopped: false, acceptance: null });
    queueSteer();
    await steerAgentTurn(session, 'steer-1');
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toHaveLength(1);
  });

  it('puts an interrupting steer back to an ordinary queued message when the Stop fails', async () => {
    mocks.stop.mockRejectedValueOnce(new Error('offline'));
    queueSteer('With a file', false);
    // The turn keeps running, so the message cannot go out.
    const running = holdAgentTurnQueue(session);
    await steerAgentTurn(session, 'steer-1');
    await vi.waitFor(() =>
      expect(
        useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
          ?.steer,
      ).toBe(false),
    );
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toHaveLength(1);
    running();
  });

  it('leaves the other steer marked when the Stop for an interrupting one fails', async () => {
    mocks.stop.mockRejectedValueOnce(new Error('offline'));
    mocks.steerAcp.mockReturnValueOnce(new Promise(() => {}));
    queueSteer('Plain');
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'steer-2',
      prepared: { ...request(), attachments: [{ id: 'a' } as never] },
      status: 'pending',
      steer: true,
    });
    const running = holdAgentTurnQueue(session);
    void steerAgentTurn(session, 'steer-1');
    await steerAgentTurn(session, 'steer-2');
    await vi.waitFor(() =>
      expect(
        useChatStore
          .getState()
          .threadsById[
            session.threadId
          ].queuedTurns.map((turn) => [turn.id, turn.steer]),
      ).toEqual([
        ['steer-1', true],
        ['steer-2', false],
      ]),
    );
    running();
  });

  it('puts a steer that joined an in-flight Stop back to a queued message when that Stop fails', async () => {
    let failStop!: (error: Error) => void;
    mocks.stop.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failStop = reject;
      }),
    );
    mocks.steerAcp.mockResolvedValueOnce({ outcome: 'unsupported' });
    queueSteer('Plain');
    const running = holdAgentTurnQueue(session);
    stopAgentTurn(session);
    await steerAgentTurn(session, 'steer-1');
    expect(mocks.stop).toHaveBeenCalledOnce();
    failStop(new Error('offline'));
    await vi.waitFor(() =>
      expect(
        useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
          ?.steer,
      ).toBe(false),
    );
    running();
  });

  it('puts an interrupting steer back to an ordinary queued message when its send is rejected', async () => {
    mocks.save.mockRejectedValueOnce(new Error('Save failed'));
    mocks.stop.mockResolvedValueOnce({ stopped: false, acceptance: null });
    queueSteer('With a file', false);
    await steerAgentTurn(session, 'steer-1');
    await vi.waitFor(() =>
      expect(
        useChatStore.getState().threadsById[session.threadId].queuePaused,
      ).toBe(true),
    );
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toMatchObject([{ id: 'steer-1', status: 'pending', steer: false }]);
  });

  it('keeps the message queued, not lost, when Stop is pressed while the steer is being decided', async () => {
    let fail!: (error: Error) => void;
    mocks.steerAcp.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    mocks.stop.mockReturnValue(new Promise(() => {}));
    queueSteer();
    const steering = steerAgentTurn(session, 'steer-1');
    stopAgentTurn(session);
    fail(new Error('connection lost'));
    await steering;
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toMatchObject([{ id: 'steer-1', steer: false, steerAmbiguous: true }]);
  });

  it('does not fall back to interrupting after a later explicit Stop', async () => {
    let finishSteer!: () => void;
    mocks.steerAcp.mockReturnValueOnce(
      new Promise((resolve) => {
        finishSteer = () => resolve({ outcome: 'unsupported' });
      }),
    );
    mocks.stop.mockReturnValueOnce(new Promise(() => {}));
    queueSteer();
    const steering = steerAgentTurn(session, 'steer-1');
    stopAgentTurn(session);
    finishSteer();
    await steering;
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(useChatStore.getState().threadsById[session.threadId]).toMatchObject(
      {
        queuePaused: true,
        queuedTurns: [{ id: 'steer-1', status: 'pending', steer: false }],
      },
    );
  });

  it('settles a steer in its own thread when the user has moved to another conversation', async () => {
    let finishSteer!: () => void;
    mocks.steerAcp.mockReturnValueOnce(
      new Promise((resolve) => {
        finishSteer = () => resolve({ outcome: 'injected' });
      }),
    );
    queueSteer();
    const steering = steerAgentTurn(session, 'steer-1');
    const other = {
      ...session,
      threadId: 'thread-other',
    };
    useChatStore.getState().enqueueTurn(other.threadId, {
      id: 'other-queued',
      prepared: { ...request(), session: other },
      status: 'pending',
    });
    finishSteer();
    await steering;
    const state = useChatStore.getState();
    expect(state.threadsById[session.threadId].queuedTurns).toEqual([]);
    expect(state.threadsById[session.threadId].historyLoaded).toBe(false);
    expect(state.threadsById[other.threadId].queuedTurns).toHaveLength(1);
    expect(state.threadsById[other.threadId].messages).toEqual([]);
  });

  it('interrupts instead of dropping what the message carries', async () => {
    mocks.stop.mockResolvedValueOnce({ stopped: false, acceptance: null });
    queueSteer('With a file', false);
    await steerAgentTurn(session, 'steer-1');
    expect(mocks.steerAcp).not.toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalledOnce();
  });
});

describe('queued composer turns', () => {
  let hook: UseAgentStreamReturn;

  beforeEach(async () => {
    function Harness() {
      hook = useAgentStream(session);
      return null;
    }
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root?.render(createElement(Harness)));
  });

  async function enqueue(content: string) {
    await act(async () => {
      useChatStore.getState().setDraft(session.threadId, content);
      await hook.startStream(content, 'operate', ['review']);
    });
  }

  function finish(
    callbacks: AgentStreamCallbacks,
    threadId = session.threadId,
  ) {
    callbacks.onAccepted?.({
      threadId,
      turnStartSeq: mocks.stream.mock.calls.length * 10,
    });
    callbacks.onEvent({ type: 'done', data: { message: 'Done' } });
    callbacks.onComplete();
  }

  async function waitForQueue() {
    await act(async () => {
      await vi.waitFor(() => {
        expect(
          hasAgentStreamClaim(session.ownerCanvasId, session.threadId),
        ).toBe(false);
        expect(
          useChatStore.getState().threadsById[session.threadId].queuedTurns,
        ).toEqual([]);
      });
    });
  }

  it('drains FIFO after genuine completion even after the composer unmounts', async () => {
    const gate = deferred();
    mocks.stream.mockImplementation(
      async (content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        if (content === 'First') await gate.promise;
        finish(callbacks, threadId);
      },
    );
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('First', 'operate');
    });
    await enqueue('Second');
    await enqueue('Third');
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().threadsById[session.threadId].draft).toBe(
      '',
    );
    act(() => root?.unmount());
    root = undefined;
    gate.resolve();
    await running;
    await waitForQueue();
    expect(mocks.stream.mock.calls.map(([content]) => content)).toEqual([
      'First',
      'Second',
      'Third',
    ]);
  });

  it('captures source, settings, slash skills, quotes and attachments once per queued item', async () => {
    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    const chat = useChatStore.getState();
    const attachment: ChatAttachment = {
      type: 'image',
      source: 'upload',
      url: '/snapshot.png',
      label: 'Snapshot',
    };
    const excerpt: ChatAttachment = {
      type: 'file',
      source: 'selection',
      content: 'Excerpt',
      label: 'Excerpt',
    };
    const quote = {
      quote: 'Original',
      comment: 'Explain',
      contextBefore: '',
      contextAfter: '',
    };
    act(() => {
      chat.addPendingAttachment(session.threadId, attachment);
      chat.setSelectionAttachment(excerpt);
      chat.addQuotedComment(session.threadId, quote);
      chat.setThreadSettings(session.threadId, {
        modelId: 'captured-model',
        reasoningEffort: null,
      });
    });
    await enqueue('Second');
    act(() =>
      chat.setThreadSettings(session.threadId, {
        modelId: 'new-model',
        reasoningEffort: null,
      }),
    );
    useCanvasStore.getState()._setStateRaw({ nodes: [] });
    await enqueue('Third');
    const [second, third] =
      useChatStore.getState().threadsById[session.threadId].queuedTurns;
    expect(second.prepared).toMatchObject({
      attachments: [attachment, excerpt],
      quotedComments: [quote],
      invokedSkills: ['review'],
      settings: { modelId: 'captured-model' },
      sources: {
        canvasContext: {
          selectedNodes: expect.arrayContaining([
            expect.objectContaining({ id: 'note-1' }),
          ]),
        },
      },
    });
    expect(third.prepared.attachments).toEqual([]);
    expect(third.prepared.quotedComments).toBeUndefined();
    expect(third.prepared.settings.modelId).toBe('new-model');
    expect(useChatStore.getState().selectionAttachment).toBeNull();
  });

  it('does not copy an unaccepted active turn attachment into the next queued message', async () => {
    const gate = deferred();
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
        await gate.promise;
        finish(callbacks);
      },
    );
    act(() =>
      useChatStore.getState().addPendingAttachment(session.threadId, {
        type: 'image',
        source: 'upload',
        url: '/first.png',
        label: 'First',
      }),
    );
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('First', 'operate');
    });
    await enqueue('Second');
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
        .prepared.attachments,
    ).toEqual([]);
    act(() => useChatStore.getState().setQueuePaused(session.threadId, true));
    gate.resolve();
    await act(async () => {
      await running;
    });
  });

  it.each(['error', 'aborted', 'cancelled', 'server-error'])(
    'pauses instead of advancing when the previous turn fails with %s',
    async (reason) => {
      const gate = deferred();
      mocks.stream.mockImplementationOnce(
        async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
          await gate.promise;
          callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
          if (reason === 'server-error') {
            callbacks.onError(new AgentTurnFailedError('Agent crashed'));
            return;
          }
          callbacks.onEvent({
            type: 'done',
            data: { message: '', meta: { stopReason: reason } },
          });
          callbacks.onComplete();
        },
      );
      let running!: Promise<void>;
      await act(async () => {
        running = hook.startStream('First', 'operate');
      });
      await enqueue('Second');
      gate.resolve();
      await act(async () => {
        await running;
      });
      const thread = useChatStore.getState().threadsById[session.threadId];
      expect(thread.queuePaused).toBe(true);
      expect(thread.queuedTurns).toHaveLength(1);
      expect(mocks.stream).toHaveBeenCalledTimes(1);
    },
  );

  it('resumes the queue when a Retry after a lost ACP connection finishes', async () => {
    const failFirst = deferred();
    const finishRetry = deferred();
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
        await failFirst.promise;
        callbacks.onError(new AgentTurnFailedError('ACP connection closed'));
      },
    );
    let first!: Promise<void>;
    await act(async () => {
      first = hook.startStream('First', 'operate');
    });
    await enqueue('Second');
    failFirst.resolve();
    await act(async () => {
      await first;
    });
    const thread = () => useChatStore.getState().threadsById[session.threadId];
    expect(thread().queuePaused).toBe(true);
    const message = selectThreadMessages(
      useChatStore.getState(),
      session.threadId,
    ).find((item) => item.role === 'user');
    if (message?.role !== 'user') throw new Error('Missing user message');
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({ threadId, turnStartSeq: 20 });
        await finishRetry.promise;
        finish(callbacks, threadId);
      },
    );
    let retrying!: Promise<void>;
    await act(async () => {
      retrying = hook.retryStream(message, 'operate');
    });
    await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(2));
    expect(thread().queuePaused).toBe(false);
    expect(thread().queuedTurns).toHaveLength(1);
    finishRetry.resolve();
    await act(async () => {
      await retrying;
    });
    await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(3));
    expect(mocks.stream.mock.calls[2][0]).toBe('Second');
  });

  it('keeps the queue paused when a Retry is refused as busy', async () => {
    const gate = deferred();
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
        await gate.promise;
        finish(callbacks, threadId);
      },
    );
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('First', 'operate');
    });
    await enqueue('Second');
    act(() => useChatStore.getState().setQueuePaused(session.threadId, true));
    const message = selectThreadMessages(
      useChatStore.getState(),
      session.threadId,
    ).find((item) => item.role === 'user');
    if (message?.role !== 'user') throw new Error('Missing user message');
    await act(async () => hook.retryStream(message, 'operate'));
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(true);
    gate.resolve();
    await act(async () => {
      await running;
    });
  });

  it('pauses the queue again when a Retry fails too', async () => {
    const failFirst = deferred();
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
        await failFirst.promise;
        callbacks.onError(new AgentTurnFailedError('ACP connection closed'));
      },
    );
    let first!: Promise<void>;
    await act(async () => {
      first = hook.startStream('First', 'operate');
    });
    await enqueue('Second');
    failFirst.resolve();
    await act(async () => {
      await first;
    });
    const message = selectThreadMessages(
      useChatStore.getState(),
      session.threadId,
    ).find((item) => item.role === 'user');
    if (message?.role !== 'user') throw new Error('Missing user message');
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({ threadId, turnStartSeq: 20 });
        callbacks.onError(new AgentTurnFailedError('ACP connection closed'));
      },
    );
    await act(async () => hook.retryStream(message, 'operate'));
    const thread = useChatStore.getState().threadsById[session.threadId];
    expect(thread.queuePaused).toBe(true);
    expect(thread.queuedTurns).toHaveLength(1);
    expect(mocks.stream).toHaveBeenCalledTimes(2);
  });

  it('keeps a pause lifted while a turn runs and sends the queue when that turn ends', async () => {
    const gate = deferred();
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
        await gate.promise;
        finish(callbacks, threadId);
      },
    );
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('First', 'operate');
    });
    await enqueue('Second');
    // A Stop that could not be confirmed leaves the turn running and the queue
    // paused.
    mocks.stop.mockRejectedValueOnce(new Error('Network down'));
    await act(async () => stopAgentTurn(session));
    const thread = () => useChatStore.getState().threadsById[session.threadId];
    await vi.waitFor(() =>
      expect(
        selectThreadTurnPhase(useChatStore.getState(), session.threadId),
      ).toBe('running'),
    );
    expect(thread().queuePaused).toBe(true);
    await act(async () => resumeAgentTurnQueue(session));
    expect(thread().queuePaused).toBe(false);
    // The running turn is not interrupted and nothing is sent beside it.
    expect(thread().queuedTurns).toHaveLength(1);
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    gate.resolve();
    await act(async () => {
      await running;
    });
    await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(2));
    expect(mocks.stream.mock.calls[1][0]).toBe('Second');
  });

  it('stops exempting the running turn from a failure pause when the interrupting Stop fails', async () => {
    let release!: () => void;
    mocks.stream.mockImplementation(
      async (content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        if (content === 'First') {
          callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          callbacks.onComplete();
          return;
        }
        finish(callbacks, threadId);
      },
    );
    mocks.stop.mockRejectedValueOnce(new Error('network'));
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('First', 'operate');
    });
    await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
    await act(async () => {
      await hook.startStream('Steer', 'operate', undefined, { steer: true });
    });
    await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(isSteering(session.threadId)).toBe(false));
    release();
    await act(async () => {
      await running;
    });
    await waitForQueue();
  });

  it('steers: interrupts the running turn, sends the steer next and keeps the queue running', async () => {
    mocks.stream.mockImplementation(
      async (
        content,
        threadId,
        _mode,
        callbacks: AgentStreamCallbacks,
        options: { signal: AbortSignal },
      ) => {
        if (content === 'First') {
          callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
          await new Promise<void>((resolve) =>
            options.signal.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
          callbacks.onComplete();
          return;
        }
        finish(callbacks, threadId);
      },
    );
    mocks.stop.mockResolvedValueOnce({
      stopped: true,
      acceptance: { threadId: session.threadId, turnStartSeq: 10 },
    });
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('First', 'operate');
    });
    await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
    await enqueue('Queued');
    await act(async () => {
      await hook.startStream('Steer', 'operate', undefined, { steer: true });
    });
    await act(async () => {
      await running;
    });
    await waitForQueue();
    expect(mocks.stop).toHaveBeenCalledOnce();
    // The server is told this stop is a steer, and no interruption is shown.
    expect(mocks.stop.mock.calls[0][3]).toBe('steer');
    expect(
      selectThreadMessages(useChatStore.getState(), session.threadId).filter(
        (m) => m.role === 'status' && m.status === 'interrupted',
      ),
    ).toEqual([]);
    // The steer jumped ahead of the message queued before it.
    expect(mocks.stream.mock.calls.map(([content]) => content)).toEqual([
      'First',
      'Steer',
      'Queued',
    ]);
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(false);
  });

  it('treats a steer as an ordinary queued turn when nothing is running', async () => {
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'earlier',
      status: 'pending',
      prepared: request(),
    });
    useChatStore.getState().setQueuePaused(session.threadId, true);
    await act(async () => {
      await hook.startStream('Steer', 'operate', undefined, { steer: true });
    });
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(
      useChatStore
        .getState()
        .threadsById[session.threadId].queuedTurns.map((turn) => turn.steer),
    ).toEqual([undefined, undefined]);
  });

  it('sends a message queued while a Stop settles, even when the stopped turn came from the queue', async () => {
    mocks.stream.mockImplementation(
      async (
        content,
        threadId,
        _mode,
        callbacks: AgentStreamCallbacks,
        options: { signal: AbortSignal },
      ) => {
        if (content === 'First') {
          callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
          await new Promise<void>((resolve) =>
            options.signal.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
          callbacks.onComplete();
          return;
        }
        finish(callbacks, threadId);
      },
    );
    const stopGate = deferred();
    mocks.stop.mockReturnValueOnce(
      stopGate.promise.then(() => ({
        stopped: true,
        acceptance: { threadId: session.threadId, turnStartSeq: 10 },
      })),
    );
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'first',
      status: 'pending',
      prepared: { ...request(), content: 'First' },
    });
    settleAgentTurnQueue(session);
    await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
    act(() => stopAgentTurn(session));
    // Sent while the Stop is still being confirmed: the user wants it next.
    await enqueue('Second');
    stopGate.resolve();
    await waitForQueue();
    expect(mocks.stream.mock.calls.map(([content]) => content)).toEqual([
      'First',
      'Second',
    ]);
  });

  it('puts a queued message back to waiting when a steer interrupts its preparation', async () => {
    const preparing = deferred();
    mocks.save.mockReturnValueOnce(preparing.promise);
    mocks.stream.mockImplementation(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        finish(callbacks, threadId);
      },
    );
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'first',
      status: 'pending',
      prepared: { ...request(), content: 'First' },
    });
    settleAgentTurnQueue(session);
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
    // The steer carries a file, so it cannot be injected and interrupts.
    useChatStore.getState().enqueueTurn(
      session.threadId,
      {
        id: 'steer',
        status: 'pending',
        steer: true,
        prepared: {
          ...request(),
          content: 'Steer',
          attachments: [{ id: 'a' } as never],
        },
      },
      { front: true },
    );
    await act(async () => {
      await steerAgentTurn(session, 'steer');
    });
    await waitForQueue();
    // Nothing was stuck behind Resume: the steer went first, then the message.
    expect(mocks.stream.mock.calls.map(([content]) => content)).toEqual([
      'Steer',
      'First',
    ]);
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(false);
  });

  it('sends the queued turn after the connection to an accepted turn is lost', async () => {
    {
      const gate = deferred();
      mocks.stream.mockImplementationOnce(
        async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
          await gate.promise;
          callbacks.onAccepted?.({ threadId, turnStartSeq: 10 });
          callbacks.onError(new TypeError('Failed to fetch'));
        },
      );
      let running!: Promise<void>;
      await act(async () => {
        running = hook.startStream('First', 'operate');
      });
      await enqueue('Second');
      gate.resolve();
      await act(async () => {
        await running;
      });
      // The dropped turn is re-attached through a history reload rather than
      // reported as an error.
      const dropped = useChatStore.getState().threadsById[session.threadId];
      expect(dropped.historyLoaded).toBe(false);
      expect(
        dropped.messages.some((message) => message.role === 'status'),
      ).toBe(false);
      await waitForQueue();
      const thread = useChatStore.getState().threadsById[session.threadId];
      expect(thread.queuePaused).toBe(false);
      expect(mocks.stream.mock.calls.map(([content]) => content)).toEqual([
        'First',
        'Second',
      ]);
    }
  });

  it('keeps a queued turn back while its history load has failed, without a mounted panel', async () => {
    const release = holdAgentTurnQueue(session);
    await act(async () => {
      await hook.startStream('Blocked', 'operate', undefined, {
        notReady: 'queue',
      });
    });
    act(() =>
      useChatStore.getState().setHistoryError(session.threadId, 'offline'),
    );
    // Closing the panel drops its hold; the failed history still blocks.
    await act(async () => release());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(false);
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) =>
        finish(callbacks, threadId),
    );
    act(() => useChatStore.getState().setHistoryError(session.threadId, null));
    await waitForQueue();
    expect(mocks.stream).toHaveBeenCalledTimes(1);
  });

  it('sends a turn queued during a settings save with the settings that save settled on', async () => {
    const release = holdAgentTurnQueue(session);
    act(() =>
      useChatStore.getState().setThreadSettings(session.threadId, {
        modelId: 'optimistic-model',
        reasoningEffort: 'high',
      }),
    );
    await act(async () => {
      await hook.startStream('Saving', 'operate', undefined, {
        notReady: 'queue',
        settingsPending: true,
      });
    });
    // The save is rejected and the selection rolls back before the hold ends.
    act(() =>
      useChatStore.getState().setThreadSettings(session.threadId, {
        modelId: 'settled-model',
        reasoningEffort: 'low',
      }),
    );
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) =>
        finish(callbacks, threadId),
    );
    await act(async () => release());
    await waitForQueue();
    expect(mocks.stream.mock.calls[0]?.[4]).toMatchObject({
      modelId: 'settled-model',
      reasoningEffort: 'low',
    });
  });

  it('shows a send made during a transient state as sent, and dispatches it once ready', async () => {
    const release = holdAgentTurnQueue(session);
    mocks.stream.mockImplementation(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) =>
        finish(callbacks, threadId),
    );
    let sending!: Promise<void>;
    await act(async () => {
      useChatStore.getState().setDraft(session.threadId, 'Warm-up');
      sending = hook.startStream('Warm-up', 'operate', undefined, {
        notReady: 'wait',
      });
    });
    let thread = useChatStore.getState().threadsById[session.threadId];
    // In the transcript, not in the queue, and nothing dispatched yet.
    expect(thread.queuedTurns).toEqual([]);
    expect(thread.isPreparing).toBe(true);
    expect(thread.draft).toBe('');
    expect(
      thread.messages.filter((message) => message.role === 'user'),
    ).toMatchObject([{ content: 'Warm-up' }]);
    expect(mocks.stream).not.toHaveBeenCalled();
    // A later submission queues behind it and keeps its place.
    await enqueue('Next');
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toHaveLength(1);
    await act(async () => {
      release();
      await sending;
    });
    await waitForQueue();
    thread = useChatStore.getState().threadsById[session.threadId];
    expect(mocks.stream.mock.calls.map(([content]) => content)).toEqual([
      'Warm-up',
      'Next',
    ]);
    expect(
      thread.messages.filter(
        (message) => message.role === 'user' && message.content === 'Warm-up',
      ),
    ).toHaveLength(1);
  });

  it('withdraws a send that is stopped while waiting to become ready', async () => {
    const release = holdAgentTurnQueue(session);
    let sending!: Promise<void>;
    await act(async () => {
      useChatStore.getState().setDraft(session.threadId, 'Withdrawn');
      sending = hook.startStream('Withdrawn', 'operate', undefined, {
        notReady: 'wait',
      });
    });
    await act(async () => {
      hook.stopStream();
      await sending;
    });
    const thread = useChatStore.getState().threadsById[session.threadId];
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(thread.isPreparing).toBe(false);
    expect(thread.messages.some((message) => message.role === 'user')).toBe(
      false,
    );
    expect(thread.draft).toBe('Withdrawn');
    release();
  });

  it('waits out a held composer and a server-side busy thread instead of pausing', async () => {
    const release = holdAgentTurnQueue(session);
    await act(async () => {
      await hook.startStream('Held', 'operate', undefined, {
        notReady: 'queue',
      });
    });
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(false);
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
        callbacks.onError(new ApiError(409, { code: 'thread_busy' }, 'Busy')),
    );
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) =>
        finish(callbacks, threadId),
    );
    await act(async () => release());
    await act(async () => {
      await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(2), {
        timeout: 5000,
      });
    });
    await waitForQueue();
    const thread = useChatStore.getState().threadsById[session.threadId];
    expect(thread.queuePaused).toBe(false);
    expect(
      thread.messages.filter((message) => message.role === 'user'),
    ).toHaveLength(1);
    expect(thread.messages.some((message) => message.role === 'status')).toBe(
      false,
    );
  });

  it('keeps Stop paused even if completion wins the stop race, and resumes explicitly', async () => {
    const gate = deferred();
    mocks.stop.mockResolvedValueOnce({ stopped: false, acceptance: null });
    mocks.stream.mockImplementation(
      async (content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
        if (content === 'First') await gate.promise;
        finish(callbacks, threadId);
      },
    );
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('First', 'operate');
    });
    await enqueue('Second');
    await act(async () => hook.stopStream());
    gate.resolve();
    await act(async () => {
      await running;
    });
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(true);
    await act(async () => {
      resumeAgentTurnQueue(session);
      resumeAgentTurnQueue(session);
    });
    await waitForQueue();
    expect(mocks.stream).toHaveBeenCalledTimes(2);
  });

  it('retains rejected items, supports removal, and keeps other thread queues independent', async () => {
    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    await enqueue('Rejected');
    await enqueue('Removed');
    const other = { ...session, threadId: 'other-thread' };
    const chat = useChatStore.getState();
    chat.enqueueTurn(other.threadId, {
      id: 'other',
      prepared: request('text', other),
      status: 'pending',
    });
    act(() => {
      chat.removeQueuedTurn(
        session.threadId,
        chat.threadsById[session.threadId].queuedTurns[1].id,
      );
      chat.setThreadLoading(session.threadId, false);
    });
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
        callbacks.onError(new ApiError(400, {}, 'Rejected')),
    );
    await act(async () => {
      settleAgentTurnQueue(session);
      await vi.waitFor(() =>
        expect(
          useChatStore.getState().threadsById[session.threadId].queuePaused,
        ).toBe(true),
      );
    });
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toMatchObject([{ status: 'pending', prepared: { content: 'Rejected' } }]);
    expect(
      useChatStore.getState().threadsById[other.threadId].queuedTurns,
    ).toHaveLength(1);
    expect(mocks.stream).toHaveBeenCalledTimes(1);
  });

  it.each(['error', 'eof'])(
    'blocks ambiguous %s delivery retries until acceptance reconciliation',
    async (closure) => {
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, true),
      );
      await enqueue('Uncertain');
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, false),
      );
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
          closure === 'error'
            ? callbacks.onError(new Error('Disconnected'))
            : callbacks.onComplete(),
      );
      await act(async () => {
        settleAgentTurnQueue(session);
        await vi.waitFor(() =>
          expect(
            useChatStore
              .getState()
              .threadsById[session.threadId].messages.at(-1),
          ).toMatchObject({ role: 'user', delivery: 'confirming' }),
        );
        resumeAgentTurnQueue(session);
      });
      expect(mocks.stream).toHaveBeenCalledTimes(1);
      act(() =>
        observeAgentTurnAcceptance(session.ownerCanvasId, {
          threadId: session.threadId,
          turnStartSeq: 5,
        }),
      );
      expect(
        useChatStore.getState().threadsById[session.threadId].queuedTurns,
      ).toEqual([]);
    },
  );

  it('cancels a queued turn locally while its save is pending, even with no server run', async () => {
    const save = deferred();
    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    await enqueue('Second');
    act(() =>
      useChatStore.getState().setThreadLoading(session.threadId, false),
    );
    mocks.save.mockReturnValueOnce(save.promise);
    mocks.stop.mockResolvedValueOnce({ stopped: false, acceptance: null });
    await act(async () => {
      resumeAgentTurnQueue(session);
      await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
      stopAgentTurn(session);
      await vi.waitFor(() =>
        expect(
          hasAgentStreamClaim(session.ownerCanvasId, session.threadId),
        ).toBe(false),
      );
    });
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(useChatStore.getState().threadsById[session.threadId]).toMatchObject(
      {
        queuePaused: true,
        queuedTurns: [{ status: 'pending' }],
      },
    );
    save.resolve();
    mocks.stream.mockImplementation(async (_content, tid, _mode, callbacks) =>
      finish(callbacks, tid),
    );
    await act(async () => resumeAgentTurnQueue(session));
    await waitForQueue();
    expect(mocks.stream).toHaveBeenCalledOnce();
  });

  it.each(['draft', 'validate', 'save', 'flush'] as const)(
    'releases external preparation before stalled %s settles',
    async (stage) => {
      const pending = deferred();
      const flush = vi.mocked(useCanvasStore.getState().flushCanvasEvents);
      const operation = stage === 'flush' ? flush : mocks[stage];
      operation.mockReturnValueOnce(pending.promise);
      useChatStore.getState().setAgentBinding(session.threadId, {
        kind: 'external',
        profileId: 'profile-1',
        alias: 'Agent',
      });
      const prepared = request('text', questionSession);
      useChatStore.getState().enqueueTurn(session.threadId, {
        id: 'stalled',
        status: 'pending',
        prepared,
      });
      try {
        await act(async () => {
          resumeAgentTurnQueue(questionSession);
          await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
          stopAgentTurn(questionSession);
          await vi.waitFor(() => {
            expect(
              hasAgentStreamClaim(session.ownerCanvasId, session.threadId),
            ).toBe(false);
            expect(
              resolveConversationPreparation(questionSession).pending,
            ).toBe(false);
            expect(
              useChatStore.getState().threadsById[session.threadId],
            ).toMatchObject({
              queuePaused: true,
              isStreaming: false,
              queuedTurns: [{ id: 'stalled', status: 'pending' }],
            });
          });
        });
        expect(mocks.stream).not.toHaveBeenCalled();
        expect(mocks.stop).not.toHaveBeenCalled();
      } finally {
        pending.resolve();
      }
      await act(async () => {
        await pending.promise;
      });
      expect(mocks.stream).not.toHaveBeenCalled();
    },
  );

  it.each(
    [true, false].flatMap((accepted) =>
      ['eof', 'error'].map((closure) => ({ accepted, closure })),
    ),
  )(
    'confirms a queued send that got no answer after reconnect (accepted=$accepted, closure=$closure)',
    async ({ accepted, closure }) => {
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, true),
      );
      await enqueue('Uncertain');
      await enqueue('Later');
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, false),
      );
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
          closure === 'eof'
            ? callbacks.onComplete()
            : callbacks.onError(new Error('Disconnected before acceptance')),
      );
      await act(async () => {
        resumeAgentTurnQueue(session);
        await vi.waitFor(() =>
          expect(
            useChatStore
              .getState()
              .threadsById[session.threadId].messages.at(-1),
          ).toMatchObject({ role: 'user', delivery: 'confirming' }),
        );
      });
      const requestId = mocks.stream.mock.calls[0][4].requestId;
      act(() =>
        useChatStore.getState().setHistoryLoaded(session.threadId, true),
      );
      if (closure === 'error') {
        expect(
          selectThreadMessages(useChatStore.getState(), session.threadId).at(
            -1,
          ),
        ).toMatchObject({ role: 'user', delivery: 'confirming' });
      }
      mocks.lookup.mockResolvedValueOnce(lookupResult(requestId, accepted));
      mocks.reconnect.mockImplementationOnce(
        async (_thread, _canvas, callbacks: AgentStreamCallbacks) => {
          callbacks.onEvent({ type: 'done', data: { message: 'Answer' } });
          callbacks.onComplete();
          return { status: 'completed' };
        },
      );
      // History holds a turn for it only if the server received it.
      if (!accepted)
        mocks.history.mockResolvedValue({
          threadId: session.threadId,
          turns: [],
          hasMore: false,
        });
      function ReconnectHarness() {
        useChatHistory(session, useChatStore.getState().setThreadLoading);
        return null;
      }
      await act(async () => {
        root?.render(createElement(ReconnectHarness));
      });
      await vi.waitFor(() =>
        expect(
          hasAgentStreamClaim(session.ownerCanvasId, session.threadId),
        ).toBe(false),
      );
      expect(mocks.reconnect).toHaveBeenCalledOnce();
      expect(mocks.lookup).toHaveBeenCalledWith(
        session.threadId,
        session.ownerCanvasId,
        requestId,
      );
      const thread = useChatStore.getState().threadsById[session.threadId];
      if (accepted) {
        // Received after all: an ordinary turn, and the queue follows it.
        expect(thread.queuePaused).toBe(false);
        expect(
          thread.queuedTurns.some(
            (turn) => turn.prepared.content === 'Uncertain',
          ),
        ).toBe(false);
      } else {
        // Absence is not proof of non-receipt; do not resend it.
        expect(
          thread.messages.find(
            (message) =>
              message.role === 'user' && message.content === 'Uncertain',
          ),
        ).toMatchObject({ delivery: 'confirming' });
        expect(mocks.stream).toHaveBeenCalledOnce();
      }
      await reconcileAgentTurnAfterReconnect(
        session.ownerCanvasId,
        session.threadId,
      );
      expect(mocks.stop).not.toHaveBeenCalled();
    },
  );

  it.each(['draft', 'validate', 'save', 'flush'] as const)(
    'exposes Stop and queue actions in the actual composer during direct %s preparation',
    async (stage) => {
      const pending = deferred();
      const operation =
        stage === 'flush'
          ? vi.mocked(useCanvasStore.getState().flushCanvasEvents)
          : mocks[stage];
      operation.mockReturnValueOnce(pending.promise);
      let sending: Promise<void> | undefined;
      if (container) document.body.appendChild(container);
      function Composer() {
        const stream = useAgentStream(questionSession);
        return createElement(ChatSessionProvider, {
          value: questionSession,
          children: createElement(ThreadChatInput, {
            mode: 'operate',
            isStreaming: stream.isLoading,
            onStop: stream.stopStream,
            onSubmit: (event, mode, draft) => {
              event.preventDefault();
              sending = stream.startStream(draft, mode);
            },
          }),
        });
      }
      await act(async () => {
        useChatStore.getState().setDraft(session.threadId, 'Direct request');
        root?.render(createElement(Composer));
      });
      try {
        await act(async () => {
          const send = container?.querySelector<HTMLButtonElement>(
            '[aria-label="chat.send"]',
          );
          expect(send?.disabled).toBe(false);
          send?.click();
          await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
        });
        expect(mocks.stream).not.toHaveBeenCalled();
        expect(
          container?.querySelector('[aria-label="chat.addToQueue"]'),
        ).not.toBeNull();
        const stop = container?.querySelector<HTMLButtonElement>(
          '[aria-label="chat.stop"]',
        );
        expect(stop).not.toBeNull();
        expect(stop?.disabled).toBe(false);
        await act(async () => {
          stop?.click();
          await sending;
        });
        expect(
          hasAgentStreamClaim(session.ownerCanvasId, session.threadId),
        ).toBe(false);
        expect(container?.querySelector('[aria-label="chat.stop"]')).toBeNull();
        expect(
          container?.querySelector('[aria-label="chat.send"]'),
        ).not.toBeNull();
        expect(mocks.stream).not.toHaveBeenCalled();
        expect(mocks.stop).not.toHaveBeenCalled();
      } finally {
        pending.resolve();
        await act(async () => {
          await sending;
        });
      }
    },
  );

  it.each(
    [true, false].flatMap((accepted) =>
      [true, false].map((anchored) => ({ accepted, anchored })),
    ),
  )(
    'reconciles a cached direct-send error without a running owner (accepted=$accepted, anchored=$anchored)',
    async ({ accepted, anchored }) => {
      const owner = anchored ? questionSession : session;
      if (anchored) {
        useCanvasStore.getState()._setStateRaw({
          nodes: [
            {
              id: 'question-1',
              type: 'question',
              position: { x: 0, y: 0 },
              data: { threadId: session.threadId, status: 'idle' },
            },
          ],
        });
        vi.spyOn(
          useAcpThreadChangesStore.getState(),
          'load',
        ).mockResolvedValue();
      }
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
          callbacks.onError(new Error('Disconnected before acceptance')),
      );
      const onAccepted = vi.fn();
      const onAcceptanceRejected = vi.fn();
      await dispatchAgentTurn(request('text', owner), {
        onAccepted,
        onAcceptanceRejected,
      });
      useChatStore.getState().setHistoryLoaded(session.threadId, true);
      const requestId = mocks.stream.mock.calls[0][4].requestId;
      expect(
        selectThreadMessages(useChatStore.getState(), session.threadId).at(-1),
      ).toMatchObject({
        role: 'user',
        delivery: 'confirming',
        requestId,
      });
      mocks.lookup.mockResolvedValueOnce(lookupResult(requestId, accepted));
      function Reopen() {
        useChatHistory(owner, useChatStore.getState().setThreadLoading);
        return null;
      }
      await act(async () => root?.render(createElement(Reopen)));
      expect(mocks.reconnect).toHaveBeenCalledOnce();
      expect(mocks.lookup).toHaveBeenCalledWith(
        session.threadId,
        session.ownerCanvasId,
        requestId,
      );
      expect(onAccepted).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(onAcceptanceRejected).not.toHaveBeenCalled();
      expect(hasAgentStreamClaim(session.ownerCanvasId, session.threadId)).toBe(
        false,
      );
      expect(mocks.stream).toHaveBeenCalledOnce();
    },
  );

  it.each(['offline', 'mismatched'] as const)(
    'retains uncertain delivery when reconnect reconciliation is %s',
    async (failure) => {
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, true),
      );
      await enqueue('Uncertain');
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, false),
      );
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
          callbacks.onComplete(),
      );
      await act(async () => {
        resumeAgentTurnQueue(session);
        await vi.waitFor(() =>
          expect(
            useChatStore
              .getState()
              .threadsById[session.threadId].messages.at(-1),
          ).toMatchObject({ role: 'user', delivery: 'confirming' }),
        );
      });
      if (failure === 'offline')
        mocks.lookup.mockRejectedValueOnce(new Error('offline'));
      else
        mocks.lookup.mockResolvedValueOnce(
          lookupResult('another-request', true),
        );
      await expect(
        reconcileAgentTurnAfterReconnect(
          session.ownerCanvasId,
          session.threadId,
        ),
      ).rejects.toThrow();
      await act(async () => resumeAgentTurnQueue(session));
      expect(
        useChatStore.getState().threadsById[session.threadId].messages.at(-1),
      ).toMatchObject({ role: 'user', delivery: 'confirming' });
      expect(mocks.stream).toHaveBeenCalledOnce();
    },
  );

  it.each(['save', 'transport'])(
    'keeps only the original queue item for explicit retry after %s rejection',
    async (failure) => {
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, true),
      );
      await enqueue('Retry once');
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, false),
      );
      if (failure === 'save')
        mocks.save.mockRejectedValueOnce(new Error('Save failed'));
      else
        mocks.stream.mockImplementationOnce(
          async (_content, _tid, _mode, callbacks) =>
            callbacks.onError(new ApiError(400, {}, 'Rejected')),
        );
      await act(async () => {
        resumeAgentTurnQueue(session);
        await vi.waitFor(() =>
          expect(
            useChatStore.getState().threadsById[session.threadId].queuePaused,
          ).toBe(true),
        );
      });
      expect(
        selectThreadMessages(useChatStore.getState(), session.threadId),
      ).toEqual([]);
      expect(
        useChatStore.getState().threadsById[session.threadId].queuedTurns,
      ).toMatchObject([
        {
          status: 'pending',
          inboxError: failure === 'save' ? 'Save failed' : 'Rejected',
        },
      ]);
      mocks.stream.mockImplementation(async (_content, tid, _mode, callbacks) =>
        finish(callbacks, tid),
      );
      await act(async () => resumeAgentTurnQueue(session));
      await waitForQueue();
      await act(async () => resumeAgentTurnQueue(session));
      expect(mocks.stream).toHaveBeenCalledTimes(failure === 'save' ? 1 : 2);
    },
  );

  it.each([true, false])(
    'reconciles uncertain delivery against persisted acceptance=%s when no run is active',
    async (accepted) => {
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, true),
      );
      await enqueue('Unknown');
      act(() =>
        useChatStore.getState().setThreadLoading(session.threadId, false),
      );
      mocks.stream.mockImplementationOnce(
        async (_content, _tid, _mode, callbacks) =>
          callbacks.onError(new Error('Connection lost')),
      );
      await act(async () => {
        resumeAgentTurnQueue(session);
        await vi.waitFor(() =>
          expect(
            useChatStore
              .getState()
              .threadsById[session.threadId].messages.at(-1),
          ).toMatchObject({ role: 'user', delivery: 'confirming' }),
        );
      });
      const requestId = mocks.stream.mock.calls[0][4].requestId;
      mocks.stop.mockResolvedValueOnce({
        stopped: false,
        acceptance: null,
        request: { id: requestId, accepted },
      });
      await act(async () => {
        stopAgentTurn(session);
        await vi.waitFor(() => {
          const sent = useChatStore
            .getState()
            .threadsById[
              session.threadId
            ].messages.find((message) => message.role === 'user');
          if (accepted)
            expect(sent).toMatchObject({ requestId, delivery: undefined });
          else expect(sent).toMatchObject({ delivery: 'undelivered' });
        });
      });
      expect(mocks.stop).toHaveBeenCalledWith(
        session.threadId,
        session.ownerCanvasId,
        requestId,
      );
      expect(
        useChatStore.getState().threadsById[session.threadId].queuePaused,
      ).toBe(true);
      expect(mocks.stream).toHaveBeenCalledOnce();
      mocks.stream.mockImplementation(async (_content, tid, _mode, callbacks) =>
        finish(callbacks, tid),
      );
      await act(async () => resumeAgentTurnQueue(session));
      await waitForQueue();
      // Nothing is left in the queue to send again: one never received waits
      // in the conversation for the user to resend it.
      expect(mocks.stream).toHaveBeenCalledOnce();
    },
  );

  it('does not wait for history when Stop cancels a dispatched but unaccepted turn', async () => {
    act(() => {
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(session.threadId, true);
      chat.setMessages(session.threadId, [
        { id: 'old:0', historyTurnId: 'old', role: 'user', content: 'Earlier' },
        { id: 'old:1', historyTurnId: 'old', role: 'assistant', segments: [] },
      ]);
    });
    let historyError: string | undefined;
    function MountedChat() {
      hook = useAgentStream(session);
      historyError = useChatHistory(
        session,
        useChatStore.getState().setThreadLoading,
      ).historyPageError;
      return null;
    }
    await act(async () => root?.render(createElement(MountedChat)));
    const started = deferred();
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        _thread,
        _mode,
        callbacks,
        options: { signal: AbortSignal },
      ) => {
        started.resolve();
        await new Promise<void>((resolve) =>
          options.signal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        callbacks.onComplete();
      },
    );
    mocks.stop.mockImplementationOnce(async (_tid, _canvasId, requestId) => ({
      stopped: true,
      acceptance: null,
      request: { id: requestId, accepted: false },
    }));
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('Changed my mind', 'operate');
      await started.promise;
    });
    await act(async () => {
      stopAgentTurn(session);
      await running;
    });
    expect(
      selectThreadMessages(useChatStore.getState(), session.threadId).at(-1),
    ).toMatchObject({
      role: 'status',
      status: 'interrupted',
    });
    expect(mocks.history).not.toHaveBeenCalled();
    expect(historyError).toBeUndefined();
  });

  it('answers "in flight" and "must queue" in one place', () => {
    expect(isTurnInFlight(session)).toBe(false);
    expect(mustQueueNewSend(session)).toBe(false);

    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    expect(isTurnInFlight(session)).toBe(true);
    expect(mustQueueNewSend(session)).toBe(true);

    act(() => {
      const chat = useChatStore.getState();
      chat.setThreadLoading(session.threadId, false);
      chat.enqueueTurn(session.threadId, {
        id: 'queued',
        prepared: request(),
        status: 'pending',
      });
    });
    // Queued messages make a new send wait, but nothing is in flight.
    expect(isTurnInFlight(session)).toBe(false);
    expect(mustQueueNewSend(session)).toBe(true);
  });

  it('queues a send behind a pending Stop and sends it once the Stop settles', async () => {
    act(() => useChatStore.getState().setHistoryLoaded(session.threadId, true));
    function MountedChat() {
      hook = useAgentStream(session);
      return null;
    }
    await act(async () => root?.render(createElement(MountedChat)));
    const started = deferred();
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        _thread,
        _mode,
        callbacks,
        options: { signal: AbortSignal },
      ) => {
        started.resolve();
        await new Promise<void>((resolve) =>
          options.signal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        callbacks.onComplete();
      },
    );
    let settleStop!: () => void;
    mocks.stop.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleStop = () =>
            resolve({
              stopped: true,
              acceptance: null,
              request: { id: 'unused', accepted: true },
            });
        }),
    );
    await act(async () => {
      void hook.startStream('First', 'operate');
      await started.promise;
    });
    await act(async () => stopAgentTurn(session));
    expect(
      selectThreadTurnPhase(useChatStore.getState(), session.threadId),
    ).toBe('stopping');

    // A second Stop while one is in flight does not send another request.
    await act(async () => stopAgentTurn(session));
    expect(mocks.stop).toHaveBeenCalledTimes(1);

    // The send waits for the Stop but is not held back by the paused queue.
    await act(async () => {
      void hook.startStream('Next', 'operate');
    });
    const thread = useChatStore.getState().threadsById[session.threadId];
    expect(thread?.queuedTurns).toHaveLength(1);
    expect(thread?.queuePaused).toBe(false);

    await act(async () => {
      settleStop();
    });
    expect(
      selectThreadTurnPhase(useChatStore.getState(), session.threadId),
    ).not.toBe('stopping');
  });

  it('returns to running when a Stop cannot be confirmed', async () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    act(() => useChatStore.getState().setHistoryLoaded(session.threadId, true));
    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    mocks.stop.mockRejectedValueOnce(new Error('network'));
    await act(async () => stopAgentTurn(session));
    expect(
      selectThreadTurnPhase(useChatStore.getState(), session.threadId),
    ).toBe('running');
    consoleError.mockRestore();
  });

  it('settles an unknown send through the attachment without waiting for Stop', async () => {
    act(() => useChatStore.getState().setHistoryLoaded(session.threadId, true));
    function MountedChat() {
      hook = useAgentStream(session);
      useChatHistory(session, useChatStore.getState().setThreadLoading);
      return createElement(ChatSessionProvider, {
        value: session,
        children: createElement(ThreadChatInput, {
          mode: 'operate',
          isStreaming: hook.isLoading,
          onStop: hook.stopStream,
          onSubmit: (event, mode, draft) => {
            event.preventDefault();
            void hook.startStream(draft, mode);
          },
        }),
      });
    }
    if (container) document.body.appendChild(container);
    await act(async () => root?.render(createElement(MountedChat)));
    expect(mocks.history).not.toHaveBeenCalled();
    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    await enqueue('Unknown');
    await enqueue('Later');
    act(() => {
      useChatStore.getState().setThreadLoading(session.threadId, false);
      useChatStore.getState().setDraft(session.threadId, 'Unsent draft');
    });
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
        callbacks.onError(new Error('Connection lost before acceptance')),
    );
    // The server did receive the request, and has since finished the turn.
    mocks.lookup.mockImplementation(async (_thread, _canvas, requestId) =>
      lookupResult(requestId, true),
    );
    mocks.history.mockImplementation(async () => ({
      threadId: session.threadId,
      turns: [
        {
          id: 'finished-turn',
          messages: [
            {
              role: 'user',
              content: 'Unknown',
              requestId: mocks.stream.mock.calls[0][4].requestId,
            },
            {
              role: 'assistant',
              parts: [{ kind: 'text', text: 'Persisted answer' }],
            },
          ],
        },
      ],
      hasMore: false,
    }));
    try {
      await act(async () => {
        resumeAgentTurnQueue(session);
        await vi.waitFor(() =>
          // The confirmed turn leads; the queue may already have moved on.
          expect(
            useChatStore
              .getState()
              .threadsById[session.threadId].messages.slice(0, 2),
          ).toMatchObject([
            { role: 'user', content: 'Unknown' },
            {
              role: 'assistant',
              segments: [{ kind: 'text', text: 'Persisted answer' }],
            },
          ]),
        );
      });
      expect(
        useChatStore.getState().threadsById[session.threadId],
      ).toMatchObject({ historyLoaded: true, draft: 'Unsent draft' });
      expect(mocks.lookup).toHaveBeenCalledWith(
        session.threadId,
        session.ownerCanvasId,
        mocks.stream.mock.calls[0][4].requestId,
      );
      expect(mocks.stop).not.toHaveBeenCalled();
      // Confirmed as received, it is an ordinary turn: the queue is not left
      // paused behind it.
      const thread = useChatStore.getState().threadsById[session.threadId];
      expect(thread.queuePaused).toBe(false);
      expect(
        thread.queuedTurns.some((turn) => turn.prepared.content === 'Unknown'),
      ).toBe(false);
      expect(mocks.reconnect).toHaveBeenCalled();
    } finally {
      mocks.stop.mockReset();
      mocks.history.mockReset();
    }
  });

  it('keeps an uncertain item blocked when Stop reconciliation fails', async () => {
    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    await enqueue('Unknown');
    act(() =>
      useChatStore.getState().setThreadLoading(session.threadId, false),
    );
    mocks.stream.mockImplementationOnce(
      async (_content, _tid, _mode, callbacks) =>
        callbacks.onError(new Error('Connection lost')),
    );
    await act(async () => {
      resumeAgentTurnQueue(session);
      await vi.waitFor(() =>
        expect(
          useChatStore.getState().threadsById[session.threadId].messages.at(-1),
        ).toMatchObject({ role: 'user', delivery: 'confirming' }),
      );
    });
    mocks.stop.mockRejectedValueOnce(new Error('Still offline'));
    await act(async () => stopAgentTurn(session));
    expect(
      useChatStore
        .getState()
        .threadsById[
          session.threadId
        ].messages.find((message) => message.role === 'user'),
    ).toMatchObject({ delivery: 'confirming' });
    expect(mocks.stream).toHaveBeenCalledOnce();
  });

  it('does not overwrite rejection reconciliation when the failed transport finishes later', async () => {
    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    await enqueue('Unknown');
    act(() =>
      useChatStore.getState().setThreadLoading(session.threadId, false),
    );
    const gate = deferred();
    mocks.stream.mockImplementationOnce(
      async (_content, _tid, _mode, callbacks) => {
        callbacks.onError(new Error('Connection lost'));
        await gate.promise;
      },
    );
    mocks.stop.mockImplementationOnce(async (_tid, _canvasId, requestId) => ({
      stopped: false,
      acceptance: null,
      request: { id: requestId, accepted: false },
    }));
    await act(async () => {
      resumeAgentTurnQueue(session);
      await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
      stopAgentTurn(session);
      await vi.waitFor(() =>
        expect(
          useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
            .status,
        ).toBe('pending'),
      );
      gate.resolve();
      await vi.waitFor(() =>
        expect(
          hasAgentStreamClaim(session.ownerCanvasId, session.threadId),
        ).toBe(false),
      );
    });
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
        .status,
    ).toBe('pending');
  });

  it('pins queued threads in memory without persisting queued submissions', async () => {
    act(() => useChatStore.getState().setThreadLoading(session.threadId, true));
    await enqueue('Keep this queued');
    act(() => {
      const chat = useChatStore.getState();
      chat.setThreadLoading(session.threadId, false);
      chat.evictInactiveThreads(0);
    });
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toHaveLength(1);
    expect(
      useChatStore.persist.getOptions().partialize?.(useChatStore.getState()),
    ).not.toHaveProperty('threadsById');
  });

  it.each([
    { external: false, anchored: false },
    { external: true, anchored: false },
    { external: false, anchored: true },
    { external: true, anchored: true },
  ])(
    'drains queued turns in their original Space after navigation: %j',
    async ({ external, anchored }) => {
      const [canvasModule, ownerModule] = await Promise.all([
        vi.importActual<typeof CanvasStoreModule>('@/store/canvasStore'),
        vi.importActual<typeof ConversationOwnerModule>(
          '@/store/conversationOwner',
        ),
      ]);
      mocks.save.mockImplementation(canvasModule.saveCanvasForSubmission);
      mocks.validate.mockImplementation(ownerModule.validateConversationView);
      const owner = anchored ? questionSession : session;
      const binding = external
        ? { kind: 'external' as const, profileId: 'profile-1', alias: 'Agent' }
        : { kind: 'internal' as const };
      vi.mocked(getAgentConversationOwner).mockResolvedValue({
        canvasId: owner.ownerCanvasId,
        threadId: owner.threadId,
        nodeId: 'question-1',
        spaceTitle: 'Original Space',
        source: { agentBinding: binding, hasAuthoredContent: true },
      });
      useChatStore.getState().setAgentBinding(owner.threadId, binding);
      const prepared = request('text', owner);
      for (const content of ['Second', 'Third']) {
        useChatStore.getState().enqueueTurn(owner.threadId, {
          id: content,
          prepared: { ...prepared, content },
          status: 'pending',
        });
      }
      useCanvasStore.getState()._setStateRaw({
        canvasId: 'parent-space',
        nodes: [
          {
            id: 'parent-note',
            type: 'note',
            selected: true,
            position: { x: 0, y: 0 },
            data: { content: 'Do not send this' },
          },
        ],
      });
      vi.spyOn(useAcpThreadChangesStore.getState(), 'load').mockResolvedValue();
      mocks.stream.mockImplementation(
        async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) =>
          finish(callbacks, threadId),
      );
      await act(async () => settleAgentTurnQueue(owner));
      await waitForQueue();
      expect(mocks.stream.mock.calls.map(([content]) => content)).toEqual([
        'Second',
        'Third',
      ]);
      for (const call of mocks.stream.mock.calls) {
        expect(call[1]).toBe(owner.threadId);
        expect(call[4]).toMatchObject({
          canvasId: owner.ownerCanvasId,
          canvasContext: prepared.sources.canvasContext,
          agentBinding: binding,
          anchorNodeId: anchored ? 'question-1' : undefined,
        });
      }
      expect(mocks.save.mock.calls).toEqual([['canvas-1'], ['canvas-1']]);
      expect(
        vi.mocked(useCanvasStore.getState().flushCanvasEvents).mock.calls,
      ).toEqual([['canvas-1'], ['canvas-1']]);
      expect(useCanvasStore.getState().canvasId).toBe('parent-space');
      expect(
        useChatStore.getState().threadsById[owner.threadId].queuePaused,
      ).toBe(false);
    },
  );

  it.each(['draft', 'validate', 'save', 'flush'] as const)(
    'continues queued preparation when navigation starts during %s',
    async (stage) => {
      const pending = deferred();
      const operation =
        stage === 'flush'
          ? vi.mocked(useCanvasStore.getState().flushCanvasEvents)
          : mocks[stage];
      operation.mockReturnValueOnce(pending.promise);
      useChatStore.getState().setAgentBinding(session.threadId, {
        kind: 'external',
        profileId: 'profile-1',
        alias: 'Agent',
      });
      useChatStore.getState().enqueueTurn(session.threadId, {
        id: 'queued-navigation',
        status: 'pending',
        prepared: request('text', questionSession),
      });
      vi.spyOn(useAcpThreadChangesStore.getState(), 'load').mockResolvedValue();
      mocks.stream.mockImplementation(
        async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) =>
          finish(callbacks, threadId),
      );
      try {
        await act(async () => {
          resumeAgentTurnQueue(questionSession);
          await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
          useCanvasStore.getState()._setStateRaw({ isLoading: true });
          useCanvasStore.getState()._setStateRaw({
            canvasId: 'parent-space',
            nodes: [],
          });
          expect(
            hasAgentStreamClaim(session.ownerCanvasId, session.threadId),
          ).toBe(true);
        });
      } finally {
        pending.resolve();
        await waitForQueue();
      }
      expect(mocks.stream).toHaveBeenCalledOnce();
      expect(mocks.stream.mock.calls[0][4]).toMatchObject({
        canvasId: session.ownerCanvasId,
        anchorNodeId: 'question-1',
      });
      expect(mocks.stop).not.toHaveBeenCalled();
      expect(
        selectThreadMessages(useChatStore.getState(), session.threadId).filter(
          (message) => message.role === 'status',
        ),
      ).toEqual([]);
    },
  );

  it('retains and pauses an offscreen queued turn when the server rejects its owner', async () => {
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'deleted-owner',
      prepared: request('text', questionSession),
      status: 'pending',
    });
    useCanvasStore.getState()._setStateRaw({
      canvasId: 'parent-space',
      nodes: [],
    });
    vi.spyOn(useAcpThreadChangesStore.getState(), 'load').mockResolvedValue();
    mocks.stream.mockImplementation(
      async (_content, _threadId, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onError(
          new ApiError(
            409,
            {
              message: 'Question owner was deleted',
              code: 'conversation_owner_mismatch',
            },
            'Submission failed',
          ),
        );
      },
    );
    await act(async () => {
      settleAgentTurnQueue(questionSession);
      await vi.waitFor(() =>
        expect(
          useChatStore.getState().threadsById[session.threadId],
        ).toMatchObject({
          queuePaused: true,
          queuedTurns: [{ id: 'deleted-owner', status: 'pending' }],
        }),
      );
    });
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
        .inboxError,
    ).toBe('Question owner was deleted');
  });

  it('pauses a queued turn while its Space is returning with an unresolved content save', async () => {
    const canvasModule = await vi.importActual<typeof CanvasStoreModule>(
      '@/store/canvasStore',
    );
    const canvasApi = await import('@/api/canvas');
    vi.spyOn(canvasApi, 'putNodeContent').mockRejectedValue(
      new Error('disk unavailable'),
    );
    mocks.save.mockImplementation(canvasModule.saveCanvasForSubmission);
    const prepared = request();
    useCanvasStore.setState({
      nodes: useCanvasStore
        .getState()
        .nodes.map((node) =>
          node.id === 'note-1'
            ? { ...node, data: { ...node.data, content: 'Unsaved' } }
            : node,
        ),
    });
    await expect(canvasModule.drainPendingSaves()).rejects.toThrow(
      'Content saves failed',
    );
    useCanvasStore.getState()._setStateRaw({
      canvasId: 'parent-space',
      nodes: [],
    });
    useCanvasStore.getState()._setStateRaw({
      canvasId: session.ownerCanvasId,
      isLoading: true,
    });
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'failed-return-load',
      prepared,
      status: 'pending',
    });
    try {
      await act(async () => settleAgentTurnQueue(session));
      await act(async () => {
        await vi.waitFor(() =>
          expect(
            useChatStore.getState().threadsById[session.threadId].queuePaused,
          ).toBe(true),
        );
      });
      expect(mocks.stream).not.toHaveBeenCalled();
      expect(
        useChatStore.getState().threadsById[session.threadId],
      ).toMatchObject({
        queuePaused: true,
        queuedTurns: [{ id: 'failed-return-load', status: 'pending' }],
      });
    } finally {
      await canvasModule.discardPendingSaves(session.ownerCanvasId);
    }
  });

  it('keeps a dispatched queued turn running while leaving its Space', async () => {
    const pending = deferred();
    let signal: AbortSignal | undefined;
    mocks.stream.mockImplementation(
      async (
        _content,
        threadId,
        _mode,
        callbacks: AgentStreamCallbacks,
        options,
      ) => {
        signal = options.signal;
        await pending.promise;
        finish(callbacks, threadId);
      },
    );
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'queued-navigation',
      status: 'pending',
      prepared: request(),
    });
    try {
      await act(async () => {
        resumeAgentTurnQueue(session);
        await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
        useCanvasStore.getState()._setStateRaw({
          canvasId: 'parent-space',
          isLoading: true,
        });
      });
      expect(signal?.aborted).toBe(false);
      expect(mocks.stop).not.toHaveBeenCalled();
    } finally {
      pending.resolve();
      await waitForQueue();
    }
  });

  it.each([
    { external: false, anchored: false },
    { external: true, anchored: false },
    { external: false, anchored: true },
    { external: true, anchored: true },
  ])(
    'dispatches queued turns through the shared owner/binding pipeline: %j',
    async ({ external, anchored }) => {
      const owner = anchored ? questionSession : session;
      const binding = external
        ? { kind: 'external' as const, profileId: 'profile-1', alias: 'Agent' }
        : { kind: 'internal' as const };
      vi.spyOn(useAcpThreadChangesStore.getState(), 'load').mockResolvedValue();
      act(() => {
        const chat = useChatStore.getState();
        chat.setAgentBinding(owner.threadId, binding);
        chat.enqueueTurn(owner.threadId, {
          id: 'queued-owner',
          prepared: request('text', owner),
          status: 'pending',
        });
      });
      mocks.stream.mockImplementation(
        async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) =>
          finish(callbacks, threadId),
      );
      await act(async () => resumeAgentTurnQueue(owner));
      await waitForQueue();
      expect(mocks.stream).toHaveBeenCalledOnce();
      expect(mocks.stream.mock.calls[0][4]).toMatchObject({
        agentBinding: binding,
        anchorNodeId: anchored ? 'question-1' : undefined,
      });
    },
  );

  it('keeps rejected attachments on the message and newly staged ones in the draft', async () => {
    const first: ChatAttachment = {
      type: 'image',
      source: 'upload',
      url: '/first.png',
      label: 'First',
    };
    const later: ChatAttachment = {
      type: 'image',
      source: 'upload',
      url: '/later.png',
      label: 'Later',
    };
    act(() => {
      useChatStore.getState().setDraft(session.threadId, 'First');
      useChatStore.getState().addPendingAttachment(session.threadId, first);
    });
    mocks.save.mockImplementationOnce(async () => {
      useChatStore.getState().addPendingAttachment(session.threadId, later);
      throw new Error('Save failed');
    });
    await act(async () => hook.startStream('First', 'operate'));
    expect(useChatStore.getState().threadsById[session.threadId]).toMatchObject(
      {
        draft: '',
        pendingAttachments: [later],
        messages: [
          {
            role: 'user',
            content: 'First',
            delivery: 'undelivered',
            attachments: [first],
          },
        ],
      },
    );
  });
});

it.each([
  ['direct', 'accepted'],
  ['queued', 'accepted'],
  ['direct', 'rejected'],
  ['queued', 'rejected'],
] as const)(
  'waits for a %s submission to be %s before settling page close',
  async (source, outcome) => {
    const lifecycle = createPageLifecycle();
    vi.spyOn(pageLifecycle, 'run').mockImplementation(lifecycle.run);
    const release = deferred();
    const failure = new ApiError(400, {}, 'Submission rejected');
    let callbacks!: AgentStreamCallbacks;
    let streamingDone = false;
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, handlers: AgentStreamCallbacks) => {
        callbacks = handlers;
        await release.promise;
        if (outcome === 'rejected') handlers.onError(failure);
        else handlers.onComplete();
        streamingDone = true;
      },
    );
    let turn: ReturnType<typeof dispatchAgentTurn> | undefined;
    if (source === 'direct') {
      turn = dispatchAgentTurn(request());
    } else {
      useChatStore.getState().enqueueTurn(session.threadId, {
        id: 'sending',
        prepared: request(),
        status: 'pending',
      });
      resumeAgentTurnQueue(session);
    }
    const controller = new AbortController();
    try {
      await vi.waitFor(() => expect(callbacks).toBeDefined());
      useChatStore.getState().enqueueTurn(session.threadId, {
        id: 'later',
        prepared: request(),
        status: 'pending',
      });
      // Keep the later turn out of the picture: this test is about page close.
      useChatStore.getState().setQueuePaused(session.threadId, true);
      const closed = vi.fn();
      const close = lifecycle
        .prepare(controller.signal)
        .then(closed, (error: unknown) => error);
      await Promise.resolve();
      expect(closed).not.toHaveBeenCalled();
      if (outcome === 'accepted') {
        callbacks.onAccepted?.({ threadId: session.threadId, turnStartSeq: 7 });
        await close;
        expect(closed).toHaveBeenCalledOnce();
        expect(streamingDone).toBe(false);
      } else {
        release.resolve();
        expect(await close).toBe(failure);
        expect(closed).not.toHaveBeenCalled();
      }
      expect(mocks.stop).not.toHaveBeenCalled();
      expect(mocks.stream).toHaveBeenCalledOnce();
      expect(
        useChatStore.getState().threadsById[session.threadId].queuedTurns,
      ).toContainEqual(
        expect.objectContaining({ id: 'later', status: 'pending' }),
      );
    } finally {
      controller.abort();
      release.resolve();
      await turn;
      await vi.waitFor(() =>
        expect(
          hasAgentStreamClaim(session.ownerCanvasId, session.threadId),
        ).toBe(false),
      );
    }
  },
);

it('records genuine completion by owner thread, not tool updates or repeated done events', () => {
  const ctx = { threadId: 'completed-owner', assistantId: 'assistant-1' };
  handleStreamEvent({ type: 'text_delta', data: { content: 'Answer' } }, ctx);
  handleStreamEvent(
    {
      type: 'tool_call_update',
      data: { toolCallId: 'tool-1', status: 'completed' },
    },
    ctx,
  );
  expect(
    useChatStore.getState().threadsById[ctx.threadId]?.completedTurnId,
  ).toBeUndefined();
  handleStreamEvent({ type: 'done', data: { message: 'Answer' } }, ctx);
  expect(
    useChatStore.getState().threadsById[ctx.threadId]?.completedTurnId,
  ).toBe('assistant-1');
  expect(
    useChatStore.getState().threadsById['other-thread']?.completedTurnId,
  ).toBeUndefined();
  const snapshot = useChatStore.getState();
  handleStreamEvent({ type: 'done', data: { message: 'Answer' } }, ctx);
  expect(useChatStore.getState()).toBe(snapshot);
});

beforeEach(() => {
  vi.clearAllMocks();
  resetAgentTurnAcceptanceObserversForTests();
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.lookup
    .mockReset()
    .mockImplementation(async (_thread, _canvas, requestId) =>
      lookupResult(requestId, false),
    );
  mocks.stop.mockReset().mockResolvedValue({
    stopped: true,
    acceptance: null,
  });
  mocks.validate.mockReset().mockResolvedValue(undefined);
  mocks.draft.mockReset().mockResolvedValue(undefined);
  mocks.history.mockReset().mockResolvedValue({
    threadId: session.threadId,
    turns: [
      { id: 'turn-1', messages: [{ role: 'user', content: 'Uncertain' }] },
    ],
    hasMore: false,
  });
  mocks.reconnect.mockReset().mockResolvedValue({ status: 'inactive' });
  mocks.stream
    .mockReset()
    .mockImplementation(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({
          threadId: 'thread-1',
          turnStartSeq: 5 + (mocks.stream.mock.calls.length - 1) * 10,
        });
        callbacks.onEvent({ type: 'text_delta', data: { content: 'Answer' } });
        callbacks.onComplete();
      },
    );
  useChatStore.setState({
    threadsById: {},
    bindingByThread: {},
    settingsByThread: {},
    lastActionByThread: {},
    ephemeralMetadataThreads: {},
    ephemeralSettingsThreads: {},
    selectionAttachment: null,
  });
  useCanvasStore.getState()._setStateRaw({
    canvasId: 'canvas-1',
    isLoading: false,
    nodes: [
      {
        id: 'note-1',
        type: 'note',
        selected: true,
        position: { x: 0, y: 0 },
        data: { content: 'Source' },
      },
      { id: 'sketch-1', type: 'sketch', position: { x: 0, y: 0 }, data: {} },
    ],
    edges: [],
  });
  useGesturePreviewStore.setState({
    sketchStrokeSelection: { 'sketch-1': ['stroke-1'] },
  });
  vi.spyOn(useCanvasStore.getState(), 'flushCanvasEvents').mockResolvedValue();
  vi.spyOn(useCanvasStore.getState(), 'updateNodeData').mockImplementation(
    () => {},
  );
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

describe('remote conversation execution', () => {
  it('requires the source Space to retry historical Canvas references', () => {
    expect(() =>
      prepareAgentTurnRetry(
        { ...questionSession, canvasId: 'parent' },
        {
          id: 'message',
          role: 'user',
          content: 'Review this',
          selectedNodeIds: ['source-note'],
        },
        'operate',
      ),
    ).toThrow('Open the source Space');
  });

  it.each([false, true])(
    'sends and stops the original thread without attaching the parent canvas (queued: %s)',
    async (queued) => {
      const remote: ChatSession = { ...questionSession, canvasId: 'parent' };
      useCanvasStore.getState()._setStateRaw({ canvasId: 'parent' });
      const parentNodes = useCanvasStore.getState().nodes;
      useRemoteConversationOwnerStore.setState({
        entries: {
          [conversationOwnerKey('canvas-1', 'question-1', 'thread-1')]: {
            owner: {
              canvasId: 'canvas-1',
              nodeId: 'question-1',
              threadId: 'thread-1',
              spaceTitle: 'Child',
              source: {
                hasAuthoredContent: true,
                agentBinding: { kind: 'internal' },
                agentMode: 'operate',
                status: 'done',
              },
            },
          },
        },
      });
      const prepared = request('text', remote);
      expect(prepared.sources).toEqual({
        canvasId: 'canvas-1',
        canvasContext: { selectedNodes: [] },
      });
      if (queued) {
        let hook: UseAgentStreamReturn | undefined;
        function RemoteComposer() {
          hook = useAgentStream(remote);
          return null;
        }
        container = document.createElement('div');
        root = createRoot(container);
        await act(async () => root?.render(createElement(RemoteComposer)));
        useChatStore.getState().setSelectionAttachment({
          type: 'text',
          source: 'selection',
          content: 'Parent excerpt',
          label: 'Parent',
        });
        await act(async () => {
          useChatStore.getState().setThreadLoading(remote.threadId, true);
          await hook?.startStream('Queued remote task', 'operate');
        });
        expect(
          useChatStore.getState().threadsById[remote.threadId].queuedTurns,
        ).toHaveLength(1);
        await act(async () => {
          useChatStore.getState().setThreadLoading(remote.threadId, false);
          resumeAgentTurnQueue(remote);
          await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
        });
        expect(mocks.stream.mock.calls[0][4].attachments ?? []).toEqual([]);
        expect(useChatStore.getState().selectionAttachment?.content).toBe(
          'Parent excerpt',
        );
      } else {
        await dispatchAgentTurn(prepared);
      }
      expect(mocks.validate).toHaveBeenCalledWith(
        questionSession.conversationView,
      );
      expect(mocks.stream.mock.calls[0][1]).toBe('thread-1');
      expect(mocks.stream.mock.calls[0][4]).toMatchObject({
        canvasId: 'canvas-1',
        anchorNodeId: 'question-1',
        canvasContext: { selectedNodes: [] },
      });
      expect(mocks.save).not.toHaveBeenCalled();
      expect(
        useCanvasStore.getState().flushCanvasEvents,
      ).not.toHaveBeenCalled();
      expect(useCanvasStore.getState().nodes).toBe(parentNodes);
      stopAgentTurn(remote);
      await Promise.resolve();
      expect(mocks.stop).toHaveBeenCalledWith(
        'thread-1',
        'canvas-1',
        undefined,
      );
    },
  );
});

describe('Ink interpretation lifecycle', () => {
  const ctx = {
    threadId: 'thread-1',
    assistantId: 'assistant-1',
    userMessageId: 'ink-user',
  };
  const startReport = (
    id: string,
    rawInput: unknown,
    internalToolName: string | undefined = 'report_ink_intent',
  ) =>
    handleStreamEvent(
      {
        type: 'tool_call',
        data: {
          toolCallId: id,
          title: 'report_ink_intent',
          internalToolName,
          status: 'pending',
          rawInput,
        },
      },
      ctx,
    );
  const updateReport = (
    id: string,
    data: {
      status?: 'pending' | 'in_progress' | 'completed' | 'failed';
      rawOutput?: unknown;
    },
  ) =>
    handleStreamEvent(
      {
        type: 'tool_call_update',
        data: { toolCallId: id, ...data },
      },
      ctx,
    );
  const interpretation = () => {
    const message = selectThreadMessages(
      useChatStore.getState(),
      ctx.threadId,
    ).find((message) => message.id === ctx.userMessageId);
    return message?.role === 'user' ? message.inkInterpretation : undefined;
  };
  beforeEach(() => {
    useChatStore.getState().addMessage(ctx.threadId, {
      id: ctx.userMessageId,
      role: 'user',
      content: '',
      inputKind: 'ink-intent',
      inkInterpretation: { state: 'pending' },
      selectedNodeIds: ['sketch-1'],
      selectedStrokeIds: [{ nodeId: 'sketch-1', strokeIds: ['stroke-1'] }],
    });
  });

  it('preserves lasso reference-only capture when retrying from history', () => {
    useCanvasStore.getState()._setStateRaw({
      canvasId: session.canvasId,
      nodes: [
        {
          id: 'outer-frame',
          type: 'frame',
          position: { x: 0, y: 0 },
          data: { label: 'Outer' },
        },
        {
          id: 'inner-frame',
          type: 'frame',
          parentId: 'outer-frame',
          position: { x: 0, y: 0 },
          data: { label: 'Inner' },
        },
        {
          id: 'image',
          type: 'image',
          parentId: 'inner-frame',
          position: { x: 0, y: 0 },
          data: { src: 'artifact.png' },
        },
      ],
    });
    const retry = prepareAgentTurnRetry(
      session,
      {
        id: 'historical-lasso',
        role: 'user',
        content: '',
        inputKind: 'ink-intent',
        selectedNodeIds: ['outer-frame'],
      },
      'operate',
    );
    expect(retry.sources.canvasContext.selectedNodes).toEqual([
      {
        id: 'outer-frame',
        type: 'frame',
        label: 'Outer',
        referenceOnly: true,
        children: [
          {
            id: 'inner-frame',
            type: 'frame',
            label: 'Inner',
            referenceOnly: true,
          },
        ],
      },
    ]);
  });

  it('retains report output without confirming it before terminal status', () => {
    startReport('report-1', { text: '  Explain this arrow  ' });
    updateReport('report-1', {
      status: 'in_progress',
      rawOutput: {
        text: '  Explain this arrow  ',
        explanation: '  It connects the two notes.  ',
      },
    });
    expect(interpretation()).toEqual({ state: 'pending' });
    updateReport('report-1', { status: 'completed' });
    expect(interpretation()).toEqual({
      state: 'reported',
      text: 'Explain this arrow',
      explanation: 'It connects the two notes.',
    });
    updateReport('report-1', { rawOutput: '{}' });
    expect(selectThreadMessages(useChatStore.getState(), ctx.threadId)).toEqual(
      [expect.objectContaining({ content: '', selectedNodeIds: ['sketch-1'] })],
    );
  });

  it.each([
    ['failed', { status: 'failed' as const }],
    [
      'error envelope',
      {
        status: 'completed' as const,
        rawOutput: {
          tool: 'report_ink_intent',
          status: 'error',
          error: 'Rejected',
        },
      },
    ],
    [
      'malformed result',
      { status: 'completed' as const, rawOutput: 'not JSON' },
    ],
  ])(
    'does not confirm a %s report; a successful retry wins once',
    (_label, terminal) => {
      startReport('report-1', { text: 'Rejected summary' });
      updateReport('report-1', terminal);
      expect(interpretation()).toEqual({ state: 'failed' });
      startReport('report-2', {
        text: 'Accepted summary',
        explanation: 'Verified in context.',
      });
      updateReport('report-2', { status: 'completed' });
      startReport('report-3', { text: 'Later summary' });
      updateReport('report-3', { status: 'completed' });
      updateReport('report-2', { status: 'failed' });
      expect(interpretation()).toEqual({
        state: 'reported',
        text: 'Accepted summary',
        explanation: 'Verified in context.',
      });
    },
  );

  it('keeps reports in the captured user message and owner thread', () => {
    startReport('report-1', { text: 'First Ink request' });
    for (const threadId of ['thread-1', 'thread-2']) {
      useChatStore.getState().addMessage(threadId, {
        id: 'new-user',
        role: 'user',
        content: '',
        inputKind: 'ink-intent',
        inkInterpretation: { state: 'pending' },
      });
    }
    updateReport('report-1', { status: 'completed' });
    expect(interpretation()).toEqual({
      state: 'reported',
      text: 'First Ink request',
    });
    for (const threadId of ['thread-1', 'thread-2']) {
      expect(
        selectThreadMessages(useChatStore.getState(), threadId).find(
          (message) => message.id === 'new-user',
        ),
      ).toMatchObject({
        inkInterpretation: { state: 'pending' },
      });
    }
  });

  it('retains the original owner when missing args are followed by output after a newer user message', () => {
    const streamContext = {
      threadId: ctx.threadId,
      assistantId: ctx.assistantId,
    };
    handleStreamEvent(
      {
        type: 'tool_call',
        data: {
          toolCallId: 'delayed-report',
          title: 'report_ink_intent',
          internalToolName: 'report_ink_intent',
          status: 'pending',
        },
      },
      streamContext,
    );
    useChatStore.getState().addMessage(ctx.threadId, {
      id: 'newer-ink-user',
      role: 'user',
      content: '',
      inputKind: 'ink-intent',
      inkInterpretation: { state: 'pending' },
    });
    handleStreamEvent(
      {
        type: 'tool_call_update',
        data: {
          toolCallId: 'delayed-report',
          status: 'in_progress',
          rawOutput: { text: 'Original request interpretation' },
        },
      },
      streamContext,
    );
    expect(interpretation()).toEqual({ state: 'pending' });
    handleStreamEvent(
      {
        type: 'tool_call_update',
        data: { toolCallId: 'delayed-report', status: 'completed' },
      },
      streamContext,
    );
    expect(interpretation()).toEqual({
      state: 'reported',
      text: 'Original request interpretation',
    });
    expect(
      selectThreadMessages(useChatStore.getState(), ctx.threadId).at(-1),
    ).toMatchObject({
      id: 'newer-ink-user',
      inkInterpretation: { state: 'pending' },
    });
  });

  it('ignores a generic external tool with the same title', () => {
    startReport('external-report', { text: 'Not host owned' }, '');
    updateReport('external-report', { status: 'completed' });
    expect(interpretation()).toEqual({ state: 'pending' });
  });

  it('does not attach a text turn report to the preceding Ink request', () => {
    useChatStore.getState().addMessage(ctx.threadId, {
      id: 'text-user',
      role: 'user',
      content: 'Ordinary text',
    });
    const textCtx = { threadId: ctx.threadId, assistantId: 'text-assistant' };
    handleStreamEvent(
      {
        type: 'tool_call',
        data: {
          toolCallId: 'text-report',
          title: 'report_ink_intent',
          internalToolName: 'report_ink_intent',
          rawInput: { text: 'Wrong owner' },
        },
      },
      textCtx,
    );
    handleStreamEvent(
      {
        type: 'tool_call_update',
        data: { toolCallId: 'text-report', status: 'completed' },
      },
      textCtx,
    );
    handleStreamEvent({ type: 'done', data: { message: '' } }, textCtx);
    expect(interpretation()).toEqual({ state: 'pending' });
    expect(
      selectThreadMessages(useChatStore.getState(), ctx.threadId)[1],
    ).not.toHaveProperty('inkInterpretation');
  });

  it.each([
    [undefined, 'missing'],
    ['aborted', 'interrupted'],
    ['cancelled', 'interrupted'],
    ['error', 'failed'],
  ])('settles a no-report turn ending with %s as %s', (stopReason, state) => {
    handleStreamEvent(
      {
        type: 'done',
        data: { message: '', meta: { stopReason } },
      },
      ctx,
    );
    expect(interpretation()).toEqual({ state });
  });

  it.each([
    [
      { status: 'inferred', text: 'Old summary' },
      { state: 'reported', text: 'Old summary' },
    ],
    [{ status: 'clarify', text: 'Old question' }, { state: 'legacy' }],
    [{ status: 'unsupported', text: 'Old limitation' }, { state: 'legacy' }],
    [{ text: 'Invalid\nsummary' }, { state: 'failed' }],
  ])(
    'normalizes historical and malformed report payloads %j',
    (rawInput, expected) => {
      startReport('report-1', rawInput);
      updateReport('report-1', { status: 'completed' });
      handleStreamEvent({ type: 'done', data: { message: '' } }, ctx);
      expect(interpretation()).toEqual(expected);
    },
  );

  it.each([
    {
      text: '  Canonical summary  ',
      explanation: '  Confirmed context.  ',
      renamed: true,
    },
    {
      tool: 'report_ink_intent',
      status: 'success',
      data: {
        text: '  Canonical summary  ',
        explanation: '  Confirmed context.  ',
        renamed: true,
      },
    },
  ])('prefers canonical confirmed output over report input %j', (rawOutput) => {
    startReport('canonical-report', {
      text: 'Draft summary',
      explanation: 'Draft explanation.',
    });
    updateReport('canonical-report', { rawOutput });
    expect(interpretation()).toEqual({ state: 'pending' });
    updateReport('canonical-report', { status: 'completed' });
    expect(interpretation()).toEqual({
      state: 'reported',
      text: 'Canonical summary',
      explanation: 'Confirmed context.',
    });
  });

  it('retains the first successful legacy record through subsequent reports', () => {
    startReport('legacy-report', {
      status: 'clarify',
      text: 'An old question',
    });
    updateReport('legacy-report', { status: 'completed' });
    startReport('new-report', { text: 'New interpretation' });
    updateReport('new-report', { status: 'completed' });
    updateReport('new-report', { status: 'failed' });
    expect(interpretation()).toEqual({ state: 'legacy' });
  });

  it('allows a successful report to supersede a missing-report fallback', () => {
    handleStreamEvent({ type: 'done', data: { message: '' } }, ctx);
    expect(interpretation()).toEqual({ state: 'missing' });
    startReport('late-report', { text: 'Confirmed interpretation' });
    updateReport('late-report', { status: 'completed' });
    expect(interpretation()).toEqual({
      state: 'reported',
      text: 'Confirmed interpretation',
    });
  });

  it('initializes optimistic Ink as pending and settles no-report completion', async () => {
    mocks.stream.mockImplementationOnce(
      async (_a, _b, _c, callbacks: AgentStreamCallbacks) => {
        expect(
          selectThreadMessages(useChatStore.getState(), ctx.threadId).at(-1),
        ).toMatchObject({
          role: 'user',
          content: '',
          inkInterpretation: { state: 'pending' },
        });
        callbacks.onAccepted?.({ threadId: ctx.threadId, turnStartSeq: 5 });
        callbacks.onComplete();
      },
    );
    await dispatchAgentTurn(request('ink-intent'));
    expect(
      selectThreadMessages(useChatStore.getState(), ctx.threadId).at(-1),
    ).toMatchObject({ inkInterpretation: { state: 'missing' } });
  });

  it('settles optimistic Ink after stream rejection', async () => {
    mocks.stream.mockRejectedValueOnce(new Error('Offline'));
    await dispatchAgentTurn(request('ink-intent'));
    expect(
      selectThreadMessages(useChatStore.getState(), ctx.threadId)
        .filter((message) => message.role === 'user')
        .at(-1),
    ).toMatchObject({ inkInterpretation: { state: 'failed' } });
  });

  it('settles Ink only after stop is confirmed', async () => {
    const gate = deferred();
    mocks.stop.mockImplementationOnce(async () => {
      await gate.promise;
      return { stopped: true, acceptance: null };
    });
    stopAgentTurn(session);
    expect(interpretation()).toEqual({ state: 'pending' });
    gate.resolve();
    await vi.waitFor(() =>
      expect(interpretation()).toEqual({ state: 'interrupted' }),
    );
  });
});

describe('shared Agent turn input', () => {
  it('freezes Sigil targets through asynchronous saving and keeps them distinct from Canvas selection', async () => {
    const gate = deferred();
    mocks.save.mockReturnValueOnce(gate.promise);
    const prepared = request('ink-intent');
    prepared.inkResources = [
      {
        id: 'sigil',
        fingerprint: '0123456789abcdef',
        targetNodeId: 'paper',
        targetType: 'pdf',
        label: 'Original paper',
        sourceBounds: { x: 0, y: 0, width: 40, height: 40 },
        sources: [1, 2, 3, 4].map((i) => ({
          nodeId: 'sketch-1',
          strokeId: `stroke-${i}`,
        })),
      },
    ];
    const running = dispatchAgentTurn(prepared);
    prepared.inkResources[0].targetNodeId = 'replacement';
    gate.resolve();
    expect((await running).status).toBe('completed');
    expect(mocks.stream.mock.calls[0][4].inkResources[0].targetNodeId).toBe(
      'paper',
    );
    const message = selectThreadMessages(
      useChatStore.getState(),
      session.threadId,
    )[0];
    expect(message).toMatchObject({
      inkResources: [expect.objectContaining({ targetNodeId: 'paper' })],
      attachments: [
        expect.objectContaining({
          originNodeId: 'paper',
          label: 'Original paper',
        }),
      ],
    });
    if (message.role !== 'user') throw new Error('Expected user input');
    expect(message.selectedNodeIds).not.toContain('paper');
    const retry = prepareAgentTurnRetry(session, message, 'operate');
    expect(retry.inkResources?.[0].targetNodeId).toBe('paper');
    expect(retry.attachments).toEqual([]);
  });
  it('deduplicates Frame-nested Ink while excluding its Question anchor', () => {
    useCanvasStore.getState()._setStateRaw({
      nodes: [
        {
          id: 'frame-1',
          type: 'frame',
          selected: true,
          position: { x: 0, y: 0 },
          data: {},
        },
        {
          id: 'question-1',
          type: 'question',
          parentId: 'frame-1',
          position: { x: 10, y: 10 },
          data: { threadId: 'thread-1' },
        },
        {
          id: 'sketch-1',
          type: 'sketch',
          parentId: 'frame-1',
          position: { x: 20, y: 20 },
          data: {},
        },
      ],
    });

    const sources = captureAgentTurnSources(questionSession, {
      nodeIds: ['frame-1'],
      strokeSelection: { 'sketch-1': ['stroke-1'] },
    });

    expect(sources.canvasContext.selectedNodes).toEqual([
      {
        id: 'frame-1',
        type: 'frame',
        children: [
          {
            id: 'sketch-1',
            type: 'sketch',
            strokeIds: ['stroke-1'],
          },
        ],
      },
    ]);
  });

  it('projects an Agent interpretation without rendering its tool call', () => {
    useChatStore.getState().addMessage('thread-1', {
      id: 'ink-user',
      role: 'user',
      content: '',
      inputKind: 'ink-intent',
    });

    handleStreamEvent(
      {
        type: 'tool_call',
        data: {
          toolCallId: 'intent-1',
          title: 'report_ink_intent',
          status: 'pending',
          rawInput: {
            text: 'Expand the third comparison step',
            explanation: 'The arrow points to the third step.',
          },
          internalToolName: 'report_ink_intent',
        },
      },
      { threadId: 'thread-1', assistantId: 'assistant-1' },
    );
    handleStreamEvent(
      {
        type: 'tool_call_update',
        data: {
          toolCallId: 'intent-1',
          status: 'completed',
          rawOutput: '{}',
        },
      },
      { threadId: 'thread-1', assistantId: 'assistant-1' },
    );

    expect(selectThreadMessages(useChatStore.getState(), 'thread-1')).toEqual([
      expect.objectContaining({
        id: 'ink-user',
        inkInterpretation: {
          state: 'reported',
          text: 'Expand the third comparison step',
          explanation: 'The arrow points to the third step.',
        },
      }),
    ]);
  });

  it('keeps the Ink fallback when intent reporting fails', () => {
    useChatStore.getState().addMessage('thread-1', {
      id: 'ink-user',
      role: 'user',
      content: '',
      inputKind: 'ink-intent',
    });
    handleStreamEvent(
      {
        type: 'tool_call',
        data: {
          toolCallId: 'intent-failed',
          title: 'report_ink_intent',
          status: 'pending',
          rawInput: { status: 'inferred', text: 'Do not display' },
          internalToolName: 'report_ink_intent',
        },
      },
      { threadId: 'thread-1', assistantId: 'assistant-1' },
    );
    handleStreamEvent(
      {
        type: 'tool_call_update',
        data: { toolCallId: 'intent-failed', status: 'failed' },
      },
      { threadId: 'thread-1', assistantId: 'assistant-1' },
    );

    expect(selectThreadMessages(useChatStore.getState(), 'thread-1')).toEqual([
      expect.objectContaining({ inkInterpretation: { state: 'failed' } }),
    ]);
  });

  it.each([
    { modelId: 'incompatible-model', expectedEffort: null },
    { modelId: null, expectedEffort: undefined },
  ])(
    'carries a cleared effort only after a model choice: $modelId',
    async ({ modelId, expectedEffort }) => {
      useChatStore.getState().setThreadSettings(session.threadId, {
        modelId,
        reasoningEffort: null,
      });

      await dispatchAgentTurn(request());

      expect(mocks.stream).toHaveBeenCalledWith(
        'Hello',
        'thread-1',
        'operate',
        expect.anything(),
        expect.objectContaining({ reasoningEffort: expectedEffort }),
      );
    },
  );

  it('preserves text, explicit extras, settings and captured sources across async saving', async () => {
    const gate = deferred();
    mocks.save.mockReturnValueOnce(gate.promise);
    useChatStore.getState().setThreadSettings(session.threadId, {
      modelId: 'model-1',
      reasoningEffort: 'high',
    });
    const prepared = request();
    prepared.invokedSkills = ['review'];
    const running = dispatchAgentTurn(prepared);
    useCanvasStore.getState()._setStateRaw({ nodes: [] });
    useGesturePreviewStore.setState({ sketchStrokeSelection: {} });
    gate.resolve();
    const result = await running;
    expect(result.status).toBe('completed');
    expect(mocks.stream).toHaveBeenCalledWith(
      'Hello',
      'thread-1',
      'operate',
      expect.anything(),
      expect.objectContaining({
        inputKind: 'text',
        modelId: 'model-1',
        reasoningEffort: 'high',
        invokedSkills: ['review'],
        canvasContext: {
          selectedNodes: [
            expect.objectContaining({ id: 'note-1' }),
            expect.objectContaining({
              id: 'sketch-1',
              strokeIds: ['stroke-1'],
            }),
          ],
        },
      }),
    );
    expect(
      selectThreadMessages(useChatStore.getState(), session.threadId)[0],
    ).toMatchObject({
      role: 'user',
      selectedNodeIds: ['note-1', 'sketch-1'],
      selectedStrokeIds: [{ nodeId: 'sketch-1', strokeIds: ['stroke-1'] }],
    });
  });

  it.each(['ink-intent', 'selection-intent'] as const)(
    'sends %s without consuming same-thread drafts, uploads, excerpts or skills',
    async (inputKind) => {
      if (inputKind === 'selection-intent') {
        useGesturePreviewStore.setState({ sketchStrokeSelection: {} });
      }
      const attachment = {
        id: 'upload',
        type: 'text',
        content: 'private draft',
      } as unknown as ChatAttachment;
      useChatStore.getState().setDraft(session.threadId, 'Unsent draft');
      useChatStore
        .getState()
        .addPendingAttachment(session.threadId, attachment);
      useChatStore.getState().setSelectionAttachment(attachment);
      await dispatchAgentTurn(request(inputKind));
      expect(mocks.stream.mock.calls[0][0]).toBe('');
      expect(mocks.stream.mock.calls[0][4]).toMatchObject({
        inputKind,
        attachments: undefined,
        invokedSkills: undefined,
      });
      const state = useChatStore.getState();
      expect(state.threadsById[session.threadId].draft).toBe('Unsent draft');
      expect(state.threadsById[session.threadId].pendingAttachments).toEqual([
        attachment,
      ]);
      expect(state.selectionAttachment).toBe(attachment);
      expect(selectThreadMessages(state, session.threadId)[0]).toMatchObject({
        inputKind,
        inkInterpretation: { state: 'missing' },
      });
    },
  );

  it('preserves a selectable Question external binding for Ink', async () => {
    const binding = {
      kind: 'external' as const,
      profileId: 'profile-1',
      alias: 'External Agent',
    };
    useChatStore.getState().setAgentBinding(session.threadId, binding);
    const prepared = request('ink-intent', questionSession);

    expect(prepared.agentBinding).toEqual(binding);
    await dispatchAgentTurn(prepared);

    expect(mocks.stream).toHaveBeenCalledWith(
      '',
      'thread-1',
      'operate',
      expect.anything(),
      expect.objectContaining({ agentBinding: binding }),
    );
  });

  it('retries Ink from the stored typed input instead of current composer state', async () => {
    const attachment = {
      id: 'source-file',
      type: 'text',
      content: 'submitted source',
    } as unknown as ChatAttachment;
    const prepared = prepareAgentTurnRetry(
      session,
      {
        id: 'user-1',
        role: 'user',
        content: '',
        inputKind: 'ink-intent',
        attachments: [attachment],
        selectedNodeIds: ['note-1', 'sketch-1'],
        selectedStrokeIds: [{ nodeId: 'sketch-1', strokeIds: ['stroke-1'] }],
        invokedSkills: ['review'],
      },
      'operate',
    );

    await dispatchAgentTurn(prepared);

    expect(mocks.stream).toHaveBeenCalledWith(
      '',
      'thread-1',
      'operate',
      expect.anything(),
      expect.objectContaining({
        inputKind: 'ink-intent',
        attachments: [attachment],
        invokedSkills: ['review'],
        canvasContext: {
          selectedNodes: expect.arrayContaining([
            expect.objectContaining({ id: 'note-1' }),
            expect.objectContaining({
              id: 'sketch-1',
              strokeIds: ['stroke-1'],
            }),
          ]),
        },
      }),
    );
  });

  it('notifies acceptance only through the transport acceptance callback', async () => {
    const accepted = vi.fn();
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onEvent({
          type: 'meta',
          data: { threadId: 'thread-1', mode: 'operate' },
        });
        expect(accepted).not.toHaveBeenCalled();
        callbacks.onAccepted?.({ threadId: 'thread-1', turnStartSeq: 8 });
        expect(accepted).toHaveBeenCalledWith({
          threadId: 'thread-1',
          turnStartSeq: 8,
        });
        callbacks.onComplete();
      },
    );
    await dispatchAgentTurn(request('ink-intent'), { onAccepted: accepted });
  });

  it('classifies an error after durable acceptance as a runtime failure', async () => {
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
        callbacks.onAccepted?.({ threadId: 'thread-1', turnStartSeq: 8 });
        callbacks.onError(new Error('Agent failed after starting'));
      },
    );

    await expect(
      dispatchAgentTurn(request('ink-intent')),
    ).resolves.toMatchObject({
      status: 'failed',
      accepted: { threadId: 'thread-1', turnStartSeq: 8 },
    });
  });

  it('retains the acceptance observer after an ambiguous transport failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.stream.mockRejectedValueOnce(new Error('Connection lost'));
    const accepted = vi.fn();

    await expect(
      dispatchAgentTurn(request('ink-intent'), { onAccepted: accepted }),
    ).resolves.toMatchObject({ status: 'unknown' });

    const acceptance = { threadId: 'thread-1', turnStartSeq: 12 };
    observeAgentTurnAcceptance('canvas-1', acceptance);
    observeAgentTurnAcceptance('canvas-1', acceptance);
    expect(accepted).toHaveBeenCalledExactlyOnceWith(acceptance);
  });

  it('blocks same-thread replacement until unknown acceptance is reconciled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.stream.mockRejectedValueOnce(new Error('Connection lost'));
    const accepted = vi.fn();

    await expect(
      dispatchAgentTurn(request('ink-intent'), { onAccepted: accepted }),
    ).resolves.toMatchObject({ status: 'unknown' });

    await expect(
      dispatchAgentTurn(request('ink-intent')),
    ).resolves.toMatchObject({
      status: 'busy',
      error: {
        message:
          'The previous Agent turn is still awaiting acceptance reconciliation',
      },
    });
    expect(mocks.stream).toHaveBeenCalledTimes(1);

    observeAgentTurnAcceptance('canvas-1', {
      threadId: 'thread-1',
      turnStartSeq: 12,
    });
    expect(accepted).toHaveBeenCalledOnce();

    await expect(
      dispatchAgentTurn(request('ink-intent')),
    ).resolves.toMatchObject({ status: 'completed' });
    expect(mocks.stream).toHaveBeenCalledTimes(2);
  });

  it.each(['queued', 'accepted'])(
    'confirms %s delivery without fabricating native acceptance',
    async (status) => {
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
          callbacks.onComplete(),
      );
      const onAccepted = vi.fn();
      const result = await dispatchAgentTurn(request(), { onAccepted });
      const requestId = mocks.stream.mock.calls[0][4].requestId;
      mocks.lookup.mockResolvedValueOnce({
        ...lookupResult(requestId, false),
        received: true,
        status,
      });
      await reconcileAgentTurnAfterReconnect(
        session.ownerCanvasId,
        session.threadId,
      );
      expect(result.received).toBe(true);
      expect(result.accepted).toBeUndefined();
      expect(onAccepted).not.toHaveBeenCalled();
      expect(mocks.stop).not.toHaveBeenCalled();
      expect(
        hasUnreconciledAgentTurn(session.ownerCanvasId, session.threadId),
      ).toBe(false);
    },
  );

  it('ignores stale reconnect reconciliation and does not reconcile a live replacement', async () => {
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
        callbacks.onComplete(),
    );
    await dispatchAgentTurn(request());
    const oldRequestId = mocks.stream.mock.calls[0][4].requestId;
    const stopGate = deferred();
    mocks.lookup.mockImplementationOnce(async () => {
      await stopGate.promise;
      return lookupResult(oldRequestId, false);
    });
    const reconciliation = reconcileAgentTurnAfterReconnect(
      session.ownerCanvasId,
      session.threadId,
    );
    observeAgentTurnAcceptance(session.ownerCanvasId, {
      threadId: session.threadId,
      turnStartSeq: 5,
      requestId: oldRequestId,
    });
    const streamGate = deferred();
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
        await streamGate.promise;
        callbacks.onComplete();
      },
    );
    const accepted = vi.fn();
    const rejected = vi.fn();
    const replacement = dispatchAgentTurn(request(), {
      onAccepted: accepted,
      onAcceptanceRejected: rejected,
    });
    try {
      await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(2));
      await reconcileAgentTurnAfterReconnect(
        session.ownerCanvasId,
        session.threadId,
      );
      expect(mocks.lookup).toHaveBeenCalledOnce();
      expect(mocks.stop).not.toHaveBeenCalled();
      stopGate.resolve();
      await reconciliation;
      observeAgentTurnAcceptance(session.ownerCanvasId, {
        threadId: session.threadId,
        turnStartSeq: 6,
        requestId: mocks.stream.mock.calls[1][4].requestId,
      });
      expect(accepted).toHaveBeenCalledOnce();
      expect(rejected).not.toHaveBeenCalled();
    } finally {
      stopGate.resolve();
      streamGate.resolve();
      await reconciliation;
      await replacement;
    }
  });

  it('does not deliver a duplicate older acceptance to a newer turn', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.stream.mockRejectedValueOnce(new Error('Connection lost'));
    const olderAccepted = vi.fn();

    await dispatchAgentTurn(request('ink-intent'), {
      onAccepted: olderAccepted,
    });
    const olderAcceptance = { threadId: 'thread-1', turnStartSeq: 20 };
    observeAgentTurnAcceptance('canvas-1', olderAcceptance);
    expect(olderAccepted).toHaveBeenCalledExactlyOnceWith(olderAcceptance);

    const newerAccepted = vi.fn();
    mocks.stream.mockImplementationOnce(
      async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
        observeAgentTurnAcceptance('canvas-1', olderAcceptance);
        expect(newerAccepted).not.toHaveBeenCalled();
        callbacks.onAccepted?.({ threadId: 'thread-1', turnStartSeq: 21 });
        callbacks.onComplete();
      },
    );

    await expect(
      dispatchAgentTurn(request('ink-intent'), {
        onAccepted: newerAccepted,
      }),
    ).resolves.toMatchObject({
      status: 'completed',
      accepted: { threadId: 'thread-1', turnStartSeq: 21 },
    });
    expect(olderAccepted).toHaveBeenCalledOnce();
    expect(newerAccepted).toHaveBeenCalledExactlyOnceWith({
      threadId: 'thread-1',
      turnStartSeq: 21,
    });
  });

  it('does not POST after a rejected save or leak its preparation claim', async () => {
    mocks.save.mockRejectedValueOnce(new Error('save conflict'));
    const result = await dispatchAgentTurn(request('ink-intent'));
    expect(result).toMatchObject({
      status: 'rejected',
      error: { message: 'save conflict' },
    });
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(hasAgentStreamClaim('canvas-1', 'thread-1')).toBe(false);
    expect(useChatStore.getState().threadsById['thread-1'].isPreparing).toBe(
      false,
    );
  });

  it('leaves server-owned Question lifecycle untouched when preparation saving fails', async () => {
    mocks.save.mockRejectedValueOnce(new Error('save conflict'));
    useCanvasStore.getState()._setStateRaw({
      nodes: [
        {
          id: 'question-1',
          type: 'question',
          position: { x: 0, y: 0 },
          data: {
            content: '',
            threadId: 'thread-1',
            status: 'idle',
            pendingInkIntentLabel: true,
          },
        },
        {
          id: 'sketch-1',
          type: 'sketch',
          position: { x: 0, y: 0 },
          data: {},
        },
      ],
    });

    const result = await dispatchAgentTurn(
      request('ink-intent', questionSession),
    );

    expect(result.status).toBe('rejected');
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('does not perform a second client lifecycle save before POST', async () => {
    mocks.save
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('lifecycle save conflict'));

    const result = await dispatchAgentTurn(request('ink-intent'));

    expect(result.status).toBe('completed');
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(hasAgentStreamClaim('canvas-1', 'thread-1')).toBe(false);
  });

  it('stops a Question while its preparation save is pending', async () => {
    const preparationSave = deferred();
    mocks.save.mockReturnValueOnce(preparationSave.promise);
    useCanvasStore.getState()._setStateRaw({
      nodes: [
        {
          id: 'question-1',
          type: 'question',
          position: { x: 0, y: 0 },
          data: { content: '', threadId: 'thread-1', status: 'idle' },
        },
        {
          id: 'sketch-1',
          type: 'sketch',
          position: { x: 0, y: 0 },
          data: {},
        },
      ],
    });

    const running = dispatchAgentTurn(request('ink-intent', questionSession));
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());

    stopAgentTurn(questionSession);
    expect(mocks.stop).not.toHaveBeenCalled();
    preparationSave.resolve();

    await expect(running).resolves.toMatchObject({ status: 'stopped' });
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(hasAgentStreamClaim('canvas-1', 'thread-1')).toBe(false);
  });

  it('claims before validation so another surface cannot POST or attach', async () => {
    const gate = deferred();
    mocks.save.mockReturnValueOnce(gate.promise);
    const prepared = request('ink-intent');
    const running = dispatchAgentTurn(prepared);
    expect((await dispatchAgentTurn(prepared)).status).toBe('busy');
    expect(claimAgentStream('canvas-1', 'thread-1', 'attach')).toBeNull();
    gate.resolve();
    await running;
    expect(mocks.stream).toHaveBeenCalledTimes(1);
  });

  it('allows node-less source-less text', async () => {
    useCanvasStore.getState()._setStateRaw({ nodes: [] });
    useGesturePreviewStore.setState({ sketchStrokeSelection: {} });
    await dispatchAgentTurn(request());
    expect(mocks.stream.mock.calls[0][4].canvasContext).toEqual({
      selectedNodes: [],
    });
  });

  it('sends and retries quote-only messages with the same structured snapshot', async () => {
    const quotedComments = [
      {
        quote: 'Original reply',
        contextBefore: 'Before ',
        contextAfter: ' after',
        comment: 'Explain this.',
        source: {
          kind: 'note' as const,
          canvasId: 'canvas-1',
          nodeId: 'source-note',
          snapshotRevision: 'snapshot',
        },
      },
      {
        quote: 'File passage',
        contextBefore: 'Before ',
        contextAfter: ' after',
        comment: 'Explain file.',
        source: {
          kind: 'file-reference' as const,
          canvasId: 'canvas-1',
          nodeId: 'file',
          agentletId: 'source-device',
          path: '/source.tex',
          contentVersion: 'a'.repeat(64),
          offsetUnit: 'utf-16' as const,
          from: 7,
          to: 19,
          loadedLength: 40,
          complete: false,
        },
      },
    ];
    const prepared = request();
    prepared.content = '';
    prepared.quotedComments = quotedComments;
    await dispatchAgentTurn(prepared);
    expect(mocks.stream.mock.calls[0][0]).toBe('');
    expect(mocks.stream.mock.calls[0][4].quotedComments).toEqual(
      quotedComments,
    );
    const message = selectThreadMessages(
      useChatStore.getState(),
      session.threadId,
    ).find((item) => item.role === 'user');
    expect(message).toMatchObject({ content: '', quotedComments });
    if (message?.role !== 'user') throw new Error('Missing user message');
    const retry = prepareAgentTurnRetry(session, message, 'operate');
    expect(retry.quotedComments).toEqual(quotedComments);
    await dispatchAgentTurn(retry);
    expect(mocks.stream.mock.calls[1][4].quotedComments).toEqual(
      quotedComments,
    );
  });

  it('does not stage a failed direct quote for the next send', async () => {
    const { sendQuotedCommentDirect } =
      await import('@/components/Messages/quotedCommentNotification');
    const quotedComment = {
      quote: 'Original reply',
      contextBefore: '',
      contextAfter: '',
      comment: 'Explain this.',
    };
    mocks.save.mockRejectedValueOnce(new Error('Save failed'));
    await sendQuotedCommentDirect({ session, mode: 'operate', quotedComment });
    const current = useChatStore.getState().threadsById[session.threadId];
    expect(current.messages).toMatchObject([
      {
        role: 'user',
        delivery: 'undelivered',
        quotedComments: [quotedComment],
      },
    ]);
    expect(current.pendingQuotedComments).toHaveLength(0);
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  describe('direct quoted comment delivery', () => {
    const quotedComment = {
      quote: 'Original reply',
      contextBefore: '',
      contextAfter: '',
      comment: 'Explain this.',
    };
    const sendDirect = async () => {
      const { sendQuotedCommentDirect } =
        await import('@/components/Messages/quotedCommentNotification');
      return sendQuotedCommentDirect({ session, mode: 'ask', quotedComment });
    };
    const thread = () => useChatStore.getState().threadsById[session.threadId];
    const userMessages = () =>
      thread().messages.filter((message) => message.role === 'user');

    it('moves the comment back to the input when stopped before the request leaves', async () => {
      const flush = deferred();
      const flushCanvasEvents = vi
        .spyOn(useCanvasStore.getState(), 'flushCanvasEvents')
        .mockReturnValueOnce(flush.promise);
      const sending = sendDirect();
      await vi.waitFor(() => expect(flushCanvasEvents).toHaveBeenCalledOnce());
      expect(userMessages()).toHaveLength(1);

      stopAgentTurn(session);
      await sending;
      flush.resolve();

      expect(mocks.stream).not.toHaveBeenCalled();
      expect(userMessages()).toHaveLength(0);
      expect(thread().pendingQuotedComments).toMatchObject([quotedComment]);
    });

    it('queues the comment when the server reports another running turn', async () => {
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
          // Keep the queue from draining so the queued row can be inspected.
          useChatStore.getState().setHistoryError(session.threadId, 'held');
          callbacks.onError(new ApiError(409, { code: 'thread_busy' }, 'Busy'));
        },
      );
      await sendDirect();

      expect(userMessages()).toHaveLength(0);
      expect(thread().pendingQuotedComments).toHaveLength(0);
      expect(thread().queuedTurns).toMatchObject([
        { status: 'pending', prepared: { quotedComments: [quotedComment] } },
      ]);
      expect(thread().queuePaused).toBe(false);
    });

    it.each(['before', 'as'] as const)(
      'keeps one copy when Stop rejects the send %s it ends without an answer',
      async (timing) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const disconnected = deferred();
        const ending = deferred();
        mocks.stream.mockImplementationOnce(
          async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
            callbacks.onError(new Error('Connection lost'));
            disconnected.resolve();
            await ending.promise;
          },
        );
        mocks.stop.mockImplementationOnce(
          async (_thread, _canvas, requestId: string) => ({
            stopped: true,
            acceptance: null,
            request: { id: requestId, accepted: false },
          }),
        );
        const sending = sendDirect();
        await disconnected.promise;
        if (timing === 'before') {
          stopAgentTurn(session);
          await vi.waitFor(() =>
            expect(
              selectThreadTurnPhase(useChatStore.getState(), session.threadId),
            ).not.toBe('stopping'),
          );
        } else {
          // Settle Stop in the same tick the send gives up its claim, ahead of
          // the caller's own continuation.
          const unsubscribe = useChatStore.subscribe((state) => {
            if (
              userMessages().some(
                (m) => m.role === 'user' && m.delivery === 'confirming',
              ) &&
              !selectThreadIsLoading(state, session.threadId)
            ) {
              unsubscribe();
              stopAgentTurn(session);
            }
          });
        }
        ending.resolve();
        await sending;
        await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
        await new Promise((resolve) => setTimeout(resolve));

        expect(
          userMessages().length + thread().pendingQuotedComments.length,
        ).toBe(1);
      },
    );
  });

  it('sends in Ask mode when an external Agent owns a stored Operate mode', () => {
    const owner = questionSession.conversationView!.conversationOwner;
    useCanvasStore.setState({
      canvasId: owner.canvasId,
      nodes: [
        {
          id: owner.nodeId,
          type: 'question',
          position: { x: 0, y: 0 },
          data: {
            threadId: owner.threadId,
            agentMode: 'operate',
            agentBinding: {
              kind: 'external',
              profileId: 'profile-1',
              alias: 'Agent',
            },
          },
        } as never,
      ],
    });
    expect(
      prepareAgentTurn({
        session: questionSession,
        inputKind: 'text',
        content: 'Hello',
        mode: 'ask',
        sources: { canvasId: 'canvas-1', canvasContext: { selectedNodes: [] } },
      }).mode,
    ).toBe('ask');
  });

  it.each([true, false])(
    'keeps quoted submissions in the bubble instead of repopulating the draft, accepted=%s',
    async (accepted) => {
      const store = useChatStore.getState();
      store.setDraft(session.threadId, 'General instructions');
      store.addQuotedComment(session.threadId, {
        quote: 'Original reply',
        contextBefore: '',
        contextAfter: '',
        comment: 'Explain this.',
        source: {
          kind: 'note',
          canvasId: 'canvas-1',
          nodeId: 'source-note',
          snapshotRevision: 'snapshot',
        },
      });
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
          expect(
            useChatStore.getState().threadsById[session.threadId].draft,
          ).toBe('');
          expect(
            useChatStore.getState().threadsById[session.threadId]
              .pendingQuotedComments,
          ).toHaveLength(0);
          if (accepted) {
            callbacks.onAccepted?.({
              threadId: session.threadId,
              turnStartSeq: 5,
            });
            callbacks.onComplete();
          } else {
            callbacks.onError(
              new ApiError(400, {}, 'Request rejected before acceptance'),
            );
          }
        },
      );
      let hook!: UseAgentStreamReturn;
      function Harness() {
        hook = useAgentStream(session);
        return null;
      }
      container = document.createElement('div');
      root = createRoot(container);
      await act(async () => root?.render(createElement(Harness)));
      await act(async () =>
        hook.startStream('General instructions', 'operate'),
      );
      const current = useChatStore.getState().threadsById[session.threadId];
      expect(current.draft).toBe('');
      expect(current.pendingQuotedComments).toHaveLength(0);
      expect(current.messages).toMatchObject([
        { role: 'user', delivery: accepted ? undefined : 'undelivered' },
      ]);
      expect(mocks.stream.mock.calls[0][4].quotedComments).toEqual([
        {
          quote: 'Original reply',
          contextBefore: '',
          contextAfter: '',
          comment: 'Explain this.',
          source: {
            kind: 'note',
            canvasId: 'canvas-1',
            nodeId: 'source-note',
            snapshotRevision: 'snapshot',
          },
        },
      ]);
    },
  );

  describe('composer selection exclusion', () => {
    it.each([true, false])(
      'keeps Note quote evidence independent of selected parent Frame context, excluded=%s',
      async (excluded) => {
        useCanvasStore.getState()._setStateRaw({
          nodes: [
            {
              id: 'frame',
              type: 'frame',
              selected: true,
              position: { x: 0, y: 0 },
              data: {},
            },
            {
              id: 'source-note',
              type: 'note',
              parentId: 'frame',
              position: { x: 0, y: 0 },
              data: { content: 'Changed Note content' },
            },
          ],
        });
        const quote = {
          quote: 'Captured excerpt',
          contextBefore: 'before',
          contextAfter: 'after',
          comment: 'Explain',
          source: {
            kind: 'note' as const,
            canvasId: 'canvas-1',
            nodeId: 'source-note',
            snapshotRevision: 'captured',
          },
        };
        useChatStore.getState().addQuotedComment(session.threadId, quote);
        useChatStore
          .getState()
          .setExcludeCanvasSelection(session.threadId, excluded);
        let hook!: UseAgentStreamReturn;
        function Harness() {
          hook = useAgentStream(session);
          return null;
        }
        container = document.createElement('div');
        root = createRoot(container);
        await act(async () => root?.render(createElement(Harness)));
        await act(async () => hook.startStream('', 'operate'));
        const sent = mocks.stream.mock.calls[0][4];
        expect(sent.quotedComments).toEqual([quote]);
        if (excluded) {
          expect(sent.canvasContext).toEqual({ selectedNodes: [] });
        } else {
          expect(sent.canvasContext?.selectedNodes).toMatchObject([
            { id: 'frame', children: [{ id: 'source-note' }] },
          ]);
        }
        expect(useCanvasStore.getState().nodes[0].selected).toBe(true);
      },
    );

    it.each([
      { external: false, anchored: false },
      { external: true, anchored: false },
      { external: false, anchored: true },
      { external: true, anchored: true },
    ])(
      'sends empty selection, preserves explicit context and retries the original sources: %j',
      async ({ external, anchored }) => {
        vi.spyOn(
          useAcpThreadChangesStore.getState(),
          'load',
        ).mockResolvedValue();
        const owner = anchored ? questionSession : session;
        const binding = external
          ? {
              kind: 'external' as const,
              profileId: 'profile-1',
              alias: 'Agent',
            }
          : { kind: 'internal' as const };
        const canvas = useCanvasStore.getState();
        canvas._setStateRaw({
          nodes: [
            {
              id: 'frame-1',
              type: 'frame',
              selected: true,
              position: { x: 0, y: 0 },
              data: {},
            },
            {
              id: 'image-1',
              type: 'image',
              parentId: 'frame-1',
              position: { x: 0, y: 0 },
              data: { src: 'artifact.png' },
            },
            {
              id: 'sketch-1',
              type: 'sketch',
              parentId: 'frame-1',
              position: { x: 0, y: 0 },
              data: {},
            },
            ...(anchored
              ? [
                  {
                    id: 'question-1',
                    type: 'question',
                    selected: true,
                    position: { x: 0, y: 0 },
                    data: {
                      threadId: 'thread-1',
                      status: 'idle',
                      agentBinding: binding,
                    },
                  },
                ]
              : []),
          ],
        });
        const nodes = useCanvasStore.getState().nodes;
        const strokes = useGesturePreviewStore.getState().sketchStrokeSelection;
        const attachment: ChatAttachment = {
          type: 'text',
          source: 'upload',
          content: 'Explicit upload',
        };
        const excerpt: ChatAttachment = {
          type: 'text',
          source: 'excerpt',
          content: 'Explicit excerpt',
        };
        const chat = useChatStore.getState();
        chat.setAgentBinding(session.threadId, binding);
        chat.addPendingAttachment(session.threadId, attachment);
        chat.setSelectionAttachment(excerpt);
        chat.setExcludeCanvasSelection(session.threadId, true);
        chat.setDraft(session.threadId, 'Hello');
        let hook!: UseAgentStreamReturn;
        function Harness() {
          hook = useAgentStream(owner);
          return null;
        }
        container = document.createElement('div');
        root = createRoot(container);
        await act(async () => root?.render(createElement(Harness)));
        await act(async () => hook.startStream('Hello', 'operate'));
        const sent = mocks.stream.mock.calls[0][4];
        expect(sent.canvasContext).toEqual({ selectedNodes: [] });
        expect(sent.attachments).toEqual([attachment, excerpt]);
        expect(sent.agentBinding).toEqual(binding);
        expect(sent.anchorNodeId).toBe(anchored ? 'question-1' : undefined);
        expect(
          selectThreadExcludeCanvasSelection(
            useChatStore.getState(),
            session.threadId,
          ),
        ).toBe(false);
        expect(useCanvasStore.getState().nodes).toBe(nodes);
        expect(useGesturePreviewStore.getState().sketchStrokeSelection).toBe(
          strokes,
        );
        const message = selectThreadMessages(
          useChatStore.getState(),
          session.threadId,
        ).find((item) => item.role === 'user');
        if (message?.role !== 'user') throw new Error('Missing user message');
        expect(message.selectedNodeIds).toBeUndefined();
        expect(message.selectedStrokeIds).toBeUndefined();
        await act(async () => hook.retryStream(message, 'operate'));
        expect(mocks.stream.mock.calls[1][4].canvasContext).toEqual({
          selectedNodes: [],
        });
        await act(async () => hook.startStream('Next message', 'operate'));
        expect(
          mocks.stream.mock.calls[2][4].canvasContext.selectedNodes,
        ).toEqual([
          {
            id: 'frame-1',
            type: 'frame',
            children: [
              { id: 'image-1', type: 'image', src: 'artifact.png' },
              { id: 'sketch-1', type: 'sketch', strokeIds: ['stroke-1'] },
            ],
          },
        ]);
      },
    );

    it('does not suppress explicit Ink intent or consume the composer exclusion', async () => {
      useChatStore.getState().setExcludeCanvasSelection(session.threadId, true);
      await dispatchAgentTurn(request('ink-intent'));
      expect(
        mocks.stream.mock.calls[0][4].canvasContext.selectedNodes,
      ).not.toEqual([]);
      expect(
        selectThreadExcludeCanvasSelection(
          useChatStore.getState(),
          session.threadId,
        ),
      ).toBe(true);
    });
  });

  describe('optimistic composer clearing', () => {
    let hook: UseAgentStreamReturn;
    const quote = {
      quote: 'Original reply',
      contextBefore: '',
      contextAfter: '',
      comment: 'Explain this.',
    };
    beforeEach(async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const store = useChatStore.getState();
      store.setDraft(session.threadId, 'Hello');
      store.addQuotedComment(session.threadId, quote);
      function Harness() {
        hook = useAgentStream(session);
        return null;
      }
      container = document.createElement('div');
      root = createRoot(container);
      await act(async () => root?.render(createElement(Harness)));
    });

    it('clears synchronously before saving and never clears a newer identical draft on acceptance', async () => {
      const saved = deferred();
      mocks.save.mockReturnValueOnce(saved.promise);
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
          const store = useChatStore.getState();
          store.setDraft(session.threadId, 'Hello');
          store.addQuotedComment(session.threadId, quote);
          callbacks.onAccepted?.({
            threadId: session.threadId,
            turnStartSeq: 5,
          });
          callbacks.onComplete();
        },
      );
      await act(async () => {
        const running = hook.startStream('Hello', 'operate');
        const current = useChatStore.getState().threadsById[session.threadId];
        expect(current.draft).toBe('');
        expect(current.pendingQuotedComments).toEqual([]);
        expect(current.messages).toMatchObject([
          { role: 'user', content: 'Hello', sendingSince: expect.any(Number) },
        ]);
        expect(mocks.stream).not.toHaveBeenCalled();
        saved.resolve();
        await running;
      });
      const current = useChatStore.getState().threadsById[session.threadId];
      expect(current.draft).toBe('Hello');
      expect(current.pendingQuotedComments).toHaveLength(1);
    });

    it.each(['', 'Newer draft'])(
      'keeps one copy when stopped before the request leaves, with draft "%s"',
      async (newerDraft) => {
        const flush = deferred();
        const flushCanvasEvents = vi
          .spyOn(useCanvasStore.getState(), 'flushCanvasEvents')
          .mockReturnValueOnce(flush.promise);
        await act(async () => {
          const running = hook.startStream('Hello', 'operate');
          await vi.waitFor(() =>
            expect(flushCanvasEvents).toHaveBeenCalledOnce(),
          );
          if (newerDraft)
            useChatStore.getState().setDraft(session.threadId, newerDraft);
          hook.stopStream();
          await running;
          flush.resolve();
        });
        const current = useChatStore.getState().threadsById[session.threadId];
        expect(mocks.stream).not.toHaveBeenCalled();
        expect(current.draft).toBe(newerDraft || 'Hello');
        // Without room in the input, the message stays in the transcript.
        expect(
          current.messages.filter((message) => message.role === 'user'),
        ).toMatchObject(newerDraft ? [{ content: 'Hello' }] : []);
      },
    );

    it('retains the exact retry snapshot across a history refresh during a failed save', async () => {
      mocks.save.mockImplementationOnce(async () => {
        const chat = useChatStore.getState();
        chat.setMessages(
          session.threadId,
          keepUnsentMessages(selectThreadMessages(chat, session.threadId), []),
        );
        throw new Error('Save conflict');
      });
      await act(async () => hook.startStream('Hello', 'operate'));
      const current = useChatStore.getState().threadsById[session.threadId];
      expect(current.draft).toBe('');
      expect(current.messages).toMatchObject([
        {
          role: 'user',
          content: 'Hello',
          quotedComments: [quote],
          delivery: 'undelivered',
        },
      ]);
      expect(mocks.stream).not.toHaveBeenCalled();
    });

    it('stops showing Sending on a queued legacy stream before completion', async () => {
      mocks.stream.mockImplementationOnce(
        async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
          callbacks.onEvent({
            type: 'text_delta',
            data: { content: 'Streaming' },
          });
          expect(
            selectThreadMessages(useChatStore.getState(), threadId),
          ).toMatchObject([
            {
              role: 'user',
              queuedTurnId: 'legacy',
              sendingSince: undefined,
              delivery: undefined,
            },
            {
              role: 'assistant',
              segments: [{ kind: 'text', text: 'Streaming' }],
            },
          ]);
          callbacks.onEvent({ type: 'done', data: { message: 'Done' } });
          callbacks.onComplete();
        },
      );
      await act(async () => {
        const result = await dispatchAgentTurn(request(), {
          queuedTurnId: 'legacy',
        });
        expect(result.status).toBe('completed');
      });
    });

    it.each(['preflight', 'transport'])(
      'retries only the original excluded selection after rejection: %s',
      async (phase) => {
        useChatStore
          .getState()
          .setExcludeCanvasSelection(session.threadId, true);
        if (phase === 'preflight') {
          mocks.save.mockRejectedValueOnce(new Error('Save conflict'));
        } else {
          mocks.stream.mockImplementationOnce(
            async (
              _content,
              _thread,
              _mode,
              callbacks: AgentStreamCallbacks,
            ) => {
              callbacks.onError(new ApiError(400, {}, 'Rejected'));
            },
          );
        }
        await act(async () => hook.startStream('Hello', 'operate'));
        const thread = () =>
          useChatStore.getState().threadsById[session.threadId];
        const failed = thread().messages[0];
        if (failed?.role !== 'user') throw new Error('Missing failed send');
        expect(failed.delivery).toBe('undelivered');
        expect(thread().draft).toBe('');
        expect(mocks.stream).toHaveBeenCalledTimes(
          phase === 'preflight' ? 0 : 1,
        );
        mocks.stream.mockImplementationOnce(
          async (_content, threadId, _mode, callbacks) => {
            callbacks.onAccepted({ threadId, turnStartSeq: 7 });
            callbacks.onComplete();
          },
        );
        await act(async () => hook.retryStream(failed, 'operate'));
        expect(mocks.stream).toHaveBeenCalledTimes(
          phase === 'preflight' ? 1 : 2,
        );
        expect(
          mocks.stream.mock.calls.at(-1)?.[4].canvasContext.selectedNodes,
        ).toEqual([]);
        expect(thread().messages).toMatchObject([
          {
            role: 'user',
            content: 'Hello',
            delivery: undefined,
            sendingSince: undefined,
          },
        ]);
      },
    );

    it('does not reset exclusion staged for the next draft when the previous turn is accepted', async () => {
      useChatStore.getState().setExcludeCanvasSelection(session.threadId, true);
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
          const chat = useChatStore.getState();
          chat.setDraft(session.threadId, 'Next draft');
          chat.setExcludeCanvasSelection(session.threadId, true);
          callbacks.onAccepted?.({
            threadId: session.threadId,
            turnStartSeq: 5,
          });
          callbacks.onComplete();
        },
      );
      await act(async () => hook.startStream('Hello', 'operate'));
      expect(
        selectThreadExcludeCanvasSelection(
          useChatStore.getState(),
          session.threadId,
        ),
      ).toBe(true);
      expect(useChatStore.getState().threadsById[session.threadId].draft).toBe(
        'Next draft',
      );
    });

    it('clears a quote-only submission immediately', async () => {
      act(() => useChatStore.getState().setDraft(session.threadId, ''));
      await act(async () => {
        const running = hook.startStream('', 'operate');
        expect(
          useChatStore.getState().threadsById[session.threadId]
            .pendingQuotedComments,
        ).toEqual([]);
        await running;
      });
      expect(mocks.stream.mock.calls[0][0]).toBe('');
      expect(mocks.stream.mock.calls[0][4].quotedComments).toEqual([quote]);
    });

    it('queues a busy submission without changing the active stream claim', async () => {
      const claim = claimAgentStream('canvas-1', 'thread-1', 'post');
      if (!claim) throw new Error('Missing stream claim');
      try {
        await act(async () => hook.startStream('Hello', 'operate'));
        const current = useChatStore.getState().threadsById[session.threadId];
        expect(current.draft).toBe('');
        expect(current.pendingQuotedComments).toHaveLength(0);
        expect(current.queuedTurns).toMatchObject([
          {
            status: 'pending',
            prepared: { content: 'Hello', quotedComments: [quote] },
          },
        ]);
        expect(mocks.stream).not.toHaveBeenCalled();
        expect(hasAgentStreamClaim('canvas-1', 'thread-1')).toBe(true);
      } finally {
        claim.release();
      }
    });

    it('keeps a preflight-rejected snapshot retryable when the user has already started a new draft', async () => {
      mocks.save.mockImplementationOnce(async () => {
        useChatStore.getState().setDraft(session.threadId, 'Next draft');
        throw new Error('Save conflict');
      });
      await act(async () => hook.startStream('Hello', 'operate'));
      expect(useChatStore.getState().threadsById[session.threadId].draft).toBe(
        'Next draft',
      );
      const message = selectThreadMessages(
        useChatStore.getState(),
        session.threadId,
      ).find((item) => item.role === 'user');
      expect(message).toMatchObject({
        content: 'Hello',
        quotedComments: [quote],
        selectedNodeIds: ['note-1', 'sketch-1'],
      });
      if (message?.role !== 'user') throw new Error('Missing retry snapshot');
      const retry = prepareAgentTurnRetry(session, message, 'operate');
      expect(retry.content).toBe('Hello');
      expect(retry.quotedComments).toEqual([quote]);
      expect(
        selectThreadMessages(useChatStore.getState(), session.threadId).at(-1),
      ).toMatchObject({
        role: 'user',
        delivery: 'undelivered',
        deliveryError: 'Save conflict',
      });
      expect(mocks.stream).not.toHaveBeenCalled();
    });

    it.each(['text', 'quote'])(
      'keeps a newer %s draft instead of restoring a rejected submission',
      async (kind) => {
        mocks.stream.mockImplementationOnce(
          async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
            const store = useChatStore.getState();
            if (kind === 'text') store.setDraft(session.threadId, 'Next draft');
            else
              store.addQuotedComment(session.threadId, {
                ...quote,
                comment: 'Next comment.',
              });
            callbacks.onError(new ApiError(400, {}, 'Rejected'));
          },
        );
        await act(async () => hook.startStream('Hello', 'operate'));
        const current = useChatStore.getState().threadsById[session.threadId];
        expect(current.draft).toBe(kind === 'text' ? 'Next draft' : '');
        expect(
          current.pendingQuotedComments.map((item) => item.comment),
        ).toEqual(kind === 'quote' ? ['Next comment.'] : []);
        expect(
          selectThreadMessages(useChatStore.getState(), session.threadId),
        ).toContainEqual(
          expect.objectContaining({
            role: 'user',
            content: 'Hello',
            quotedComments: [quote],
          }),
        );
      },
    );

    it('does not restore an accepted submission after a runtime failure', async () => {
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
          callbacks.onAccepted?.({
            threadId: session.threadId,
            turnStartSeq: 5,
          });
          callbacks.onError(new Error('Agent failed after acceptance'));
        },
      );
      await act(async () => hook.startStream('Hello', 'operate'));
      const current = useChatStore.getState().threadsById[session.threadId];
      expect(current.draft).toBe('');
      expect(current.pendingQuotedComments).toEqual([]);
    });

    it('marks a send made offline as not delivered without anything to confirm', async () => {
      const online = vi.spyOn(navigator, 'onLine', 'get');
      online.mockReturnValue(false);
      await act(async () => hook.startStream('Hello', 'operate'));
      // Nothing is sent while offline.
      expect(mocks.stream).not.toHaveBeenCalled();
      online.mockReturnValue(true);
      const thread = useChatStore.getState().threadsById[session.threadId];
      expect(thread.draft).toBe('');
      expect(thread.messages.at(-1)).toMatchObject({
        role: 'user',
        content: 'Hello',
        delivery: 'undelivered',
      });
      // The request never left, so nothing holds the next send.
      mocks.stream.mockImplementationOnce(
        async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
          callbacks.onAccepted?.({ threadId, turnStartSeq: 30 });
          callbacks.onEvent({ type: 'done', data: { message: 'Done' } });
          callbacks.onComplete();
        },
      );
      await act(async () => hook.startStream('Again', 'operate'));
      expect(mocks.stream).toHaveBeenCalledOnce();
      expect(
        useChatStore.getState().threadsById[session.threadId].queuedTurns,
      ).toEqual([]);
    });

    it.each(['network lost after sending', 'server error'])(
      'confirms a send that left the browser and got no answer: %s',
      async (failure) => {
        const online = vi.spyOn(navigator, 'onLine', 'get');
        mocks.stream.mockImplementationOnce(
          async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) => {
            if (failure === 'server error') {
              callbacks.onError(new ApiError(503, {}, 'Unavailable'));
              return;
            }
            // The request may have arrived before the network went.
            online.mockReturnValue(false);
            callbacks.onError(new Error('Failed to fetch'));
          },
        );
        await act(async () => hook.startStream('Hello', 'operate'));
        expect(
          useChatStore.getState().threadsById[session.threadId].messages,
        ).toMatchObject([
          { role: 'user', content: 'Hello', delivery: 'confirming' },
        ]);
        expect(
          hasUnreconciledAgentTurn(session.ownerCanvasId, session.threadId),
        ).toBe(true);
      },
    );

    it('lets the queue carry on after a server error whose send is confirmed received', async () => {
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks: AgentStreamCallbacks) =>
          callbacks.onError(new ApiError(503, {}, 'Unavailable')),
      );
      await act(async () => hook.startStream('Hello', 'operate'));
      await act(async () => {
        useChatStore.getState().setDraft(session.threadId, 'Next');
        await hook.startStream('Next', 'operate');
      });
      const thread = () =>
        useChatStore.getState().threadsById[session.threadId];
      expect(thread()).toMatchObject({
        queuePaused: false,
        queuedTurns: [{ status: 'pending', prepared: { content: 'Next' } }],
      });
      mocks.lookup.mockImplementationOnce(async (_thread, _canvas, requestId) =>
        lookupResult(requestId, true),
      );
      mocks.stream.mockImplementationOnce(
        async (_content, threadId, _mode, callbacks: AgentStreamCallbacks) => {
          callbacks.onAccepted?.({ threadId, turnStartSeq: 40 });
          callbacks.onEvent({ type: 'done', data: { message: 'Done' } });
          callbacks.onComplete();
        },
      );
      await act(async () => {
        await reconcileAgentTurnAfterReconnect(
          session.ownerCanvasId,
          session.threadId,
        );
        await vi.waitFor(() => expect(thread().queuedTurns).toEqual([]));
      });
      expect(mocks.stream).toHaveBeenCalledTimes(2);
    });

    it('leaves a queue paused by a failed turn paused when its send is confirmed', async () => {
      mocks.stream.mockRejectedValueOnce(new Error('Connection lost'));
      await act(async () => hook.startStream('Hello', 'operate'));
      // The re-attached turn failed, which pauses the queue.
      act(() => useChatStore.getState().setQueuePaused(session.threadId, true));
      mocks.lookup.mockImplementationOnce(async (_thread, _canvas, requestId) =>
        lookupResult(requestId, true),
      );
      await act(async () =>
        reconcileAgentTurnAfterReconnect(
          session.ownerCanvasId,
          session.threadId,
        ),
      );
      expect(
        useChatStore.getState().threadsById[session.threadId].queuePaused,
      ).toBe(true);
    });

    it('queues a message sent while an earlier one is being confirmed', async () => {
      mocks.stream.mockRejectedValueOnce(new Error('Connection lost'));
      await act(async () => hook.startStream('Hello', 'operate'));
      await act(async () => {
        useChatStore.getState().setDraft(session.threadId, 'Next');
        await hook.startStream('Next', 'operate');
      });
      // It waits in the queue instead of being sent or silently dropped.
      expect(mocks.stream).toHaveBeenCalledOnce();
      expect(
        useChatStore.getState().threadsById[session.threadId],
      ).toMatchObject({
        draft: '',
        queuedTurns: [{ status: 'pending', prepared: { content: 'Next' } }],
      });
    });

    it.each([true, false])(
      'keeps a send that got no answer in the transcript while it is confirmed (received=%s)',
      async (received) => {
        mocks.stream.mockRejectedValueOnce(new Error('Connection lost'));
        await act(async () => hook.startStream('Hello', 'operate'));
        const thread = () =>
          useChatStore.getState().threadsById[session.threadId];
        // The composer is left alone; the message waits where it was sent.
        expect(thread().draft).toBe('');
        expect(thread().messages.at(-1)).toMatchObject({
          role: 'user',
          content: 'Hello',
          delivery: 'confirming',
        });
        if (received) {
          act(() =>
            observeAgentTurnAcceptance('canvas-1', {
              threadId: session.threadId,
              turnStartSeq: 5,
            }),
          );
          expect(thread().messages).toMatchObject([
            { role: 'user', content: 'Hello', delivery: undefined },
          ]);
        } else {
          mocks.lookup.mockImplementationOnce(
            async (_thread, _canvas, requestId) =>
              lookupResult(requestId, false),
          );
          await act(async () =>
            reconcileAgentTurnAfterReconnect(
              session.ownerCanvasId,
              session.threadId,
            ),
          );
          // A missing record leaves delivery unconfirmed rather than undelivered.
          expect(thread().messages.at(-1)).toMatchObject({
            role: 'user',
            content: 'Hello',
            delivery: 'confirming',
          });
          expect(mocks.stop).not.toHaveBeenCalled();
        }
        expect(thread().draft).toBe('');
      },
    );
  });

  it('keeps a text run alive after Chat unmount and permits a new Chat to stop it', async () => {
    let hook!: UseAgentStreamReturn;
    function Harness() {
      hook = useAgentStream(session);
      return null;
    }
    const started = deferred();
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        _thread,
        _mode,
        callbacks: AgentStreamCallbacks,
        options: { signal: AbortSignal },
      ) => {
        started.resolve();
        await new Promise<void>((resolve) =>
          options.signal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        callbacks.onComplete();
      },
    );
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root?.render(createElement(Harness)));
    let running!: Promise<void>;
    await act(async () => {
      running = hook.startStream('Hello', 'operate');
      await started.promise;
    });
    act(() => root?.unmount());
    root = undefined;
    expect(mocks.stream.mock.calls[0][4].signal.aborted).toBe(false);
    stopAgentTurn(session);
    await running;
    expect(mocks.stop).toHaveBeenCalledWith(
      'thread-1',
      'canvas-1',
      mocks.stream.mock.calls[0][4].requestId,
    );
    expect(hasAgentStreamClaim('canvas-1', 'thread-1')).toBe(false);
  });

  it('applies stop acceptance before aborting the local stream', async () => {
    const started = deferred();
    const accepted = vi.fn();
    mocks.stop.mockResolvedValueOnce({
      stopped: true,
      acceptance: { threadId: 'thread-1', turnStartSeq: 9 },
    });
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        _thread,
        _mode,
        callbacks: AgentStreamCallbacks,
        options: { signal: AbortSignal },
      ) => {
        started.resolve();
        await new Promise<void>((resolve) =>
          options.signal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        callbacks.onComplete();
      },
    );
    const running = dispatchAgentTurn(request('ink-intent'), {
      onAccepted: accepted,
    });
    await started.promise;

    stopAgentTurn(session);

    await expect(running).resolves.toMatchObject({
      status: 'stopped',
      accepted: { threadId: 'thread-1', turnStartSeq: 9 },
    });
    expect(accepted).toHaveBeenCalledExactlyOnceWith({
      threadId: 'thread-1',
      turnStartSeq: 9,
    });
  });

  it('keeps request-scoped Stop available after the acceptance observer is consumed', async () => {
    const started = deferred();
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks, options) => {
        callbacks.onAccepted({
          threadId,
          turnStartSeq: 10,
          requestId: options.requestId,
        });
        started.resolve();
        await new Promise<void>((resolve) =>
          options.signal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        callbacks.onComplete();
      },
    );
    const running = dispatchAgentTurn(request());
    await started.promise;
    stopAgentTurn(session);
    await expect(running).resolves.toMatchObject({ status: 'stopped' });
    expect(mocks.stop).toHaveBeenCalledWith(
      'thread-1',
      'canvas-1',
      mocks.stream.mock.calls[0][4].requestId,
    );
  });

  it('releases a completed Question turn while change review is still loading', async () => {
    const { ownerCanvasId, threadId } = questionSession;
    useCanvasStore.getState()._setStateRaw({
      nodes: [
        {
          id: 'question-1',
          type: 'question',
          position: { x: 0, y: 0 },
          data: { threadId, status: 'idle' },
        },
      ],
    });
    const changeReview = deferred();
    const loadChanges = vi
      .spyOn(useAcpThreadChangesStore.getState(), 'load')
      .mockReturnValue(changeReview.promise);
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        ownerThreadId,
        _mode,
        callbacks: AgentStreamCallbacks,
      ) => {
        callbacks.onAccepted?.({ threadId: ownerThreadId, turnStartSeq: 10 });
        callbacks.onEvent({ type: 'done', data: { message: 'Answer' } });
        callbacks.onComplete();
      },
    );

    const turn = dispatchAgentTurn(request('text', questionSession));
    try {
      await vi.waitFor(() =>
        expect(loadChanges).toHaveBeenCalledExactlyOnceWith(
          ownerCanvasId,
          threadId,
        ),
      );
      expect(
        useChatStore.getState().threadsById[threadId].completedTurnId,
      ).toBeDefined();
      expect(selectThreadIsLoading(useChatStore.getState(), threadId)).toBe(
        false,
      );
      expect(hasAgentStreamClaim(ownerCanvasId, threadId)).toBe(false);
      await expect(turn).resolves.toMatchObject({ status: 'completed' });
    } finally {
      changeReview.resolve();
      await turn;
    }
  });

  it('ignores an old turn completion while a newer turn is still running', async () => {
    const { ownerCanvasId, threadId } = session;
    const done = { type: 'done', data: { message: 'Answer' } } as const;
    let oldStream!: AgentStreamCallbacks;
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        ownerThreadId,
        _mode,
        callbacks: AgentStreamCallbacks,
      ) => {
        oldStream = callbacks;
        callbacks.onAccepted?.({ threadId: ownerThreadId, turnStartSeq: 10 });
        callbacks.onEvent(done);
        callbacks.onComplete();
      },
    );
    await dispatchAgentTurn(request());

    const nextTurn = deferred();
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        ownerThreadId,
        _mode,
        callbacks: AgentStreamCallbacks,
      ) => {
        callbacks.onAccepted?.({ threadId: ownerThreadId, turnStartSeq: 20 });
        await nextTurn.promise;
        callbacks.onEvent(done);
        callbacks.onComplete();
      },
    );
    const running = dispatchAgentTurn(request());
    try {
      await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(2));
      oldStream.onEvent(done);
      expect(selectThreadIsLoading(useChatStore.getState(), threadId)).toBe(
        true,
      );
      expect(hasAgentStreamClaim(ownerCanvasId, threadId)).toBe(true);
      expect(
        useChatStore.getState().threadsById[threadId].completedTurnId,
      ).toBeUndefined();
    } finally {
      nextTurn.resolve();
      await running;
    }
    await expect(running).resolves.toMatchObject({ status: 'completed' });
    expect(
      useChatStore.getState().threadsById[threadId].completedTurnId,
    ).toBeDefined();
  });

  it('ignores an old Stop response after a replacement request has claimed the thread', async () => {
    const stopGate = deferred();
    const firstGate = deferred();
    const secondGate = deferred();
    const started = deferred();
    mocks.stop.mockImplementationOnce(async () => {
      await stopGate.promise;
      return { stopped: true, acceptance: null };
    });
    mocks.stream.mockImplementation(
      async (_content, threadId, _mode, callbacks, options) => {
        const first = mocks.stream.mock.calls.length === 1;
        callbacks.onAccepted({
          threadId,
          turnStartSeq: first ? 1 : 2,
          requestId: options.requestId,
        });
        if (!first) started.resolve();
        await (first ? firstGate.promise : secondGate.promise);
        expect(options.signal.aborted).toBe(false);
        callbacks.onEvent({ type: 'done', data: { message: 'Answer' } });
        callbacks.onComplete();
      },
    );
    const first = dispatchAgentTurn(request());
    await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
    stopAgentTurn(session);
    firstGate.resolve();
    await first;
    const second = dispatchAgentTurn(request());
    await started.promise;
    stopGate.resolve();
    await Promise.resolve();
    expect(mocks.stream.mock.calls[1][4].signal.aborted).toBe(false);
    secondGate.resolve();
    await second;
  });

  it('releases an unknown acceptance observer after a definitive pre-acceptance stop', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.stream.mockRejectedValueOnce(new Error('Connection lost'));
    const acceptanceRejected = vi.fn();

    await expect(
      dispatchAgentTurn(request('ink-intent'), {
        onAcceptanceRejected: acceptanceRejected,
      }),
    ).resolves.toMatchObject({ status: 'unknown' });

    mocks.stop.mockResolvedValueOnce({ stopped: true, acceptance: null });
    stopAgentTurn(session);
    await vi.waitFor(() => expect(acceptanceRejected).toHaveBeenCalledOnce());

    await expect(
      dispatchAgentTurn(request('ink-intent')),
    ).resolves.toMatchObject({ status: 'completed' });
    expect(mocks.stream).toHaveBeenCalledTimes(2);
  });

  it('keeps monitoring when the stop outcome is unknown', async () => {
    const started = deferred();
    const finish = deferred();
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    mocks.stop.mockRejectedValueOnce(new Error('offline'));
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        _thread,
        _mode,
        callbacks: AgentStreamCallbacks,
        options: { signal: AbortSignal },
      ) => {
        started.resolve();
        await finish.promise;
        expect(options.signal.aborted).toBe(false);
        callbacks.onEvent({ type: 'done', data: { message: 'Answer' } });
        callbacks.onComplete();
      },
    );
    const running = dispatchAgentTurn(request('ink-intent'));
    await started.promise;

    stopAgentTurn(session);
    await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledOnce());

    expect(hasAgentStreamClaim('canvas-1', 'thread-1')).toBe(true);
    expect(
      selectThreadMessages(useChatStore.getState(), 'thread-1').some(
        (message) =>
          message.role === 'status' && message.status === 'interrupted',
      ),
    ).toBe(false);
    finish.resolve();
    await expect(running).resolves.toMatchObject({ status: 'completed' });
    expect(hasAgentStreamClaim('canvas-1', 'thread-1')).toBe(false);
  });

  it('keeps monitoring when the server reports no active turn to stop', async () => {
    const started = deferred();
    const finish = deferred();
    mocks.stop.mockResolvedValueOnce({ stopped: false, acceptance: null });
    mocks.stream.mockImplementationOnce(
      async (
        _content,
        _thread,
        _mode,
        callbacks: AgentStreamCallbacks,
        options: { signal: AbortSignal },
      ) => {
        started.resolve();
        await finish.promise;
        expect(options.signal.aborted).toBe(false);
        callbacks.onEvent({ type: 'done', data: { message: 'Answer' } });
        callbacks.onComplete();
      },
    );
    const running = dispatchAgentTurn(request('ink-intent'));
    await started.promise;

    stopAgentTurn(session);
    await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());

    expect(hasAgentStreamClaim('canvas-1', 'thread-1')).toBe(true);
    expect(
      selectThreadMessages(useChatStore.getState(), 'thread-1').some(
        (message) =>
          message.role === 'status' && message.status === 'interrupted',
      ),
    ).toBe(false);
    finish.resolve();
    await expect(running).resolves.toMatchObject({ status: 'completed' });
  });
});
