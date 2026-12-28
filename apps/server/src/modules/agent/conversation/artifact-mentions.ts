// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * What a Space's conversations say that keeps an artifact in use.
 *
 * The artifact sweep (`modules/artifact/sweep`) asks this for every
 * conversation that still exists. Two parts of a turn count: what the person
 * sent — the message with its attachments and chosen context — and the text
 * of the agent's replies. Tool-call input and output, thinking and plans do
 * not: they record what an agent handled, not what anyone still reads.
 *
 * Reads the conversation stores rather than the `agenetes` history API, which
 * refuses a thread whose driver is no longer mounted. Such a conversation
 * still exists, and what it says still counts.
 */

import { canvasAcpNamespace } from '../../workspace/paths.js';
import {
  DamagedEventLogError,
  conversationEventLogStore,
  conversationThreadStore,
  conversationTurnStore,
  readEventRecordsStrict,
} from '../agenetes/conversation-stores.js';
import { chatEnvelopeFromSubmission } from '../agenetes/handle.js';
import { isSpaceRouterThread } from '../space-assistant/router-thread-id.js';

import type { MentionScanner } from '../../artifact/sweep/mentions.js';
import type { EventLogRecord } from '@agenetes/agenetes';
import type { AgentTurn, Namespace } from '@agenetes/protocol';

/** Turn groups read per page: bounds how long one read holds the event loop. */
const PAGE_GROUPS = 25;

/** Transcript items that are not the agent's reply. */
const NOT_REPLY: ReadonlySet<string> = new Set([
  'tool_call',
  'thinking',
  'plan',
  'error',
]);

/**
 * Stream events that end a stretch of reply text. Updates in between — a
 * tool call's progress, the plan, session state — do not: the reply reads
 * on across them, and a name may be split around one.
 */
const ENDS_REPLY: ReadonlySet<string> = new Set([
  'tool_call',
  'thinking_delta',
  'error',
  'done',
  'end',
]);

/** Stream events that are neither the agent's reply nor of unknown meaning. */
const NOT_REPLY_EVENTS: ReadonlySet<string> = new Set([
  'tool_call',
  'tool_call_update',
  'thinking_delta',
  'plan',
  'permission_request',
  'meta',
  'config_options_update',
  'session_mode_update',
  'session_info_update',
  'session_usage_update',
  'error',
  'end',
]);

function feedRequest(request: unknown, scanner: MentionScanner): void {
  // The envelope is what the person sent. The rest of a submission is the
  // prompt rendered from it, which also carries context nobody chose.
  scanner.feedValue(chatEnvelopeFromSubmission(request) ?? request);
}

function feedTurn(turn: AgentTurn, scanner: MentionScanner): void {
  feedRequest(turn.request, scanner);
  for (const message of turn.transcript) {
    if (message.type === 'text') scanner.feedText(message.data.content);
    // A kind this module does not know is kept whole rather than ignored.
    else if (!NOT_REPLY.has(message.type)) scanner.feedValue(message);
  }
}

/** The turns recorded as events and not folded yet: the one still running. */
function feedTail(
  records: readonly EventLogRecord[],
  scanner: MentionScanner,
): void {
  // Reply text arrives in pieces, and a name may be split across two.
  let reply = '';
  const flush = (): void => {
    scanner.feedText(reply);
    reply = '';
  };
  for (const record of records) {
    if ('kind' in record) {
      flush();
      feedRequest(record.request, scanner);
      continue;
    }
    const event = record.event;
    if (event.type === 'text_delta') {
      reply += event.data.content;
      continue;
    }
    if (ENDS_REPLY.has(event.type)) flush();
    if (!NOT_REPLY_EVENTS.has(event.type)) scanner.feedValue(event);
  }
  flush();
}

/**
 * Where a conversation stands, as a string that differs once anything was
 * added to it: the artifact sweep compares two of them to learn that a
 * conversation it read has moved on, without reading it again.
 */
export async function conversationStamp(
  namespace: Namespace,
  threadId: string,
): Promise<string> {
  // The turn count too: folding turns can shorten the event log.
  const events = await conversationEventLogStore.maxSeq(namespace, threadId);
  const turns = await conversationTurnStore.count(namespace, threadId);
  return `${events}:${turns}`;
}

/** Every conversation of one Space and its {@link conversationStamp}. */
export async function conversationStamps(
  canvasId: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<Map<string, string>> {
  const namespace = canvasAcpNamespace(canvasId);
  const stamps = new Map<string, string>();
  for (const record of await conversationThreadStore.list(namespace)) {
    options.signal?.throwIfAborted();
    const threadId = record.spec.threadId;
    if (isSpaceRouterThread(threadId)) continue;
    stamps.set(threadId, await conversationStamp(namespace, threadId));
  }
  return stamps;
}

/**
 * Feed `scanner` the conversations of one Space, the still-running turn
 * included. Resolves to the threads read, each with the stamp it had before
 * it was read: a conversation that moves on while it is read then differs
 * from its stamp, and is read again.
 *
 * `canvasId` may be empty for the conversations that belong to no Space.
 * A thread in `skip` is neither read nor listed: it is about to be removed.
 * With `only`, no other thread is read.
 *
 * Rejects when any part of a conversation cannot be read, so that a caller
 * never takes what it could not read for something nobody cited. A damaged
 * event log is the exception, and only for its own conversation: what can be
 * read of it counts as above, and so does the text of the whole file, damaged
 * lines included, which takes in more than the person's messages and the
 * replies and so can only keep more.
 */
export async function feedConversationMentions(
  canvasId: string,
  scanner: MentionScanner,
  options: {
    readonly skip?: ReadonlySet<string>;
    readonly only?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    /** Told of each conversation whose event log is damaged. */
    readonly onDamaged?: (
      threadId: string,
      damage: DamagedEventLogError,
    ) => void;
  } = {},
): Promise<Map<string, string>> {
  const { skip, only, signal, onDamaged } = options;
  const namespace = canvasAcpNamespace(canvasId);
  const read = new Map<string, string>();
  for (const record of await conversationThreadStore.list(namespace)) {
    const threadId = record.spec.threadId;
    // A router's conversation is not read by anyone and every request of it
    // carries its whole input, so what it names does not keep a file in use.
    if (isSpaceRouterThread(threadId)) continue;
    if (skip?.has(threadId) || (only && !only.has(threadId))) continue;
    read.set(threadId, await conversationStamp(namespace, threadId));
    // Nothing left to learn, but a damaged log is still to be told of.
    if (scanner.complete && !onDamaged) continue;
    // Every event record, not only those after the last folded turn: a turn
    // interrupted before a later one folded over it is kept in the events
    // alone. What was folded is read twice, as turns and as events, and a
    // turn folded while the pages are read is seen at least once.
    try {
      feedTail(await readEventRecordsStrict(namespace, threadId), scanner);
    } catch (error) {
      if (!(error instanceof DamagedEventLogError)) throw error;
      onDamaged?.(threadId, error);
      // The records that can be read, as the reply they make up; and the
      // whole text on top, for what the damage keeps out of them.
      feedTail(
        await conversationEventLogStore.readRecords(namespace, threadId),
        scanner,
      );
      scanner.feedText(error.text);
    }
    if (scanner.complete) continue;
    let before: string | undefined;
    do {
      signal?.throwIfAborted();
      const page = await conversationTurnStore.page(namespace, threadId, {
        limit: PAGE_GROUPS,
        ...(before === undefined ? {} : { before }),
      });
      for (const group of page.groups)
        for (const { turn } of group.turns) feedTurn(turn, scanner);
      before = page.hasMore ? page.before : undefined;
      // Reading and matching are synchronous work; let requests through.
      await new Promise<void>((resolve) => setImmediate(resolve));
    } while (before !== undefined && !scanner.complete);
  }
  return read;
}
