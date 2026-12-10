// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { setConversationTitleBodySchema } from '@huabu/shared';

import { ConversationTitleConflictError } from '../../conversation-title-node-store.js';
import { conversationTitleService } from '../../conversation-title.service.js';

export interface SetConversationTitleArgs {
  canvasId: string;
  threadId?: string;
  title: string;
}

export async function handleSetConversationTitle(
  args: SetConversationTitleArgs,
): Promise<string> {
  if (!args.threadId) {
    throw new Error(
      'set_conversation_title requires an active conversation thread.',
    );
  }
  const parsed = setConversationTitleBodySchema.safeParse({
    title: args.title,
  });
  if (!parsed.success) {
    throw new Error(
      `Invalid title: ${parsed.error.issues[0]?.message ?? 'must be a single-line plain-text string between 1 and 120 characters'}. Example: {"title": "PDF annotation sync architecture"}`,
    );
  }

  try {
    const result = await conversationTitleService.setAgentTitle(
      args.canvasId,
      args.threadId,
      parsed.data.title,
    );
    if (!result.exists) {
      throw new Error(
        `Conversation thread "${args.threadId}" was not found in this Space.`,
      );
    }
    return JSON.stringify({
      title: result.title.title,
      updated: result.updated,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  } catch (error) {
    if (error instanceof ConversationTitleConflictError) {
      throw new Error(`${error.message} (code: ${error.code})`);
    }
    throw error;
  }
}
