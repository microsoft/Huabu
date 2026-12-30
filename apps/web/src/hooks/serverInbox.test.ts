// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentTurnFailedError, ApiError } from '@/api/_client';
import { agentInboxApi } from '@/api/agentInbox';
import useCanvasStore from '@/store/canvasStore';
import {
  queueActions,
  queueBlocker,
  visibleQueue,
  transcriptDelivery,
  failedMessageActions,
} from '@/store/chatDelivery';
import {
  keepUnsentMessages,
  supersededFailedStarts,
} from '@/store/chatHistoryCache';
import {
  selectThreadIsLoading,
  selectThreadQueuePaused,
  useChatStore,
} from '@/store/chatStore';

import {
  dispatchAgentTurn,
  submitQueuedAgentTurn,
  settleAgentTurnQueue,
  resumeAgentTurnQueue,
  steerAgentTurn,
  stopAgentTurn,
  resetAgentTurnAcceptanceObserversForTests,
} from './agentTurnController';
import { retryAgentTurn } from './agentTurnQueue';
import {
  applyTurnAcceptance,
  deleteAcceptanceSink,
  deleteActiveRequest,
  observeAgentTurnAcceptance,
  setActiveRequest,
  setAcceptanceSink,
  turnKey,
} from './agentTurnRegistry';
import { refreshServerInbox, removeInboxTurn } from './serverInbox';
import { useAgentStream } from './useAgentStream';

import type { PreparedAgentTurn } from './agentTurnController';
import type * as SpaceDocumentStore from '@/store/spaceDocumentStore';
import type { InboxMessage, InboxSnapshot } from '@huabu/shared';

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  get: vi.fn(),
  remove: vi.fn(),
  steer: vi.fn(),
  messageStatus: vi.fn(),
  control: vi.fn(),
  stream: vi.fn(),
  stop: vi.fn(),
  save: vi.fn(),
}));
vi.mock('@/api/agentInbox', () => ({
  agentInboxApi: {
    submit: mocks.submit,
    get: mocks.get,
    remove: mocks.remove,
    steer: mocks.steer,
    control: mocks.control,
  },
}));
vi.mock('@/api/agent', () => ({
  agentApi: {
    streamMessage: mocks.stream,
    stopThread: mocks.stop,
    messageStatus: mocks.messageStatus,
  },
}));
vi.mock('@/store/spaceDocumentStore', async (original) => ({
  ...(await original<typeof SpaceDocumentStore>()),
  saveSpaceForSubmission: mocks.save,
}));

const session = {
  canvasId: 'canvas-a',
  ownerCanvasId: 'canvas-a',
  threadId: 'thread-a',
  conversationView: null,
};
function prepared(content: string): PreparedAgentTurn {
  return {
    session,
    content,
    mode: 'operate',
    inputKind: 'text',
    settings: { modelId: null, reasoningEffort: null },
    agentBinding: { kind: 'internal' },
    sources: {
      canvasId: 'canvas-a',
      canvasContext: {
        selectedNodes: [
          { id: 'node-a', type: 'note', content: 'Captured source' },
        ],
      },
    },
    attachments: [
      { type: 'text', source: 'upload', content: 'Attached evidence' },
    ],
    quotedComments: [
      {
        quote: 'Quoted evidence',
        comment: 'Explain it',
        contextBefore: '',
        contextAfter: '',
      },
    ],
  };
}
function retryHistory(
  requestId: string,
  send: () => Promise<void> = mocks.stream,
) {
  return retryAgentTurn(session, {
    message: {
      id: 't:0',
      historyTurnId: 't',
      role: 'user',
      content: 'same',
      requestId,
      delivery: 'undelivered',
    },
    send,
  });
}
function remote(id: string): InboxMessage {
  return {
    id,
    content: id,
    threadId: session.threadId,
    sequence: 1,
    status: 'pending',
    source: 'chat',
    createdAt: 1,
    request: {
      content: id,
      canvasContext: prepared(id).sources.canvasContext,
      attachments: prepared(id).attachments,
    },
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  resetAgentTurnAcceptanceObserversForTests();
  useChatStore.setState({ threadsById: {} });
  mocks.save.mockResolvedValue(undefined);
  mocks.remove.mockResolvedValue({ paused: true, revision: 3, messages: [] });
  mocks.submit.mockImplementation(async (request) => ({
    messageId: request.requestId,
    status: 'queued',
  }));
  mocks.get.mockResolvedValue({ paused: false, messages: [] });
  mocks.steer.mockResolvedValue({ outcome: 'queued' });
  mocks.messageStatus.mockImplementation(
    async (threadId, _canvas, messageId) => ({
      threadId,
      messageId,
      requestId: messageId,
      received: null,
      status: 'unknown',
    }),
  );
});

describe('server-owned Inbox UI', () => {
  it.each(['failed', 'uncertain'] as const)(
    'guards the %s FIFO head independently of error text and Steer ordering',
    async (status) => {
      const { threadId, ownerCanvasId } = session;
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(threadId, true);
      const turns = () =>
        useChatStore.getState().threadsById[threadId].queuedTurns;
      const tail = { ...remote('tail'), sequence: 2 };
      mocks.get.mockResolvedValueOnce({
        revision: 1,
        paused: true,
        messages: [{ ...remote('head'), status }, tail],
      });
      await refreshServerInbox(session);
      expect(
        queueActions(turns()[0], {
          streaming: true,
          stopping: false,
          disabled: false,
        }),
      ).toMatchObject({
        issue: status,
        retry: status === 'failed',
        steer: false,
        remove: true,
      });
      chat.promoteQueuedTurnToSteer(threadId, 'head');
      await steerAgentTurn(session, 'head');
      expect(mocks.steer).not.toHaveBeenCalled();
      chat.promoteQueuedTurnToSteer(threadId, 'tail');
      expect(turns()[0].id).toBe('tail');
      expect(queueBlocker(turns(), ownerCanvasId)).toBe(status);
      expect(queueBlocker(turns(), 'other')).toBeUndefined();
      resumeAgentTurnQueue(session);
      expect(mocks.control).not.toHaveBeenCalled();
      expect(selectThreadQueuePaused(useChatStore.getState(), threadId)).toBe(
        true,
      );
      mocks.remove.mockResolvedValueOnce({
        revision: 2,
        paused: true,
        messages: [tail],
      });
      await removeInboxTurn(session, 'head');
      expect(queueBlocker(turns(), ownerCanvasId)).toBeUndefined();
      mocks.control.mockResolvedValueOnce({
        revision: 3,
        paused: false,
        messages: [tail],
      });
      resumeAgentTurnQueue(session);
      expect(mocks.control).toHaveBeenCalledExactlyOnceWith(
        ownerCanvasId,
        threadId,
        'resume',
      );
    },
  );

  it('moves only the accepted request to the transcript before history or a stale dispatching echo', async () => {
    const { threadId, ownerCanvasId } = session;
    const chat = useChatStore.getState();
    chat.setHistoryLoaded(threadId, true);
    const current = () => useChatStore.getState().threadsById[threadId];
    const messages = ['a', 'b'].map((id) => ({
      ...remote(id),
      content: 'same',
    }));
    mocks.get.mockResolvedValue({ paused: false, revision: 2, messages });
    await refreshServerInbox(session);
    const [first, second] = current().queueIds;
    const accepted = { threadId, requestId: 'a', turnStartSeq: 10 };
    expect(applyTurnAcceptance(session, accepted)).toBe(true);
    observeAgentTurnAcceptance(ownerCanvasId, accepted);
    expect(
      applyTurnAcceptance(session, {
        ...accepted,
        requestId: 'b',
        turnStartSeq: 9,
      }),
    ).toBe(false);
    await refreshServerInbox(session, true);
    expect(current().messages).toMatchObject([{ id: first, requestId: 'a' }]);
    expect(current().queueIds).toEqual([second]);
    expect(current().records.get(first)).toBe(current().messages[0]);
    expect(visibleQueue(current(), ownerCanvasId)).toMatchObject([
      { id: second, requestId: 'b' },
    ]);
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('retains a departed request until matching history, not an identical older prompt, takes it', async () => {
    const { threadId, ownerCanvasId } = session;
    const chat = useChatStore.getState();
    chat.setHistoryLoaded(threadId, true);
    const current = () => useChatStore.getState().threadsById[threadId];
    const poll = async (revision: number, ids: string[]) => {
      mocks.get.mockResolvedValueOnce({
        paused: false,
        revision,
        messages: ids.map(remote),
      });
      await refreshServerInbox(session);
    };
    await poll(1, ['b']);
    const id = current().queueIds[0];
    expect(id).toBeTruthy();
    expect(id).not.toBe('b');
    await poll(3, []);
    await poll(2, ['b']);
    expect(current().queueIds).toEqual([]);
    expect(current().messages).toMatchObject([
      { id, requestId: 'b', delivery: 'confirming' },
    ]);
    const legacy = {
      id: 'old:0',
      historyTurnId: 'old',
      role: 'user' as const,
      content: 'b',
    };
    const persisted = {
      ...legacy,
      id: 'new:0',
      historyTurnId: 'new',
      requestId: 'b',
    };
    chat.mergeLatestHistoryMessages(threadId, [legacy, persisted, persisted]);
    await poll(4, ['b']);
    expect(current().messages).toMatchObject([
      legacy,
      { id, requestId: 'b', historyTurnId: 'new' },
    ]);
    expect(visibleQueue(current(), ownerCanvasId)).toEqual([]);
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it.each(['stop-first', 'stream-first'])(
    'settles an unaccepted direct request across history refreshes: %s',
    async (order) => {
      const { threadId } = session;
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(threadId, true);
      const end = Promise.withResolvers<void>();
      const receipt = Promise.withResolvers<void>();
      mocks.get.mockResolvedValue({ paused: true, revision: 3, messages: [] });
      mocks.stream.mockImplementationOnce(
        async (_, tid, _mode, callbacks, options) => {
          callbacks.onReceived({
            threadId: tid,
            messageId: options.requestId,
            requestId: options.requestId,
          });
          await end.promise;
          callbacks.onComplete();
        },
      );
      mocks.stop.mockImplementationOnce(async (_tid, _canvas, id) => {
        await receipt.promise;
        return {
          stopped: false,
          acceptance: null,
          request: { id, accepted: false },
        };
      });
      const running = dispatchAgentTurn(prepared('Cancel me'));
      await vi.waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
      stopAgentTurn(session);
      if (order === 'stream-first') {
        end.resolve();
        await running;
      }
      chat.mergeLatestHistoryMessages(threadId, []);
      receipt.resolve();
      await vi.waitFor(() =>
        expect(useChatStore.getState().threadsById[threadId].isStopping).toBe(
          false,
        ),
      );
      end.resolve();
      await running;
      chat.mergeLatestHistoryMessages(threadId, []);
      expect(useChatStore.getState().threadsById[threadId].messages).toEqual(
        [],
      );
      expect(mocks.stream).toHaveBeenCalledOnce();
      expect(mocks.stop).toHaveBeenCalledOnce();
      expect(mocks.submit).not.toHaveBeenCalled();
    },
  );

  it.each(['receipt-first', 'poll-first', 'failed'])(
    'keeps a named DELETE independent of A acceptance: %s',
    async (order) => {
      const { threadId, ownerCanvasId } = session;
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(threadId, true);
      const current = () => useChatStore.getState().threadsById[threadId];
      const original = {
        paused: false,
        revision: 1,
        messages: [remote('a'), remote('b'), remote('c')],
      };
      mocks.get.mockResolvedValueOnce(original);
      await refreshServerInbox(session);
      const receipt = Promise.withResolvers<InboxSnapshot>();
      mocks.remove.mockReturnValueOnce(receipt.promise);
      const removal = removeInboxTurn(session, 'b');
      const accepted = { threadId, requestId: 'a', turnStartSeq: 10 };
      observeAgentTurnAcceptance(ownerCanvasId, accepted);
      applyTurnAcceptance(session, accepted);
      if (order === 'failed') {
        receipt.reject(new Error('Offline'));
        await expect(removal).rejects.toThrow('Offline');
        expect(current().queuedTurns.map((t) => t.id)).toEqual(['b', 'c']);
      } else {
        const latest = {
          paused: true,
          revision: 4,
          messages: [remote('c'), remote('d')],
        };
        if (order === 'poll-first') {
          mocks.get.mockResolvedValueOnce(latest);
          await refreshServerInbox(session);
        }
        receipt.resolve({
          paused: false,
          revision: 3,
          messages: [remote('a')],
        });
        await removal;
        mocks.get.mockResolvedValueOnce({ ...original, revision: 2 });
        await refreshServerInbox(session);
        expect(current().queuedTurns.map((t) => t.id)).toEqual(
          order === 'poll-first' ? ['c', 'd'] : ['c'],
        );
        expect(current().queuePaused).toBe(order === 'poll-first');
        mocks.get.mockResolvedValueOnce(latest);
        await refreshServerInbox(session);
        expect(current().queuedTurns.map((t) => t.id)).toEqual(['c', 'd']);
      }
      expect(current().messages).toMatchObject([{ requestId: 'a' }]);
      expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
        ownerCanvasId,
        threadId,
        'b',
      );
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.stream).not.toHaveBeenCalled();
    },
  );

  it.each(['during-stop', 'after-poll', 'failed'])(
    'settles only the named removal across a later Stop: %s',
    async (order) => {
      const { threadId, ownerCanvasId } = session;
      const chat = useChatStore.getState();
      const current = () => useChatStore.getState().threadsById[threadId];
      chat.setThreadLoading(threadId, true);
      const original = {
        paused: false,
        revision: 1,
        messages: [remote('b'), remote('c')],
      };
      mocks.get.mockResolvedValueOnce(original);
      await refreshServerInbox(session);
      const receipt = Promise.withResolvers<InboxSnapshot>();
      const stop = Promise.withResolvers<{ stopped: boolean }>();
      mocks.remove.mockReturnValueOnce(receipt.promise);
      mocks.stop.mockReturnValueOnce(stop.promise);
      const removal = removeInboxTurn(session, 'b');
      stopAgentTurn(session);
      // Stop blocks new removals but does not cancel the earlier DELETE.
      await removeInboxTurn(session, 'c');
      expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
        ownerCanvasId,
        threadId,
        'b',
      );
      const deleted = { paused: false, revision: 2, messages: [remote('c')] };
      if (order === 'during-stop') {
        receipt.resolve(deleted);
        await removal;
        expect(current().isStopping).toBe(true);
        expect(current().queuePaused).toBe(true);
        expect(current().queuedTurns.map((turn) => turn.id)).toEqual(['c']);
      } else if (order === 'failed') {
        receipt.reject(new Error('Offline'));
        await expect(removal).rejects.toThrow('Offline');
        expect(current().queuedTurns.map((turn) => turn.id)).toEqual([
          'b',
          'c',
        ]);
      }
      stop.resolve({ stopped: true });
      await vi.waitFor(() => expect(current().isStopping).toBe(false));
      const latest = {
        paused: true,
        revision: 3,
        messages:
          order === 'failed' ? original.messages : [remote('c'), remote('d')],
      };
      mocks.get.mockResolvedValueOnce(latest);
      await refreshServerInbox(session);
      if (order === 'after-poll') {
        expect(current().messages).toContainEqual(
          expect.objectContaining({ requestId: 'b', delivery: 'confirming' }),
        );
        receipt.resolve(deleted);
        await removal;
      }
      chat.mergeLatestHistoryMessages(threadId, []);
      expect(current().queuePaused).toBe(true);
      expect(current().queuedTurns.map((turn) => turn.id)).toEqual(
        latest.messages.map((item) => item.id),
      );
      expect(current().messages).toEqual([]);
      expect(mocks.stop).toHaveBeenCalledOnce();
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.stream).not.toHaveBeenCalled();
    },
  );

  it('rejects a late poll after DELETE and applies the complete removal snapshot', async () => {
    const { threadId } = session;
    useChatStore.getState().setHistoryLoaded(threadId, true);
    const original = {
      paused: false,
      revision: 1,
      messages: [remote('removed')],
    };
    const stale = Promise.withResolvers<InboxSnapshot>();
    const remaining = { paused: true, revision: 3, messages: [remote('next')] };
    mocks.get
      .mockResolvedValueOnce(original)
      .mockReturnValueOnce(stale.promise);
    await refreshServerInbox(session);
    const poll = refreshServerInbox(session);
    mocks.remove.mockResolvedValueOnce(remaining);
    await removeInboxTurn(session, 'removed');
    stale.resolve({ ...original, revision: 2 });
    await poll;
    const thread = useChatStore.getState().threadsById[threadId];
    expect(thread.queuedTurns.map((turn) => turn.id)).toEqual(['next']);
    expect(thread.messages).toEqual([]);
    expect(thread.queuePaused).toBe(true);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.remove).toHaveBeenCalledOnce();
  });

  it('settles a pending departure if a newer poll beats the DELETE receipt', async () => {
    const { threadId } = session;
    useChatStore.getState().setHistoryLoaded(threadId, true);
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 1,
      messages: [remote('removed')],
    });
    await refreshServerInbox(session);
    const receipt = Promise.withResolvers<InboxSnapshot>();
    mocks.remove.mockReturnValueOnce(receipt.promise);
    const removal = removeInboxTurn(session, 'removed');
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 4,
      messages: [remote('next')],
    });
    await refreshServerInbox(session);
    receipt.resolve({ paused: false, revision: 3, messages: [] });
    await removal;
    const thread = useChatStore.getState().threadsById[threadId];
    expect(thread.messages).toEqual([]);
    expect(thread.queuedTurns.map((turn) => turn.id)).toEqual(['next']);
    expect(thread.serverInboxPollRevision).toBe(4);
  });

  it.each(['rfs', 'automation'] as const)(
    'keeps Remove without Chat Retry on a failed %s head',
    async (source) => {
      const { threadId, ownerCanvasId } = session;
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(threadId, true);
      mocks.get.mockResolvedValueOnce({
        paused: true,
        revision: 2,
        messages: [
          { ...remote('r'), source, status: 'failed', error: 'Unavailable' },
          remote('next'),
        ],
      });
      await refreshServerInbox(session);
      chat.setMessages(threadId, [
        {
          id: 't:0',
          historyTurnId: 't',
          role: 'user',
          requestId: 'r',
          content: 'Hello',
          delivery: 'undelivered',
        },
      ]);
      const thread = useChatStore.getState().threadsById[threadId];
      expect(thread.messages).toHaveLength(1);
      expect(failedMessageActions(thread.messages[0])).toEqual({
        remove: [ownerCanvasId, 'r'],
        retry: false,
      });
      expect(
        visibleQueue(thread, ownerCanvasId).map((row) => row.requestId),
      ).toEqual(['next']);
      mocks.remove.mockResolvedValueOnce({
        paused: true,
        revision: 3,
        messages: [remote('next')],
      });
      await removeInboxTurn(session, 'r');
      expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
        ownerCanvasId,
        threadId,
        'r',
      );
      expect(
        useChatStore
          .getState()
          .threadsById[threadId].queuedTurns.map((turn) => turn.id),
      ).toEqual(['next']);
      expect(mocks.submit).not.toHaveBeenCalled();
    },
  );

  it('retries once after an authoritative removal without deleting again', async () => {
    const { threadId } = session;
    const chat = useChatStore.getState();
    chat.addMessage(threadId, {
      id: 't:0',
      historyTurnId: 't',
      role: 'user',
      requestId: 'r',
      content: 'Hello',
      delivery: 'undelivered',
    });
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 2,
      messages: [{ ...remote('r'), status: 'failed', error: 'Unavailable' }],
    });
    await refreshServerInbox(session);
    await removeInboxTurn(session, 'r');
    const failed = useChatStore.getState().threadsById[threadId].messages[0];
    if (failed.role !== 'user') throw new Error('Missing failed message');
    expect(failed.failedInboxCanvasId).toBeUndefined();
    expect(mocks.stream).not.toHaveBeenCalled();

    let retry!: ReturnType<typeof useAgentStream>['retryStream'];
    function Harness() {
      retry = useAgentStream(session).retryStream;
      return null;
    }
    const root = createRoot(document.createElement('div'));
    const { canvasId } = useCanvasStore.getState();
    try {
      useCanvasStore.getState()._setStateRaw({ canvasId: session.canvasId });
      await act(async () => root.render(createElement(Harness)));
      mocks.get.mockResolvedValueOnce({
        paused: true,
        revision: 3,
        messages: [],
      });
      mocks.stream.mockImplementationOnce(async (_, id, _mode, callbacks) => {
        callbacks.onAccepted({ threadId: id, turnStartSeq: 1 });
        callbacks.onEvent({ type: 'done', data: { message: 'Done' } });
        callbacks.onComplete();
      });
      await act(async () => retry(failed, 'operate'));
      expect(mocks.stream).toHaveBeenCalledOnce();
      expect(mocks.stream.mock.calls[0][0]).toBe('Hello');
      expect(mocks.remove).toHaveBeenCalledOnce();
      expect(mocks.submit).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      useCanvasStore.getState()._setStateRaw({ canvasId });
    }
  });

  it('requires a scoped Inbox answer before retrying a history failure', async () => {
    useChatStore.getState().addMessage(session.threadId, {
      id: 't:0',
      historyTurnId: 't',
      role: 'user',
      requestId: 'r',
      content: 'same',
      delivery: 'undelivered',
    });
    mocks.get.mockRejectedValueOnce(new Error('Offline'));
    await expect(retryHistory('r')).rejects.toThrow('Offline');
    expect(mocks.remove).not.toHaveBeenCalled();
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 5,
      messages: [{ ...remote('r'), status: 'failed', error: 'Unavailable' }],
    });
    mocks.remove.mockRejectedValueOnce(new Error('Removal failed'));
    await expect(retryHistory('r')).rejects.toThrow('Removal failed');
    expect(mocks.submit).not.toHaveBeenCalled();
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 6,
      messages: [],
    });
    expect(mocks.stream).not.toHaveBeenCalled();
    await retryHistory('other');
    expect(mocks.stream).toHaveBeenCalledOnce();
  });

  it('refreshes an older empty poll before replacing only the failed history request', async () => {
    const chat = useChatStore.getState();
    chat.setDraft(session.threadId, 'Draft');
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 0,
      messages: [],
    });
    await refreshServerInbox(session);
    chat.addMessage(session.threadId, {
      id: 't:0',
      historyTurnId: 't',
      role: 'user',
      requestId: 'r',
      content: 'same',
      delivery: 'undelivered',
    });
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 2,
      messages: [
        {
          ...remote('r'),
          content: 'same',
          status: 'failed',
          error: 'Unavailable',
        },
        { ...remote('other'), content: 'same', sequence: 2 },
      ],
    });
    await retryHistory('r');
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.get).toHaveBeenNthCalledWith(
      2,
      session.ownerCanvasId,
      session.threadId,
      undefined,
    );
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
      session.ownerCanvasId,
      session.threadId,
      'r',
    );
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce());
    expect(mocks.remove).toHaveBeenCalledBefore(mocks.submit);
    expect(mocks.submit.mock.calls[0][0]).toMatchObject({
      content: 'same',
      attachments: prepared('r').attachments,
      resumeInbox: true,
    });
  });

  it.each(['history', 'queue'])(
    'reserves a %s retry across reads and a committed DELETE with a delayed response',
    async (entry) => {
      const failed = {
        paused: true,
        revision: 2,
        messages: [
          { ...remote('r'), status: 'failed' as const, error: 'Unavailable' },
        ],
      };
      useChatStore.getState().setHistoryLoaded(session.threadId, true);
      mocks.get.mockResolvedValueOnce(failed);
      await refreshServerInbox(session);
      const read = Promise.withResolvers<InboxSnapshot>();
      const deleted = Promise.withResolvers<InboxSnapshot>();
      const empty = { paused: true, revision: 3, messages: [] };
      mocks.remove.mockReturnValueOnce(deleted.promise);
      if (entry === 'history') mocks.get.mockReturnValueOnce(read.promise);
      const first =
        entry === 'history'
          ? retryHistory('r')
          : retryAgentTurn(session, { queuedId: 'r' });
      if (entry === 'history') {
        await retryAgentTurn(session, { queuedId: 'r' });
        expect(mocks.remove).not.toHaveBeenCalled();
        read.resolve(failed);
      }
      await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledOnce());
      mocks.get.mockResolvedValue(empty);
      await refreshServerInbox(session);
      await retryHistory('r');
      expect(mocks.stream).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
      deleted.resolve(empty);
      await first;
      await retryHistory('r');
      expect(mocks.stream).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce());
      expect(mocks.remove).toHaveBeenCalledOnce();
    },
  );

  it('keeps a direct fallback reserved until it finishes preparing', async () => {
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    mocks.get.mockResolvedValue({ paused: false, revision: 1, messages: [] });
    const save = Promise.withResolvers<void>();
    const retry = vi.fn(() => save.promise);
    const first = retryHistory('r', retry);
    await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
    await retryHistory('r', retry);
    expect(retry).toHaveBeenCalledOnce();
    save.resolve();
    await first;
  });

  it('preserves a later Stop through a delayed Retry deletion without another POST', async () => {
    const { threadId } = session;
    const chat = useChatStore.getState();
    chat.setHistoryLoaded(threadId, true);
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 2,
      messages: [{ ...remote('r'), status: 'failed', error: 'Unavailable' }],
    });
    const deletion = Promise.withResolvers<InboxSnapshot>();
    mocks.remove.mockReturnValueOnce(deletion.promise);
    const first = retryHistory('r');
    await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledOnce());
    chat.setQueuePaused(threadId, true);
    await retryAgentTurn(session, { queuedId: 'r' });
    deletion.resolve({ paused: true, revision: 3, messages: [] });
    await first;
    expect(selectThreadQueuePaused(useChatStore.getState(), threadId)).toBe(
      true,
    );
    expect(
      useChatStore.getState().threadsById[threadId].queuedTurns,
    ).toMatchObject([{ inboxError: 'Unavailable' }]);
    expect(mocks.remove).toHaveBeenCalledOnce();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('releases a failed DELETE reservation for the next manual retry', async () => {
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 2,
      messages: [{ ...remote('r'), status: 'failed', error: 'Unavailable' }],
    });
    mocks.remove.mockRejectedValueOnce(new Error('Offline'));
    await expect(retryHistory('r')).rejects.toThrow('Offline');
    await retryAgentTurn(session, { queuedId: 'r' });
    expect(mocks.remove).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce());
  });

  it('blocks a rehydrated failure while its retry saves and hands off, but allows a failed replacement to retry', async () => {
    const { threadId } = session;
    const chat = useChatStore.getState();
    const current = () => useChatStore.getState().threadsById[threadId];
    const failed = (id: string) => ({
      ...remote(id),
      status: 'failed' as const,
      error: 'Unavailable',
    });
    const original = {
      id: 't:0',
      historyTurnId: 't',
      role: 'user' as const,
      content: 'same',
      requestId: 'r',
      delivery: 'undelivered' as const,
    };
    chat.setMessages(threadId, [original]);
    chat.setHistoryLoaded(threadId, true);
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 2,
      messages: [failed('r')],
    });
    const save = Promise.withResolvers<void>();
    mocks.save.mockReturnValueOnce(save.promise);
    await retryHistory('r');
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
    const replacement = current().queuedTurns[0].id;
    expect(replacement).not.toBe('r');
    expect(current().queueIds).toEqual(['t:0']);
    expect(applyTurnAcceptance(session, { requestId: 'r' })).toBe(false);
    mocks.get.mockResolvedValue({ paused: true, revision: 3, messages: [] });
    await refreshServerInbox(session);
    chat.setMessages(threadId, [original]);
    chat.setHistoryLoaded(threadId, true);
    await retryHistory('r');
    save.resolve();
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce());
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(current().records.get('t:0')).toMatchObject({
      requestId: replacement,
      previousRequests: ['r'],
    });
    expect(
      current().messages.some(
        (row) => row.role === 'user' && row.requestId === 'r',
      ),
    ).toBe(false);
    await retryHistory('r');
    expect(mocks.stream).not.toHaveBeenCalled();
    await retryHistory('other');
    expect(mocks.stream).toHaveBeenCalledOnce();
    mocks.get.mockResolvedValue({
      paused: true,
      revision: 5,
      messages: [failed(replacement)],
    });
    chat.setMessages(threadId, [
      original,
      {
        ...original,
        id: 'new:0',
        historyTurnId: 'new',
        requestId: replacement,
      },
    ]);
    chat.setHistoryLoaded(threadId, true);
    await refreshServerInbox(session);
    expect(current().records.get('t:0')).toMatchObject({
      requestId: replacement,
      previousRequests: ['r'],
    });
    expect(
      current().messages.some(
        (row) => row.role === 'user' && row.requestId === 'r',
      ),
    ).toBe(false);
    await retryHistory(replacement);
    expect(mocks.stream).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(2));
    expect(mocks.remove).toHaveBeenCalledTimes(2);
  });

  it('does not treat a discarded retry snapshot as an empty Inbox', async () => {
    useChatStore.getState().setDraft(session.threadId, 'Draft');
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 5,
      messages: [],
    });
    await refreshServerInbox(session);
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 4,
      messages: [],
    });
    await expect(retryHistory('r')).rejects.toThrow();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('does not resend a request hidden from the queue by an active stream', async () => {
    const key = turnKey(session.ownerCanvasId, session.threadId);
    useChatStore.getState().setDraft(session.threadId, 'Draft');
    setActiveRequest(key, 'r');
    try {
      mocks.get.mockResolvedValueOnce({
        revision: 2,
        paused: false,
        messages: [{ ...remote('r'), status: 'dispatching' }],
      });
      await expect(retryHistory('r')).rejects.toThrow();
      expect(mocks.remove).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    } finally {
      deleteActiveRequest(key);
    }
  });

  it.each(['history', 'inbox'])(
    'keeps one removable failure after a reload with %s first',
    async (first) => {
      const chat = useChatStore.getState();
      const { threadId, ownerCanvasId } = session;
      const current = () => useChatStore.getState().threadsById[threadId];
      chat.addMessage(threadId, {
        id: 'original',
        role: 'user',
        requestId: 'r',
        content: 'same',
        delivery: 'undelivered',
        failedInboxCanvasId: ownerCanvasId,
      });
      mocks.get.mockResolvedValueOnce({
        paused: true,
        revision: 5,
        messages: [{ ...remote('r'), status: 'failed', error: 'Unavailable' }],
      });
      if (first === 'inbox') await refreshServerInbox(session);
      const hydrated = [
        {
          id: 't:0',
          historyTurnId: 't',
          role: 'user',
          requestId: 'r',
          content: 'same',
          delivery: 'undelivered',
        },
        {
          id: 'other:0',
          historyTurnId: 'other',
          role: 'user',
          requestId: 'other',
          content: 'same',
        },
      ] as const;
      chat.setMessages(
        threadId,
        keepUnsentMessages(current().messages, [...hydrated]),
      );
      if (first === 'history') await refreshServerInbox(session);
      expect(current().messages).toMatchObject([
        {
          id: 'original',
          delivery: 'undelivered',
          failedInboxCanvasId: ownerCanvasId,
        },
        { id: 'other:0' },
      ]);
      expect(supersededFailedStarts(current().messages).size).toBe(0);
      mocks.remove.mockRejectedValueOnce(new Error('Removal failed'));
      await expect(retryAgentTurn(session, { queuedId: 'r' })).rejects.toThrow(
        'Removal failed',
      );
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(current().queuedTurns).toHaveLength(1);
    },
  );

  it.each(['failed', 'uncertain'] as const)(
    'allows explicit replacement only for a failed delivery: %s',
    async (status) => {
      useChatStore.getState().setDraft(session.threadId, 'Draft');
      useChatStore.getState().addMessage(session.threadId, {
        id: 'bubble',
        role: 'user',
        content: 'original',
        requestId: 'original',
        delivery: 'confirming',
        failedInboxCanvasId: session.ownerCanvasId,
      });
      mocks.get.mockResolvedValueOnce({
        paused: true,
        revision: 2,
        messages: [{ ...remote('original'), status, error: 'Unavailable' }],
      });
      await refreshServerInbox(session);
      expect(mocks.submit).not.toHaveBeenCalled();
      const messages = () =>
        useChatStore.getState().threadsById[session.threadId].messages;
      expect(messages()).toMatchObject(
        status === 'failed'
          ? [
              {
                id: 'bubble',
                delivery: 'undelivered',
                deliveryError: 'Unavailable',
              },
            ]
          : [],
      );
      await retryAgentTurn(session, { queuedId: 'original' });
      expect(messages()).toEqual([]);
      if (status === 'uncertain') {
        expect(mocks.remove).not.toHaveBeenCalled();
        expect(mocks.submit).not.toHaveBeenCalled();
        return;
      }
      expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
        session.ownerCanvasId,
        session.threadId,
        'original',
      );
      await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce());
      expect(mocks.submit.mock.calls[0][0]).toMatchObject({
        content: 'original',
        requestId: expect.not.stringMatching(/^original$/),
        resumeInbox: true,
      });
    },
  );

  it.each([
    { stop: false, revision: 3, resume: true },
    { stop: true, revision: 3, resume: false },
    { stop: false, revision: 4, resume: false },
  ])(
    'applies Retry only through the removal revision during save (stop: $stop, poll: $revision)',
    async ({ stop, revision, resume }) => {
      const { threadId } = session;
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(threadId, true);
      mocks.get.mockResolvedValueOnce({
        paused: true,
        revision: 2,
        messages: [
          { ...remote('failed'), status: 'failed', error: 'Unavailable' },
        ],
      });
      await refreshServerInbox(session);
      let finishSave!: () => void;
      mocks.save.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
      );
      await retryAgentTurn(session, { queuedId: 'failed' });
      await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
      if (stop) {
        mocks.stop.mockResolvedValueOnce({ stopped: true });
        stopAgentTurn(session);
        await vi.waitFor(() =>
          expect(useChatStore.getState().threadsById[threadId].isStopping).toBe(
            false,
          ),
        );
      }
      mocks.get.mockResolvedValueOnce({ paused: true, revision, messages: [] });
      await refreshServerInbox(session);
      expect(mocks.submit).not.toHaveBeenCalled();
      const pausedDuringSave = selectThreadQueuePaused(
        useChatStore.getState(),
        threadId,
      );
      mocks.get.mockImplementationOnce(async () => {
        const request = mocks.submit.mock.calls[0][0];
        return {
          paused: !request.resumeInbox,
          revision: revision + 1,
          messages: request.resumeInbox ? [] : [remote(request.requestId)],
        };
      });
      finishSave();
      await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce());
      expect(mocks.submit.mock.calls[0][0]).toMatchObject({
        resumeInbox: resume,
        requestId: expect.not.stringMatching(/^failed$/),
      });
      expect(mocks.remove).toHaveBeenCalledOnce();
      expect(mocks.control).not.toHaveBeenCalled();
      expect(pausedDuringSave).toBe(!resume);
      const thread = useChatStore.getState().threadsById[threadId];
      expect(thread.queuePaused).toBe(!resume);
      expect(thread.queuedTurns).toHaveLength(resume ? 0 : 1);
    },
  );

  it.each(['dispatching', 'pending', 'absent'] as const)(
    'keeps a received bubble through an offline refresh until scoped ownership is known (%s)',
    async (status) => {
      const { threadId, ownerCanvasId } = session;
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(threadId, true);
      const current = () => useChatStore.getState().threadsById[threadId];
      mocks.stream.mockImplementationOnce(
        async (_content, _thread, _mode, callbacks, { requestId }) => {
          callbacks.onReceived({ threadId, messageId: requestId, requestId });
          const row = {
            ...remote(requestId),
            content: 'Direct',
            status: 'dispatching',
          };
          mocks.get.mockResolvedValueOnce({
            paused: false,
            revision: 5,
            messages: [row],
          });
          await refreshServerInbox(session);
          expect(current().queuedTurns).toHaveLength(0);
          mocks.get.mockRejectedValueOnce(new TypeError('Offline'));
          callbacks.onError(new TypeError('Disconnected'));
        },
      );
      const result = await dispatchAgentTurn(prepared('Direct'));
      const requestId = mocks.stream.mock.calls[0][4].requestId;
      expect(result.accepted).toBeUndefined();
      expect(current()).toMatchObject({
        serverInboxPollRevision: 5,
        historyLoaded: true,
        messages: [{ role: 'user', requestId, delivery: 'confirming' }],
        queuedTurns: [],
      });
      const revision = status === 'dispatching' ? 5 : 6;
      mocks.get.mockImplementationOnce(async (_canvas, _thread, since) =>
        since === revision
          ? null
          : {
              paused: false,
              revision,
              messages:
                status === 'absent'
                  ? []
                  : [{ ...remote(requestId), content: 'Direct', status }],
            },
      );
      await refreshServerInbox(session);
      expect(mocks.get).toHaveBeenLastCalledWith(
        ownerCanvasId,
        threadId,
        undefined,
      );
      if (status === 'pending') {
        expect(current().messages).toHaveLength(0);
        expect(current().queuedTurns).toMatchObject([
          { id: requestId, serverOwned: true },
        ]);
      } else {
        if (status === 'dispatching') {
          expect(current().messages).toMatchObject([
            { requestId, delivery: 'confirming' },
          ]);
          chat.setHistoryLoaded(threadId, true);
          mocks.get.mockResolvedValueOnce({
            paused: false,
            revision: 6,
            messages: [],
          });
          await refreshServerInbox(session);
          expect(mocks.get).toHaveBeenLastCalledWith(
            ownerCanvasId,
            threadId,
            5,
          );
        }
        expect(current().historyLoaded).toBe(false);
        expect(current().queuedTurns).toHaveLength(0);
        expect(current().messages).toMatchObject([
          { requestId, delivery: 'confirming' },
        ]);
        const persisted = {
          id: 'turn:0',
          role: 'user' as const,
          content: 'Direct',
          historyTurnId: 'turn',
          requestId,
        };
        expect(keepUnsentMessages(current().messages, [persisted])).toEqual([
          persisted,
        ]);
      }
      expect(mocks.stream).toHaveBeenCalledOnce();
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.control).not.toHaveBeenCalled();
    },
  );

  it('recovers a filtered direct failure on the next poll after the full refresh fails', async () => {
    const current = () => useChatStore.getState().threadsById[session.threadId];
    useChatStore.getState().setDraft(session.threadId, '');
    mocks.stream.mockImplementationOnce(
      async (_content, threadId, _mode, callbacks, { requestId }) => {
        callbacks.onReceived({ threadId, messageId: requestId, requestId });
        const failed = {
          paused: true,
          revision: 5,
          messages: [
            { ...remote(requestId), status: 'failed', error: 'Unavailable' },
          ],
        };
        mocks.get.mockImplementation(async (_canvas, _thread, revision) =>
          revision === failed.revision ? null : failed,
        );
        await refreshServerInbox(session);
        mocks.get.mockRejectedValueOnce(new Error('Offline'));
        callbacks.onError(new AgentTurnFailedError('Unavailable'));
      },
    );
    await dispatchAgentTurn(prepared('Direct'));
    expect(current()).toMatchObject({
      serverInboxPollRevision: 5,
      messages: [{ role: 'user', delivery: 'confirming' }],
      queuedTurns: [],
    });
    expect(mocks.get).toHaveBeenCalledTimes(2);
    await refreshServerInbox(session);
    const requestId = mocks.stream.mock.calls[0][4].requestId;
    expect(current().messages).toMatchObject([
      {
        role: 'user',
        requestId,
        delivery: 'undelivered',
        failedInboxCanvasId: session.ownerCanvasId,
        sendingSince: undefined,
      },
    ]);
    expect(current().queuedTurns).toMatchObject([
      { id: requestId, inboxFailure: 'retryable' },
    ]);
    await refreshServerInbox(session);
    expect(mocks.get).toHaveBeenCalledTimes(4);
    expect(mocks.get).toHaveBeenLastCalledWith(
      session.ownerCanvasId,
      session.threadId,
      5,
    );
    expect(mocks.stream).toHaveBeenCalledOnce();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('excludes only the scoped direct request and fences a poll that crosses acceptance', async () => {
    const key = turnKey(session.ownerCanvasId, session.threadId);
    const chat = useChatStore.getState();
    chat.setThreadLoading(session.threadId, true);
    setActiveRequest(key, 'direct');
    const snapshot = {
      revision: 2,
      paused: false,
      messages: [
        { ...remote('direct'), status: 'dispatching' },
        { ...remote('next'), content: 'direct' },
      ],
    };
    mocks.get.mockResolvedValue(snapshot);
    const ids = () =>
      useChatStore
        .getState()
        .threadsById[session.threadId].queuedTurns.map((turn) => turn.id);
    await refreshServerInbox(session);
    expect(ids()).toEqual(['next']);
    const poll = refreshServerInbox(session);
    observeAgentTurnAcceptance(session.ownerCanvasId, {
      threadId: session.threadId,
      requestId: 'direct',
      turnStartSeq: 1,
    });
    deleteActiveRequest(key);
    await poll;
    expect(ids()).toEqual(['next']);
    await refreshServerInbox({ ...session, ownerCanvasId: 'another-space' });
    expect(ids()).toEqual(['direct', 'next']);
  });

  it('does not restore removed messages or roll back pause and revision after a newer refresh', async () => {
    useChatStore.getState().setDraft(session.threadId, 'Draft');
    let release = () => {};
    mocks.get.mockReturnValueOnce(
      new Promise<InboxSnapshot>((resolve) => {
        release = () =>
          resolve({
            paused: false,
            revision: 1,
            messages: [remote('removed')],
          });
      }),
    );
    const older = refreshServerInbox(session);
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 2,
      messages: [],
    });
    await refreshServerInbox(session);
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    const current = useChatStore.getState().threadsById[session.threadId];
    release();
    await older;
    expect(useChatStore.getState().threadsById[session.threadId]).toBe(current);
    expect(current).toMatchObject({
      queuedTurns: [],
      queuePaused: true,
      serverInboxPollRevision: 2,
      historyLoaded: true,
    });
  });

  it('does not acknowledge a newer revision with an older conditional response', async () => {
    const chat = useChatStore.getState();
    chat.setDraft(session.threadId, 'Draft');
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 5,
      messages: [],
    });
    await refreshServerInbox(session);
    chat.setThreadLoading(session.threadId, true);
    let release = () => {};
    mocks.get.mockReturnValueOnce(
      new Promise<null>((resolve) => {
        release = () => resolve(null);
      }),
    );
    const older = refreshServerInbox(session);
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 7,
      messages: [],
    });
    await refreshServerInbox(session);
    chat.setThreadLoading(session.threadId, false);
    chat.setHistoryLoaded(session.threadId, true);
    chat.setHistoryPageState(session.threadId, {
      before: 'cursor',
      hasOlder: true,
      loadingOlder: true,
    });
    release();
    await older;
    expect(useChatStore.getState().threadsById[session.threadId]).toMatchObject(
      {
        serverInboxRevision: 5,
        serverInboxPollRevision: 7,
        historyLoaded: true,
        isLoadingOlderHistory: true,
      },
    );
    mocks.get.mockResolvedValueOnce(null);
    await refreshServerInbox(session);
    expect(useChatStore.getState().threadsById[session.threadId]).toMatchObject(
      {
        serverInboxRevision: 7,
        historyLoaded: false,
        isLoadingOlderHistory: false,
      },
    );
  });

  it('keeps Stop paused when an older refresh completes during queued-send preflight', async () => {
    const chat = useChatStore.getState();
    const input = prepared('Captured input');
    chat.setThreadLoading(session.threadId, true);
    chat.enqueueTurn(session.threadId, {
      id: 'captured',
      status: 'pending',
      prepared: input,
    });
    let releaseSave = () => {};
    mocks.save.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseSave = resolve;
      }),
    );
    const sending = submitQueuedAgentTurn(input, 'captured');
    let releaseRefresh = () => {};
    mocks.get.mockReturnValueOnce(
      new Promise<InboxSnapshot>((resolve) => {
        releaseRefresh = () =>
          resolve({ paused: false, revision: 1, messages: [] });
      }),
    );
    const refreshing = refreshServerInbox(session);
    mocks.stop.mockResolvedValueOnce({ stopped: true });
    stopAgentTurn(session);
    await vi.waitFor(() =>
      expect(
        useChatStore.getState().threadsById[session.threadId].isStopping,
      ).toBe(false),
    );
    releaseRefresh();
    await refreshing;
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(true);
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 2,
      messages: [remote('captured')],
    });
    releaseSave();
    await sending;
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId: 'captured', resumeInbox: false }),
    );
  });

  it.each([false, true])(
    'invalidates in-flight refreshes for local pause intent %s, including redundant controls',
    async (paused) => {
      const chat = useChatStore.getState();
      chat.setQueuePaused(session.threadId, paused);
      let release = () => {};
      mocks.get.mockReturnValueOnce(
        new Promise<InboxSnapshot>((resolve) => {
          release = () =>
            resolve({ paused: !paused, revision: 1, messages: [] });
        }),
      );
      const refreshing = refreshServerInbox(session);
      chat.setQueuePaused(session.threadId, paused);
      release();
      await refreshing;
      expect(
        useChatStore.getState().threadsById[session.threadId].queuePaused,
      ).toBe(paused);
    },
  );

  it('does not poll while Stop is awaiting confirmation, but resumes polling afterward', async () => {
    useChatStore.getState().setThreadLoading(session.threadId, true);
    let release = () => {};
    mocks.stop.mockReturnValueOnce(
      new Promise<{ stopped: boolean }>((resolve) => {
        release = () => resolve({ stopped: true });
      }),
    );
    stopAgentTurn(session);
    await refreshServerInbox(session);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(true);
    release();
    await vi.waitFor(() =>
      expect(
        useChatStore.getState().threadsById[session.threadId].isStopping,
      ).toBe(false),
    );
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 2,
      messages: [],
    });
    await refreshServerInbox(session);
    expect(mocks.get).toHaveBeenCalledOnce();
  });

  it('does not apply an older Resume acknowledgement after a later Stop', async () => {
    useChatStore.getState().setQueuePaused(session.threadId, true);
    let release = () => {};
    mocks.control.mockReturnValueOnce(
      new Promise<InboxSnapshot>((resolve) => {
        release = () => resolve({ paused: false, revision: 1, messages: [] });
      }),
    );
    resumeAgentTurnQueue(session);
    mocks.stop.mockResolvedValueOnce({ stopped: true });
    stopAgentTurn(session);
    await vi.waitFor(() =>
      expect(
        useChatStore.getState().threadsById[session.threadId].isStopping,
      ).toBe(false),
    );
    release();
    await Promise.resolve();
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(true);
  });

  it('invalidates pre-Resume refreshes before the control is acknowledged', async () => {
    useChatStore.getState().setQueuePaused(session.threadId, false);
    let releaseRefresh = () => {};
    mocks.get.mockReturnValueOnce(
      new Promise<InboxSnapshot>((resolve) => {
        releaseRefresh = () =>
          resolve({ paused: true, revision: 1, messages: [] });
      }),
    );
    const refreshing = refreshServerInbox(session);
    let releaseResume = () => {};
    mocks.control.mockReturnValueOnce(
      new Promise<InboxSnapshot>((resolve) => {
        releaseResume = () =>
          resolve({ paused: false, revision: 2, messages: [] });
      }),
    );
    resumeAgentTurnQueue(session);
    releaseRefresh();
    await refreshing;
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(false);
    releaseResume();
    await Promise.resolve();
    expect(
      useChatStore.getState().threadsById[session.threadId].queuePaused,
    ).toBe(false);
  });

  it('resets revision comparisons on a Space switch and ignores the old scope response', async () => {
    useChatStore.getState().setDraft(session.threadId, 'Draft');
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 9,
      messages: [],
    });
    await refreshServerInbox(session);
    let release = () => {};
    mocks.get.mockReturnValueOnce(
      new Promise<InboxSnapshot>((resolve) => {
        release = () =>
          resolve({ paused: false, revision: 10, messages: [remote('old')] });
      }),
    );
    const older = refreshServerInbox(session);
    const moved = {
      ...session,
      ownerCanvasId: 'canvas-b',
      canvasId: 'canvas-b',
    };
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 1,
      messages: [],
    });
    await refreshServerInbox(moved);
    expect(mocks.get).toHaveBeenLastCalledWith(
      'canvas-b',
      'thread-a',
      undefined,
    );
    release();
    await older;
    expect(useChatStore.getState().threadsById[session.threadId]).toMatchObject(
      {
        serverInboxPollRevision: 1,
        queuePaused: true,
        queuedTurns: [],
      },
    );
  });

  it.each([
    { stage: 'preflight', resume: false },
    { stage: 'admission', resume: false },
    { stage: 'admission', resume: true },
  ])(
    'keeps a captured Steer waiting when Stop wins during $stage (later Resume: $resume)',
    async ({ stage, resume }) => {
      const input = prepared('Change course');
      const id = 'cancelled-steer';
      const chat = useChatStore.getState();
      chat.setThreadLoading(session.threadId, true);
      chat.enqueueTurn(session.threadId, {
        id,
        status: 'pending',
        steer: true,
        prepared: input,
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (stage === 'preflight') mocks.save.mockReturnValueOnce(gate);
      else
        mocks.submit.mockImplementationOnce(async () => {
          await gate;
          return { messageId: id, status: 'queued' };
        });
      mocks.stop.mockResolvedValueOnce({ stopped: true });
      mocks.get.mockResolvedValue({
        paused: !resume,
        messages: [remote(id)],
      });
      const steering = steerAgentTurn(session, id);
      await vi.waitFor(() =>
        expect(
          stage === 'preflight' ? mocks.save : mocks.submit,
        ).toHaveBeenCalledOnce(),
      );
      stopAgentTurn(session);
      await vi.waitFor(() =>
        expect(
          selectThreadIsLoading(useChatStore.getState(), session.threadId),
        ).toBe(false),
      );
      expect(mocks.stop).toHaveBeenCalledOnce();
      if (resume) chat.setQueuePaused(session.threadId, false);
      release();
      await steering;
      expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requestId: id, resumeInbox: false }),
      );
      expect(mocks.steer).not.toHaveBeenCalled();
      const thread = useChatStore.getState().threadsById[session.threadId];
      expect(thread.queuePaused).toBe(!resume);
      expect(thread.queuedTurns).toHaveLength(1);
      expect(thread.queuedTurns[0]).toMatchObject({
        id,
        status: 'pending',
        serverOwned: true,
        prepared: input,
      });
      expect(thread.queuedTurns[0].steer).not.toBe(true);

      await steerAgentTurn(session, id);
      expect(mocks.steer).toHaveBeenCalledExactlyOnceWith(
        'canvas-a',
        'thread-a',
        id,
      );
    },
  );

  it.each(['preflight', 'admission'])(
    'restores a removable captured steer after %s fails without automatically resending',
    async (stage) => {
      const input = prepared('Change course');
      useChatStore.getState().enqueueTurn(session.threadId, {
        id: 'failed-steer',
        status: 'pending',
        steer: true,
        prepared: input,
      });
      if (stage === 'preflight')
        mocks.save.mockRejectedValueOnce(new Error('Send failed'));
      else mocks.submit.mockRejectedValueOnce(new Error('Send failed'));
      await expect(
        submitQueuedAgentTurn(input, 'failed-steer'),
      ).rejects.toThrow('Send failed');
      await refreshServerInbox(session);
      settleAgentTurnQueue(session);
      const thread = useChatStore.getState().threadsById[session.threadId];
      expect(thread.queuedTurns[0]).toMatchObject({
        id: 'failed-steer',
        status: 'pending',
        steer: false,
        inboxError: 'Send failed',
        prepared: input,
      });
      expect(mocks.submit).toHaveBeenCalledTimes(stage === 'preflight' ? 0 : 1);
      useChatStore
        .getState()
        .removeQueuedTurn(session.threadId, 'failed-steer');
      expect(
        useChatStore.getState().threadsById[session.threadId].queuedTurns,
      ).toEqual([]);
    },
  );

  it.each(['preparing', 'awaiting acceptance'])(
    'waits behind a direct send that is %s, then admits while its accepted turn still runs',
    async (stage) => {
      const chat = useChatStore.getState();
      const key = turnKey(session.ownerCanvasId, session.threadId);
      chat.setThreadLoading(session.threadId, true);
      if (stage === 'preparing')
        chat.setThreadPreparing(session.threadId, true);
      else
        setAcceptanceSink(key, {
          requestId: 'earlier-direct',
          afterTurnStartSeq: 0,
          accept: vi.fn(),
          reject: vi.fn(),
        });
      chat.enqueueTurn(session.threadId, {
        id: 'later-queued',
        status: 'pending',
        prepared: prepared('Later'),
      });
      settleAgentTurnQueue(session);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mocks.submit).not.toHaveBeenCalled();
      deleteAcceptanceSink(key);
      chat.setThreadPreparing(session.threadId, false);
      await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce(), {
        timeout: 2000,
      });
      expect(
        selectThreadIsLoading(useChatStore.getState(), session.threadId),
      ).toBe(true);
    },
  );

  it('submits the complete input once and does not mistake enqueue for turn acceptance', async () => {
    const input = prepared('Follow up');
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'message-a',
      status: 'pending',
      prepared: input,
    });
    mocks.get.mockResolvedValue({
      paused: false,
      messages: [remote('message-a')],
    });
    await submitQueuedAgentTurn(input, 'message-a');
    expect(agentInboxApi.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'message-a',
        canvasId: 'canvas-a',
        content: 'Follow up',
        canvasContext: input.sources.canvasContext,
        attachments: input.attachments,
        quotedComments: input.quotedComments,
      }),
    );
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
        ?.serverOwned,
    ).toBe(true);
    await submitQueuedAgentTurn(input, 'message-a');
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('reconciles an accepted message after a delayed admission receipt without weakening revision guards', async () => {
    const input = prepared('Already accepted');
    const chat = useChatStore.getState();
    chat.enqueueTurn(session.threadId, {
      id: 'late-receipt',
      status: 'pending',
      prepared: input,
    });
    let receive!: () => void;
    const entered = new Promise<void>((resolve) => {
      mocks.submit.mockImplementationOnce(() => {
        resolve();
        return new Promise((done) => {
          receive = () => done({ messageId: 'late-receipt', status: 'queued' });
        });
      });
    });
    const submitting = submitQueuedAgentTurn(input, 'late-receipt');
    await entered;
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 5,
      messages: [],
    });
    await refreshServerInbox(session);
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toHaveLength(1);
    mocks.get.mockImplementationOnce(async (_canvas, _thread, revision) =>
      revision === undefined
        ? { paused: false, revision: 5, messages: [] }
        : null,
    );
    receive();
    await submitting;
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toEqual([]);
    expect(
      useChatStore.getState().threadsById[session.threadId]
        .serverInboxPollRevision,
    ).toBe(5);
    mocks.get.mockResolvedValueOnce({
      paused: true,
      revision: 4,
      messages: [remote('late-receipt')],
    });
    await refreshServerInbox(session);
    expect(useChatStore.getState().threadsById[session.threadId]).toMatchObject(
      {
        queuedTurns: [],
        queuePaused: false,
        serverInboxPollRevision: 5,
      },
    );
  });

  it('sends waiting messages to the server while a turn is running, without a browser execution consumer', async () => {
    const chat = useChatStore.getState();
    chat.setThreadLoading(session.threadId, true);
    for (const id of ['one', 'two'])
      chat.enqueueTurn(session.threadId, {
        id,
        status: 'pending',
        prepared: prepared(id),
      });
    mocks.get.mockImplementation(
      async (): Promise<InboxSnapshot> => ({
        paused: false,
        revision: 1,
        messages: mocks.submit.mock.calls.map(([request]) =>
          remote(request.requestId),
        ),
      }),
    );
    settleAgentTurnQueue(session);
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(2));
    expect(mocks.submit.mock.calls.map(([request]) => request.content)).toEqual(
      ['one', 'two'],
    );
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('restores remote messages after reload and refreshes history when a message leaves the queue', async () => {
    useChatStore.getState().setDraft(session.threadId, 'Unsent draft');
    mocks.get.mockResolvedValue({
      paused: true,
      messages: [
        {
          ...remote('restored'),
          status: 'uncertain',
          error: 'Confirm delivery',
        },
      ],
    });
    await refreshServerInbox(session);
    const thread = useChatStore.getState().threadsById[session.threadId];
    expect(thread.draft).toBe('Unsent draft');
    expect(thread.queuedTurns[0]).toMatchObject({
      serverOwned: true,
      inboxError: 'Confirm delivery',
    });
    expect(thread.queuedTurns[0]?.prepared.attachments).toEqual(
      prepared('restored').attachments,
    );
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    mocks.get.mockResolvedValue({ paused: false, messages: [] });
    await refreshServerInbox(session);
    expect(
      useChatStore.getState().threadsById[session.threadId].historyLoaded,
    ).toBe(false);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('steers a server message as an Inbox operation instead of deleting and resending it', async () => {
    useChatStore.getState().enqueueTurn(session.threadId, {
      id: 'steer-a',
      serverOwned: true,
      status: 'pending',
      prepared: prepared('Change course'),
    });
    await steerAgentTurn(session, 'steer-a');
    expect(mocks.steer).toHaveBeenCalledWith('canvas-a', 'thread-a', 'steer-a');
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it.each(['injected', 'uncertain', 'queued'])(
    'only bridges an interrupted Steer, not an injected or uncertain one (%s)',
    async (outcome) => {
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(session.threadId, true);
      mocks.get.mockResolvedValueOnce({
        revision: 4,
        paused: false,
        messages: [remote('b')],
      });
      await refreshServerInbox(session);
      chat.promoteQueuedTurnToSteer(session.threadId, 'b');
      mocks.steer.mockResolvedValueOnce({ outcome });
      mocks.get.mockResolvedValueOnce({
        revision: 5,
        paused: false,
        messages: [{ ...remote('b'), status: 'dispatching' }],
      });
      await steerAgentTurn(session, 'b');
      mocks.get.mockResolvedValueOnce({
        revision: 8,
        paused: false,
        messages: [],
      });
      await refreshServerInbox(session);
      const thread = () =>
        useChatStore.getState().threadsById[session.threadId];
      expect(
        visibleQueue(thread(), session.ownerCanvasId).map(
          (record) => record.requestId,
        ),
      ).toEqual(outcome === 'queued' ? ['b'] : []);
      expect(thread().queuedTurns).toEqual([]);
      expect(mocks.submit).not.toHaveBeenCalled();
      mocks.get.mockResolvedValueOnce({
        revision: 9,
        paused: true,
        messages: [{ ...remote('b'), status: 'failed', error: 'Rejected' }],
      });
      await refreshServerInbox(session);
      expect(thread().messages).toEqual([]);
      expect(thread().queuedTurns[0]).toMatchObject({
        inboxFailure: 'retryable',
        id: 'b',
      });
      expect(thread().queuedTurns[0].steer).not.toBe(true);
    },
  );

  it.each(['history', 'departure'])(
    'shows a Steer once with %s first and ignores a stale poll',
    async (first) => {
      const { threadId, ownerCanvasId } = session;
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(threadId, true);
      const row = { ...remote('b'), content: 'same' };
      mocks.get.mockResolvedValueOnce({
        revision: 1,
        paused: false,
        messages: [row],
      });
      await refreshServerInbox(session);
      chat.promoteQueuedTurnToSteer(threadId, 'b');
      const stale = Promise.withResolvers<InboxSnapshot>();
      mocks.get.mockReturnValueOnce(stale.promise);
      const poll = refreshServerInbox(session);
      const current = () => useChatStore.getState().threadsById[threadId];
      const visible = () =>
        visibleQueue(current(), ownerCanvasId).map(
          (record) => record.requestId,
        );
      const hydrate = () => {
        chat.setMessages(
          threadId,
          ['a', 'b'].map((requestId) => ({
            id: requestId + ':0',
            role: 'user',
            historyTurnId: requestId,
            requestId,
            content: 'same',
          })),
        );
        chat.setHistoryLoaded(threadId, true);
      };
      expect(visible()).toEqual(['b']);
      if (first === 'history') hydrate();
      mocks.get.mockResolvedValueOnce({
        revision: 3,
        paused: false,
        messages: [],
      });
      await refreshServerInbox(session);
      expect(visible()).toEqual(first === 'history' ? [] : ['b']);
      if (first === 'departure') hydrate();
      stale.resolve({ revision: 2, paused: false, messages: [row] });
      await poll;
      expect(visible()).toEqual([]);
      expect(
        transcriptDelivery(current(), ownerCanvasId).steerRequestId,
      ).toBeUndefined();
      expect(current().messages).toHaveLength(2);
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.stream).not.toHaveBeenCalled();
    },
  );

  it('ends sending without claiming delivery when departure precedes a lost Steer reply', async () => {
    const { threadId, ownerCanvasId } = session;
    const chat = useChatStore.getState();
    chat.setHistoryLoaded(threadId, true);
    mocks.get.mockResolvedValueOnce({
      revision: 1,
      paused: false,
      messages: [remote('a')],
    });
    await refreshServerInbox(session);
    chat.promoteQueuedTurnToSteer(threadId, 'a');
    const reply = Promise.withResolvers<never>();
    mocks.steer.mockReturnValueOnce(reply.promise);
    const operation = steerAgentTurn(session, 'a');
    mocks.get.mockResolvedValueOnce({
      revision: 2,
      paused: true,
      messages: [remote('a')],
    });
    await refreshServerInbox(session);
    expect(
      useChatStore.getState().threadsById[threadId].queuedTurns[0].steer,
    ).toBe(true);
    mocks.get.mockResolvedValueOnce({
      revision: 3,
      paused: false,
      messages: [],
    });
    await refreshServerInbox(session);
    const current = () => useChatStore.getState().threadsById[threadId];
    expect(transcriptDelivery(current(), ownerCanvasId).steerRequestId).toBe(
      'a',
    );
    reply.reject(new Error('Connection lost'));
    await operation;
    expect(current().queuedTurns).toEqual([]);
    expect(
      transcriptDelivery(current(), ownerCanvasId).steerRequestId,
    ).toBeUndefined();
    expect(visibleQueue(current(), ownerCanvasId)).toMatchObject([
      {
        placement: 'awaitingSteer',
        attempt: { id: 'a', steerAmbiguous: true },
      },
    ]);
    chat.setMessages(threadId, [
      {
        id: 'history',
        role: 'user',
        requestId: 'a',
        historyTurnId: 'a',
        content: 'a',
      },
    ]);
    expect(visibleQueue(current(), ownerCanvasId)).toEqual([]);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it.each([
    ['departure', 'failed'],
    ['disconnect', 'failed'],
    ['departure', 'cancelled'],
  ])(
    'recovers a lost Steer receipt with %s first and %s outcome without replay',
    async (first, status) => {
      const { threadId, ownerCanvasId } = session;
      const chat = useChatStore.getState();
      chat.setHistoryLoaded(threadId, true);
      mocks.get.mockResolvedValueOnce({
        revision: 1,
        paused: false,
        messages: [remote('a')],
      });
      await refreshServerInbox(session);
      chat.promoteQueuedTurnToSteer(threadId, 'a');
      const reply = Promise.withResolvers<never>();
      mocks.steer.mockReturnValueOnce(reply.promise);
      const operation = steerAgentTurn(session, 'a');
      const disconnect = async () => {
        reply.reject(new Error('Disconnected'));
        await operation;
      };
      if (first === 'disconnect') await disconnect();
      mocks.get.mockResolvedValueOnce({
        revision: 2,
        paused: false,
        messages: [],
      });
      await refreshServerInbox(session);
      if (first === 'departure') await disconnect();
      mocks.get.mockResolvedValue(null);
      await refreshServerInbox(session);
      const rows = () =>
        visibleQueue(
          useChatStore.getState().threadsById[threadId],
          ownerCanvasId,
        );
      expect(rows()).toMatchObject([
        { placement: 'awaitingSteer', requestId: 'a' },
      ]);
      expect(mocks.messageStatus).toHaveBeenCalledWith(
        threadId,
        ownerCanvasId,
        'a',
      );
      const receipt = {
        threadId,
        requestId: 'a',
        messageId: 'a',
        received: true,
        status,
        acceptance:
          status === 'failed'
            ? { threadId, requestId: 'parent', turnStartSeq: 7 }
            : undefined,
      };
      mocks.messageStatus.mockResolvedValueOnce({
        ...receipt,
        messageId: 'other',
      });
      await expect(refreshServerInbox(session)).rejects.toThrow(
        'no matching request',
      );
      expect(rows()).toHaveLength(1);
      mocks.messageStatus.mockResolvedValueOnce(receipt);
      await refreshServerInbox(session);
      expect(rows()).toEqual([]);
      expect(useChatStore.getState().threadsById[threadId].messages).toEqual(
        [],
      );
      expect(mocks.steer).toHaveBeenCalledOnce();
      expect(mocks.submit).not.toHaveBeenCalled();
    },
  );

  it('restores controls immediately after a definitive Steer rejection', async () => {
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 1,
      messages: [remote('a')],
    });
    await refreshServerInbox(session);
    useChatStore.getState().promoteQueuedTurnToSteer(session.threadId, 'a');
    mocks.steer.mockRejectedValueOnce(new ApiError(403, {}, 'Forbidden'));
    await steerAgentTurn(session, 'a');
    const [turn] =
      useChatStore.getState().threadsById[session.threadId].queuedTurns;
    expect(
      queueActions(turn, { streaming: true, stopping: false, disabled: false })
        .steer,
    ).toBe(true);
    expect(mocks.messageStatus).not.toHaveBeenCalled();
  });

  it('restores a removable queued row after a rejected server Steer even when polling is unchanged', async () => {
    useChatStore.getState().setDraft(session.threadId, 'Draft');
    mocks.get.mockResolvedValueOnce({
      paused: false,
      revision: 8,
      messages: [remote('refused-steer')],
    });
    await refreshServerInbox(session);
    const chat = useChatStore.getState();
    chat.promoteQueuedTurnToSteer(session.threadId, 'refused-steer');
    mocks.steer.mockRejectedValueOnce(
      new Error('Steer was interrupted by Stop'),
    );
    mocks.get.mockResolvedValue(null);
    await steerAgentTurn(session, 'refused-steer');
    mocks.messageStatus.mockResolvedValueOnce({
      threadId: session.threadId,
      messageId: 'refused-steer',
      requestId: 'refused-steer',
      received: true,
      status: 'queued',
      steerPending: true,
    });
    await refreshServerInbox(session);
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
        .steerAmbiguous,
    ).toBe(true);
    mocks.messageStatus.mockResolvedValueOnce({
      threadId: session.threadId,
      messageId: 'refused-steer',
      requestId: 'refused-steer',
      received: true,
      status: 'queued',
    });
    await refreshServerInbox(session);
    const thread = useChatStore.getState().threadsById[session.threadId];
    expect(thread.queuedTurns[0]).toMatchObject({
      id: 'refused-steer',
      status: 'pending',
      serverOwned: true,
    });
    expect(thread.queuedTurns[0]?.steer).not.toBe(true);
    expect(thread.queuedTurns[0]?.steerAmbiguous).not.toBe(true);
    expect(thread.serverInboxPollRevision).toBe(8);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.steer).toHaveBeenCalledOnce();
    chat.removeQueuedTurn(session.threadId, 'refused-steer');
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns,
    ).toEqual([]);
  });

  it('reloads history for a complete server turn that finished between polls', async () => {
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    mocks.get.mockResolvedValue({ paused: false, revision: 3, messages: [] });
    await refreshServerInbox(session);
    expect(
      useChatStore.getState().threadsById[session.threadId].historyLoaded,
    ).toBe(false);
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    await refreshServerInbox(session);
    expect(
      useChatStore.getState().threadsById[session.threadId].historyLoaded,
    ).toBe(true);
  });

  it('uses conditional polling without losing deferred history invalidation after streaming', async () => {
    useChatStore.getState().setThreadLoading(session.threadId, true);
    mocks.get.mockResolvedValue({
      paused: true,
      revision: 5,
      messages: [remote('rich')],
    });
    await refreshServerInbox(session);
    const previous = useChatStore.getState().threadsById[session.threadId];
    mocks.get.mockResolvedValue(null);
    await refreshServerInbox(session);
    expect(mocks.get).toHaveBeenLastCalledWith('canvas-a', 'thread-a', 5);
    expect(useChatStore.getState().threadsById[session.threadId]).toBe(
      previous,
    );
    useChatStore.getState().setThreadLoading(session.threadId, false);
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    await refreshServerInbox(session);
    expect(
      useChatStore.getState().threadsById[session.threadId].historyLoaded,
    ).toBe(false);
    expect(
      useChatStore.getState().threadsById[session.threadId].queuedTurns[0]
        ?.prepared.attachments,
    ).toEqual(prepared('rich').attachments);
    useChatStore.getState().setHistoryLoaded(session.threadId, true);
    await refreshServerInbox(session);
    expect(
      useChatStore.getState().threadsById[session.threadId].historyLoaded,
    ).toBe(true);
  });
});
