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
  chatAttachmentSchema,
  quotedCommentSchema,
  visibleCanvasGroundingSchema,
} from './agent.js';
import { inkResourceReferencesSchema } from './ink-sigil.js';

const idSchema = z.string().min(1).max(128);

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

/** One Agent Node the router may hand a message to. */
export const routerWorkerSchema = z.strictObject({
  threadId: idSchema,
  title: z.string().max(80),
  status: z.enum(['idle', 'running', 'done', 'error']),
});
export type RouterWorker = z.infer<typeof routerWorkerSchema>;

/**
 * What the page would have sent as `POST /api/agent`, minus the conversation:
 * the Server decides which thread receives it.
 */
export const spaceAssistantTurnSchema = z.strictObject({
  inputKind: agentInputKindSchema.optional(),
  content: z.string().max(20_000),
  canvasContext: agentChatContextSchema.optional(),
  attachments: z.array(chatAttachmentSchema).optional(),
  groundingVisual: visibleCanvasGroundingSchema.optional(),
  inkResources: inkResourceReferencesSchema.optional(),
  quotedComments: z.array(quotedCommentSchema).optional(),
});
export type SpaceAssistantTurn = z.infer<typeof spaceAssistantTurnSchema>;

/** Body for `POST /api/space-assistant/dispatches`. */
export const spaceDispatchBodySchema = z.strictObject({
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
  sourceNodeIds: z.array(idSchema).max(50).default([]),
  /** The Agent that starts a new worker: the one the person has selected. */
  agentBinding: agentBindingSchema,
});
export type SpaceDispatchBody = z.infer<typeof spaceDispatchBodySchema>;

export const SPACE_DISPATCH_PHASES = [
  'queued',
  'starting',
  'compacting',
  'thinking',
  'delivering',
  /** Decided, and queued behind a worker's running turn. */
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
] as const;
export type SpaceDispatchDegradedReason =
  (typeof SPACE_DISPATCH_DEGRADED_REASONS)[number];

/** How a message reached an existing worker. */
export type SpaceDispatchDelivery =
  | 'steered'
  | 'next_turn'
  | 'new_turn'
  | 'woken';

export interface SpaceDispatchOutcome {
  kind: 'new_worker' | 'to_worker';
  nodeId: string;
  threadId: string;
  title: string;
  /** Set for `to_worker`. */
  delivery?: SpaceDispatchDelivery;
}

/** What the page shows for one dispatch. */
export interface SpaceDispatchView {
  requestId: string;
  canvasId: string;
  phase: SpaceDispatchPhase;
  outcome?: SpaceDispatchOutcome;
  /** Set when the default Agent took over from the router. */
  degraded?: SpaceDispatchDegradedReason;
  /** Set with `phase: 'failed'`. */
  error?: string;
}

export const SPACE_ASSISTANT_SSE_EVENTS = { View: 'view' } as const;
