// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Chat message data contracts.
 *
 * These types describe the shape of messages held in `chatStore` and
 * rendered by the Messages components. They are pure data contracts —
 * deliberately kept outside `components/Messages/` so that store and
 * hooks (the actual owners of this state) don't need to reach into
 * the UI layer for their own types.
 */

import type {
  AssistantPart,
  ChatAttachment,
  AgentRequest,
  InkInterpretation,
  InkResourceReference,
  QuotedComment,
  SelectedStrokeSubset,
  VisibleCanvasGrounding,
} from '@huabu/shared';

/**
 * Ordered piece of an assistant turn. Aliased to {@link AssistantPart}
 * from the shared types package — the same union the SSE pipeline,
 * sidecar persistence, and history endpoint all speak — so live
 * streaming and rehydration share one renderer dispatch.
 *
 * Variants today: `text` / `thinking` / `tool` / `plan` / `status`.
 */
export type AssistantSegment = AssistantPart;

/** Concatenate only the visible text segments — used for copy / "add as note" / history serialization. */
export function assistantMessageText(segments: AssistantSegment[]): string {
  return segments
    .filter(
      (s): s is Extract<AssistantSegment, { kind: 'text' }> =>
        s.kind === 'text',
    )
    .map((s) => s.text)
    .join('');
}

/**
 * Top-level chat message. Tool calls are folded INTO the owning
 * assistant turn as `kind:'tool'` segments — there is no longer a
 * dedicated `role:'tool'` variant (dropped in PR-2; see
 * docs/assistant-segments-plan.md §3).
 */
export type ChatMessage =
  | {
      id: string;
      /** Stable server display-turn identity for paged history messages. */
      historyTurnId?: string;
      /** Whether this message belongs to the currently active server turn. */
      historyTurnActive?: boolean;
      role: 'user';
      requestId?: string;
      /** Start of local preparation, until the Agent accepts the turn. */
      sendingSince?: number;
      /** Receipt survived a disconnect; keep this bubble until Inbox or history takes over. */
      receivedInboxCanvasId?: string;
      /** Durable refusal awaiting reconciliation, retry or explicit removal. */
      failedInboxCanvasId?: string;
      /** Local queue identity while a turn moves into the transcript. */
      queuedTurnId?: string;
      /**
       * Set on a message the page sent and has no turn for. `confirming`: no
       * answer arrived and the server is being asked whether it has it.
       * `undelivered`: it never reached the server and can be sent again.
       * History has no turn for either, so a refresh keeps the message.
       */
      delivery?: 'confirming' | 'undelivered';
      /** Why an `undelivered` message did not reach the Agent, when known. */
      deliveryError?: string;
      content: string;
      quotedComments?: QuotedComment[];
      inputKind?: AgentRequest['inputKind'];
      /** Validated Agent interpretation; never treated as user-authored text. */
      inkInterpretation?: InkInterpretation;
      /** Hidden relationship evidence retained only for exact Ink retry. */
      groundingVisual?: VisibleCanvasGrounding;
      inkResources?: InkResourceReference[];
      /** Image/file attachments included with this message. */
      attachments?: ChatAttachment[];
      /** IDs of canvas nodes selected when this message was sent. */
      selectedNodeIds?: string[];
      /**
       * Per-sketch-node partial stroke selections (lassoed subset) sent
       * as context. Coexists with `selectedNodeIds` (the node also
       * appears there). Absent when no partial stroke selection.
       */
      selectedStrokeIds?: SelectedStrokeSubset[];
      /**
       * Skill ids the user explicitly invoked via leading `/<id>`
       * tokens in the chat input. The tokens themselves are stripped
       * from `content` by `parseSlashInvocations` before send — this
       * field lets the bubble re-render them as styled chips so the
       * invocation stays visible in the conversation history.
       */
      invokedSkills?: string[];
    }
  | {
      id: string;
      /** Stable server display-turn identity for paged history messages. */
      historyTurnId?: string;
      /** Whether this message belongs to the currently active server turn. */
      historyTurnActive?: boolean;
      role: 'assistant';
      segments: AssistantSegment[];
      /** Image/file attachments included with this message. */
      attachments?: ChatAttachment[];
      /** IDs of canvas nodes selected when this message was sent. */
      selectedNodeIds?: string[];
    }
  | {
      id: string;
      /** Stable server display-turn identity for paged history messages. */
      historyTurnId?: string;
      /** Whether this message belongs to the currently active server turn. */
      historyTurnActive?: boolean;
      role: 'status';
      status: 'interrupted' | 'error';
      /** Stop confirmed no durable turn was accepted; no history is expected. */
      localOnly?: boolean;
      detail?: string;
    };

export type PermissionSegment = Extract<
  AssistantSegment,
  { kind: 'permission' }
>;

export interface PendingPermissionRequest {
  messageId: string;
  part: PermissionSegment;
}

/**
 * Return the unresolved ACP permission request in a conversation, if any.
 *
 * A pending permission blocks the agent, so it can only ever live in the
 * trailing assistant message — nothing streams after it until the user
 * answers. We therefore inspect just the last message instead of scanning
 * the whole history.
 */
export function findPendingPermissionRequest(
  messages: ChatMessage[],
): PendingPermissionRequest | null {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') return null;
  for (const segment of last.segments) {
    if (segment.kind === 'permission' && !segment.resolution) {
      return { messageId: last.id, part: segment };
    }
  }
  return null;
}

export function findPendingPermissionRequestId(
  messages: ChatMessage[],
): string | null {
  return findPendingPermissionRequest(messages)?.part.requestId ?? null;
}
