// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { ChatMessage } from '@/store/chatTypes';

/**
 * A node-owned transcript with the reason its owner's last run failed as the
 * closing row. History records a failed turn but not why it failed; the node
 * keeps the reason, so it is still there after a reload. Nothing is added when
 * the transcript already ends with an error, or with a message that was never
 * delivered and so belongs to no run.
 */
export function withOwnerFailure(
  messages: ChatMessage[],
  failure: string | undefined,
  invocationToken: string | undefined,
): ChatMessage[] {
  const last = messages.at(-1);
  if (
    !failure ||
    !last ||
    (last.role === 'status' && last.status === 'error') ||
    (last.role === 'user' && last.delivery)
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
