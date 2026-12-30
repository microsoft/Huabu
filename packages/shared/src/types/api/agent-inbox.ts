// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { z } from 'zod';

import {
  agentRequestSchema,
  agentTurnAcceptedSchema,
  quotedCommentSchema,
} from './agent.js';

export const inboxParamsSchema = z.object({
  threadId: z.string().min(1).max(128),
  messageId: z.string().min(1).max(128).optional(),
  canvasId: z.string().min(1).optional(),
  automationId: z.string().uuid().optional(),
});
export const inboxQuerySchema = z.object({
  canvasId: z.string().min(1).optional(),
  revision: z.coerce.number().int().nonnegative().optional(),
});
export const inboxControlSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('pause') }).strict(),
  z.object({ operation: z.literal('resume') }).strict(),
]);
export const inboxEditSchema = z
  .object({
    content: z.string(),
    comments: z.array(
      z
        .object({
          index: z.number().int().nonnegative(),
          comment: quotedCommentSchema.shape.comment,
        })
        .strict(),
    ),
    expectedContent: z.string(),
    expectedComments: z.array(quotedCommentSchema.shape.comment),
  })
  .strict()
  .refine(({ comments, expectedComments }) =>
    comments.every(
      ({ index }, i) =>
        index < expectedComments.length &&
        index > (comments[i - 1]?.index ?? -1),
    ),
  );
export type InboxEdit = z.infer<typeof inboxEditSchema>;
export const inboxMessageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  sequence: z.number().int(),
  status: z.enum(['pending', 'dispatching', 'uncertain', 'failed']),
  content: z.string(),
  edited: z.literal(true).optional(),
  request: agentRequestSchema.optional(),
  source: z.enum(['chat', 'rfs', 'automation']),
  createdAt: z.number(),
  error: z.string().optional(),
});
export const inboxSnapshotSchema = z.object({
  paused: z.boolean(),
  revision: z.number().int().nonnegative(),
  messages: z.array(inboxMessageSchema),
});
export const inboxPollResponseSchema = inboxSnapshotSchema.nullable();
export const inboxReceiptSchema = z.object({
  threadId: z.string().min(1),
  messageId: z.string().min(1),
  requestId: z.string().min(1),
  received: z.literal(true),
  status: z.literal('queued'),
});
export const agentMessageStatusSchema = z.union([
  inboxReceiptSchema.extend({
    status: z.enum([
      'queued',
      'dispatching',
      'accepted',
      'completed',
      'failed',
      'cancelled',
      'uncertain',
    ]),
    acceptance: agentTurnAcceptedSchema.optional(),
    turnAccepted: z.literal(true).optional(),
    steerPending: z.literal(true).optional(),
    error: z.string().optional(),
  }),
  z.object({
    threadId: z.string().min(1),
    messageId: z.string().min(1),
    requestId: z.string().min(1),
    received: z.null(),
    status: z.literal('unknown'),
  }),
]);
export type AgentMessageStatus = z.infer<typeof agentMessageStatusSchema>;
export const inboxSteerResponseSchema = z.object({
  outcome: z.enum(['injected', 'queued', 'uncertain']),
});
export type InboxMessage = z.infer<typeof inboxMessageSchema>;
export type InboxSnapshot = z.infer<typeof inboxSnapshotSchema>;
export type InboxPollResponse = z.infer<typeof inboxPollResponseSchema>;
export type InboxReceipt = z.infer<typeof inboxReceiptSchema>;
export type InboxSteerResponse = z.infer<typeof inboxSteerResponseSchema>;

const scheduleSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('once'),
      at: z.string().datetime(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('interval'),
      startsAt: z.string().datetime(),
      everySeconds: z.number().int().min(60).max(31_536_000),
    })
    .strict(),
]);
const scheduledMessageSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().trim().min(1).max(160),
    type: z.literal('scheduled-message'),
    enabled: z.boolean(),
    config: z
      .object({
        targetThreadId: z.string().min(1).max(128),
        schedule: scheduleSchema,
        message: z.string().trim().min(1).max(100_000),
      })
      .strict(),
  })
  .strict();
export const automationConfigSchema = z.discriminatedUnion('type', [
  scheduledMessageSchema,
]);
export const automationSchema = scheduledMessageSchema.extend({
  id: z.string().uuid(),
  nextRunAt: z.number().nullable(),
  lastRunAt: z.number().optional(),
  deliveries: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
});
export const automationListSchema = z.array(automationSchema);
export type AutomationConfig = z.infer<typeof automationConfigSchema>;
export type Automation = z.infer<typeof automationSchema>;
