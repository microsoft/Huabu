// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { z } from 'zod';

import { CANVAS_NODE_TYPES } from '../canvas/node.js';

export const moveSelectionParamsSchema = z.object({
  canvasId: z.string().min(1),
});
export type MoveSelectionParams = z.infer<typeof moveSelectionParamsSchema>;

export const moveSelectionBodySchema = z
  .object({
    selectedNodeIds: z.array(z.string().min(1)).min(1),
    destination: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('existing'),
          canvasId: z.string().min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal('new'),
          title: z.string().trim().min(1),
          asChild: z.boolean().optional(),
        })
        .strict(),
    ]),
    createSourcePreview: z.boolean(),
    expectedSourceVersion: z.number().int().nonnegative(),
    expectedMovedNodeIds: z.array(z.string().min(1)).min(1).optional(),
    acceptPendingChanges: z.boolean().optional(),
    includeLinkedPdfOwners: z.boolean().optional(),
    allowMissingArtifacts: z.boolean().optional(),
  })
  .strict();
export type MoveSelectionBody = z.infer<typeof moveSelectionBodySchema>;

export const moveSelectionAffectedNodeSchema = z
  .object({
    nodeId: z.string().min(1),
    label: z.string(),
    nodeType: z.enum(CANVAS_NODE_TYPES).optional(),
  })
  .strict();
export type MoveSelectionAffectedNode = z.infer<
  typeof moveSelectionAffectedNodeSchema
>;

export const moveSelectionLinkedPdfPairSchema = z
  .object({
    noteNode: moveSelectionAffectedNodeSchema,
    pdfNode: moveSelectionAffectedNodeSchema,
  })
  .strict();
export type MoveSelectionLinkedPdfPair = z.infer<
  typeof moveSelectionLinkedPdfPairSchema
>;

const moveSelectionResolutionObjectSchema = z
  .object({
    kind: z.literal('resolution_required'),
    pendingChanges: z
      .object({
        changeCount: z.number().int().positive(),
        affectedNodes: z.array(moveSelectionAffectedNodeSchema).min(1),
      })
      .strict()
      .optional(),
    linkedPdfNotes: z.array(moveSelectionLinkedPdfPairSchema).min(1).optional(),
    missingArtifacts: z
      .object({
        affectedNodes: z.array(moveSelectionAffectedNodeSchema).min(1),
      })
      .strict()
      .optional(),
  })
  .strict();
export type MoveSelectionResolutionDetails = z.infer<
  typeof moveSelectionResolutionObjectSchema
>;

export const moveSelectionBlockedDetailsSchema = z
  .object({
    kind: z.literal('blocked'),
    blockingNodes: z.array(moveSelectionAffectedNodeSchema).min(1),
  })
  .strict();
export type MoveSelectionBlockedDetails = z.infer<
  typeof moveSelectionBlockedDetailsSchema
>;

export const moveSelectionErrorDetailsSchema = z
  .discriminatedUnion('kind', [
    moveSelectionResolutionObjectSchema,
    moveSelectionBlockedDetailsSchema,
  ])
  .refine(
    (details) =>
      details.kind !== 'resolution_required' ||
      details.pendingChanges !== undefined ||
      details.linkedPdfNotes !== undefined ||
      details.missingArtifacts !== undefined,
    { message: 'At least one resolution item is required' },
  );
export type MoveSelectionErrorDetails = z.infer<
  typeof moveSelectionErrorDetailsSchema
>;

export const moveSelectionErrorCodeSchema = z.enum([
  'MOVE_SOURCE_STALE',
  'MOVE_SOURCE_NODE_MISSING',
  'MOVE_NODE_NOT_MOVABLE',
  'MOVE_DESTINATION_MISSING',
  'MOVE_DESTINATION_SAME_AS_SOURCE',
  'MOVE_HIERARCHY_CYCLE',
  'MOVE_DESTINATION_CREATE_FAILED',
  'MOVE_DESTINATION_CLEANUP_FAILED',
  'MOVE_WORLD_NOT_ALLOWED',
  'MOVE_AGENT_RUNNING',
  'MOVE_AGENT_TASK_OWNED',
  'MOVE_AGENT_PENDING_CHANGES',
  'MOVE_AGENT_HISTORY_INVALID',
  'MOVE_AGENT_CLOSE_FAILED',
  'MOVE_AGENT_REHOME_FAILED',
  'MOVE_ARTIFACT_MISSING',
  'MOVE_DESTINATION_CONFLICT',
  'MOVE_COMPENSATION_FAILED',
  'MOVE_OUTCOME_UNKNOWN',
  'MOVE_FAILED',
]);
export type MoveSelectionErrorCode = z.infer<
  typeof moveSelectionErrorCodeSchema
>;

const movedRootSchema = z
  .object({
    sourceNodeId: z.string().min(1),
    destinationNodeId: z.string().min(1),
    label: z.string(),
  })
  .strict();

const omittedBoundaryEdgeSchema = z
  .object({
    edgeId: z.string().min(1),
    source: z.string().min(1),
    target: z.string().min(1),
  })
  .strict();

const renamedNodeSchema = z
  .object({
    sourceNodeId: z.string().min(1),
    from: z.string(),
    to: z.string(),
  })
  .strict();

export const moveSelectionResponseSchema = z
  .object({
    transferId: z.string().min(1),
    destination: z
      .object({
        canvasId: z.string().min(1),
        title: z.string().nullable(),
        created: z.boolean(),
      })
      .strict(),
    sourcePreviewNodeId: z.string().min(1).nullable(),
    sourceVersion: z.number().int().nonnegative(),
    destinationVersion: z.number().int().nonnegative(),
    roots: z.array(movedRootSchema),
    movedNodeCount: z.number().int().nonnegative(),
    movedFrameCount: z.number().int().nonnegative(),
    preservedEdgeCount: z.number().int().nonnegative(),
    omittedBoundaryEdges: z.array(omittedBoundaryEdgeSchema),
    renamedNodes: z.array(renamedNodeSchema),
    movedConversationCount: z.number().int().nonnegative(),
  })
  .strict();
export type MoveSelectionResponse = z.infer<typeof moveSelectionResponseSchema>;
