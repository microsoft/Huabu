// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  capture: vi.fn(),
}));

vi.mock('@/components/Panels/Canvas/spaceAssistantDispatch', () => ({
  sendToSpaceAssistant: mocks.send,
}));
vi.mock('@/hooks/agentTurnController', () => ({
  captureAgentTurnSources: mocks.capture,
}));
vi.mock('@/store/acpProfilesStore', () => ({
  getDefaultAgentBinding: () => ({ kind: 'internal' }),
}));

import { useChatStore } from '@/store/chatStore';

import { sendDraftToSpaceAssistant } from './sendDraftToSpaceAssistant';

import type { ChatSession } from '@/hooks/useChatSession';

const session = {
  threadId: 'thread-draft',
  canvasId: 'space-1',
  ownerCanvasId: 'space-1',
  conversationView: null,
} as ChatSession;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capture.mockReturnValue({
    canvasId: 'space-1',
    canvasContext: {
      selectedNodes: [{ id: 'note-1', type: 'note', content: 'a note' }],
    },
  });
  mocks.send.mockResolvedValue(true);
  const chat = useChatStore.getState();
  chat.setDraft?.('thread-draft', 'make a chart');
});

describe('sendDraftToSpaceAssistant', () => {
  it('sends the words and the selected nodes, with no conversation made', async () => {
    expect(await sendDraftToSpaceAssistant(session, 'make a chart')).toBe(true);
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        canvasId: 'space-1',
        turn: expect.objectContaining({
          inputKind: 'text',
          content: 'make a chart',
          canvasContext: {
            selectedNodes: [{ id: 'note-1', type: 'note', content: 'a note' }],
          },
        }),
        sourceNodeIds: ['note-1'],
        agentBinding: { kind: 'internal' },
      }),
    );
    // Without a source rectangle it is placed where the person is looking.
    expect(mocks.send.mock.calls[0]?.[0].source).toBeUndefined();
  });

  it('empties the draft once the Server has the message', async () => {
    await sendDraftToSpaceAssistant(session, 'make a chart');
    expect(
      useChatStore.getState().threadsById['thread-draft']?.draft ?? '',
    ).toBe('');
  });

  it('keeps the draft when the Server did not take the message', async () => {
    mocks.send.mockResolvedValue(false);
    expect(await sendDraftToSpaceAssistant(session, 'make a chart')).toBe(
      false,
    );
    expect(useChatStore.getState().threadsById['thread-draft']?.draft).toBe(
      'make a chart',
    );
  });

  it('sends nothing for an empty draft', async () => {
    expect(await sendDraftToSpaceAssistant(session, '')).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('passes on the request id it was given', async () => {
    await sendDraftToSpaceAssistant(session, 'make a chart', 'request-kept');
    expect(mocks.send.mock.calls[0]?.[0].requestId).toBe('request-kept');
  });

  it('consumes only the attachments it sent, not ones added while it went out', async () => {
    const sent = { kind: 'file', name: 'a.txt' } as never;
    const later = { kind: 'file', name: 'b.txt' } as never;
    useChatStore.getState().addPendingAttachment('thread-draft', sent);
    mocks.send.mockImplementation(async () => {
      useChatStore.getState().addPendingAttachment('thread-draft', later);
      return true;
    });
    await sendDraftToSpaceAssistant(session, 'make a chart');
    expect(
      useChatStore.getState().threadsById['thread-draft']?.pendingAttachments,
    ).toEqual([later]);
  });
});
