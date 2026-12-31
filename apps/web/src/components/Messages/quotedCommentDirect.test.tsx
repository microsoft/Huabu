// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { selectThreadQuotedComments, useChatStore } from '@/store/chatStore';
import { usePanelStore } from '@/store/panelStore';

import { sendQuotedCommentDirect } from './quotedCommentNotification';

import type * as Toast from '@/components/Common/Toast';
import type * as AgentTurnController from '@/hooks/agentTurnController';
import type { ChatSession } from '@/hooks/useChatSession';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  mustQueue: vi.fn(() => false),
  settle: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@/components/Common/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof Toast>()),
  toast: mocks.toast,
}));

vi.mock('@/hooks/agentTurnController', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentTurnController>()),
  captureAgentTurnSources: () => ({
    canvasId: 'comment-canvas',
    canvasContext: { selectedNodes: [] },
  }),
  prepareAgentTurn: (turn: unknown) => turn,
  dispatchAgentTurn: mocks.dispatch,
  mustQueueNewSend: mocks.mustQueue,
  settleAgentTurnQueue: mocks.settle,
}));

const session: ChatSession = {
  threadId: 'comment-thread',
  canvasId: 'comment-canvas',
  ownerCanvasId: 'comment-canvas',
  conversationView: null,
};
const quotedComment = {
  quote: 'Selected passage',
  contextBefore: '',
  contextAfter: '',
  comment: 'Please explain',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mustQueue.mockReturnValue(false);
  useChatStore.setState({ threadsById: {}, threadMap: {} });
  usePanelStore.setState({ focusChatInputRequest: null });
});

const send = () =>
  sendQuotedCommentDirect({ session, mode: 'ask', quotedComment });

describe('direct quoted comment send', () => {
  it('queues a transient busy result instead of staging the comment', async () => {
    mocks.dispatch.mockResolvedValue({ status: 'busy' });
    await send();
    expect(
      useChatStore.getState().threadsById[session.threadId]?.queuedTurns,
    ).toHaveLength(1);
    expect(
      selectThreadQuotedComments(useChatStore.getState(), session.threadId),
    ).toHaveLength(0);
  });

  it('restores, warns, and focuses the input after rejection only once', async () => {
    mocks.dispatch.mockImplementation(async (_turn, options) => {
      options.onAcceptanceRejected(false);
      return { status: 'rejected' };
    });
    await send();
    expect(
      selectThreadQuotedComments(useChatStore.getState(), session.threadId),
    ).toHaveLength(1);
    expect(usePanelStore.getState().focusChatInputRequest?.threadId).toBe(
      session.threadId,
    );
    expect(mocks.toast).toHaveBeenCalledOnce();
  });

  it('returns a stopped send to the input with the same feedback', async () => {
    mocks.dispatch.mockResolvedValue({ status: 'stopped' });
    await send();
    expect(
      selectThreadQuotedComments(useChatStore.getState(), session.threadId),
    ).toHaveLength(1);
    expect(mocks.toast).toHaveBeenCalledOnce();
  });

  it.each(['unknown', 'undelivered'])(
    'leaves an %s send to its transcript message even if it is rejected later',
    async (status) => {
      let rejectLater: ((keptInTranscript: boolean) => void) | undefined;
      mocks.dispatch.mockImplementation(async (_turn, options) => {
        rejectLater = options.onAcceptanceRejected;
        return { status };
      });
      await send();
      rejectLater?.(true);
      expect(rejectLater).toBeDefined();
      expect(
        selectThreadQuotedComments(useChatStore.getState(), session.threadId),
      ).toHaveLength(0);
      expect(mocks.toast).not.toHaveBeenCalled();
    },
  );

  it('leaves a send that failed with an error to its transcript message', async () => {
    mocks.dispatch.mockResolvedValue({
      status: 'rejected',
      error: new Error('Save failed'),
    });
    await send();
    expect(
      selectThreadQuotedComments(useChatStore.getState(), session.threadId),
    ).toHaveLength(0);
  });
});
