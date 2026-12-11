// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { z } from 'zod';

import {
  interactiveViewJsonValueSchema,
  replaceInteractiveViewDataNodeRequestSchema,
  replaceInteractiveViewStateRequestSchema,
  type InteractiveViewJsonValue,
} from './interactive-view.js';
import { inspectNodesQueryParamsSchema } from './space-operations.js';
import {
  resolveInteractiveViewActionParams,
  type InteractiveViewActionKindV1,
} from '../../utils/interactive-view-actions.js';
import { CANVAS_NODE_TYPES } from '../canvas/node.js';

const pointSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
  })
  .strict();

export const dataRefreshActionInputSchema = z
  .object({
    bindingId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type DataRefreshActionInput = z.infer<
  typeof dataRefreshActionInputSchema
>;

export const navigationOpenNodeActionInputSchema = z
  .object({
    nodeId: z.string().min(1),
    openPreview: z.boolean().optional(),
    nodeTypes: z.array(z.enum(CANVAS_NODE_TYPES)).min(1).optional(),
  })
  .strict();
export type NavigationOpenNodeActionInput = z.infer<
  typeof navigationOpenNodeActionInputSchema
>;

export const navigationOpenThreadActionInputSchema = z
  .object({
    threadId: z.string().min(1).optional(),
    nodeId: z.string().min(1).optional(),
  })
  .strict()
  .refine((val) => Boolean(val.threadId || val.nodeId), {
    message: 'navigation.open-thread requires threadId or nodeId',
  });
export type NavigationOpenThreadActionInput = z.infer<
  typeof navigationOpenThreadActionInputSchema
>;

export const dataReplaceActionInputSchema =
  replaceInteractiveViewDataNodeRequestSchema
    .extend({
      bindingId: z.string().min(1).max(128).optional(),
    })
    .strict();
export type DataReplaceActionInput = z.infer<
  typeof dataReplaceActionInputSchema
>;

export const agentSubmitActionInputSchema = z
  .object({
    payload: interactiveViewJsonValueSchema.optional(),
    threadId: z.string().min(1).max(200).optional(),
    nodeId: z.string().min(1).max(200).optional(),
  })
  .strict();
export type AgentSubmitActionInput = z.infer<
  typeof agentSubmitActionInputSchema
>;

export const spaceReadNodeActionInputSchema = z
  .object({
    nodeId: z.string().min(1),
    nodeTypes: z.array(z.enum(CANVAS_NODE_TYPES)).min(1).optional(),
    includeHistory: z.boolean().optional(),
    historyLimit: z.number().int().min(1).max(50).optional(),
  })
  .strict();
export type SpaceReadNodeActionInput = z.infer<
  typeof spaceReadNodeActionInputSchema
>;

export const agentListProfilesActionInputSchema = z
  .object({
    discover: z.boolean().optional(),
  })
  .strict();
export type AgentListProfilesActionInput = z.infer<
  typeof agentListProfilesActionInputSchema
>;

export const agentPromptActionInputSchema = z
  .object({
    prompt: z.string().trim().min(1).max(65_536),
    threadId: z.string().trim().min(1).max(200).optional(),
    nodeId: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine((val) => Boolean(val.threadId || val.nodeId), {
    message: 'agent.prompt requires threadId or nodeId',
  });
export type AgentPromptActionInput = z.infer<
  typeof agentPromptActionInputSchema
>;

export const agentCreateActionInputSchema = z
  .object({
    profileId: z.string().trim().min(1).optional(),
    allowedProfileIds: z.array(z.string().trim().min(1)).min(1).optional(),
    prompt: z.string().trim().min(1).max(65_536).optional(),
    start: z.boolean().optional(),
    label: z.string().trim().min(1).max(500).optional(),
    position: pointSchema.optional(),
    parentId: z.string().min(1).nullable().optional(),
    parentThreadId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    connectFromNodeIds: z
      .array(z.string().trim().min(1).max(200))
      .max(50)
      .optional(),
    workingDirPath: z.string().optional(),
    additionalInitialPreamble: z.string().optional(),
    model: z.string().optional(),
    thoughtLevel: z.string().optional(),
  })
  .strict();
export type AgentCreateActionInput = z.infer<
  typeof agentCreateActionInputSchema
>;

export interface InteractiveViewActionSchemaMap {
  'data.refresh': DataRefreshActionInput;
  'navigation.open-node': NavigationOpenNodeActionInput;
  'navigation.open-thread': NavigationOpenThreadActionInput;
  'state.replace': z.infer<typeof replaceInteractiveViewStateRequestSchema>;
  'data.replace': DataReplaceActionInput;
  'agent.submit': AgentSubmitActionInput;
  'space.inspect-nodes': z.infer<typeof inspectNodesQueryParamsSchema>;
  'space.read-node': SpaceReadNodeActionInput;
  'agent.list-profiles': AgentListProfilesActionInput;
  'agent.prompt': AgentPromptActionInput;
  'agent.create': AgentCreateActionInput;
}

export const VIEW_ACTION_INPUT_SCHEMAS: {
  [K in InteractiveViewActionKindV1]: z.ZodType<
    InteractiveViewActionSchemaMap[K]
  >;
} = {
  'data.refresh': dataRefreshActionInputSchema,
  'navigation.open-node': navigationOpenNodeActionInputSchema,
  'navigation.open-thread': navigationOpenThreadActionInputSchema,
  'state.replace': replaceInteractiveViewStateRequestSchema,
  'data.replace': dataReplaceActionInputSchema,
  'agent.submit': agentSubmitActionInputSchema,
  'space.inspect-nodes': inspectNodesQueryParamsSchema,
  'space.read-node': spaceReadNodeActionInputSchema,
  'agent.list-profiles': agentListProfilesActionInputSchema,
  'agent.prompt': agentPromptActionInputSchema,
  'agent.create': agentCreateActionInputSchema,
};

/**
 * Resolve partial-applied grant `params` over runtime HTML input and validate
 * the resulting payload against the action's canonical Zod schema.
 */
export function parseInteractiveViewActionInput<
  K extends InteractiveViewActionKindV1,
>(
  kind: K,
  runtimeInput: InteractiveViewJsonValue | undefined,
  grantParams?: Readonly<Record<string, InteractiveViewJsonValue>>,
):
  | { ok: true; data: InteractiveViewActionSchemaMap[K] }
  | { ok: false; message: string } {
  const merged = resolveInteractiveViewActionParams(
    kind,
    runtimeInput,
    grantParams,
  );
  if (!merged.ok) {
    return merged;
  }
  const parsed = VIEW_ACTION_INPUT_SCHEMAS[kind].safeParse(merged.value);
  if (!parsed.success) {
    return {
      ok: false,
      message: parsed.error.issues[0]?.message ?? `Invalid ${kind} input`,
    };
  }
  return { ok: true, data: parsed.data };
}
