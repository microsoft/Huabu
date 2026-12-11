// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  createId,
  interactiveViewDefinitionV1Schema,
  interactiveViewJsonRevision,
  interactiveViewRevision,
  parseAndNormalizeDataNodeContent,
  parseInteractiveViewActionInput,
  validateAndFormatDataNodeValue,
  validateInteractiveViewDefinitionStructure,
  validateInteractiveViewJsonBounds,
  validateInteractiveViewStateSchema,
  validateInteractiveViewState,
  VIEW_ACTION_METADATA,
  type CanvasCommand,
  type CanvasEdgeId,
  type CanvasNodeId,
  type CanvasNodeType,
  type ChatHistoryItem,
  type InteractiveViewDataNodeBindingValueV1,
  type InteractiveViewDataSnapshotV1,
  type InteractiveViewDefinitionV1,
  type InteractiveViewInvokeResponse,
  type InteractiveViewJsonValue,
  type InteractiveViewResource,
  type InteractiveViewRuntimeSnapshot,
  type ReplaceInteractiveViewDataNodeResponse,
} from '@huabu/shared';
import { nodeRevisionOf } from '@huabu/shared/canvas-engine';
import { normalizeConversationTitle } from '@huabu/shared/conversation-title';

import { dedupeDisplayLabel, toSafeFilename } from '../../utils/naming.js';
import { agenetes, INTERNAL_DRIVER_KIND } from '../agent/agenetes/drivers.js';
import { createInteractiveViewSubmission } from '../agent/agenetes/handle.js';
import {
  AgentNodeCreationError,
  agentNodeService,
  resolveAgentNodePosition,
} from '../agent/agent-node.service.js';
import {
  agentThreadResolver,
  AgentThreadResolutionError,
} from '../agent/agent-thread-resolver.js';
import {
  AgentThreadBusyError,
  agentThreadService,
  type ExternalAgentThreadTarget,
} from '../agent/agent-thread.service.js';
import { buildChatEnvelope } from '../agent/conversation/envelope.js';
import { buildHistoryFromTurns } from '../agent/conversation/transcript/history.js';
import {
  listAvailableAgentProfiles,
  SelectableAgentProfileError,
} from '../agent/selectable-agent-profile.js';
import {
  executeOnServer,
  executeOnServerAlreadyLocked,
  type InteractiveViewConflict,
} from '../canvas/canvas-executor.js';
import { publishCanvasUpdate } from '../canvas/canvas-sync.js';
import { executeSpaceQuery, SpaceQueryError } from '../canvas/space-query.js';
import { withCanvasMutex } from '../canvas/write-coordinator.js';
import { getStructuredStore, space, updateNode } from '../storage/index.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import { acquireWorkspaceOperationLease } from '../workspace.js';

import type { NodeContent } from '../storage/index.js';
import type { FastifyBaseLogger } from 'fastify';

interface StoredNode {
  id?: unknown;
  type?: unknown;
  data?: unknown;
}

export interface InteractiveViewDataConflict {
  currentRevision: string;
  currentValue: InteractiveViewJsonValue | null;
}

export type InteractiveViewServiceErrorCode =
  | 'canvas_not_found'
  | 'renderer_not_found'
  | 'invalid_owner_thread'
  | 'invalid_definition'
  | 'invalid_state'
  | 'invalid_data_value'
  | 'invalid_action_input'
  | 'view_not_found'
  | 'node_not_found'
  | 'data_node_not_found'
  | 'thread_not_found'
  | 'profile_not_found'
  | 'profile_registry_unavailable'
  | 'default_profile_unconfigured'
  | 'view_conflict'
  | 'data_node_conflict'
  | 'action_not_granted'
  | 'action_not_available'
  | 'SPACE_ACCESS_REQUIRED'
  | 'AGENT_ACCESS_REQUIRED'
  | 'thread_busy'
  | 'view_create_failed'
  | 'view_update_failed'
  | 'data_node_update_failed'
  | 'agent_create_failed';

export interface InteractiveViewInvokeGuards {
  requireWriteAccess?: () => Promise<void>;
  authorizeAgentThread?: (threadId: string) => Promise<void>;
  authorizeAgentProfile?: (profileId: string) => Promise<void>;
}

export class InteractiveViewServiceError extends Error {
  constructor(
    public readonly code: InteractiveViewServiceErrorCode,
    message: string,
    public readonly conflict?: InteractiveViewConflict,
    public readonly dataConflict?: InteractiveViewDataConflict,
  ) {
    super(message);
    this.name = 'InteractiveViewServiceError';
  }
}

async function resolveOwnerThread(
  canvasId: string,
  threadId: string,
): Promise<ExternalAgentThreadTarget | null> {
  try {
    return await agentThreadService.resolveExternalTarget(canvasId, threadId);
  } catch (error) {
    if (error instanceof AgentThreadResolutionError) {
      throw new InteractiveViewServiceError(
        'invalid_owner_thread',
        `Owner thread ${threadId} is invalid in this Canvas: ${error.message}`,
      );
    }
    throw error;
  }
}

function validateDefinition(definition: InteractiveViewDefinitionV1): void {
  const schemaIssue = validateInteractiveViewStateSchema(
    definition.state.schema,
  );
  if (schemaIssue) {
    throw new InteractiveViewServiceError('invalid_definition', schemaIssue);
  }
  const stateIssue = validateInteractiveViewState(
    definition.state.schema,
    definition.state.value,
  );
  if (stateIssue) {
    throw new InteractiveViewServiceError('invalid_state', stateIssue);
  }
  const structureIssue = validateInteractiveViewDefinitionStructure(definition);
  if (structureIssue) {
    throw new InteractiveViewServiceError(
      structureIssue.code,
      structureIssue.message,
    );
  }
}

async function buildDataNodeBindingSnapshot(
  canvasId: string,
  targetNodeId: string,
): Promise<InteractiveViewDataSnapshotV1> {
  const handle = space(canvasId);
  const canvas = await handle.read();
  if (!canvas) {
    throw new InteractiveViewServiceError(
      'canvas_not_found',
      `Canvas ${canvasId} does not exist`,
    );
  }
  const topologyNode = (canvas.state.nodes as StoredNode[]).find(
    (node) => node.id === targetNodeId,
  );
  const versioned =
    topologyNode?.type === 'data'
      ? await handle.nodes.read(targetNodeId)
      : null;
  if (!topologyNode || topologyNode.type !== 'data' || !versioned) {
    const missingValue: InteractiveViewDataNodeBindingValueV1 = {
      status: 'missing',
      nodeId: targetNodeId,
      label: null,
      value: null,
      schema: null,
      message: `Data Node "${targetNodeId}" does not exist in this Space`,
    };
    return {
      revision: interactiveViewJsonRevision(
        'missing',
        missingValue as unknown as InteractiveViewJsonValue,
      ),
      value: missingValue as unknown as InteractiveViewJsonValue,
      references: { nodeIds: [], threadIds: [] },
    };
  }

  const topologyData =
    topologyNode.data && typeof topologyNode.data === 'object'
      ? (topologyNode.data as Record<string, unknown>)
      : {};
  const label =
    typeof versioned.record.label === 'string'
      ? versioned.record.label
      : typeof topologyData.label === 'string'
        ? topologyData.label
        : null;
  const schema = versioned.record.dataSchema ?? null;
  const normalized = parseAndNormalizeDataNodeContent(
    versioned.record.content ?? '{}',
    schema,
  );
  const bindingValue: InteractiveViewDataNodeBindingValueV1 = normalized.ok
    ? {
        status: 'ready',
        nodeId: targetNodeId,
        label,
        value: normalized.value,
        schema,
      }
    : {
        status: 'invalid',
        nodeId: targetNodeId,
        label,
        value: null,
        schema,
        message: normalized.message,
      };
  return {
    revision: nodeRevisionOf(versioned.record),
    value: bindingValue as unknown as InteractiveViewJsonValue,
    references: { nodeIds: [targetNodeId], threadIds: [] },
  };
}

function resourceFromNode(
  node: StoredNode,
  record: NodeContent | null,
): InteractiveViewResource | null {
  if (node.type !== 'web' || typeof node.id !== 'string') return null;
  const data =
    node.data && typeof node.data === 'object'
      ? (node.data as Record<string, unknown>)
      : {};
  const parsed = interactiveViewDefinitionV1Schema.safeParse(
    data.interactiveView,
  );
  if (!parsed.success) return null;
  const rendererArtifact =
    typeof record?.src === 'string'
      ? record.src
      : typeof data.src === 'string'
        ? data.src
        : null;
  if (!rendererArtifact) return null;
  return {
    nodeId: node.id,
    ...(typeof data.viewKey === 'string' ? { viewKey: data.viewKey } : {}),
    rendererArtifact,
    revision: interactiveViewRevision(parsed.data),
    definition: parsed.data,
  };
}

export class InteractiveViewService {
  async list(
    canvasId: string,
    viewKey?: string,
  ): Promise<InteractiveViewResource[]> {
    const handle = space(canvasId);
    const canvas = await handle.read();
    if (!canvas) {
      throw new InteractiveViewServiceError(
        'canvas_not_found',
        `Canvas ${canvasId} does not exist`,
      );
    }
    // Every `web` node is a candidate View and each needs its record's `src`,
    // so the candidate set is the Space.
    const records = await handle.nodes.list();
    return (canvas.state.nodes as StoredNode[]).flatMap((node) => {
      const resource = resourceFromNode(
        node,
        typeof node.id === 'string'
          ? (records.get(node.id)?.record ?? null)
          : null,
      );
      if (
        !resource ||
        (viewKey !== undefined && resource.viewKey !== viewKey)
      ) {
        return [];
      }
      return [resource];
    });
  }

  async get(
    canvasId: string,
    nodeId: string,
  ): Promise<InteractiveViewResource> {
    const handle = space(canvasId);
    const canvas = await handle.read();
    if (!canvas) {
      throw new InteractiveViewServiceError(
        'canvas_not_found',
        `Canvas ${canvasId} does not exist`,
      );
    }
    const node = (canvas.state.nodes as StoredNode[]).find(
      (candidate) => candidate.id === nodeId,
    );
    const resource = node
      ? resourceFromNode(
          node,
          (await handle.nodes.read(nodeId))?.record ?? null,
        )
      : null;
    if (!resource) {
      throw new InteractiveViewServiceError(
        'view_not_found',
        `Interactive View ${nodeId} does not exist`,
      );
    }
    return resource;
  }

  async runtimeSnapshot(
    canvasId: string,
    nodeId: string,
  ): Promise<InteractiveViewRuntimeSnapshot> {
    const resource = await this.get(canvasId, nodeId);
    const data: InteractiveViewRuntimeSnapshot['data'] = {};
    for (const binding of resource.definition.bindings) {
      let value: InteractiveViewJsonValue;
      const nodeIds = new Set<string>();
      const threadIds = new Set<string>();
      if (binding.source.kind === 'data-node') {
        data[binding.bindingId] = await buildDataNodeBindingSnapshot(
          canvasId,
          binding.source.nodeId,
        );
        continue;
      }
      if (binding.source.kind === 'canvas.task-store') {
        const snapshot = await getStructuredStore()
          .space(canvasId)
          .tasks.read();
        const runs = [...snapshot.runs]
          .sort((left, right) => right.createdAt - left.createdAt)
          .slice(0, binding.source.recentRunLimit);
        value = {
          tasks: snapshot.tasks.map((task) => ({
            taskId: task.taskId,
            goal: task.goal,
            defaultRootProfileId: task.defaultRootProfileId,
            anchorNodeId: task.anchorNodeId,
            createdAt: task.createdAt,
          })),
          runs: runs.map((run) => ({
            runId: run.runId,
            taskId: run.taskId,
            goal: run.goalSnapshot,
            rootProfileId: run.rootProfileIdSnapshot,
            status: run.status,
            ...(run.rootNodeId ? { rootNodeId: run.rootNodeId } : {}),
            ...(run.rootThreadId ? { rootThreadId: run.rootThreadId } : {}),
            createdAt: run.createdAt,
            ...(run.startedAt ? { startedAt: run.startedAt } : {}),
            ...(run.completion ? { completion: run.completion } : {}),
          })),
        };
        for (const task of snapshot.tasks) {
          if (task.anchorNodeId) nodeIds.add(task.anchorNodeId);
        }
        for (const run of runs) {
          if (run.rootNodeId) nodeIds.add(run.rootNodeId);
          if (run.rootThreadId) threadIds.add(run.rootThreadId);
        }
      } else {
        const canvas = await space(canvasId).read();
        if (!canvas) {
          throw new InteractiveViewServiceError(
            'canvas_not_found',
            `Canvas ${canvasId} does not exist`,
          );
        }
        const requested = new Set(binding.source.nodeIds);
        value = (canvas.state.nodes as StoredNode[]).flatMap((node) => {
          if (typeof node.id !== 'string' || !requested.has(node.id)) return [];
          const nodeData =
            node.data && typeof node.data === 'object'
              ? (node.data as Record<string, unknown>)
              : {};
          nodeIds.add(node.id);
          if (typeof nodeData.threadId === 'string') {
            threadIds.add(nodeData.threadId);
          }
          return [
            {
              nodeId: node.id,
              type: typeof node.type === 'string' ? node.type : 'unknown',
              ...(typeof nodeData.label === 'string'
                ? { label: nodeData.label }
                : {}),
              ...(typeof nodeData.summary === 'string'
                ? { summary: nodeData.summary }
                : {}),
              ...(typeof nodeData.threadId === 'string'
                ? { threadId: nodeData.threadId }
                : {}),
            },
          ];
        });
      }
      data[binding.bindingId] = {
        revision: interactiveViewJsonRevision('binding', value),
        value,
        references: {
          nodeIds: [...nodeIds],
          threadIds: [...threadIds],
        },
      };
    }
    return { resource, data };
  }

  async replaceState(
    canvasId: string,
    nodeId: string,
    revision: string,
    value: InteractiveViewJsonValue,
    actor: 'host-bridge' | 'trusted-agent',
  ): Promise<InteractiveViewResource> {
    const current = await this.get(canvasId, nodeId);
    if (
      actor === 'host-bridge' &&
      !current.definition.actions.some(
        (action) => action.kind === 'state.replace',
      )
    ) {
      throw new InteractiveViewServiceError(
        'action_not_granted',
        'State replacement is not granted to this View',
      );
    }
    const stateIssue = validateInteractiveViewState(
      current.definition.state.schema,
      value,
    );
    if (stateIssue) {
      throw new InteractiveViewServiceError('invalid_state', stateIssue);
    }
    const nextDefinition: InteractiveViewDefinitionV1 = {
      ...current.definition,
      state: {
        ...current.definition.state,
        value,
      },
    };
    validateDefinition(nextDefinition);

    const output = await executeOnServer({
      canvasId,
      commands: [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            {
              nodeId: nodeId as CanvasNodeId,
              patch: { interactiveView: nextDefinition },
              expectViewRev: revision,
            },
          ],
        },
      ],
      originator: { source: 'ui' },
    });
    const conflict = output.viewConflicts?.[0];
    if (conflict) {
      throw new InteractiveViewServiceError(
        'view_conflict',
        'Interactive View changed since it was loaded',
        conflict,
      );
    }
    if (!output.results[0]?.applied) {
      throw new InteractiveViewServiceError(
        'view_update_failed',
        output.results[0]?.reason ?? 'Interactive View update was rejected',
      );
    }
    return this.get(canvasId, nodeId);
  }

  async replaceDataNodeBinding(
    canvasId: string,
    nodeId: string,
    bindingId: string,
    revision: string,
    value: InteractiveViewJsonValue,
    actor: 'host-bridge' | 'trusted-agent',
  ): Promise<ReplaceInteractiveViewDataNodeResponse> {
    const view = await this.get(canvasId, nodeId);
    if (
      actor === 'host-bridge' &&
      !view.definition.actions.some((action) => {
        if (action.kind !== 'data.replace') return false;
        const grantedBindingId =
          action.bindingId ??
          (typeof action.params?.['bindingId'] === 'string'
            ? action.params['bindingId']
            : undefined);
        return grantedBindingId === bindingId;
      })
    ) {
      throw new InteractiveViewServiceError(
        'action_not_granted',
        `Data replacement on binding "${bindingId}" is not granted to this View`,
      );
    }
    const binding = view.definition.bindings.find(
      (candidate) => candidate.bindingId === bindingId,
    );
    if (!binding || binding.source.kind !== 'data-node') {
      throw new InteractiveViewServiceError(
        'action_not_available',
        `Binding "${bindingId}" is not a data-node binding`,
      );
    }
    const targetNodeId = binding.source.nodeId;
    const handle = space(canvasId);
    const canvas = await handle.read();
    if (!canvas) {
      throw new InteractiveViewServiceError(
        'canvas_not_found',
        `Canvas ${canvasId} does not exist`,
      );
    }
    const topologyNode = (canvas.state.nodes as StoredNode[]).find(
      (candidate) => candidate.id === targetNodeId,
    );
    if (!topologyNode || topologyNode.type !== 'data') {
      throw new InteractiveViewServiceError(
        'data_node_not_found',
        `Bound Data Node "${targetNodeId}" does not exist in this Space`,
      );
    }

    const outcome = await updateNode(handle.nodes, targetNodeId, {
      expectRev: revision,
      apply: (existing) => {
        const normalized = validateAndFormatDataNodeValue(
          value,
          existing?.dataSchema,
        );
        if (!normalized.ok) {
          throw new InteractiveViewServiceError(
            'invalid_data_value',
            normalized.message,
          );
        }
        return {
          ...(existing ?? {
            nodeId: targetNodeId,
            type: 'data',
            label:
              (topologyNode.data as { label?: string | null } | undefined)
                ?.label ?? null,
          }),
          nodeId: targetNodeId,
          type: 'data',
          content: normalized.formatted,
        };
      },
    });

    if (outcome.status === 'rev-conflict') {
      const currentVersioned = await handle.nodes.read(targetNodeId);
      const currentParsed = currentVersioned
        ? parseAndNormalizeDataNodeContent(
            currentVersioned.record.content ?? '{}',
            currentVersioned.record.dataSchema,
          )
        : null;
      throw new InteractiveViewServiceError(
        'data_node_conflict',
        `Bound Data Node "${targetNodeId}" changed since it was loaded`,
        undefined,
        {
          currentRevision: outcome.currentRev,
          currentValue:
            currentParsed && currentParsed.ok ? currentParsed.value : null,
        },
      );
    }
    if (outcome.status === 'skipped-deleted') {
      throw new InteractiveViewServiceError(
        'data_node_not_found',
        `Bound Data Node "${targetNodeId}" does not exist in this Space`,
      );
    }
    if (outcome.status === 'rejected') {
      throw new InteractiveViewServiceError(
        'data_node_update_failed',
        `Bound Data Node "${targetNodeId}" could not be updated`,
      );
    }

    publishCanvasUpdate(canvasId, {
      type: 'invalidate',
      data: { nodeIds: [targetNodeId] },
    });

    const snapshot = await buildDataNodeBindingSnapshot(canvasId, targetNodeId);
    return {
      bindingId,
      nodeId: targetNodeId,
      snapshot,
    };
  }

  private async deliverAgentEventToThread(options: {
    canvasId: string;
    nodeId: string;
    actionId: string;
    targetThreadId: string;
    input: InteractiveViewJsonValue | undefined;
    viewRevision: string;
    logger: FastifyBaseLogger;
    guards?: InteractiveViewInvokeGuards;
  }): Promise<void> {
    const {
      canvasId,
      nodeId,
      actionId,
      targetThreadId,
      input,
      viewRevision,
      logger,
      guards,
    } = options;
    const ownerTarget = await resolveOwnerThread(canvasId, targetThreadId);
    if (!ownerTarget) {
      throw new InteractiveViewServiceError(
        'invalid_owner_thread',
        `Owner thread ${targetThreadId} is not an external Agent thread in this Canvas`,
      );
    }
    await guards?.authorizeAgentThread?.(targetThreadId);
    const event = {
      protocolVersion: 1 as const,
      nodeId,
      actionId,
      ...(input !== undefined ? { input } : {}),
      viewRevision,
    };
    const envelope = {
      user: {
        text: `Interactive View action: ${actionId}`,
        attachments: [],
      },
      skills: { invokedIds: [], resolved: [] },
      focus: {
        selection: {
          refs: [],
          selectedIds: [],
          imageAttachments: [],
          snapshotAttachments: [],
        },
        anchor: { nodeId },
      },
    };
    let invocation;
    try {
      invocation = await agentThreadService.invokeSubmission({
        threadId: targetThreadId,
        canvasId,
        content: envelope.user.text,
        mode: 'operate',
        envelope,
        submission: createInteractiveViewSubmission(event),
        requestBinding: ownerTarget.binding,
        fixedTarget: ownerTarget.fixedTarget,
        logger,
      });
    } catch (error) {
      if (error instanceof AgentThreadBusyError) {
        throw new InteractiveViewServiceError('thread_busy', error.message);
      }
      throw error;
    }
    void (async () => {
      try {
        for await (const _event of invocation.events) {
          // AgentThreadService and Agenetes persist the durable turn.
        }
      } catch (error) {
        logger.error(
          { err: error, canvasId, nodeId, actionId },
          'Interactive View Agent submission failed',
        );
      }
    })();
  }

  async submitAgentEvent(
    canvasId: string,
    nodeId: string,
    actionId: string,
    input: InteractiveViewJsonValue | undefined,
    logger: FastifyBaseLogger,
    guards?: InteractiveViewInvokeGuards,
  ): Promise<void> {
    const inputIssue =
      input === undefined ? null : validateInteractiveViewJsonBounds(input);
    if (inputIssue) {
      throw new InteractiveViewServiceError('invalid_definition', inputIssue);
    }
    const resource = await this.get(canvasId, nodeId);
    const grant = resource.definition.actions.find(
      (candidate) => candidate.actionId === actionId,
    );
    if (!grant) {
      throw new InteractiveViewServiceError(
        'action_not_granted',
        `Action "${actionId}" is not granted to this View`,
      );
    }
    if (grant.kind !== 'agent.submit') {
      throw new InteractiveViewServiceError(
        'action_not_available',
        `Action "${actionId}" is not an Agent submission`,
      );
    }
    const parsed = parseInteractiveViewActionInput(
      'agent.submit',
      input,
      grant.params,
    );
    if (!parsed.ok) {
      throw new InteractiveViewServiceError(
        'invalid_action_input',
        parsed.message,
      );
    }
    const targetThreadId = await this.resolveTargetThreadId(
      canvasId,
      nodeId,
      parsed.data.threadId,
      parsed.data.nodeId,
      resource.definition.ownerThreadId,
    );
    await this.deliverAgentEventToThread({
      canvasId,
      nodeId,
      actionId,
      targetThreadId,
      input: parsed.data.payload as InteractiveViewJsonValue | undefined,
      viewRevision: resource.revision,
      logger,
      guards,
    });
  }

  private async resolveTargetThreadId(
    canvasId: string,
    viewNodeId: string,
    explicitThreadId: string | undefined,
    explicitNodeId: string | undefined,
    fallbackOwnerThreadId: string | undefined,
  ): Promise<string> {
    if (explicitThreadId) return explicitThreadId;
    if (explicitNodeId) {
      const canvas = await space(canvasId).read();
      if (!canvas) {
        throw new InteractiveViewServiceError(
          'canvas_not_found',
          `Canvas ${canvasId} does not exist`,
        );
      }
      const targetNode = (canvas.state.nodes as StoredNode[]).find(
        (candidate) => candidate.id === explicitNodeId,
      );
      const nodeData =
        targetNode?.data && typeof targetNode.data === 'object'
          ? (targetNode.data as Record<string, unknown>)
          : {};
      if (
        !targetNode ||
        targetNode.type !== 'question' ||
        typeof nodeData['threadId'] !== 'string' ||
        nodeData['threadId'].length === 0
      ) {
        throw new InteractiveViewServiceError(
          'thread_not_found',
          `Agent Node "${explicitNodeId}" does not have an active conversation in this Space`,
        );
      }
      return nodeData['threadId'];
    }
    if (fallbackOwnerThreadId) return fallbackOwnerThreadId;
    throw new InteractiveViewServiceError(
      'invalid_owner_thread',
      `Interactive View ${viewNodeId} does not have a target Agent thread`,
    );
  }

  async invoke(
    canvasId: string,
    nodeId: string,
    actionId: string,
    runtimeInput: InteractiveViewJsonValue | undefined,
    logger: FastifyBaseLogger,
    guards?: InteractiveViewInvokeGuards,
  ): Promise<InteractiveViewInvokeResponse> {
    const inputIssue =
      runtimeInput === undefined
        ? null
        : validateInteractiveViewJsonBounds(runtimeInput);
    if (inputIssue) {
      throw new InteractiveViewServiceError('invalid_action_input', inputIssue);
    }

    const resource = await this.get(canvasId, nodeId);
    const grant = resource.definition.actions.find(
      (candidate) => candidate.actionId === actionId,
    );
    if (!grant) {
      throw new InteractiveViewServiceError(
        'action_not_granted',
        `Action "${actionId}" is not granted to this View`,
      );
    }

    const metadata = VIEW_ACTION_METADATA[grant.kind];
    if (metadata.executionLayer !== 'server') {
      throw new InteractiveViewServiceError(
        'action_not_available',
        `Action "${actionId}" (${grant.kind}) runs in the browser bridge`,
      );
    }
    if (metadata.requiredSpaceAccess === 'write') {
      await guards?.requireWriteAccess?.();
    }

    const normalizedRuntimeInput =
      grant.kind === 'data.replace' &&
      runtimeInput !== null &&
      typeof runtimeInput === 'object' &&
      !Array.isArray(runtimeInput) &&
      'bindingRevision' in runtimeInput &&
      !('revision' in runtimeInput)
        ? ({
            revision: runtimeInput['bindingRevision'] ?? null,
            value:
              'value' in runtimeInput
                ? runtimeInput['value']
                : (runtimeInput['input'] ?? null),
            ...(typeof runtimeInput['bindingId'] === 'string'
              ? { bindingId: runtimeInput['bindingId'] }
              : {}),
          } as InteractiveViewJsonValue)
        : runtimeInput;

    switch (grant.kind) {
      case 'state.replace': {
        const parsed = parseInteractiveViewActionInput(
          'state.replace',
          normalizedRuntimeInput,
          grant.params,
        );
        if (!parsed.ok) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            parsed.message,
          );
        }
        const updated = await this.replaceState(
          canvasId,
          nodeId,
          parsed.data.revision,
          parsed.data.value as InteractiveViewJsonValue,
          'host-bridge',
        );
        return {
          resource: updated,
          result: {
            revision: updated.revision,
            state: updated.definition.state.value,
          },
        };
      }

      case 'data.replace': {
        const parsed = parseInteractiveViewActionInput(
          'data.replace',
          normalizedRuntimeInput,
          grant.params,
        );
        if (!parsed.ok) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            parsed.message,
          );
        }
        const bindingId = parsed.data.bindingId ?? grant.bindingId;
        if (!bindingId) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            `Action "${actionId}" requires a bindingId`,
          );
        }
        const replaced = await this.replaceDataNodeBinding(
          canvasId,
          nodeId,
          bindingId,
          parsed.data.revision,
          parsed.data.value as InteractiveViewJsonValue,
          'host-bridge',
        );
        return {
          data: { [replaced.bindingId]: replaced.snapshot },
          mutatedNodeIds: [replaced.nodeId],
          result: {
            bindingId: replaced.bindingId,
            nodeId: replaced.nodeId,
            revision: replaced.snapshot.revision,
            value: replaced.snapshot.value,
          },
        };
      }

      case 'agent.submit': {
        const parsed = parseInteractiveViewActionInput(
          'agent.submit',
          normalizedRuntimeInput,
          grant.params,
        );
        if (!parsed.ok) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            parsed.message,
          );
        }
        const targetThreadId = await this.resolveTargetThreadId(
          canvasId,
          nodeId,
          parsed.data.threadId,
          parsed.data.nodeId,
          resource.definition.ownerThreadId,
        );
        await this.deliverAgentEventToThread({
          canvasId,
          nodeId,
          actionId,
          targetThreadId,
          input: parsed.data.payload as InteractiveViewJsonValue | undefined,
          viewRevision: resource.revision,
          logger,
          guards,
        });
        return {
          result: {
            accepted: true,
            threadId: targetThreadId,
          },
        };
      }

      case 'space.inspect-nodes': {
        const parsed = parseInteractiveViewActionInput(
          'space.inspect-nodes',
          normalizedRuntimeInput,
          grant.params,
        );
        if (!parsed.ok) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            parsed.message,
          );
        }
        try {
          const queryRes = await executeSpaceQuery(canvasId, {
            type: 'INSPECT_NODES',
            ...parsed.data,
          });
          return {
            result: JSON.parse(
              JSON.stringify({
                basis: queryRes.basis,
                ...(queryRes.result as Record<string, unknown>),
              }),
            ) as InteractiveViewJsonValue,
          };
        } catch (error) {
          if (error instanceof SpaceQueryError) {
            throw new InteractiveViewServiceError(
              error.code === 'canvas_not_found'
                ? 'canvas_not_found'
                : 'node_not_found',
              error.message,
            );
          }
          throw error;
        }
      }

      case 'space.read-node': {
        const parsed = parseInteractiveViewActionInput(
          'space.read-node',
          normalizedRuntimeInput,
          grant.params,
        );
        if (!parsed.ok) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            parsed.message,
          );
        }
        const handle = space(canvasId);
        const canvas = await handle.read();
        if (!canvas) {
          throw new InteractiveViewServiceError(
            'canvas_not_found',
            `Canvas ${canvasId} does not exist`,
          );
        }
        const targetNode = (canvas.state.nodes as StoredNode[]).find(
          (candidate) => candidate.id === parsed.data.nodeId,
        );
        if (!targetNode || typeof targetNode.type !== 'string') {
          throw new InteractiveViewServiceError(
            'node_not_found',
            `Node "${parsed.data.nodeId}" does not exist in this Space`,
          );
        }
        const nodeType = targetNode.type as CanvasNodeType;
        if (
          parsed.data.nodeTypes &&
          !parsed.data.nodeTypes.includes(nodeType)
        ) {
          throw new InteractiveViewServiceError(
            'action_not_granted',
            `Reading "${nodeType}" nodes is not permitted by action "${actionId}"`,
          );
        }

        const topologyData =
          targetNode.data && typeof targetNode.data === 'object'
            ? (targetNode.data as Record<string, unknown>)
            : {};
        const versioned = await handle.nodes.read(parsed.data.nodeId);
        const record = versioned?.record ?? null;
        const label =
          typeof record?.label === 'string'
            ? record.label
            : typeof topologyData['label'] === 'string'
              ? topologyData['label']
              : null;
        const content =
          typeof record?.content === 'string'
            ? record.content
            : typeof topologyData['content'] === 'string'
              ? topologyData['content']
              : '';
        const src =
          typeof record?.src === 'string'
            ? record.src
            : typeof topologyData['src'] === 'string'
              ? topologyData['src']
              : null;

        const out: Record<string, unknown> = {
          nodeId: parsed.data.nodeId,
          type: nodeType,
          label,
          rev: versioned
            ? nodeRevisionOf(versioned.record)
            : nodeRevisionOf({}),
          content,
          src,
        };
        if (record?.properties !== undefined) {
          out['properties'] = record.properties;
        }
        if (nodeType === 'data') {
          const schema = record?.dataSchema ?? null;
          const dataParsed = parseAndNormalizeDataNodeContent(content, schema);
          out['dataSchema'] = schema;
          out['value'] = dataParsed.ok ? dataParsed.value : null;
        }
        if (nodeType === 'question') {
          const threadId =
            typeof topologyData['threadId'] === 'string' &&
            topologyData['threadId'].length > 0
              ? topologyData['threadId']
              : null;
          out['threadId'] = threadId;
          out['status'] =
            typeof topologyData['status'] === 'string'
              ? topologyData['status']
              : 'idle';
          if (topologyData['agentBinding'] !== undefined) {
            out['agentBinding'] = topologyData['agentBinding'];
          }
          const includeHistory = parsed.data.includeHistory ?? true;
          if (includeHistory && threadId) {
            const namespace = canvasAcpNamespace(canvasId);
            const page = await agenetes.historyPage(namespace, threadId, {
              limit: parsed.data.historyLimit ?? 10,
              withTail: true,
            });
            const driverRecord = await agenetes.record(namespace, threadId);
            const recoverInternalToolNames =
              driverRecord?.spec.kind === INTERNAL_DRIVER_KIND;
            const turns = page.groups.map((group) => {
              const messages: ChatHistoryItem[] = [];
              group.turns.forEach((turn, index) => {
                buildHistoryFromTurns([turn], messages, {
                  recoverInternalToolNames,
                  ...(!turn.isIncomplete && group.turnRefs?.[index]
                    ? { detailLevel: 'summary', turnRef: group.turnRefs[index] }
                    : {}),
                  ...(index === group.activeTurnIndex &&
                  agentThreadService.isActive(threadId, canvasId)
                    ? { activeTurnIndex: 0 }
                    : {}),
                });
              });
              return {
                id: group.id,
                ...(group.isActive ? { active: true } : {}),
                messages,
              };
            });
            out['turns'] = turns;
            out['hasMoreHistory'] = page.hasMore;
          }
        }
        return {
          result: JSON.parse(JSON.stringify(out)) as InteractiveViewJsonValue,
        };
      }

      case 'agent.list-profiles': {
        const parsed = parseInteractiveViewActionInput(
          'agent.list-profiles',
          normalizedRuntimeInput,
          grant.params,
        );
        if (!parsed.ok) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            parsed.message,
          );
        }
        try {
          const profiles = await listAvailableAgentProfiles(
            undefined,
            parsed.data.discover
              ? {
                  includeBuiltinCapabilities: true,
                  discover: true,
                  logger,
                }
              : undefined,
          );
          return {
            result: {
              profiles: JSON.parse(
                JSON.stringify(profiles),
              ) as InteractiveViewJsonValue,
            },
          };
        } catch (error) {
          if (
            error instanceof SelectableAgentProfileError &&
            error.code === 'registry_unavailable'
          ) {
            throw new InteractiveViewServiceError(
              'profile_registry_unavailable',
              error.message,
            );
          }
          throw error;
        }
      }

      case 'agent.prompt': {
        const parsed = parseInteractiveViewActionInput(
          'agent.prompt',
          normalizedRuntimeInput,
          grant.params,
        );
        if (!parsed.ok) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            parsed.message,
          );
        }
        const resolvedThreadId = await this.resolveTargetThreadId(
          canvasId,
          nodeId,
          parsed.data.threadId,
          parsed.data.nodeId,
          undefined,
        );
        let fixedTarget;
        let target;
        try {
          fixedTarget = await agentThreadService.resolveFixedTarget(
            canvasId,
            resolvedThreadId,
          );
          target =
            fixedTarget ??
            (await agentThreadResolver.resolveAgentNode(
              canvasId,
              resolvedThreadId,
            ));
        } catch (error) {
          if (error instanceof AgentThreadResolutionError) {
            throw new InteractiveViewServiceError(
              error.code === 'canvas_not_found'
                ? 'canvas_not_found'
                : 'invalid_owner_thread',
              error.message,
            );
          }
          throw error;
        }
        if (!target) {
          throw new InteractiveViewServiceError(
            'thread_not_found',
            `No Agent Node exists for thread "${resolvedThreadId}" in this Space`,
          );
        }
        await guards?.authorizeAgentThread?.(resolvedThreadId);

        const envelope = () =>
          buildChatEnvelope({
            content: parsed.data.prompt,
            anchorNodeId: target.nodeId,
            canvasId,
            logger,
          });
        let invocation;
        try {
          invocation = await agentThreadService.invoke({
            threadId: resolvedThreadId,
            canvasId,
            content: parsed.data.prompt,
            mode: 'operate',
            envelope,
            fixedTarget,
            agentTarget: target,
            logger,
          });
        } catch (error) {
          if (error instanceof AgentThreadBusyError) {
            throw new InteractiveViewServiceError('thread_busy', error.message);
          }
          throw error;
        }
        void (async () => {
          try {
            for await (const _event of invocation.events) {
              // Persisted by AgentThreadService and Agenetes.
            }
          } catch (error) {
            logger.error(
              {
                err: error,
                canvasId,
                nodeId,
                actionId,
                threadId: resolvedThreadId,
              },
              'Interactive View agent.prompt turn failed',
            );
          }
        })();
        return {
          result: {
            accepted: true,
            threadId: resolvedThreadId,
            nodeId: target.nodeId,
          },
        };
      }

      case 'agent.create': {
        const parsed = parseInteractiveViewActionInput(
          'agent.create',
          normalizedRuntimeInput,
          grant.params,
        );
        if (!parsed.ok) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            parsed.message,
          );
        }
        let requestedProfileId = parsed.data.profileId;
        if (parsed.data.allowedProfileIds) {
          if (
            requestedProfileId &&
            !parsed.data.allowedProfileIds.includes(requestedProfileId)
          ) {
            throw new InteractiveViewServiceError(
              'action_not_granted',
              `Agent Profile "${requestedProfileId}" is not permitted by action "${actionId}"`,
            );
          }
          requestedProfileId ??= parsed.data.allowedProfileIds[0];
        }
        if (requestedProfileId) {
          await guards?.authorizeAgentProfile?.(requestedProfileId);
        }

        const shouldStart = parsed.data.start ?? Boolean(parsed.data.prompt);
        if (shouldStart && !parsed.data.prompt) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            'prompt is required when starting a created Agent',
          );
        }
        if (!shouldStart && parsed.data.prompt) {
          throw new InteractiveViewServiceError(
            'invalid_action_input',
            'prompt must be omitted when start is false',
          );
        }

        if (
          parsed.data.connectFromNodeIds &&
          parsed.data.connectFromNodeIds.length > 0
        ) {
          const canvas = await space(canvasId).read();
          if (!canvas) {
            throw new InteractiveViewServiceError(
              'canvas_not_found',
              `Canvas ${canvasId} does not exist`,
            );
          }
          const existingIds = new Set(
            (canvas.state.nodes as StoredNode[]).map((node) => node.id),
          );
          for (const sourceId of parsed.data.connectFromNodeIds) {
            if (!existingIds.has(sourceId)) {
              throw new InteractiveViewServiceError(
                'node_not_found',
                `Node "${sourceId}" does not exist in this Space`,
              );
            }
          }
        }

        let parentNodeId: CanvasNodeId | undefined;
        if (parsed.data.parentThreadId) {
          try {
            parentNodeId =
              (await agentThreadResolver.resolveAgentNodeId(
                canvasId,
                parsed.data.parentThreadId,
              )) ?? undefined;
          } catch {
            parentNodeId = undefined;
          }
        }

        let position;
        try {
          position =
            parsed.data.position ??
            (await resolveAgentNodePosition(canvasId, parentNodeId));
        } catch (error) {
          if (
            error instanceof AgentNodeCreationError &&
            error.code === 'canvas_not_found'
          ) {
            throw new InteractiveViewServiceError(
              'canvas_not_found',
              error.message,
            );
          }
          throw error;
        }

        let created;
        try {
          created = await agentNodeService.create({
            canvasId,
            profileId: requestedProfileId,
            position,
            ...(parentNodeId
              ? {
                  anchor: {
                    kind: 'delegated' as const,
                    parentAgentNodeId: parentNodeId,
                  },
                }
              : {}),
            launchOverrides: {
              ...(parsed.data.workingDirPath !== undefined
                ? { workingDirPath: parsed.data.workingDirPath }
                : {}),
              ...(parsed.data.additionalInitialPreamble !== undefined
                ? {
                    additionalInitialPreamble:
                      parsed.data.additionalInitialPreamble,
                  }
                : {}),
              ...(parsed.data.model !== undefined
                ? { model: parsed.data.model }
                : {}),
              ...(parsed.data.thoughtLevel !== undefined
                ? { thoughtLevel: parsed.data.thoughtLevel }
                : {}),
            },
          });
        } catch (error) {
          if (error instanceof AgentNodeCreationError) {
            if (error.code === 'canvas_not_found') {
              throw new InteractiveViewServiceError(
                'canvas_not_found',
                error.message,
              );
            }
            if (error.code === 'profile_registry_unavailable') {
              throw new InteractiveViewServiceError(
                'profile_registry_unavailable',
                error.message,
              );
            }
            if (error.code === 'default_profile_unconfigured') {
              throw new InteractiveViewServiceError(
                'default_profile_unconfigured',
                error.message,
              );
            }
            if (error.code === 'profile_not_selectable') {
              throw new InteractiveViewServiceError(
                'profile_not_found',
                requestedProfileId
                  ? `Agent Profile ${requestedProfileId} is unavailable.`
                  : error.message,
              );
            }
            throw new InteractiveViewServiceError(
              'invalid_action_input',
              error.message,
            );
          }
          throw error;
        }

        const normalizedLabel = parsed.data.label
          ? (normalizeConversationTitle(parsed.data.label) ??
            parsed.data.label.trim())
          : null;
        const uniqueConnectSources =
          parsed.data.connectFromNodeIds &&
          parsed.data.connectFromNodeIds.length > 0
            ? [...new Set(parsed.data.connectFromNodeIds)]
            : [];
        if (
          parsed.data.parentId ||
          normalizedLabel ||
          uniqueConnectSources.length > 0
        ) {
          const lease = acquireWorkspaceOperationLease();
          try {
            await withCanvasMutex(canvasId, async () => {
              const postCreateCommands: CanvasCommand[] = [];
              if (parsed.data.parentId) {
                postCreateCommands.push({
                  type: 'SET_NODE_PARENT',
                  nodeIds: [created.nodeId],
                  parentId: parsed.data.parentId as CanvasNodeId,
                });
                if (parsed.data.position) {
                  postCreateCommands.push({
                    type: 'SET_NODE_GEOMETRY',
                    items: [
                      {
                        nodeId: created.nodeId,
                        position: parsed.data.position,
                      },
                    ],
                  });
                }
              }
              if (normalizedLabel) {
                const records = await space(canvasId).nodes.list();
                const taken = [...records]
                  .filter(([id]) => id !== created.nodeId)
                  .map(([id, snapshot]) => {
                    const existingLabel =
                      typeof snapshot.record.label === 'string' &&
                      snapshot.record.label.trim().length > 0
                        ? snapshot.record.label
                        : null;
                    return toSafeFilename(existingLabel, id);
                  });
                const resolvedLabel = dedupeDisplayLabel(
                  normalizedLabel,
                  created.nodeId,
                  taken,
                );
                postCreateCommands.push({
                  type: 'MERGE_NODE_DATA',
                  patches: [
                    {
                      nodeId: created.nodeId,
                      patch: {
                        label: resolvedLabel,
                        labelSource: 'user',
                      },
                    },
                  ],
                });
              }
              if (uniqueConnectSources.length > 0) {
                postCreateCommands.push({
                  type: 'CONNECT_NODES',
                  edges: uniqueConnectSources.map((sourceId) => ({
                    id: createId('edge') as CanvasEdgeId,
                    source: sourceId as CanvasNodeId,
                    target: created.nodeId,
                  })),
                });
              }
              await executeOnServerAlreadyLocked({
                canvasId,
                commands: postCreateCommands,
                originator: { source: 'ui' },
              });
            });
          } finally {
            lease.release();
          }
          if (normalizedLabel) {
            publishCanvasUpdate(canvasId, {
              type: 'invalidate',
              data: { conversationTitleThreadId: created.threadId },
            });
          }
        }

        if (shouldStart && parsed.data.prompt) {
          const initialPrompt = parsed.data.prompt;
          const target = await agentThreadService.resolveFixedTarget(
            canvasId,
            created.threadId,
          );
          if (!target) {
            throw new InteractiveViewServiceError(
              'agent_create_failed',
              `Agent ${created.nodeId} was created, but its conversation could not be resolved`,
            );
          }
          const envelope = () =>
            buildChatEnvelope({
              content: initialPrompt,
              anchorNodeId: target.nodeId,
              canvasId,
              logger,
            });
          let invocation;
          try {
            invocation = await agentThreadService.invoke({
              threadId: created.threadId,
              canvasId,
              content: initialPrompt,
              mode: 'operate',
              envelope,
              fixedTarget: target,
              logger,
            });
          } catch (error) {
            if (error instanceof AgentThreadBusyError) {
              throw new InteractiveViewServiceError(
                'thread_busy',
                error.message,
              );
            }
            throw error;
          }
          void (async () => {
            try {
              for await (const _event of invocation.events) {
                // Persisted by AgentThreadService and Agenetes.
              }
            } catch (error) {
              logger.error(
                {
                  err: error,
                  canvasId,
                  nodeId: created.nodeId,
                  threadId: created.threadId,
                },
                'Interactive View created Agent initial turn failed',
              );
            }
          })();
        }

        return {
          mutatedNodeIds: [created.nodeId],
          result: {
            nodeId: created.nodeId,
            threadId: created.threadId,
            profileId: created.profileId,
            ...(created.model ? { model: created.model } : {}),
            ...(created.thoughtLevel
              ? { thoughtLevel: created.thoughtLevel }
              : {}),
            started: shouldStart,
          },
        };
      }

      default:
        throw new InteractiveViewServiceError(
          'action_not_available',
          `Action "${actionId}" (${grant.kind}) is not supported on the server`,
        );
    }
  }
}

export const interactiveViewService = new InteractiveViewService();
