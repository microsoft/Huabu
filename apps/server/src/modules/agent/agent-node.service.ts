// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { getAgentProfileRegistry } from '@agenetes/agentlet-host';

import {
  buildAcpSessionSelectors,
  createId,
  getDefaultAgentIcon,
  HUABU_AGENT_PROFILE_ID,
  REASONING_EFFORT_VALUES,
  readAgentIcon,
  type AgentBinding,
  type AgentLaunchOverrides,
  type CanvasCommand,
  type CanvasNodeId,
  type Point,
} from '@huabu/shared';

import {
  profileSessionMetaSnapshot,
  readProfileObservation,
} from './acp/profile-capabilities.js';
import {
  InvalidAgentLaunchOverridesError,
  parseAgentLaunchOverrides,
} from './agent-launch-overrides.js';
import { getLLMConfig, getModelsForProviderLive } from './llm.js';
import {
  getFirstSelectableAgentProfileId,
  requireSelectableAgentProfile,
  SelectableAgentProfileError,
  type AgentProfileRegistryPort,
  type SelectableAgentProfile,
} from './selectable-agent-profile.js';
import { getLogger } from '../../utils/logger.js';
import { executeOnServer } from '../canvas/canvas-executor.js';
import { buildSpatialBundle } from '../canvas/canvas-spatial.js';
import { space } from '../storage/index.js';

import type { ExecuteOnServerOutput } from '../canvas/canvas-executor.js';

const logger = getLogger('agent-node-service');

type AgentNodeAnchor =
  | { kind: 'task-root'; taskNoteNodeId: CanvasNodeId }
  | { kind: 'delegated'; parentAgentNodeId: CanvasNodeId };

export interface CreateAgentNodeInput {
  canvasId: string;
  profileId?: string;
  position: Point;
  anchor?: AgentNodeAnchor;
  launchOverrides?: AgentLaunchOverrides;
  /**
   * Ids chosen by a caller that must be able to repeat the call, such as the
   * Space Assistant resuming after a restart. When a node with `nodeId`
   * already exists the call changes nothing and reports it.
   */
  nodeId?: CanvasNodeId;
  threadId?: string;
  /** Title shown until the conversation names itself. */
  label?: string;
  /** How the node's conversation starts; Agent Nodes default to `ask`. */
  agentMode?: 'ask' | 'operate';
}

export interface CreateAgentNodeResult {
  canvasId: string;
  nodeId: CanvasNodeId;
  threadId: string;
  profileId: string;
  model?: string;
  thoughtLevel?: string;
  parentConnection: 'not_requested' | 'connected' | 'failed';
  /** True when `input.nodeId` named a node that was already there. */
  existed?: boolean;
}

export type AgentNodeCreationErrorCode =
  | 'canvas_not_found'
  | 'profile_registry_unavailable'
  | 'profile_not_selectable'
  | 'default_profile_unconfigured'
  | 'anchor_not_found'
  | 'invalid_anchor'
  | 'invalid_position'
  | 'invalid_launch_overrides'
  | 'node_creation_failed'
  | 'lineage_edge_failed';

export class AgentNodeCreationError extends Error {
  constructor(
    public readonly code: AgentNodeCreationErrorCode,
    message: string,
    public readonly createdNodeId?: CanvasNodeId,
    public readonly createdThreadId?: string,
  ) {
    super(message);
    this.name = 'AgentNodeCreationError';
  }
}

interface StoredNode {
  id: string;
  type?: string;
  data?: { threadId?: unknown; agentBinding?: unknown };
}

interface AgentNodeServiceDependencies {
  getProfileRegistry: () => AgentProfileRegistryPort | null;
  getFallbackProfileId?: () => Promise<string | null>;
  validateLaunchOverrides?: (
    profileId: string,
    overrides: AgentLaunchOverrides,
  ) => Promise<void>;
  readCanvasNodes: (canvasId: string) => Promise<StoredNode[] | null>;
  execute: (input: {
    canvasId: string;
    commands: readonly CanvasCommand[];
    originator: { source: 'system' };
  }) => Promise<ExecuteOnServerOutput>;
}

async function defaultReadCanvasNodes(
  canvasId: string,
): Promise<StoredNode[] | null> {
  const canvas = await space(canvasId).read();
  if (!canvas) return null;
  return canvas.state.nodes as StoredNode[];
}

async function defaultValidateLaunchOverrides(
  profileId: string,
  overrides: AgentLaunchOverrides,
): Promise<void> {
  if (!overrides.model && !overrides.thoughtLevel) return;

  if (profileId === HUABU_AGENT_PROFILE_ID) {
    if (overrides.model) {
      const cfg = await getLLMConfig();
      if (cfg.provider) {
        const models = await getModelsForProviderLive(cfg.provider);
        if (
          models.length > 0 &&
          !models.some((entry) => entry.id === overrides.model)
        ) {
          throw new AgentNodeCreationError(
            'invalid_launch_overrides',
            `Model "${overrides.model}" is not available for Profile "${profileId}". Inspect available models via agent profiles.`,
          );
        }
      }
    }
    return;
  }

  const stored = await getAgentProfileRegistry()?.getProfile(profileId);
  if (!stored) return;
  const observation = readProfileObservation(stored);
  if (!observation || (observation.metaUpdatedAt ?? 0) <= 0) return;

  const selectors = buildAcpSessionSelectors(
    profileSessionMetaSnapshot(stored, observation),
  );
  if (overrides.model) {
    const modelSelector = selectors.find(
      (s) =>
        s.kind === 'select' &&
        (s.category === 'model' || s.id.toLowerCase() === 'model'),
    );
    if (
      modelSelector &&
      modelSelector.options.length > 0 &&
      !modelSelector.options.some((opt) => opt.value === overrides.model)
    ) {
      throw new AgentNodeCreationError(
        'invalid_launch_overrides',
        `Model "${overrides.model}" is not advertised by Agent Profile "${profileId}". Inspect available models via agent profiles --discover.`,
      );
    }
  }
  if (overrides.thoughtLevel) {
    const thoughtSelector = selectors.find(
      (s) =>
        s.kind === 'select' &&
        (s.category === 'thought_level' ||
          s.id.toLowerCase() === 'thought_level'),
    );
    if (
      thoughtSelector &&
      thoughtSelector.options.length > 0 &&
      !thoughtSelector.options.some(
        (opt) => opt.value === overrides.thoughtLevel,
      )
    ) {
      throw new AgentNodeCreationError(
        'invalid_launch_overrides',
        `thoughtLevel "${overrides.thoughtLevel}" is not advertised by Agent Profile "${profileId}". Inspect available choices via agent profiles --discover.`,
      );
    }
  }
}

const DEFAULT_DEPENDENCIES: AgentNodeServiceDependencies = {
  getProfileRegistry: () => null,
  getFallbackProfileId: getFirstSelectableAgentProfileId,
  validateLaunchOverrides: defaultValidateLaunchOverrides,
  readCanvasNodes: defaultReadCanvasNodes,
  execute: executeOnServer,
};

function validatePosition(position: Point): void {
  if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
    throw new AgentNodeCreationError(
      'invalid_position',
      'Agent Node position must contain finite coordinates',
    );
  }
}

function anchorNodeId(anchor: AgentNodeAnchor): CanvasNodeId {
  return anchor.kind === 'task-root'
    ? anchor.taskNoteNodeId
    : anchor.parentAgentNodeId;
}

function resolveAnchor(
  nodes: readonly StoredNode[],
  anchor: AgentNodeAnchor | undefined,
): CanvasNodeId | undefined {
  if (!anchor) return undefined;
  const nodeId = anchorNodeId(anchor);
  const node = nodes.find((candidate) => candidate.id === nodeId);
  if (!node) {
    if (anchor.kind === 'delegated') return undefined;
    throw new AgentNodeCreationError(
      'anchor_not_found',
      `Agent Node anchor ${nodeId} does not exist`,
    );
  }
  const expectedType = anchor.kind === 'task-root' ? 'note' : 'question';
  if (node.type !== expectedType) {
    if (anchor.kind === 'delegated') return undefined;
    throw new AgentNodeCreationError(
      'invalid_anchor',
      `${anchor.kind} Agent Node anchor must be a ${expectedType} node`,
    );
  }
  if (
    anchor.kind === 'delegated' &&
    (typeof node.data?.threadId !== 'string' || node.data.threadId.length === 0)
  ) {
    return undefined;
  }
  return nodeId;
}

export async function resolveAgentNodePosition(
  canvasId: string,
  parentNodeId?: CanvasNodeId,
): Promise<Point> {
  const canvas = await space(canvasId).read();
  if (!canvas) {
    throw new AgentNodeCreationError(
      'canvas_not_found',
      `Canvas ${canvasId} does not exist`,
    );
  }
  const bundle = buildSpatialBundle(canvas);
  if (parentNodeId) {
    const parent = bundle.spatialById.get(parentNodeId);
    if (parent) {
      return {
        x: parent.rect.x + parent.rect.width + 120,
        y: parent.rect.y,
      };
    }
  }
  let right = -120;
  for (const node of bundle.spatialById.values()) {
    right = Math.max(right, node.rect.x + node.rect.width);
  }
  return { x: right + 120, y: 0 };
}

export class AgentNodeService {
  constructor(
    private readonly dependencies: AgentNodeServiceDependencies = DEFAULT_DEPENDENCIES,
  ) {}

  async create(input: CreateAgentNodeInput): Promise<CreateAgentNodeResult> {
    validatePosition(input.position);
    let launchOverrides: AgentLaunchOverrides | undefined;
    try {
      launchOverrides = parseAgentLaunchOverrides(input.launchOverrides);
    } catch (error) {
      if (error instanceof InvalidAgentLaunchOverridesError) {
        throw new AgentNodeCreationError(
          'invalid_launch_overrides',
          error.message,
        );
      }
      throw error;
    }

    const nodes = await this.dependencies.readCanvasNodes(input.canvasId);
    if (!nodes) {
      throw new AgentNodeCreationError(
        'canvas_not_found',
        `Canvas ${input.canvasId} does not exist`,
      );
    }
    // A node under a given id is made once: a repeat finds it as it is, before
    // anything about its Agent is checked, so a device that is offline now does
    // not turn a repeat of what was already done into a failure.
    const existing = input.nodeId
      ? nodes.find((node) => node.id === input.nodeId)
      : undefined;
    if (existing) {
      const binding = existing.data?.agentBinding as
        | { kind?: string; profileId?: string }
        | undefined;
      return {
        canvasId: input.canvasId,
        nodeId: existing.id as CanvasNodeId,
        threadId:
          typeof existing.data?.threadId === 'string'
            ? existing.data.threadId
            : (input.threadId ?? ''),
        profileId:
          binding?.kind === 'external' && binding.profileId
            ? binding.profileId
            : HUABU_AGENT_PROFILE_ID,
        parentConnection: 'not_requested',
        existed: true,
      };
    }
    const sourceNodeId = resolveAnchor(nodes, input.anchor);

    const profileId =
      input.profileId ??
      (await (this.dependencies.getFallbackProfileId
        ? this.dependencies.getFallbackProfileId()
        : getFirstSelectableAgentProfileId()));
    if (!profileId) {
      throw new AgentNodeCreationError(
        'default_profile_unconfigured',
        'Connect an external Agent before creating a conversation.',
      );
    }
    let binding: AgentBinding;
    let agentIcon;
    if (profileId === HUABU_AGENT_PROFILE_ID) {
      if (launchOverrides?.workingDirPath) {
        throw new AgentNodeCreationError(
          'invalid_launch_overrides',
          'workingDirPath is not supported by the Huabu Agent Profile',
        );
      }
      if (
        launchOverrides?.thoughtLevel &&
        !(REASONING_EFFORT_VALUES as readonly string[]).includes(
          launchOverrides.thoughtLevel,
        )
      ) {
        throw new AgentNodeCreationError(
          'invalid_launch_overrides',
          `Unsupported thoughtLevel "${launchOverrides.thoughtLevel}" for the Huabu Agent Profile. Supported values: ${REASONING_EFFORT_VALUES.join(', ')}`,
        );
      }
      if (launchOverrides) {
        await this.dependencies.validateLaunchOverrides?.(
          profileId,
          launchOverrides,
        );
      }
      binding = { kind: 'internal' };
      agentIcon = getDefaultAgentIcon(profileId);
    } else {
      let profile: SelectableAgentProfile;
      try {
        const registry = this.dependencies.getProfileRegistry();
        profile = registry
          ? await requireSelectableAgentProfile(profileId, registry)
          : await requireSelectableAgentProfile(profileId);
      } catch (error) {
        if (error instanceof SelectableAgentProfileError) {
          throw new AgentNodeCreationError(
            error.code === 'registry_unavailable'
              ? 'profile_registry_unavailable'
              : 'profile_not_selectable',
            error.message,
          );
        }
        throw error;
      }
      if (launchOverrides) {
        await this.dependencies.validateLaunchOverrides?.(
          profile.id,
          launchOverrides,
        );
      }
      binding = {
        kind: 'external',
        profileId: profile.id,
        alias: profile.alias,
      };
      agentIcon = readAgentIcon(profile);
    }

    const nodeId = input.nodeId ?? (createId('node') as CanvasNodeId);
    const threadId = input.threadId ?? createId('thread');
    const output = await this.dependencies.execute({
      canvasId: input.canvasId,
      commands: [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: nodeId,
              nodeType: 'question',
              position: input.position,
              data: {
                content: '',
                threadId,
                agentBinding: binding,
                agentBindingPolicy: 'fixed',
                agentIcon,
                ...(input.agentMode ? { agentMode: input.agentMode } : {}),
                ...(input.label
                  ? { label: input.label, labelSource: 'agent' as const }
                  : {}),
                ...(launchOverrides
                  ? { agentLaunchOverrides: launchOverrides }
                  : {}),
                origin: { type: 'ai-operate' },
              },
            },
          ],
        },
      ],
      originator: { source: 'system' },
    });

    if (output.results[0]?.applied !== true) {
      throw new AgentNodeCreationError(
        'node_creation_failed',
        'Canvas rejected Agent Node creation',
      );
    }
    let parentConnection: CreateAgentNodeResult['parentConnection'] =
      input.anchor ? 'failed' : 'not_requested';
    if (sourceNodeId) {
      try {
        const edgeOutput = await this.dependencies.execute({
          canvasId: input.canvasId,
          commands: [
            {
              type: 'CONNECT_NODES',
              edges: [
                {
                  id: createId('edge'),
                  source: sourceNodeId,
                  target: nodeId,
                },
              ],
            },
          ],
          originator: { source: 'system' },
        });
        if (edgeOutput.results[0]?.applied === true) {
          parentConnection = 'connected';
        } else if (input.anchor?.kind === 'task-root') {
          throw new AgentNodeCreationError(
            'lineage_edge_failed',
            `Agent Node ${nodeId} was created but its Task lineage edge was rejected`,
            nodeId,
            threadId,
          );
        }
      } catch (error) {
        if (input.anchor?.kind === 'task-root') {
          if (error instanceof AgentNodeCreationError) throw error;
          throw new AgentNodeCreationError(
            'lineage_edge_failed',
            `Agent Node ${nodeId} was created but its Task lineage edge failed`,
            nodeId,
            threadId,
          );
        }
        logger.warn(
          { error, canvasId: input.canvasId, sourceNodeId, nodeId },
          'Agent parent connection failed after node creation',
        );
      }
    }

    return {
      canvasId: input.canvasId,
      nodeId,
      threadId,
      profileId,
      ...(launchOverrides?.model ? { model: launchOverrides.model } : {}),
      ...(launchOverrides?.thoughtLevel
        ? { thoughtLevel: launchOverrides.thoughtLevel }
        : {}),
      parentConnection,
    };
  }
}

export const agentNodeService = new AgentNodeService();
