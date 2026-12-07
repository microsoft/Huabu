// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Which turn of a conversation an Agent's write is being made in.
 *
 * The executor names the turn on the nodes the write makes or changes (see
 * `stampAgentSources`), so the way back from a node can land on the turn and
 * not only in the conversation. Conversation history belongs to the Agent
 * module, which depends on this one, so the answer is provided to the
 * executor rather than imported by it: a process that mounts no conversation
 * store (a storage test, a tool) records sources without turns.
 */

/** Answers with the turn's history id, or nothing when it cannot tell. */
export type SourceTurnProvider = (
  canvasId: string,
  threadId: string,
) => Promise<string | undefined>;

let provider: SourceTurnProvider | undefined;

/** Install the process's provider; `undefined` removes it. */
export function setSourceTurnProvider(
  next: SourceTurnProvider | undefined,
): void {
  provider = next;
}

/**
 * The history id of the turn `threadId` is in now. Never throws: a write is
 * not refused because its turn could not be told.
 */
export async function currentSourceTurn(
  canvasId: string,
  threadId: string,
): Promise<string | undefined> {
  if (!provider) return undefined;
  try {
    return (await provider(canvasId, threadId)) || undefined;
  } catch {
    return undefined;
  }
}
