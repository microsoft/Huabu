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
  conversationEventLogStore,
  conversationThreadStore,
  conversationTurnStore,
} from '../agenetes/conversation-stores.js';
import { chatEnvelopeFromSubmission } from '../agenetes/handle.js';

import type { MentionScanner } from '../../artifact/sweep/mentions.js';
import type { EventLogRecord } from '@agenetes/agenetes';
import type { AgentTurn } from '@agenetes/protocol';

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
 * Feed `scanner` every conversation of one Space, the still-running turn
 * included. Resolves to the ids of the threads read.
 *
 * `canvasId` may be empty for the conversations that belong to no Space.
 * A thread in `skip` is neither read nor listed: it is about to be removed.
 */
export async function feedConversationMentions(
  canvasId: string,
  scanner: MentionScanner,
  options: {
    readonly skip?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
  } = {},
): Promise<string[]> {
  const { skip, signal } = options;
  const namespace = canvasAcpNamespace(canvasId);
  const threadIds: string[] = [];
  for (const record of await conversationThreadStore.list(namespace)) {
    const threadId = record.spec.threadId;
    if (skip?.has(threadId)) continue;
    threadIds.push(threadId);
    if (scanner.complete) continue;
    // The tail first: a turn folded while the pages are read is then seen
    // twice rather than not at all.
    const fence = await conversationTurnStore.fence(namespace, threadId);
    feedTail(
      await conversationEventLogStore.readRecords(namespace, threadId, fence),
      scanner,
    );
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
  return threadIds;
}
