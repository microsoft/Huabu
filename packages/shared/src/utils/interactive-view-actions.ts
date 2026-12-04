// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  validateInteractiveViewJsonBounds,
  validateInteractiveViewState,
  validateInteractiveViewStateSchema,
  type InteractiveViewJsonValue,
  type InteractiveViewStateSchemaV1,
} from './data-node-validation.js';

export const INTERACTIVE_VIEW_ACTION_KINDS = [
  'state.replace',
  'data.replace',
  'data.refresh',
  'agent.submit',
  'navigation.open-node',
  'navigation.open-thread',
  'space.inspect-nodes',
  'space.read-node',
  'agent.list-profiles',
  'agent.prompt',
  'agent.create',
] as const;

export type InteractiveViewActionKindV1 =
  (typeof INTERACTIVE_VIEW_ACTION_KINDS)[number];

export interface InteractiveViewActionMeta {
  readonly executionLayer: 'browser' | 'server';
  readonly requiredSpaceAccess: 'read' | 'write';
  readonly grantOnlyKeys: readonly string[];
  readonly acceptsRawInput?: boolean;
}

export const VIEW_ACTION_METADATA: Record<
  InteractiveViewActionKindV1,
  InteractiveViewActionMeta
> = {
  'data.refresh': {
    executionLayer: 'browser',
    requiredSpaceAccess: 'read',
    grantOnlyKeys: [],
  },
  'navigation.open-node': {
    executionLayer: 'browser',
    requiredSpaceAccess: 'read',
    grantOnlyKeys: ['nodeTypes'],
  },
  'navigation.open-thread': {
    executionLayer: 'browser',
    requiredSpaceAccess: 'read',
    grantOnlyKeys: [],
  },
  'state.replace': {
    executionLayer: 'server',
    requiredSpaceAccess: 'write',
    grantOnlyKeys: [],
  },
  'data.replace': {
    executionLayer: 'server',
    requiredSpaceAccess: 'write',
    grantOnlyKeys: [],
  },
  'agent.submit': {
    executionLayer: 'server',
    requiredSpaceAccess: 'write',
    grantOnlyKeys: ['threadId', 'nodeId'],
    acceptsRawInput: true,
  },
  'space.inspect-nodes': {
    executionLayer: 'server',
    requiredSpaceAccess: 'read',
    grantOnlyKeys: [],
  },
  'space.read-node': {
    executionLayer: 'server',
    requiredSpaceAccess: 'read',
    grantOnlyKeys: ['nodeTypes'],
  },
  'agent.list-profiles': {
    executionLayer: 'server',
    requiredSpaceAccess: 'read',
    grantOnlyKeys: [],
  },
  'agent.prompt': {
    executionLayer: 'server',
    requiredSpaceAccess: 'write',
    grantOnlyKeys: [],
  },
  'agent.create': {
    executionLayer: 'server',
    requiredSpaceAccess: 'write',
    grantOnlyKeys: ['additionalInitialPreamble', 'allowedProfileIds'],
  },
};

function isPlainObject(
  value: unknown,
): value is Record<string, InteractiveViewJsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Generic partial-application rule for Interactive View action execution:
 *
 * 1. Strips any `grantOnlyKeys` from runtime HTML input so untrusted markup can
 *    never widen scope constraints (such as `allowedProfileIds` or `nodeTypes`).
 * 2. Overlays `grantParams` on top so any field preset in the View's action
 *    grant unconditionally overrides/locks runtime HTML input.
 */
export function resolveInteractiveViewActionParams(
  kind: InteractiveViewActionKindV1,
  runtimeInput: InteractiveViewJsonValue | undefined,
  grantParams?: Readonly<Record<string, InteractiveViewJsonValue>>,
):
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; message: string } {
  const meta = VIEW_ACTION_METADATA[kind];
  if (meta.acceptsRawInput) {
    const preset: Record<string, unknown> = {};
    if (grantParams) {
      for (const [key, entry] of Object.entries(grantParams)) {
        if (key === 'threadId' || key === 'nodeId') {
          preset[key] = entry;
        }
      }
    }
    return {
      ok: true,
      value: {
        ...(runtimeInput !== undefined ? { payload: runtimeInput } : {}),
        ...preset,
      },
    };
  }

  const sanitizedRuntime: Record<string, unknown> = {};
  if (runtimeInput !== undefined && runtimeInput !== null) {
    if (!isPlainObject(runtimeInput)) {
      return {
        ok: false,
        message: `Action "${kind}" expects a JSON object input`,
      };
    }
    const grantOnlySet = new Set(meta.grantOnlyKeys);
    for (const [key, entry] of Object.entries(runtimeInput)) {
      if (!grantOnlySet.has(key)) {
        sanitizedRuntime[key] = entry;
      }
    }
  }

  return {
    ok: true,
    value: {
      ...sanitizedRuntime,
      ...(grantParams ?? {}),
    },
  };
}

export interface StructuralInteractiveViewDefinition {
  ownerThreadId?: string;
  state: {
    schema: InteractiveViewStateSchemaV1;
    value: InteractiveViewJsonValue;
  };
  bindings: ReadonlyArray<{
    bindingId: string;
    source: { kind: string; nodeId?: string; nodeIds?: readonly string[] };
  }>;
  actions: ReadonlyArray<{
    actionId: string;
    kind: InteractiveViewActionKindV1;
    bindingId?: string;
    params?: Readonly<Record<string, InteractiveViewJsonValue>>;
  }>;
}

/**
 * Pure structural validation shared across Zod schemas, Canvas execution, and
 * InteractiveViewService. Returns `null` when valid, or a descriptive error.
 */
export function validateInteractiveViewDefinitionStructure(
  definition: StructuralInteractiveViewDefinition,
): { code: 'invalid_definition' | 'invalid_state'; message: string } | null {
  const schemaIssue = validateInteractiveViewStateSchema(
    definition.state.schema,
  );
  if (schemaIssue) {
    return { code: 'invalid_definition', message: schemaIssue };
  }
  const stateIssue = validateInteractiveViewState(
    definition.state.schema,
    definition.state.value,
  );
  if (stateIssue) {
    return { code: 'invalid_state', message: stateIssue };
  }

  const bindingsById = new Map<
    string,
    StructuralInteractiveViewDefinition['bindings'][number]
  >();
  for (const binding of definition.bindings) {
    if (bindingsById.has(binding.bindingId)) {
      return {
        code: 'invalid_definition',
        message: `Duplicate bindingId "${binding.bindingId}"`,
      };
    }
    bindingsById.set(binding.bindingId, binding);
  }

  const actionIds = new Set<string>();
  for (const action of definition.actions) {
    if (actionIds.has(action.actionId)) {
      return {
        code: 'invalid_definition',
        message: `Duplicate actionId "${action.actionId}"`,
      };
    }
    actionIds.add(action.actionId);

    if (action.params) {
      const boundsIssue = validateInteractiveViewJsonBounds(action.params);
      if (boundsIssue) {
        return {
          code: 'invalid_definition',
          message: `Action "${action.actionId}" params invalid: ${boundsIssue}`,
        };
      }
    }

    const effectiveBindingId =
      typeof action.params?.bindingId === 'string' &&
      action.params.bindingId.length > 0
        ? action.params.bindingId
        : action.bindingId;
    const bound = effectiveBindingId
      ? bindingsById.get(effectiveBindingId)
      : undefined;
    if (effectiveBindingId && !bound) {
      return {
        code: 'invalid_definition',
        message: `Action "${action.actionId}" references unknown binding "${effectiveBindingId}"`,
      };
    }

    if (action.kind === 'data.replace') {
      if (!effectiveBindingId) {
        return {
          code: 'invalid_definition',
          message: `Action "${action.actionId}" requires a bindingId`,
        };
      }
      if (bound?.source.kind !== 'data-node') {
        return {
          code: 'invalid_definition',
          message: `Action "${action.actionId}" must reference a data-node binding`,
        };
      }
    }

    if (action.kind === 'agent.submit') {
      const hasTargetThread =
        Boolean(definition.ownerThreadId) ||
        (typeof action.params?.threadId === 'string' &&
          action.params.threadId.length > 0) ||
        (typeof action.params?.nodeId === 'string' &&
          action.params.nodeId.length > 0);
      if (!hasTargetThread) {
        return {
          code: 'invalid_definition',
          message: `Action "${action.actionId}" requires ownerThreadId or params.threadId / params.nodeId`,
        };
      }
    }
  }

  return null;
}

const NODE_ID_PARAM_KEYS = new Set([
  'nodeId',
  'byParent',
  'inSameClusterAs',
  'parentId',
  'parentNodeId',
]);
const NODE_ID_ARRAY_PARAM_KEYS = new Set([
  'ids',
  'nodeIds',
  'connectFromNodeIds',
]);
const NESTED_NODE_ID_PARAM_KEYS = new Set(['nearNode', 'connectedTo']);
const THREAD_ID_PARAM_KEYS = new Set(['threadId', 'parentThreadId']);
const THREAD_ID_ARRAY_PARAM_KEYS = new Set(['threadIds']);

function remapActionParams(
  params: Record<string, unknown>,
  mapNodeId: (id: string) => string,
  mapThreadId: (id: string) => string,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (NODE_ID_PARAM_KEYS.has(key) && typeof value === 'string') {
      next[key] = mapNodeId(value);
      continue;
    }
    if (NODE_ID_ARRAY_PARAM_KEYS.has(key) && Array.isArray(value)) {
      next[key] = value.map((entry) =>
        typeof entry === 'string' ? mapNodeId(entry) : entry,
      );
      continue;
    }
    if (
      NESTED_NODE_ID_PARAM_KEYS.has(key) &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const record = value as Record<string, unknown>;
      next[key] =
        typeof record.id === 'string'
          ? { ...record, id: mapNodeId(record.id) }
          : record;
      continue;
    }
    if (THREAD_ID_PARAM_KEYS.has(key) && typeof value === 'string') {
      next[key] = mapThreadId(value);
      continue;
    }
    if (THREAD_ID_ARRAY_PARAM_KEYS.has(key) && Array.isArray(value)) {
      next[key] = value.map((entry) =>
        typeof entry === 'string' ? mapThreadId(entry) : entry,
      );
      continue;
    }
    next[key] = value;
  }
  return next;
}

/**
 * Remap Space node IDs and Agent thread IDs embedded inside an
 * `interactiveView` definition (or partial history snapshot) during copy/paste,
 * cross-Space move, or Space archive import without touching opaque state or
 * payload values.
 */
export function remapInteractiveViewIds<T>(
  raw: T,
  mappers: {
    mapNodeId?: (id: string) => string;
    mapThreadId?: (id: string) => string;
  },
): T {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const mapNodeId = mappers.mapNodeId ?? ((id: string) => id);
  const mapThreadId = mappers.mapThreadId ?? ((id: string) => id);
  const record = raw as Record<string, unknown>;
  const result: Record<string, unknown> = { ...record };

  if (typeof record.ownerThreadId === 'string') {
    result.ownerThreadId = mapThreadId(record.ownerThreadId);
  }

  if (Array.isArray(record.bindings)) {
    result.bindings = record.bindings.map((binding) => {
      if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
        return binding;
      }
      const bRec = binding as Record<string, unknown>;
      const source = bRec.source;
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return binding;
      }
      const sRec = source as Record<string, unknown>;
      if (sRec.kind === 'data-node' && typeof sRec.nodeId === 'string') {
        return {
          ...bRec,
          source: { ...sRec, nodeId: mapNodeId(sRec.nodeId) },
        };
      }
      if (Array.isArray(sRec.nodeIds)) {
        return {
          ...bRec,
          source: {
            ...sRec,
            nodeIds: sRec.nodeIds.map((id) =>
              typeof id === 'string' ? mapNodeId(id) : id,
            ),
          },
        };
      }
      return binding;
    });
  }

  if (Array.isArray(record.actions)) {
    result.actions = record.actions.map((action) => {
      if (!action || typeof action !== 'object' || Array.isArray(action)) {
        return action;
      }
      const aRec = action as Record<string, unknown>;
      if (
        aRec.params &&
        typeof aRec.params === 'object' &&
        !Array.isArray(aRec.params)
      ) {
        return {
          ...aRec,
          params: remapActionParams(
            aRec.params as Record<string, unknown>,
            mapNodeId,
            mapThreadId,
          ),
        };
      }
      return action;
    });
  }

  return result as T;
}
