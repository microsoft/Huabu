// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import path from 'node:path';

import { AgenetesError } from '@agenetes/runtime';

import {
  ARTIFACT_DATA_FIELDS,
  CANVAS_NODE_TYPES,
  collectMarkdownArtifactRefs,
  createId,
  markdownArtifactFields,
  parseArtifactRef,
  rewriteMarkdownArtifactRefs,
  type CanvasNodeType,
  type MoveSelectionAffectedNode,
  type MoveSelectionBody,
  type MoveSelectionErrorCode,
  type MoveSelectionErrorDetails,
  type MoveSelectionLinkedPdfPair,
  type MoveSelectionResponse,
} from '@huabu/shared';
import {
  invertDeltas,
  isChangeStale,
  type CanvasChangeRecord,
  type CanvasEdge,
  type CanvasNode,
} from '@huabu/shared/canvas-engine';

import {
  applyDeltasOnServerAlreadyLocked,
  executeOnServerAlreadyLocked,
  hydrateCanvasNodes,
  publishCanvasExecution,
  type ExecuteOnServerOutput,
} from './canvas-executor.js';
import { publishCanvasUpdate } from './canvas-sync.js';
import { hierarchyAncestors } from './space-hierarchy.js';
import {
  buildSpaceMovePlan,
  resolveSelectionClosureIds,
  SpaceMovePlanError,
  type SpaceMovePlan,
} from './space-move-plan.js';
import {
  withCanvasMutexes,
  withSpaceHierarchyLock,
} from './write-coordinator.js';
import { getLogger } from '../../utils/logger.js';
import { frozenAgentEnvironment } from '../agent/acp/reachback-env.js';
import {
  agenetes,
  EXTERNAL_DRIVER_KIND,
  INTERNAL_DRIVER_KIND,
} from '../agent/agenetes/drivers.js';
import {
  agentNodeBinding,
  AgentNodeBindingError,
} from '../agent/agent-node-binding.js';
import { agentThreadResolver } from '../agent/agent-thread-resolver.js';
import { agentThreadService } from '../agent/agent-thread.service.js';
import { InboxStore } from '../agent/inbox-store.js';
import { acquireAgentTurn } from '../agent/turn-lease.js';
import {
  createSpace,
  deleteSpace,
  getStructuredStore,
  space,
} from '../storage/index.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import { acquireWorkspaceOperationLease } from '../workspace.js';

import type { WorkloadSpec } from '@agenetes/protocol';

const log = getLogger('space-move');
const DIAGNOSTIC_CODES = new Set([
  'invalid_workload',
  'unknown_driver_kind',
  'unsupported_workload_type',
  'invalid_driver_spec',
  'invalid_driver_state',
  'invalid_driver_definition',
  'invalid_persisted_record',
  'thread_not_found',
  'invalid_host_metadata',
  'rehome_conflict',
  'rehome_unknown_outcome',
  'execution_record_missing',
  'execution_record_invalid',
  'agent_binding_conflict',
  'agent_draft_busy',
  'EACCES',
  'EPERM',
  'ENOSPC',
  'EIO',
  'ENOENT',
  'SQLITE_BUSY',
]);
const MOVE_MESSAGES: Record<MoveSelectionErrorCode, string> = {
  MOVE_SOURCE_STALE: 'Source Space changed before the move completed',
  MOVE_SOURCE_NODE_MISSING: 'The source selection was not found',
  MOVE_NODE_NOT_MOVABLE: 'The selection cannot be moved',
  MOVE_DESTINATION_MISSING: 'Destination Space was not found',
  MOVE_DESTINATION_SAME_AS_SOURCE:
    'Source and destination Spaces must be different',
  MOVE_HIERARCHY_CYCLE:
    'A child Space cannot be moved into itself or its descendants',
  MOVE_DESTINATION_CREATE_FAILED: 'The destination Space could not be created',
  MOVE_DESTINATION_CLEANUP_FAILED:
    'Destination cleanup failed. Reload both Spaces before retrying',
  MOVE_AGENT_RUNNING: 'An Agent in the selection is running or busy',
  MOVE_AGENT_TASK_OWNED: 'The selection contains an Agent owned by a Task Run',
  MOVE_AGENT_PENDING_CHANGES: 'An Agent in the selection has pending changes',
  MOVE_AGENT_HISTORY_INVALID:
    'An Agent has missing, invalid, or conflicting execution state',
  MOVE_AGENT_CLOSE_FAILED: 'An Agent runtime could not be closed',
  MOVE_AGENT_REHOME_FAILED: 'An Agent conversation could not be moved',
  MOVE_ARTIFACT_MISSING: 'A required artifact is missing',
  MOVE_DESTINATION_CONFLICT: 'The destination conflicts with the move',
  MOVE_COMPENSATION_FAILED:
    'Move compensation failed. Reload both Spaces before retrying',
  MOVE_OUTCOME_UNKNOWN:
    'The move outcome is unknown. Reload and reconcile both Spaces before retrying',
  MOVE_FAILED: 'The selection could not be moved',
};

export class SpaceMoveError extends Error {
  readonly cause?: unknown;
  readonly details?: MoveSelectionErrorDetails;

  constructor(
    readonly code: MoveSelectionErrorCode,
    readonly statusCode = 409,
    options?: { cause?: unknown; details?: MoveSelectionErrorDetails },
  ) {
    super(MOVE_MESSAGES[code]);
    this.name = 'SpaceMoveError';
    this.cause = options?.cause;
    this.details = options?.details;
  }
}

const KNOWN_NODE_TYPES = new Set<string>(CANVAS_NODE_TYPES);

function setsEqual(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

function toAffectedNode(
  node: CanvasNode,
  members: ReadonlyArray<{ canvasId: string; title: string | null }>,
): MoveSelectionAffectedNode {
  const rawLabel =
    typeof node.data?.label === 'string' ? node.data.label.trim() : '';
  const targetCanvasId =
    node.type === 'spacePreview' &&
    typeof node.data?.targetCanvasId === 'string'
      ? node.data.targetCanvasId
      : undefined;
  const targetTitle = targetCanvasId
    ? members.find((item) => item.canvasId === targetCanvasId)?.title?.trim()
    : undefined;
  return {
    nodeId: node.id,
    label: rawLabel || targetTitle || '',
    ...(node.type && KNOWN_NODE_TYPES.has(node.type)
      ? { nodeType: node.type as CanvasNodeType }
      : {}),
  };
}

function dedupeAffectedNodes(
  nodes: readonly MoveSelectionAffectedNode[],
): MoveSelectionAffectedNode[] {
  const seen = new Set<string>();
  const out: MoveSelectionAffectedNode[] = [];
  for (const node of nodes) {
    if (seen.has(node.nodeId)) continue;
    seen.add(node.nodeId);
    out.push(node);
  }
  return out;
}

function isChangeContainedInMove(
  record: CanvasChangeRecord,
  movedIds: ReadonlySet<string>,
): boolean {
  return record.revertDeltas.every((delta) => {
    switch (delta.type) {
      case 'DELETE_NODE':
        return movedIds.has(delta.node.id);
      case 'REPLACE_NODE':
        return movedIds.has(delta.prev.id);
      case 'INSERT_NODE':
        return false;
      case 'DELETE_EDGE':
      case 'INSERT_EDGE':
        return (
          movedIds.has(delta.edge.source) && movedIds.has(delta.edge.target)
        );
      case 'REPLACE_EDGE':
        return (
          movedIds.has(delta.prev.source) && movedIds.has(delta.prev.target)
        );
      default:
        return false;
    }
  });
}

function moveFailure(error: unknown): SpaceMoveError {
  if (error instanceof SpaceMoveError) return error;
  if (error instanceof AgentNodeBindingError) {
    return new SpaceMoveError('MOVE_AGENT_HISTORY_INVALID', 409, {
      cause: error,
    });
  }
  if (error instanceof AgenetesError) {
    if (error.code === 'rehome_unknown_outcome') {
      return new SpaceMoveError('MOVE_OUTCOME_UNKNOWN', 500, { cause: error });
    }
    if (error.code === 'rehome_conflict') {
      return new SpaceMoveError('MOVE_DESTINATION_CONFLICT', 409, {
        cause: error,
      });
    }
    return new SpaceMoveError('MOVE_AGENT_HISTORY_INVALID', 409, {
      cause: error,
    });
  }
  return new SpaceMoveError('MOVE_FAILED', 500, { cause: error });
}

function failureKind(error: unknown): string {
  if (error instanceof AgenetesError) return 'agenetes';
  if (error instanceof AgentNodeBindingError) return 'binding';
  if (error instanceof SpaceMoveError && error.cause !== undefined) {
    return failureKind(error.cause);
  }
  return error instanceof SpaceMoveError ? 'move' : 'unexpected';
}

function upstreamFailureCode(error: unknown): string | undefined {
  if (error instanceof SpaceMoveError) return upstreamFailureCode(error.cause);
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    DIAGNOSTIC_CODES.has(error.code)
  )
    return error.code;
  return undefined;
}

function movedWorkloadSpec(
  source: WorkloadSpec,
  destinationCanvasId: string,
): WorkloadSpec {
  const cloned =
    source.spec && typeof source.spec === 'object'
      ? structuredClone(source.spec as Record<string, unknown>)
      : source.spec;
  if (cloned && typeof cloned === 'object') {
    const spec = cloned as Record<string, unknown>;
    if (source.kind === INTERNAL_DRIVER_KIND) {
      const hostContext =
        spec.hostContext && typeof spec.hostContext === 'object'
          ? spec.hostContext
          : {};
      spec.hostContext = { ...hostContext, canvasId: destinationCanvasId };
    } else if (source.kind === EXTERNAL_DRIVER_KIND) {
      spec.env = frozenAgentEnvironment(
        spec.env && typeof spec.env === 'object' ? { ...spec.env } : {},
      );
    }
  }
  return {
    ...source,
    namespace: canvasAcpNamespace(destinationCanvasId),
    spec: cloned,
  };
}

/**
 * What the caller may do, for a host that authorizes per Space. The route has
 * already authorized the source and destination; these cover what the move
 * reaches beyond them.
 */
export interface SpaceMoveAccess {
  /** Whether the caller may read a Space whose artifact a moved node cites. */
  canRead(canvasId: string): Promise<boolean>;
  /** Moving a canonical child entry changes that child's inherited authority. */
  canManage(canvasId: string): Promise<boolean>;
  /**
   * Make the caller owner of the new destination, before any content moves,
   * so a failure here is compensated like any other.
   */
  claim(canvasId: string): Promise<void>;
}

function collectNodeArtifactRefs(
  node: CanvasNode,
  sourceCanvasId: string,
  destinationCanvasId: string,
): Array<{ owner: string; key: string }> {
  const refs: Array<{ owner: string; key: string }> = [];
  const data = (node.data ?? {}) as Record<string, unknown>;
  const pushRef = (raw: unknown) => {
    const ref = parseArtifactRef(raw);
    if (!ref) return;
    const owner = ref.canvasId ?? sourceCanvasId;
    if (owner === destinationCanvasId) return;
    refs.push({ owner, key: ref.key });
  };
  for (const field of ARTIFACT_DATA_FIELDS) {
    pushRef(data[field]);
  }
  for (const field of markdownArtifactFields({
    ...data,
    type: node.type ?? data.type,
  })) {
    const markdown = data[field];
    if (typeof markdown !== 'string') continue;
    for (const raw of collectMarkdownArtifactRefs(markdown)) {
      pushRef(raw);
    }
  }
  return refs;
}

async function findNodesWithMissingArtifacts(
  sourceCanvasId: string,
  destinationCanvasId: string,
  nodes: readonly CanvasNode[],
  access: SpaceMoveAccess | undefined,
  members: ReadonlyArray<{ canvasId: string; title: string | null }>,
): Promise<MoveSelectionAffectedNode[]> {
  const refsByNodeId = new Map<string, Array<{ owner: string; key: string }>>();
  const keysByOwner = new Map<string, Set<string>>();
  for (const node of nodes) {
    const refs = collectNodeArtifactRefs(
      node,
      sourceCanvasId,
      destinationCanvasId,
    );
    if (refs.length === 0) continue;
    refsByNodeId.set(node.id, refs);
    for (const ref of refs) {
      let keys = keysByOwner.get(ref.owner);
      if (!keys) {
        keys = new Set<string>();
        keysByOwner.set(ref.owner, keys);
      }
      keys.add(ref.key);
    }
  }
  if (keysByOwner.size === 0) return [];

  const presentByOwner = new Map<string, ReadonlySet<string>>();
  await Promise.all(
    [...keysByOwner.entries()].map(async ([owner, keys]) => {
      const readable =
        owner === sourceCanvasId || !access || (await access.canRead(owner));
      if (!readable) {
        presentByOwner.set(owner, new Set());
        return;
      }
      presentByOwner.set(
        owner,
        await space(owner).artifacts.hasMany([...keys]),
      );
    }),
  );

  return dedupeAffectedNodes(
    nodes
      .filter((node) => {
        const refs = refsByNodeId.get(node.id);
        if (!refs) return false;
        return refs.some((ref) => !presentByOwner.get(ref.owner)?.has(ref.key));
      })
      .map((node) => toAffectedNode(node, members)),
  );
}

async function cloneArtifacts(
  sourceCanvasId: string,
  destinationCanvasId: string,
  nodes: readonly CanvasNode[],
  access: SpaceMoveAccess | undefined,
  options?: { allowMissingArtifacts?: boolean },
): Promise<CanvasNode[]> {
  const destination = space(destinationCanvasId).artifacts;
  const cloned = new Map<string, string>();
  const allowMissingArtifacts = options?.allowMissingArtifacts === true;

  const cloneRef = async (raw: unknown): Promise<string | undefined> => {
    const ref = parseArtifactRef(raw);
    if (!ref) return undefined;
    const owner = ref.canvasId ?? sourceCanvasId;
    if (owner === destinationCanvasId) return ref.key;
    const cacheKey = `${owner}/${ref.key}`;
    const existing = cloned.get(cacheKey);
    if (existing) return existing;
    // A cited Space the caller may not read is as absent as a missing one.
    const readable =
      owner === sourceCanvasId || !access || (await access.canRead(owner));
    const body = readable ? await space(owner).artifacts.read(ref.key) : null;
    if (!body) {
      if (!allowMissingArtifacts) {
        throw new SpaceMoveError('MOVE_ARTIFACT_MISSING');
      }
      const unbackedKey = `${createId('artifact')}${path.extname(ref.key)}`;
      cloned.set(cacheKey, unbackedKey);
      return unbackedKey;
    }
    const key = `${createId('artifact')}${path.extname(ref.key)}`;
    await destination.put(key, body);
    cloned.set(cacheKey, key);
    return key;
  };

  return Promise.all(
    nodes.map(async (node) => {
      const data = structuredClone(
        (node.data ?? {}) as Record<string, unknown>,
      );
      for (const field of ARTIFACT_DATA_FIELDS) {
        const key = await cloneRef(data[field]);
        if (key) data[field] = key;
      }
      for (const field of markdownArtifactFields({
        ...data,
        type: node.type ?? data.type,
      })) {
        const markdown = data[field];
        if (typeof markdown !== 'string') continue;
        const rewrites = new Map<string, string>();
        await Promise.all(
          collectMarkdownArtifactRefs(markdown).map(async (raw) => {
            const key = await cloneRef(raw);
            if (key) rewrites.set(raw, key);
          }),
        );
        data[field] = rewriteMarkdownArtifactRefs(markdown, (raw) =>
          rewrites.get(raw),
        );
      }
      return { ...node, data };
    }),
  );
}

export async function moveCanvasSelection(
  sourceCanvasId: string,
  input: MoveSelectionBody,
  access?: SpaceMoveAccess,
): Promise<MoveSelectionResponse> {
  return withSpaceHierarchyLock(() =>
    moveCanvasSelectionUnlocked(
      sourceCanvasId,
      {
        ...input,
        createSourcePreview:
          input.createSourcePreview ||
          (input.destination.kind === 'new' &&
            input.destination.asChild === true),
      },
      access,
    ),
  );
}

async function moveCanvasSelectionUnlocked(
  sourceCanvasId: string,
  input: MoveSelectionBody,
  access: SpaceMoveAccess | undefined,
): Promise<MoveSelectionResponse> {
  const destinationCanvasId =
    input.destination.kind === 'existing'
      ? input.destination.canvasId
      : createId('canvas');
  if (sourceCanvasId === destinationCanvasId) {
    throw new SpaceMoveError('MOVE_DESTINATION_SAME_AS_SOURCE');
  }

  const workspaceLease = acquireWorkspaceOperationLease();
  let createdDestination = false;
  let phase = 'destination-create';
  let compensation = 'not-needed';
  try {
    const repository = getStructuredStore().spaces();
    let members = await repository.list();
    const sourceChildren = members.filter(
      (item) => item.parentSpaceId === sourceCanvasId,
    );
    return await withCanvasMutexes(
      // Disk parent updates read and rewrite the child's Space record.
      [
        sourceCanvasId,
        destinationCanvasId,
        ...sourceChildren.map((item) => item.canvasId),
      ],
      async () => {
        phase = 'validation';
        const sourceHandle = space(sourceCanvasId);
        const destinationHandle = space(destinationCanvasId);
        const [source, storedDestination, sourceRecords, destinationRecords] =
          await Promise.all([
            sourceHandle.read(),
            input.destination.kind === 'existing'
              ? destinationHandle.read()
              : null,
            sourceHandle.nodes.list(),
            input.destination.kind === 'existing'
              ? destinationHandle.nodes.list()
              : new Map(),
          ]);
        let destination = storedDestination;
        if (!source) {
          throw new SpaceMoveError('MOVE_SOURCE_NODE_MISSING', 404);
        }
        if (!destination && input.destination.kind === 'existing') {
          throw new SpaceMoveError('MOVE_DESTINATION_MISSING', 404);
        }

        const hydratedSource = hydrateCanvasNodes(
          sourceRecords,
          source.state.nodes as CanvasNode[],
        );
        const sourceEdges = (source.state.edges ?? []) as CanvasEdge[];
        const hydratedDestination = destination
          ? hydrateCanvasNodes(
              destinationRecords,
              destination.state.nodes as CanvasNode[],
            )
          : [];
        const sourceById = new Map(
          hydratedSource.map((node) => [node.id, node]),
        );

        if (
          source.version !== input.expectedSourceVersion &&
          !input.expectedMovedNodeIds
        ) {
          throw new SpaceMoveError('MOVE_SOURCE_STALE');
        }

        let requestedClosure: ReturnType<typeof resolveSelectionClosureIds>;
        try {
          requestedClosure = resolveSelectionClosureIds(
            hydratedSource,
            input.selectedNodeIds,
            { includeLinkedPdfOwners: Boolean(input.includeLinkedPdfOwners) },
          );
        } catch (error) {
          if (error instanceof SpaceMovePlanError) {
            if (error.code === 'missing-node') {
              throw new SpaceMoveError(
                source.version !== input.expectedSourceVersion
                  ? 'MOVE_SOURCE_STALE'
                  : 'MOVE_SOURCE_NODE_MISSING',
                409,
                { cause: error },
              );
            }
            const offender = sourceById.get(error.nodeId);
            throw new SpaceMoveError('MOVE_NODE_NOT_MOVABLE', 409, {
              cause: error,
              ...(offender
                ? {
                    details: {
                      kind: 'blocked',
                      blockingNodes: [toAffectedNode(offender, members)],
                    },
                  }
                : {}),
            });
          }
          throw error;
        }
        if (
          input.expectedMovedNodeIds &&
          !setsEqual(
            requestedClosure.movedIds,
            new Set(input.expectedMovedNodeIds),
          )
        ) {
          throw new SpaceMoveError('MOVE_SOURCE_STALE');
        }

        // Build candidate plan with PDF owners included so all Tier 3 and
        // Tier 2 validations inspect the complete effective closure in one pass.
        let plan: SpaceMovePlan;
        try {
          plan = buildSpaceMovePlan({
            sourceNodes: hydratedSource,
            sourceEdges,
            destinationNodes: hydratedDestination,
            selectedNodeIds: input.selectedNodeIds,
            destinationCanvasId,
            createSourcePreview: input.createSourcePreview,
            includeLinkedPdfOwners: true,
          });
        } catch (error) {
          if (error instanceof SpaceMovePlanError) {
            const code =
              error.code === 'missing-node'
                ? 'MOVE_SOURCE_NODE_MISSING'
                : 'MOVE_NODE_NOT_MOVABLE';
            const offender = sourceById.get(error.nodeId);
            throw new SpaceMoveError(code, 409, {
              cause: error,
              ...(offender && code === 'MOVE_NODE_NOT_MOVABLE'
                ? {
                    details: {
                      kind: 'blocked',
                      blockingNodes: [toAffectedNode(offender, members)],
                    },
                  }
                : {}),
            });
          }
          throw error;
        }

        const ownedChildren = sourceChildren.filter(
          (child) =>
            child.parentEntryNodeId &&
            plan.movedIds.has(child.parentEntryNodeId),
        );
        if (ownedChildren.length > 0) {
          const destinationAncestors = new Set(
            input.destination.kind === 'existing'
              ? hierarchyAncestors(members, destinationCanvasId).map(
                  (item) => item.canvasId,
                )
              : input.destination.asChild
                ? hierarchyAncestors(members, sourceCanvasId).map(
                    (item) => item.canvasId,
                  )
                : [],
          );
          const cycleEntries: MoveSelectionAffectedNode[] = [];
          for (const child of ownedChildren) {
            // Do this under the hierarchy lock, before creating a destination,
            // claiming it, or writing any moved content.
            if (access && !(await access.canManage(child.canvasId)))
              throw new SpaceMoveError('MOVE_NODE_NOT_MOVABLE', 403);
            const entry = child.parentEntryNodeId
              ? sourceById.get(child.parentEntryNodeId)
              : undefined;
            if (
              entry?.type !== 'spacePreview' ||
              entry.data.targetCanvasId !== child.canvasId
            ) {
              throw new SpaceMoveError('MOVE_NODE_NOT_MOVABLE', 409, {
                ...(entry
                  ? {
                      details: {
                        kind: 'blocked',
                        blockingNodes: [toAffectedNode(entry, members)],
                      },
                    }
                  : {}),
              });
            }
            if (destinationAncestors.has(child.canvasId)) {
              cycleEntries.push(toAffectedNode(entry, members));
            }
          }
          if (cycleEntries.length > 0) {
            throw new SpaceMoveError('MOVE_HIERARCHY_CYCLE', 409, {
              details: {
                kind: 'blocked',
                blockingNodes: dedupeAffectedNodes(cycleEntries),
              },
            });
          }
        }

        const taskSnapshot = await sourceHandle.tasks.read();
        const activeTaskNodes: MoveSelectionAffectedNode[] = [];
        for (const run of taskSnapshot.runs) {
          if (run.status !== 'pending' && run.status !== 'running') continue;
          const byNode =
            run.rootNodeId && plan.movedIds.has(run.rootNodeId)
              ? sourceById.get(run.rootNodeId)
              : undefined;
          if (byNode) activeTaskNodes.push(toAffectedNode(byNode, members));
          if (
            run.rootThreadId &&
            plan.movedThreadIds.includes(run.rootThreadId)
          ) {
            const byThread = hydratedSource.find(
              (node) =>
                plan.movedIds.has(node.id) &&
                node.data.threadId === run.rootThreadId,
            );
            if (byThread) {
              activeTaskNodes.push(toAffectedNode(byThread, members));
            }
          }
        }
        if (activeTaskNodes.length > 0) {
          throw new SpaceMoveError('MOVE_AGENT_TASK_OWNED', 409, {
            details: {
              kind: 'blocked',
              blockingNodes: dedupeAffectedNodes(activeTaskNodes),
            },
          });
        }

        const releaseThreads: Array<() => void> = [];
        const threadMoves: Array<{
          threadId: string;
          sourceSpec: WorkloadSpec;
          targetSpec: WorkloadSpec;
        }> = [];
        const threadsWithChangesToClear: Array<{
          threadId: string;
          changeIds: string[];
        }> = [];
        try {
          const runningAgentNodes: MoveSelectionAffectedNode[] = [];
          for (const threadId of plan.movedThreadIds) {
            const agentNode = hydratedSource.find(
              (node) =>
                plan.movedIds.has(node.id) && node.data.threadId === threadId,
            );
            if (agentThreadService.isActive(threadId, sourceCanvasId)) {
              if (agentNode) {
                runningAgentNodes.push(toAffectedNode(agentNode, members));
              } else {
                throw new SpaceMoveError('MOVE_AGENT_RUNNING');
              }
              continue;
            }
            // Admission precedes the Canvas write lock in agent requests.
            // Reserve both conversation scopes through rehome/compensation,
            // pushing each release immediately so a busy target unwinds source.
            let acquiredBoth = true;
            for (const namespace of [
              canvasAcpNamespace(sourceCanvasId),
              canvasAcpNamespace(destinationCanvasId),
            ]) {
              const release = acquireAgentTurn(threadId, namespace, {
                excludeControls: true,
              });
              if (!release) {
                acquiredBoth = false;
                break;
              }
              releaseThreads.push(release);
            }
            if (!acquiredBoth) {
              if (agentNode) {
                runningAgentNodes.push(toAffectedNode(agentNode, members));
                continue;
              }
              throw new SpaceMoveError('MOVE_AGENT_RUNNING');
            }
            if (
              (await new InboxStore().hasExecutionState(
                sourceCanvasId,
                threadId,
              )) ||
              (await new InboxStore().hasExecutionState(
                destinationCanvasId,
                threadId,
              ))
            ) {
              if (agentNode)
                runningAgentNodes.push(toAffectedNode(agentNode, members));
              else throw new SpaceMoveError('MOVE_AGENT_RUNNING');
            }
          }
          if (runningAgentNodes.length > 0) {
            throw new SpaceMoveError('MOVE_AGENT_RUNNING', 409, {
              details: {
                kind: 'blocked',
                blockingNodes: dedupeAffectedNodes(runningAgentNodes),
              },
            });
          }

          let externalPendingChangeCount = 0;
          const pendingChangeAgentNodes: MoveSelectionAffectedNode[] = [];
          for (const threadId of plan.movedThreadIds) {
            const namespace = canvasAcpNamespace(sourceCanvasId);
            const record = await agenetes.record(namespace, threadId);
            if (!record) {
              const target = await agentThreadResolver.resolveAgentNode(
                sourceCanvasId,
                threadId,
              );
              if (!target)
                throw new SpaceMoveError('MOVE_AGENT_HISTORY_INVALID');
              await agentNodeBinding.confirm(target, {
                alreadyLocked: true,
                record: null,
              });
            } else {
              const target = await agentThreadResolver.resolveAgentNode(
                sourceCanvasId,
                threadId,
              );
              if (!target)
                throw new SpaceMoveError('MOVE_AGENT_HISTORY_INVALID');
              await agentNodeBinding.confirm(
                { ...target, bindingState: 'bound' },
                { required: true, alreadyLocked: true, record },
              );
              const movedNode = hydratedSource.find(
                (node) => node.data.threadId === threadId,
              );
              if (movedNode)
                movedNode.data = { ...movedNode.data, bindingState: 'bound' };
              threadMoves.push({
                threadId,
                sourceSpec: record.spec,
                targetSpec: movedWorkloadSpec(record.spec, destinationCanvasId),
              });
            }

            const changeRecords = await sourceHandle.changes.read(threadId);
            if (changeRecords.length > 0) {
              threadsWithChangesToClear.push({
                threadId,
                changeIds: changeRecords.map((item) => item.id),
              });
              const externalLiveChanges = changeRecords.filter(
                (item) =>
                  !isChangeStale(item, hydratedSource, sourceEdges) &&
                  !isChangeContainedInMove(item, plan.movedIds),
              );
              if (externalLiveChanges.length > 0) {
                externalPendingChangeCount += externalLiveChanges.length;
                const agentNode = hydratedSource.find(
                  (node) =>
                    plan.movedIds.has(node.id) &&
                    node.data.threadId === threadId,
                );
                if (agentNode) {
                  pendingChangeAgentNodes.push(
                    toAffectedNode(agentNode, members),
                  );
                }
              }
            }
          }

          const movedNodes = hydratedSource.filter((node) =>
            plan.movedIds.has(node.id),
          );
          const unmovedPdfPairs: MoveSelectionLinkedPdfPair[] =
            !input.includeLinkedPdfOwners &&
            requestedClosure.linkedPdfOwners.length > 0
              ? requestedClosure.linkedPdfOwners.flatMap((pair) => {
                  const noteNode = sourceById.get(pair.noteNodeId);
                  const pdfNode = sourceById.get(pair.pdfNodeId);
                  if (!noteNode || !pdfNode) return [];
                  return [
                    {
                      noteNode: toAffectedNode(noteNode, members),
                      pdfNode: toAffectedNode(pdfNode, members),
                    },
                  ];
                })
              : [];
          const missingArtifactNodes = await findNodesWithMissingArtifacts(
            sourceCanvasId,
            destinationCanvasId,
            movedNodes,
            access,
            members,
          );

          const needsPendingChangesConfirm =
            externalPendingChangeCount > 0 && !input.acceptPendingChanges;
          const needsLinkedPdfConfirm = unmovedPdfPairs.length > 0;
          const needsMissingArtifactsConfirm =
            missingArtifactNodes.length > 0 && !input.allowMissingArtifacts;

          if (
            needsPendingChangesConfirm ||
            needsLinkedPdfConfirm ||
            needsMissingArtifactsConfirm
          ) {
            const primaryCode: MoveSelectionErrorCode =
              needsPendingChangesConfirm
                ? 'MOVE_AGENT_PENDING_CHANGES'
                : needsLinkedPdfConfirm
                  ? 'MOVE_NODE_NOT_MOVABLE'
                  : 'MOVE_ARTIFACT_MISSING';
            throw new SpaceMoveError(primaryCode, 409, {
              details: {
                kind: 'resolution_required',
                ...(needsPendingChangesConfirm
                  ? {
                      pendingChanges: {
                        changeCount: externalPendingChangeCount,
                        affectedNodes: dedupeAffectedNodes(
                          pendingChangeAgentNodes,
                        ),
                      },
                    }
                  : {}),
                ...(needsLinkedPdfConfirm
                  ? { linkedPdfNotes: unmovedPdfPairs }
                  : {}),
                ...(needsMissingArtifactsConfirm
                  ? {
                      missingArtifacts: {
                        affectedNodes: missingArtifactNodes,
                      },
                    }
                  : {}),
              },
            });
          }

          if (input.destination.kind === 'new') {
            phase = 'destination-create';
            const created = await createSpace(
              destinationCanvasId,
              input.destination.title,
            );
            if (!created.ok)
              throw new SpaceMoveError('MOVE_DESTINATION_CREATE_FAILED');
            destination = created.record;
            createdDestination = true;
            phase = 'destination-claim';
            await access?.claim(destinationCanvasId);
            // Parent changes and their compensation also need the new member.
            members = await repository.list();
          }
          if (!destination)
            throw new SpaceMoveError('MOVE_DESTINATION_MISSING', 404);

          phase = 'artifacts';
          const rewrittenNodes = await cloneArtifacts(
            sourceCanvasId,
            destinationCanvasId,
            movedNodes,
            access,
            { allowMissingArtifacts: Boolean(input.allowMissingArtifacts) },
          );
          const rewrittenById = new Map(
            rewrittenNodes.map((node) => [node.id, node]),
          );
          plan = buildSpaceMovePlan({
            sourceNodes: hydratedSource.map(
              (node) => rewrittenById.get(node.id) ?? node,
            ),
            sourceEdges,
            destinationNodes: hydratedDestination,
            selectedNodeIds: input.selectedNodeIds,
            destinationCanvasId,
            createSourcePreview: input.createSourcePreview,
            includeLinkedPdfOwners: Boolean(input.includeLinkedPdfOwners),
          });

          phase = 'destination-write';
          const destinationWrite = await executeOnServerAlreadyLocked({
            canvasId: destinationCanvasId,
            commands: plan.commands,
            originator: { source: 'system' },
            publish: false,
            agentNodeMoveState: new Map(
              rewrittenNodes
                .filter((node) => node.type === 'question')
                .map((node) => {
                  const destinationId = plan.nodeIdMap.get(node.id);
                  if (!destinationId)
                    throw new SpaceMoveError('MOVE_AGENT_HISTORY_INVALID');
                  return [destinationId, node.data] as const;
                }),
            ),
          });
          const completedThreads: typeof threadMoves = [];
          let sourceWrite: ExecuteOnServerOutput | undefined;
          const parentChanges: Array<{
            canvasId: string;
            parentSpaceId: string | null;
            parentEntryNodeId: string | null;
          }> = [];
          const changeParent = async (
            canvasId: string,
            parentSpaceId: string,
            parentEntryNodeId: string,
          ) => {
            const previous = members.find((item) => item.canvasId === canvasId);
            if (!previous) throw new SpaceMoveError('MOVE_SOURCE_STALE');
            // Record before writing: a failed write can have an uncertain outcome.
            parentChanges.push({
              canvasId,
              parentSpaceId: previous.parentSpaceId ?? null,
              parentEntryNodeId: previous.parentEntryNodeId ?? null,
            });
            if (
              !(await repository.setParent({
                canvasId,
                parentSpaceId,
                parentEntryNodeId,
              }))
            ) {
              throw new SpaceMoveError('MOVE_FAILED');
            }
          };
          try {
            if (
              destinationWrite.results.some((result) => !result.applied) ||
              destinationWrite.toVersion === destinationWrite.fromVersion
            ) {
              throw new SpaceMoveError('MOVE_DESTINATION_CONFLICT');
            }
            for (const move of threadMoves) {
              phase = 'agent-close';
              try {
                await agenetes.close(
                  move.threadId,
                  canvasAcpNamespace(sourceCanvasId),
                );
              } catch (error) {
                throw new SpaceMoveError('MOVE_AGENT_CLOSE_FAILED', 500, {
                  cause: error,
                });
              }
              phase = 'agent-rehome';
              try {
                await agenetes.rehome(
                  {
                    namespace: canvasAcpNamespace(sourceCanvasId),
                    threadId: move.threadId,
                  },
                  move.targetSpec,
                );
              } catch (error) {
                if (error instanceof AgenetesError) throw moveFailure(error);
                throw new SpaceMoveError('MOVE_AGENT_REHOME_FAILED', 500, {
                  cause: error,
                });
              }
              completedThreads.push(move);
            }
            phase = 'source-write';
            sourceWrite = await executeOnServerAlreadyLocked({
              canvasId: sourceCanvasId,
              commands: plan.sourceCommands,
              originator: { source: 'system' },
              publish: false,
            });
            if (sourceWrite.results.some((result) => !result.applied)) {
              throw new SpaceMoveError('MOVE_SOURCE_STALE');
            }
            phase = 'hierarchy';
            if (input.destination.kind === 'new' && input.destination.asChild) {
              if (!plan.sourcePreviewNodeId)
                throw new SpaceMoveError('MOVE_FAILED');
              await changeParent(
                destinationCanvasId,
                sourceCanvasId,
                plan.sourcePreviewNodeId,
              );
            }
            for (const child of ownedChildren) {
              const entryId =
                child.parentEntryNodeId &&
                plan.nodeIdMap.get(child.parentEntryNodeId);
              if (!entryId) throw new SpaceMoveError('MOVE_SOURCE_STALE');
              await changeParent(child.canvasId, destinationCanvasId, entryId);
            }
            phase = 'publication';
            publishCanvasExecution(destinationWrite);
            publishCanvasExecution(sourceWrite);
            for (const entry of threadsWithChangesToClear) {
              try {
                let anyRemoved = false;
                for (const changeId of entry.changeIds) {
                  if (
                    await sourceHandle.changes.delete(entry.threadId, changeId)
                  ) {
                    anyRemoved = true;
                  }
                }
                if (anyRemoved) {
                  publishCanvasUpdate(sourceCanvasId, {
                    type: 'invalidate',
                    data: { reviewThreadId: entry.threadId },
                  });
                }
              } catch (cleanupError) {
                log.warn(
                  {
                    phase: 'changes-cleanup',
                    failureKind: failureKind(cleanupError),
                  },
                  'Failed to clean up moved thread change records on source',
                );
              }
            }
            const create = plan.commands.find(
              (command) => command.type === 'CREATE_NODES',
            );
            return {
              transferId: createId('transfer'),
              destination: {
                canvasId: destinationCanvasId,
                title: destination.title,
                created: createdDestination,
              },
              sourcePreviewNodeId: plan.sourcePreviewNodeId,
              sourceVersion: sourceWrite.toVersion,
              destinationVersion: destinationWrite.toVersion,
              roots:
                create?.type === 'CREATE_NODES'
                  ? plan.rootIds.flatMap((sourceNodeId) => {
                      const destinationNodeId =
                        plan.nodeIdMap.get(sourceNodeId);
                      if (!destinationNodeId) return [];
                      const node = create.nodes.find(
                        (candidate) => candidate.id === destinationNodeId,
                      );
                      return [
                        {
                          sourceNodeId,
                          destinationNodeId,
                          label:
                            typeof node?.data?.label === 'string'
                              ? node.data.label
                              : '',
                        },
                      ];
                    })
                  : [],
              movedNodeCount: plan.movedIds.size,
              movedFrameCount: plan.movedFrameCount,
              preservedEdgeCount:
                plan.commands.find(
                  (command) => command.type === 'CONNECT_NODES',
                )?.type === 'CONNECT_NODES'
                  ? (
                      plan.commands.find(
                        (command) => command.type === 'CONNECT_NODES',
                      ) as Extract<
                        (typeof plan.commands)[number],
                        { type: 'CONNECT_NODES' }
                      >
                    ).edges.length
                  : 0,
              omittedBoundaryEdges: plan.omittedBoundaryEdges,
              renamedNodes: plan.renamedNodes,
              movedConversationCount: threadMoves.length,
            };
          } catch (error) {
            const failure = moveFailure(error);
            if (failure.code === 'MOVE_OUTCOME_UNKNOWN') {
              compensation = 'not-attempted-unknown';
              throw failure;
            }
            try {
              compensation = 'hierarchy';
              for (const previous of parentChanges.reverse()) {
                if (!(await repository.setParent(previous))) {
                  throw new SpaceMoveError('MOVE_COMPENSATION_FAILED', 500);
                }
              }
              compensation = 'threads';
              for (const move of completedThreads.reverse()) {
                await agenetes.rehome(
                  {
                    namespace: canvasAcpNamespace(destinationCanvasId),
                    threadId: move.threadId,
                  },
                  move.sourceSpec,
                );
              }
              compensation = 'source';
              if (sourceWrite && sourceWrite.deltas.length > 0) {
                await applyDeltasOnServerAlreadyLocked({
                  canvasId: sourceCanvasId,
                  deltas: invertDeltas(sourceWrite.deltas),
                  originator: { source: 'system' },
                  publish: false,
                  agentNodeMoveState: new Map(
                    movedNodes
                      .filter((node) => node.type === 'question')
                      .map((node) => [node.id, node.data]),
                  ),
                });
              }
              compensation = 'destination';
              await applyDeltasOnServerAlreadyLocked({
                canvasId: destinationCanvasId,
                deltas: invertDeltas(destinationWrite.deltas),
                originator: { source: 'system' },
                publish: false,
              });
              compensation = 'succeeded';
            } catch (compensationError) {
              log.error(
                {
                  phase,
                  compensation,
                  code: 'MOVE_OUTCOME_UNKNOWN',
                  failureKind: failureKind(compensationError),
                  upstreamCode: upstreamFailureCode(compensationError),
                  originalCode: failure.code,
                },
                'Move compensation failed',
              );
              throw new SpaceMoveError('MOVE_OUTCOME_UNKNOWN', 500, {
                cause: { original: error, compensation: compensationError },
              });
            }
            throw failure;
          }
        } finally {
          for (const release of releaseThreads.reverse()) release();
        }
      },
    );
  } catch (error) {
    const failure = moveFailure(error);
    log.warn(
      {
        phase,
        compensation,
        code: failure.code,
        failureKind: failureKind(error),
        upstreamCode: upstreamFailureCode(error),
      },
      'Move rejected',
    );
    if (createdDestination && failure.code !== 'MOVE_OUTCOME_UNKNOWN') {
      try {
        await deleteSpace(destinationCanvasId);
      } catch (cleanupError) {
        log.error(
          {
            phase: 'destination-cleanup',
            code: 'MOVE_DESTINATION_CLEANUP_FAILED',
            originalCode: failure.code,
            failureKind: failureKind(cleanupError),
            upstreamCode: upstreamFailureCode(cleanupError),
          },
          'Move destination cleanup failed',
        );
        throw new SpaceMoveError('MOVE_DESTINATION_CLEANUP_FAILED', 500, {
          cause: { original: error, cleanup: cleanupError },
        });
      }
    }
    throw failure;
  } finally {
    workspaceLease.release();
  }
}
