// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Finds the moments in a Space that a person who is elsewhere should hear
 * about: an Agent's turn ended, failed, or stopped to wait for an approval.
 *
 * {@link readConversations} reduces the Space to one state per conversation;
 * a {@link TurnWatcher} follows those readings; {@link composeNotice} words
 * what it found. Nothing here decides whether the person is looking —
 * that belongs to whoever delivers the notice.
 */

import {
  getQuestionNodeStatus,
  isDefaultSpaceTitle,
  questionNodeAwaitsApproval,
} from '@huabu/shared';

import {
  assistantMessageText,
  findPendingPermissionRequestId,
  type ChatMessage,
} from '@/store/chatTypes';

import {
  conversationAttention,
  mostPressing,
  type AttentionKind,
} from './attention';

import type { DesktopTabNotice } from '@huabu/shared/desktop-tabs';

export interface ConversationReading {
  /** The conversation's node on the Space, when it has one. */
  nodeId: string | null;
  label: string;
  state: 'idle' | 'running' | AttentionKind;
  /** The approval request the conversation waits on, if any. */
  approval: string | null;
  /** What to say about the state: the reply's opening, or the error. */
  text: string;
  /** What the conversation holds that the person has not seen, if anything. */
  attention: AttentionKind | null;
}

export interface TurnEvent {
  /** The conversation: its thread, or its node while it has no thread. */
  key: string;
  /** `approval` and `error` need the person; `done` only reports. */
  kind: AttentionKind;
  nodeId: string | null;
  label: string;
  text: string;
  /** What the turn left unseen on the Space, when the caller knows. */
  outputIds?: readonly string[];
}

interface NodeLike {
  id: string;
  data: { type?: unknown } & Record<string, unknown>;
}

interface ThreadLike {
  messages: ChatMessage[];
  isStreaming: boolean;
  completedTurnId?: string;
}

const SENTENCE_LIMIT = 140;
/**
 * How much a notice may carry. The desktop shell refuses a notice past its
 * own bounds, which are wider than these; a notification shows less anyway.
 */
const NOTICE_NODE_LIMIT = 64;
const NOTICE_KEY_LIMIT = 64;
const NOTICE_TITLE_LIMIT = 200;
/**
 * How much of a name a title carries. A notification shows one line of
 * title, so a long name is cut here, where it leaves what happened in view.
 */
const NOTICE_NAME_LIMIT = 40;
const NOTICE_BODY_LIMIT = 300;

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/**
 * The opening sentence of a reply, as plain text. Markdown markers that
 * would read as noise in a notification are dropped.
 */
export function firstSentence(text: string): string {
  const line =
    text
      .split('\n')
      .map((entry) =>
        entry
          .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/, '')
          .replace(/[*_`]/g, '')
          .trim(),
      )
      .find((entry) => entry !== '') ?? '';
  const end = /[。！？]|[.!?](?=\s|$)/.exec(line);
  const sentence = end ? line.slice(0, end.index + 1) : line;
  return sentence.length > SENTENCE_LIMIT
    ? `${sentence.slice(0, SENTENCE_LIMIT - 1)}…`
    : sentence;
}

function lastReply(messages: ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant')
      return firstSentence(assistantMessageText(message.segments));
    if (message?.role === 'user') break;
  }
  return '';
}

/** One state per conversation of the Space, by {@link TurnEvent.key}. */
export function readConversations(
  nodes: readonly NodeLike[],
  threadsById: Readonly<Record<string, ThreadLike>>,
  /**
   * The threads this Space owns besides those its Question nodes name. The
   * chat store keeps threads of other Spaces too; those are not read.
   */
  standalone: ReadonlySet<string>,
): Map<string, ConversationReading> {
  const readings = new Map<string, ConversationReading>();
  const seen = new Set<string>();
  const read = (
    key: string,
    node: NodeLike | undefined,
    thread: ThreadLike | undefined,
  ) => {
    const status = node ? getQuestionNodeStatus(node.data) : 'idle';
    const last = thread?.messages.at(-1);
    const failure = last?.role === 'status' && last.status === 'error';
    // Which request, known only where this page has the conversation's
    // messages.
    const approval = thread
      ? findPendingPermissionRequestId(thread.messages)
      : null;
    // Whether it waits: a Question node carries the Server's mark. A
    // conversation with no node has nowhere to carry one, so its own
    // messages decide.
    const waiting = node
      ? questionNodeAwaitsApproval(node.data)
      : approval !== null;
    // A conversation running elsewhere is known only through its node, so
    // the node's status counts wherever the thread says nothing newer.
    const state = waiting
      ? 'approval'
      : thread?.isStreaming || status === 'running'
        ? 'running'
        : failure || status === 'error'
          ? 'error'
          : thread?.completedTurnId || status === 'done'
            ? 'done'
            : 'idle';
    readings.set(key, {
      nodeId: node?.id ?? null,
      label: typeof node?.data.label === 'string' ? node.data.label : '',
      state,
      approval,
      text:
        state === 'done'
          ? lastReply(thread?.messages ?? [])
          : state !== 'error'
            ? ''
            : failure
              ? (last.detail ?? '')
              : typeof node?.data.errorMessage === 'string'
                ? node.data.errorMessage
                : '',
      // Only a node records viewing, so a bare thread can only await approval.
      attention: conversationAttention(
        status,
        node?.data.viewed === true,
        waiting,
      ),
    });
  };
  for (const node of nodes) {
    if (node.data.type !== 'question') continue;
    const threadId =
      typeof node.data.threadId === 'string' ? node.data.threadId : null;
    if (threadId) seen.add(threadId);
    read(
      threadId ?? node.id,
      node,
      threadId ? threadsById[threadId] : undefined,
    );
  }
  for (const threadId of standalone) {
    const thread = threadsById[threadId];
    if (thread && !seen.has(threadId)) read(threadId, undefined, thread);
  }
  return readings;
}

/** What a Space holds that the person has not seen, across conversations. */
export function unseenIn(readings: ReadonlyMap<string, ConversationReading>): {
  attention: AttentionKind | null;
  unseen: number;
} {
  const kinds = [...readings.values()].flatMap((reading) =>
    reading.attention ? [reading.attention] : [],
  );
  return { attention: mostPressing(kinds), unseen: kinds.length };
}

export interface TurnWatcher {
  /** Take the next reading of the Space and return what happened since. */
  take(readings: ReadonlyMap<string, ConversationReading>): TurnEvent[];
}

/**
 * Watches one Space's conversations across readings. A conversation reports
 * only what follows a turn seen running here: what a page finds when it
 * opens, or when a conversation's history arrives, was already so.
 */
export function createTurnWatcher(): TurnWatcher {
  /**
   * Conversations with a turn in flight. A Question node's mark says when
   * a wait starts and ends, so `told` is whether the wait it shows now was
   * reported. A conversation with no node has only its messages, so
   * `request` is the request last reported.
   */
  const running = new Map<string, { told: boolean; request: string | null }>();
  return {
    take(readings) {
      const events: TurnEvent[] = [];
      for (const key of running.keys())
        if (!readings.has(key)) running.delete(key);
      for (const [key, reading] of readings) {
        const turn = running.get(key);
        if (reading.state === 'running') {
          // Going on again: the node's next wait is a new one.
          if (turn) turn.told = false;
          else running.set(key, { told: false, request: null });
          continue;
        }
        if (!turn) continue;
        if (reading.state === 'idle') {
          // Stopped by the person: nothing to report.
          running.delete(key);
          continue;
        }
        if (reading.state === 'approval') {
          // The turn goes on after the answer, so it stays in flight.
          // Messages may name the node's wait late, or still name the one
          // before it, so they never decide for a node. Without a node the
          // same request showing again, as when an answer is taken back,
          // is not a new wait.
          const repeat =
            reading.nodeId !== null
              ? turn.told
              : reading.approval === turn.request;
          turn.told = true;
          turn.request = reading.approval;
          if (repeat) continue;
        } else running.delete(key);
        events.push({
          key,
          kind: reading.state,
          nodeId: reading.nodeId,
          label: reading.label,
          text: reading.text,
        });
      }
      return events;
    },
  };
}

/**
 * The words of a notice. A title says who and what happened, so each kind
 * takes the conversation's name; an empty name means it has none, and the
 * wording then says what happened alone.
 */
export interface NoticeWording {
  done: (name: string) => string;
  error: (name: string) => string;
  approval: (name: string) => string;
  /** Several conversations at once; receives how many. */
  several: (count: number) => string;
}

export interface NoticePreferences {
  /** Notify when a turn ended. */
  done: boolean;
  /** Notify when an Agent failed or waits for an approval. */
  needsYou: boolean;
}

/** Between the parts of a title, and the names a grouped notice lists. */
const SEPARATOR = ' · ';

/**
 * One notice for the events that arrived together, the latest per
 * conversation, or null when the preferences silence them all.
 *
 * The title says who and what happened, then where: the Space, when the
 * person named it. The body is what there is to read: the reply's opening
 * or the error, and for several conversations their names. Nothing stands
 * in for what is missing: a part without a name is left out with its
 * separator, and a body may be empty.
 */
export function composeNotice(
  events: readonly TurnEvent[],
  spaceTitle: string,
  wording: NoticeWording,
  preferences: NoticePreferences,
): DesktopTabNotice | null {
  const told = [
    ...new Map(events.map((event) => [event.key, event])).values(),
  ].filter((event) =>
    event.kind === 'done' ? preferences.done : preferences.needsYou,
  );
  const [only] = told;
  if (!only) return null;
  // A finished turn opens on what it made; anything else, and a turn that
  // made nothing, opens on the conversation.
  const nodeIds = told
    .flatMap((event) =>
      event.kind === 'done' && event.outputIds?.length
        ? event.outputIds
        : event.nodeId
          ? [event.nodeId]
          : [],
    )
    .slice(0, NOTICE_NODE_LIMIT);
  const title = (what: string) =>
    clip(
      isDefaultSpaceTitle(spaceTitle)
        ? what
        : `${what}${SEPARATOR}${clip(spaceTitle.trim(), NOTICE_NAME_LIMIT)}`,
      NOTICE_TITLE_LIMIT,
    );
  if (told.length === 1)
    return {
      keys: [only.key],
      title: title(
        wording[only.kind](clip(only.label.trim(), NOTICE_NAME_LIMIT)),
      ),
      // An approval has nothing more to say than its title.
      body: clip(only.kind === 'approval' ? '' : only.text, NOTICE_BODY_LIMIT),
      nodeIds,
    };
  const names = new Set(told.flatMap((event) => event.label.trim() || []));
  return {
    // The count says how many there were; the keys name as many as fit.
    keys: told.slice(0, NOTICE_KEY_LIMIT).map((event) => event.key),
    title: title(wording.several(told.length)),
    body: clip([...names].join(SEPARATOR), NOTICE_BODY_LIMIT),
    nodeIds,
  };
}
