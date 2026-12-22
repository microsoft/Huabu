// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastContainer } from '@/components/Common/Toast';
import { selectThreadQuotedComments, useChatStore } from '@/store/chatStore';
import { usePanelStore } from '@/store/panelStore';

import { sendQuotedCommentDirect } from './quotedCommentNotification';

import type * as AgentTurnController from '@/hooks/agentTurnController';
import type * as AgentTurnQueue from '@/hooks/agentTurnQueue';
import type { ChatSession } from '@/hooks/useChatSession';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  mustQueue: vi.fn(() => false),
  sendNotReady: vi.fn(() => false),
  settle: vi.fn(),
}));

vi.mock('@/hooks/agentTurnController', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentTurnController>()),
  captureAgentTurnSources: () => ({ nodeIds: [], strokeSelection: {} }),
  prepareAgentTurn: (turn: unknown) => turn,
  dispatchAgentTurn: mocks.dispatch,
  mustQueueNewSend: mocks.mustQueue,
  settleAgentTurnQueue: mocks.settle,
}));

vi.mock('@/hooks/agentTurnQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentTurnQueue>()),
  sendNotReady: mocks.sendNotReady,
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

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mustQueue.mockReturnValue(false);
  mocks.sendNotReady.mockReturnValue(false);
  useChatStore.setState({ threadsById: {}, threadMap: {} });
  usePanelStore.setState({ focusChatInputRequest: null });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<ToastContainer />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function send() {
  await act(async () => {
    await sendQuotedCommentDirect({ session, mode: 'ask', quotedComment });
  });
}

describe('direct quoted comment send', () => {
  it('queues while conversation preparation is pending', async () => {
    mocks.sendNotReady.mockReturnValue(true);
    await send();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(
      useChatStore.getState().threadsById[session.threadId]?.queuedTurns,
    ).toHaveLength(1);
    expect(mocks.settle).toHaveBeenCalledWith(session);
    expect(
      selectThreadQuotedComments(useChatStore.getState(), session.threadId),
    ).toHaveLength(0);
  });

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
      options.onAcceptanceRejected();
      return { status: 'rejected' };
    });
    await send();
    expect(
      selectThreadQuotedComments(useChatStore.getState(), session.threadId),
    ).toHaveLength(1);
    expect(usePanelStore.getState().focusChatInputRequest?.threadId).toBe(
      session.threadId,
    );
    expect(document.body.textContent).toContain('Comment was not sent');
    expect(
      document.body.textContent?.match(/Comment was not sent/g),
    ).toHaveLength(1);
  });
});
