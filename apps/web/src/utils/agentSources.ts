// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Which of a node's Agent sources lead somewhere. A node keeps a source for
 * every conversation whose Agent made or changed it, and a source can
 * outlive its conversation: the conversation was deleted, or the node was
 * copied into another Space. Nothing rewrites the node then; the source is
 * simply not shown.
 */

import { readAgentSources } from '@huabu/shared/canvas-engine';

import type { NodeAgentSource } from '@huabu/shared';

/** What is known here of the conversation a source names. */
export interface SourceConversation {
  /** The Agent Node that owns the conversation, when it is on the canvas. */
  nodeId?: string;
  /** The conversation's title, when it has one. */
  title?: string;
}

/** A source whose conversation can be opened. */
export interface OpenableSource extends NodeAgentSource {
  conversation: SourceConversation;
}

/**
 * The sources of a node that can be opened, the latest first.
 *
 * @param lookup What is known of a conversation; `undefined` when nothing
 *   says it exists in this Space.
 */
export function openableSources(
  data: Record<string, unknown> | undefined,
  lookup: (threadId: string) => SourceConversation | undefined,
): OpenableSource[] {
  return readAgentSources(data).flatMap((source) => {
    const conversation = lookup(source.threadId);
    return conversation ? [{ ...source, conversation }] : [];
  });
}

/**
 * The conversation that last made or changed a node and is among
 * `conversations`, which the caller narrows to the ones a default may name:
 * the ones that exist in this Space and can take what is being sent.
 *
 * It follows the node's sources, the latest first, so a conversation that is
 * gone or cannot be used passes the node on to the one before it.
 */
export function producerConversation<
  T extends { nodeId: string; threadId?: string },
>(
  data: Record<string, unknown> | undefined,
  conversations: readonly T[],
): T | undefined {
  for (const source of readAgentSources(data)) {
    const found = conversations.find(
      (conversation) => conversation.threadId === source.threadId,
    );
    if (found) return found;
  }
  return undefined;
}
