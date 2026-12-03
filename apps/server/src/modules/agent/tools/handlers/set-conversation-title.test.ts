// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it, vi } from 'vitest';

const serviceMocks = vi.hoisted(() => ({
  setAgentTitle: vi.fn(),
}));

vi.mock('../../conversation-title.service.js', () => ({
  conversationTitleService: serviceMocks,
}));

import { handleSetConversationTitle } from './set-conversation-title.js';
import { ConversationTitleConflictError } from '../../conversation-title-node-store.js';

describe('handleSetConversationTitle', () => {
  it('throws when threadId is absent on ToolContext', async () => {
    await expect(
      handleSetConversationTitle({
        canvasId: 'canvas-1',
        title: 'New topic',
      }),
    ).rejects.toThrow(
      'set_conversation_title requires an active conversation thread.',
    );
  });

  it('returns JSON payload for updated, unchanged, and user_title_protected results', async () => {
    serviceMocks.setAgentTitle.mockResolvedValueOnce({
      exists: true,
      title: { title: 'Database indexing', source: 'agent' },
      updated: true,
    });
    const updated = await handleSetConversationTitle({
      canvasId: 'canvas-1',
      threadId: 'thread-1',
      title: 'Database indexing',
    });
    expect(JSON.parse(updated)).toEqual({
      title: 'Database indexing',
      updated: true,
    });

    serviceMocks.setAgentTitle.mockResolvedValueOnce({
      exists: true,
      title: { title: 'User explicit title', source: 'user' },
      updated: false,
      reason: 'user_title_protected',
    });
    const protectedRes = await handleSetConversationTitle({
      canvasId: 'canvas-1',
      threadId: 'thread-1',
      title: 'Database indexing',
    });
    expect(JSON.parse(protectedRes)).toEqual({
      title: 'User explicit title',
      updated: false,
      reason: 'user_title_protected',
    });
  });

  it('converts ConversationTitleConflictError into an actionable tool error message', async () => {
    serviceMocks.setAgentTitle.mockRejectedValueOnce(
      new ConversationTitleConflictError('Taken title', 'Taken title'),
    );
    await expect(
      handleSetConversationTitle({
        canvasId: 'canvas-1',
        threadId: 'thread-1',
        title: 'Taken title',
      }),
    ).rejects.toThrow(
      'Another node in this Space already uses a colliding label',
    );
  });
});
