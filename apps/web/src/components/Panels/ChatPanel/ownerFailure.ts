// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { ChatMessage } from '@/store/chatTypes';

/**
 * A node-owned transcript with the reason its owner's last run failed as the
 * closing row. History records a failed turn but not why it failed; the node
 * keeps the reason, so it is still there after a reload. It closes only a
 * transcript that ends with a persisted turn, or an empty one whose first run
 * failed before any turn existed: a transcript ending with its own error has
 * the reason already, and one ending with a local message has moved on to a
 * send the owner has not answered for yet.
 */
export function withOwnerFailure(
  messages: ChatMessage[],
  failure: string | undefined,
  invocationToken: string | undefined,
): ChatMessage[] {
  const last = messages.at(-1);
  if (
    !failure ||
    (last && !last.historyTurnId) ||
    (last?.role === 'status' && last.status === 'error')
  )
    return messages;
  return [
    ...messages,
    {
      id: `owner-failure:${invocationToken ?? ''}`,
      role: 'status',
      status: 'error',
      detail: failure,
    },
  ];
}
