// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { agentInboxApi } from '@/api/agentInbox';
import { selectThreadIsLoading, useChatStore } from '@/store/chatStore';

import {
  submitQueuedAgentTurn,
  settleAgentTurnQueue,
  steerAgentTurn,
  stopAgentTurn,
  resetAgentTurnAcceptanceObserversForTests,
} from './agentTurnController';
import {
  deleteAcceptanceSink,
  setAcceptanceSink,
  turnKey,
} from './agentTurnRegistry';
import { refreshServerInbox } from './serverInbox';

import type { PreparedAgentTurn } from './agentTurnController';
import type * as SpaceDocumentStore from '@/store/spaceDocumentStore';
import type { InboxMessage, InboxSnapshot } from '@huabu/shared';

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  get: vi.fn(),
  steer: vi.fn(),
  control: vi.fn(),
  stream: vi.fn(),
  stop: vi.fn(),
  save: vi.fn(),
}));
vi.mock('@/api/agentInbox', () => ({
  agentInboxApi: {
    submit: mocks.submit,
    get: mocks.get,
    steer: mocks.steer,
    control: mocks.control,
  },
}));
vi.mock('@/api/agent', () => ({
  agentApi: { streamMessage: mocks.stream, stopThread: mocks.stop },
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
  mocks.submit.mockImplementation(async (request) => ({
    messageId: request.requestId,
    status: 'queued',
  }));
  mocks.get.mockResolvedValue({ paused: false, messages: [] });
  mocks.steer.mockResolvedValue({ outcome: 'queued' });
});

describe('server-owned Inbox UI', () => {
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
