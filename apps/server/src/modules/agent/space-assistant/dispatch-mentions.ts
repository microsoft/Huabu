// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * What the Space Assistant's dispatch queue says that keeps an artifact in use.
 *
 * A dispatch that has not been delivered holds the message as the page sent
 * it: ink, chosen context and the Notes' words, any of which can name an
 * artifact. No conversation has it yet, so only this queue keeps the file in
 * use until the message is accepted by one. The artifact sweep
 * (`modules/artifact/sweep`) asks for it on every pass and again before it
 * removes anything.
 *
 * Every dispatch of the open Workspace is fed, settled ones too. A delivered
 * one has been accepted by a conversation, which counts for itself, and its
 * stored body is cut down to its words. One that failed keeps its whole
 * message until its Space forgets it (a day, or after twenty newer ones), the
 * only copy of what the person sent, and its files with it.
 */

import { dispatchStore } from './dispatch-store.js';

import type { MentionScanner } from '../../artifact/sweep/mentions.js';
import type { SweepOptions } from '../../artifact/sweep/sweep.js';

/**
 * Feed `scanner` every dispatch of the open Workspace, as stored, unparsed. Another
 * Workspace's dispatches name that Workspace's files and are not read. A read
 * that fails ends the pass.
 */
export async function feedDispatchMentions(
  scanner: MentionScanner,
  mode: SweepOptions['mode'],
  signal?: AbortSignal,
): Promise<void> {
  for (const json of await dispatchStore.stored(mode)) {
    signal?.throwIfAborted();
    scanner.feedText(json);
  }
}
