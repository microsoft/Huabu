// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Space Assistant wire contracts.
 *
 * The Space Assistant takes one explicit user message, asks a per-Space router
 * which worker should handle it, and then carries the decision out on the
 * Server: it creates an Agent Node, or delivers the message to an existing
 * one. The page only shows progress, so a dispatch finishes even when the page
 * closes right after sending. See `docs/architecture/space-assistant.md`.
 */

import { z } from 'zod';

import {
  agentBindingSchema,
  agentChatContextSchema,
  agentInputKindSchema,
  checkAgentRequestSemantics,
  quotedCommentSchema,
  visibleCanvasGroundingSchema,
} from './agent.js';
import { inkResourceReferencesSchema } from './ink-sigil.js';

const idSchema = z.string().min(1).max(128);

/** How many source nodes a dispatch connects its new Agent Node to; a larger selection is cut to this many. */
export const SPACE_DISPATCH_MAX_SOURCE_NODES = 50;

/** Settings of the Space Assistant; the feature is off until `enabled`. */
export const spaceAssistantSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  /** Agent Profile the routers run on; unset means the first Claude Profile. */
  routerProfileId: z.string().min(1).max(200).optional(),
});
export type SpaceAssistantSettings = z.infer<
  typeof spaceAssistantSettingsSchema
>;

export const DEFAULT_SPACE_ASSISTANT_SETTINGS: SpaceAssistantSettings = {
  enabled: false,
};

/** The router's answer: start a worker, or hand the message to one. */
export const routerDecisionSchema = z.strictObject({
  /** Echo of the request's Space, used to detect cross-Space leakage. */
  spaceId: idSchema,
  action: z.enum(['new_worker', 'to_worker']),
  /** Set only for `to_worker`: the reference the request gave the worker, `w1`, `w2`, … (short, so the answer is quick). */
  worker: z
    .string()
    .regex(/^w[1-9]\d{0,2}$/)
    .nullable(),
  /** Title of a new worker. */
  title: z.string().max(60),
});
export type RouterDecision = z.infer<typeof routerDecisionSchema>;

/** One Agent Node as the router is told of it; it refers to it by position, not by thread id. */
export interface RouterWorker {
  title: string;
  status: 'idle' | 'running' | 'done' | 'error';
}

/**
 * What the page would have sent as `POST /api/agent`, minus the conversation:
 * the Server decides which thread receives it.
 */
export const spaceAssistantTurnSchema = z.strictObject({
  inputKind: agentInputKindSchema.optional(),
  content: z.string().max(20_000),
  canvasContext: agentChatContextSchema.optional(),
  groundingVisual: visibleCanvasGroundingSchema.optional(),
  inkResources: inkResourceReferencesSchema.optional(),
  quotedComments: z.array(quotedCommentSchema).optional(),
  /** The words of the selected Notes, for the router only: the page's selection context does not carry a Note's text. */
  selectionText: z.string().max(1_500).optional(),
});
export type SpaceAssistantTurn = z.infer<typeof spaceAssistantTurnSchema>;

/** The shape of a dispatch, without the semantic checks; the stored form is derived from it. */
export const spaceDispatchShapeSchema = z.strictObject({
  /** Idempotency key: the same id never starts a second dispatch. */
  requestId: idSchema,
  canvasId: idSchema,
  turn: spaceAssistantTurnSchema,
  /** Where a new Agent Node goes; the page already placed its placeholder. */
  placement: z.strictObject({
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  /** Nodes the message was about; a new Agent Node is connected to each. */
  sourceNodeIds: z
    .array(idSchema)
    .max(SPACE_DISPATCH_MAX_SOURCE_NODES)
    .default([]),
  /** The Agent that starts a new worker: the one the person has selected. */
  agentBinding: agentBindingSchema,
});

export type SpaceDispatchPayload = z.infer<typeof spaceDispatchShapeSchema>;

export const spaceDispatchParamsSchema = spaceDispatchShapeSchema.pick({
  requestId: true,
});
export type SpaceDispatchParams = z.infer<typeof spaceDispatchParamsSchema>;
export const spaceDispatchQuerySchema = z.strictObject({
  workspaceId: idSchema,
  canvasId: idSchema,
});
export type SpaceDispatchQuery = z.infer<typeof spaceDispatchQuerySchema>;

/**
 * Body for `POST /api/space-assistant/dispatches`. The message must be one
 * `POST /api/agent` would accept, since it is queued into a conversation's
 * Inbox without passing that route.
 */
export const spaceDispatchBodySchema = spaceDispatchShapeSchema
  .extend({
    /** Admission precondition only; the queue already owns its Workspace key. */
    workspaceId: idSchema,
  })
  .superRefine((body, context) =>
    checkAgentRequestSemantics(
      { ...body.turn, canvasId: body.canvasId },
      {
        addIssue: (issue) =>
          context.addIssue({ ...issue, path: ['turn', ...issue.path] }),
      },
    ),
  );
export type SpaceDispatchBody = z.infer<typeof spaceDispatchBodySchema>;

export const SPACE_DISPATCH_PHASES = [
  'queued',
  'starting',
  'compacting',
  'thinking',
  'delivering',
  /** Decided, and held back until an earlier message to the same worker reaches its Inbox. */
  'waiting',
  'done',
  'failed',
] as const;
export type SpaceDispatchPhase = (typeof SPACE_DISPATCH_PHASES)[number];

/** Why the Server used the default Agent instead of the router's decision. */
export const SPACE_DISPATCH_DEGRADED_REASONS = [
  'router_unavailable',
  'timeout',
  'invalid_decision',
  'tool_used',
  'pool_full',
  'not_configured',
  /** The worker the router chose is gone or cannot take this message; a new one was started. */
  'worker_unavailable',
] as const;
export type SpaceDispatchDegradedReason =
  (typeof SPACE_DISPATCH_DEGRADED_REASONS)[number];

/** How a message reached an existing worker. */
export const SPACE_DISPATCH_DELIVERIES = [
  'next_turn',
  'new_turn',
  'woken',
] as const;
export type SpaceDispatchDelivery = (typeof SPACE_DISPATCH_DELIVERIES)[number];

/** What a settled dispatch did, and for a hand-over how the message reached the worker. */
export const spaceDispatchOutcomeSchema = z.strictObject({
  kind: z.enum(['new_worker', 'to_worker']),
  nodeId: z.string(),
  threadId: z.string(),
  title: z.string(),
  /** Set for `to_worker`. */
  delivery: z.enum(SPACE_DISPATCH_DELIVERIES).optional(),
  /** The worker's Inbox holds the message in doubt after a stop mid-delivery: it may not have reached the worker. */
  unconfirmed: z.boolean().optional(),
});
export type SpaceDispatchOutcome = z.infer<typeof spaceDispatchOutcomeSchema>;

/** The router's decision as the Server records it, with the ids a new worker will have. */
export const spaceDispatchDecisionSchema = z.strictObject({
  action: z.enum(['new_worker', 'to_worker']),
  /** Set for `to_worker`: the thread the message goes to. */
  workerThreadId: z.string().nullable(),
  title: z.string(),
  /** Reserved for a new worker, so a repeated delivery finds the same node. */
  nodeId: z.string().nullable(),
  threadId: z.string().nullable(),
});

/** What the page shows for one dispatch. */
export interface SpaceDispatchView {
  requestId: string;
  canvasId: string;
  phase: SpaceDispatchPhase;
  /** The Inbox holds this message but has not confirmed pickup. Follow with status GETs. */
  admitted?: boolean;
  outcome?: SpaceDispatchOutcome;
  /** Set when the default Agent took over from the router. */
  degraded?: SpaceDispatchDegradedReason;
  /** Set with `phase: 'failed'`. */
  error?: string;
}

export const SPACE_ASSISTANT_SSE_EVENTS = { View: 'view' } as const;
