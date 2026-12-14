// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * What the Space Assistant's dispatch queue says that keeps an artifact in use.
 *
 * A dispatch that has not been delivered holds the message as the page sent
 * it: attachments, ink and chosen context, any of which can name an artifact.
 * No conversation has it yet, so only this queue keeps the file in use until
 * the message is accepted by one. The artifact sweep
 * (`modules/artifact/sweep`) asks for it on every pass and again before it
 * removes anything.
 *
 * A settled dispatch is fed too. A delivered one has been accepted by a
 * conversation, which counts for itself, and its stored body is cut down to
 * its words. One that failed keeps its whole message until the queue prunes it
 * (a day), the only copy of what the person sent, and its files with it.
 */

import { DISPATCH_RECORD_KEY } from './dispatch-store.js';
import { getServerRecords } from '../../storage/index.js';
import { getWorkspaceHandle } from '../../workspace.js';

import type { MentionScanner } from '../../artifact/sweep/mentions.js';

/**
 * Feed `scanner` every dispatch of the open Workspace, as stored.
 *
 * Read raw rather than through the queue's schema: an entry the queue no
 * longer understands is not delivered, but what it says is not for the sweep
 * to judge unused. A read that fails ends the pass.
 */
export async function feedDispatchMentions(
  scanner: MentionScanner,
  signal?: AbortSignal,
): Promise<void> {
  const document = (await getServerRecords().get(DISPATCH_RECORD_KEY)) as
    | { dispatches?: Record<string, unknown> }
    | null
    | undefined;
  const workspaceId = getWorkspaceHandle()?.workspaceId ?? '';
  for (const entry of Object.values(document?.dispatches ?? {})) {
    signal?.throwIfAborted();
    const owner = (entry as { workspaceId?: unknown } | null)?.workspaceId;
    // Another Workspace's dispatch names that Workspace's files.
    if (typeof owner === 'string' && owner !== workspaceId) continue;
    scanner.feedValue(entry);
  }
}
