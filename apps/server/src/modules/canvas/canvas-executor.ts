// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Headless canvas executor — server-side runner for `CanvasCommand` batches.
 *
 * Drives the shared engine (`@huabu/shared/canvas-engine`) against
 * authoritative structural state, persists both the
 * canvas structure and the per-node markdown sidecars, computes the
 * structural deltas the engine produced, and appends one row per
 * mutating batch to `<canvasDir>/.history/delta-log.jsonl`.
 *
 * Wire entry point: `POST /api/canvas/:canvasId/execute`.
 * Internal entry point: the agent's `canvas_commands` tool handler.
 *
 * Concurrency model: one in-flight batch per canvas, enforced by a
 * promise-chain mutex (see {@link withCanvasMutex}). The mutex pairs
 * with the canvas-level monotonic `version` counter so two parallel
 * callers never observe the same prestate.
 *
 * Every committed batch is broadcast to the open pages of the Space
 * (`publishCanvasUpdate`) unless the caller defers publication.
 *
 * What this module does NOT do:
 *   - Decide what follows from a batch. After the commit it calls the
 *     reaction installed in `commit-follow-up.ts` (preprocessing of the
 *     nodes whose input the batch changed) and knows nothing more of it.
 *   - Per-command delta log rows: one row is written per batch.
 */

import { isDeepStrictEqual } from 'node:util';

import { imageSize } from 'image-size';

import {
  createId,
  encodeBasis,
  interactiveViewDefinitionV1Schema,
  interactiveViewRevision,
  parseAndNormalizeDataNodeContent,
  type CanvasCommand,
  type CanvasCommandFailureReason,
  type DataNodeSchemaV1,
  editsPerCommand,
  type CanvasExecuteEditRef,
  type PostCanvasExecuteResponse,
  type CanvasEdgeId,
  type CanvasNodeId,
  type CanvasSyncEvent,
  type ExecuteConflict,
  type ExecuteOriginator,
  type InteractiveViewDefinitionV1,
  type InteractiveViewJsonValue,
  validateInteractiveViewState,
  validateInteractiveViewStateSchema,
} from '@huabu/shared';
import {
  applySharedPostEffectsFromWriteResult,
  applyDeltas,
  diffCanvasState,
  createReadVersionAdmission,
  executeCanvasEdits,
  extractCanvasChanges,
  isChangeStale,
  keepAgentSources,
  hasValidPdfNoteOwnership,
  hidePdfNotes,
  pdfNoteId,
  mergeNodeFields,
  nodeRevision,
  nodeRevisionOf,
  settlePaintOrder,
  type NestableNode,
  preserveAgentNodeOwnedData,
  projectAgentNodeEditableData,
  replayAgentNodeEditableData,
  replacedNodeType,
  slimDeltas,
  stampAgentSources,
  toWireDeltas,
  changesAgentNodePreparation,
  MD_BACKED_NODE_TYPES,
  NODE_CONTENT_KEYS,
  TEXT_BEARING_NODE_TYPES,
  getHeightPolicy,
  measuredBoxFromHint,
  type CanvasChangeRecord,
  type CanvasEdge,
  type CanvasNode,
  type Delta,
  type ReadVersionAdmission,
} from '@huabu/shared/canvas-engine';

import {
  guardAgentNodeDraftEditsAlreadyLocked,
  initializeAgentNodeCreationAlreadyLocked,
  validateAgentNodeEditableData,
} from './agent-node-edit.js';
import { publishCanvasUpdate } from './canvas-sync.js';
import { commitReactions } from './commit-follow-up.js';
import {
  outcomeOf,
  readStoredOutcome,
  replayedOutput,
  storableOutcome,
  type ExecuteOutcome,
} from './execute-outcome.js';
import {
  importForeignNodeSources,
  reclaimStagedUploads,
} from './import-node-src.js';
import {
  DataNodeValidationError,
  validateDataSchemaOrThrow,
} from './node-content-update.js';
import {
  pageKeyOf,
  resolveEdits,
  resolveReadVersion,
  type ResolvedEdit,
} from './read-version.js';
import { currentSourceTurn } from './source-turn.js';
import {
  assertWorldPreviewMutationsAllowed,
  assertChildSpaceEntriesAllowed,
  assertWorldPreviewResultAllowed,
  assertWorldPreviewTopologyAllowed,
  assertCurrentCanvasCommands,
  readLiveSpaceIds,
} from './world-preview-policy.js';
import { digestJson } from '../../utils/json.js';
import { getLogger } from '../../utils/logger.js';
import { agenetes } from '../agent/agenetes/drivers.js';
import { getAgentChangeReviewConfig } from '../agent/change-review-config.js';
import { isLabelProtected } from '../preprocessing/label-policy.js';
import {
  isWorldCanvasId,
  space,
  withCanvasMutex,
  type BlobScope,
  type CanvasFile,
  type DeltaLogEntry,
  type NodeContent,
  type NodeSnapshot,
  type SpaceNodeMutation,
} from '../storage/index.js';
import {
  SaveIdReusedError,
  normalizeSaveKey,
  type SaveKey,
  type SaveResult,
  type SpaceStamps,
  type StoredSaveResult,
} from '../storage/ports/save.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceKey,
} from '../workspace.js';

export { DataNodeValidationError };

/** Ordinary Spaces do not need World membership checks. */
const EMPTY_CANVAS_IDS: ReadonlySet<string> = new Set<string>();

const log = getLogger('canvas.executor');

function insertedNodeIds(deltas: readonly Delta[]): Set<string> {
  return new Set(
    deltas.flatMap((delta) =>
      delta.type === 'INSERT_NODE' ? [delta.node.id] : [],
    ),
  );
}

function stripNodesForCanvas(nodes: readonly CanvasNode[]): CanvasNode[] {
  return nodes.map((node) => {
    const data = (node.data ?? {}) as Record<string, unknown>;
    const cleanData: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (NODE_CONTENT_KEYS.has(k)) continue;
      cleanData[k] = v;
    }
    return { ...node, data: cleanData };
  });
}

export function hydrateCanvasNodes(
  records: ReadonlyMap<string, NodeSnapshot>,
  nodes: readonly CanvasNode[],
): CanvasNode[] {
  return nodes.map((node) => withReportedBox(hydrateCanvasNode(records, node)));
}

/**
 * A renderer-sized node whose stored box is still valid carries it as
 * `measured`, whatever wrote the node without one (an older move, an import).
 * The stored box is the truth; layout reads `measured`.
 */
function withReportedBox(node: CanvasNode): CanvasNode {
  if (node.measured?.height) return node;
  if (getHeightPolicy(String(node.type)).kind !== 'content') return node;
  const box = measuredBoxFromHint(node);
  return box ? { ...node, measured: box } : node;
}

function hydrateCanvasNode(
  records: ReadonlyMap<string, NodeSnapshot>,
  node: CanvasNode,
): CanvasNode {
  const nodeId = typeof node.id === 'string' ? node.id : '';
  if (!nodeId) return { ...node };
  const nodeType = typeof node.type === 'string' ? node.type : '';
  if (!MD_BACKED_NODE_TYPES.has(nodeType)) return { ...node };

  const content = records.get(nodeId)?.record ?? null;
  if (!content) return { ...node };

  const data: Record<string, unknown> = { ...(node.data ?? {}) };
  if (TEXT_BEARING_NODE_TYPES.has(nodeType)) {
    data['content'] = content.content;
  }
  if (typeof content.src === 'string' && content.src.length > 0) {
    data['src'] = content.src;
  }
  if (content.label != null && data['label'] == null) {
    data['label'] = content.label;
  }
  if (content['summary'] != null) data['summary'] = content['summary'];
  if (content['keywords'] != null) data['keywords'] = content['keywords'];
  if (content['provenance'] != null) data['provenance'] = content['provenance'];
  for (const key of ['properties', 'propertyDisplayKeys', 'dataSchema']) {
    if (content[key] !== undefined) data[key] = content[key];
    else delete data[key];
  }
  if (content['labelSource'] != null) {
    data['labelSource'] = content['labelSource'];
  }
  return { ...node, data };
}

/**
 * Compare-and-swap pre-flight for agent body writes. For each
 * `MERGE_NODE_DATA` patch that rewrites `content` (a note's body, the body
 * of a Note a PDF owns), compare the writer's `expectRev` against the
 * hydrated node's current {@link nodeRevision}. A missing `expectRev` (the
 * agent never read the node this run) or a mismatch (edited since) is a
 * conflict, and refuses the whole patch entry, whatever else it carries.
 *
 * Only the body is guarded.
 *
 * - NOT custom properties (`properties`, `propertyDisplayKeys`): they are
 *   independent small items merged per key into the node as it is now.
 *   Different keys never conflict, the same key is last-writer-wins, and a
 *   patch that touches only them needs neither a read nor a revision; an
 *   `expectRev` it carries anyway is not looked at.
 * - NOT `src`: a short pointer (an external URL / `artifacts/<file>`
 *   handle), not a mergeable body, and a media node's `src` is never reached
 *   via a `nodes/<label>.md` read (the agent reads the artifact the `src`
 *   points at, not the sidecar), so the read-set never holds its rev —
 *   guarding it would reject every legit `src` rewrite as `not-read`.
 * - NOT label / summary / style.
 */
function collectMergeConflicts(
  commands: readonly CanvasCommand[],
  prestateNodes: readonly CanvasNode[],
): ExecuteConflict[] {
  const byId = new Map(prestateNodes.map((n) => [n.id, n]));
  const conflicts: ExecuteConflict[] = [];
  for (const cmd of commands) {
    if (cmd.type !== 'MERGE_NODE_DATA') continue;
    for (const entry of cmd.patches) {
      const patch = entry.patch ?? {};
      const node = byId.get(entry.nodeId);
      if (!node) continue; // missing node → engine emits 'not-found'
      const guardsDataSchema = node.type === 'data' && 'dataSchema' in patch;
      if (!('content' in patch) && !guardsDataSchema) continue;
      const currentRev = nodeRevision(node);
      const rawContent = (node.data as Record<string, unknown> | undefined)?.[
        'content'
      ];
      const currentContent =
        typeof rawContent === 'string' ? rawContent : undefined;
      if (entry.expectRev === undefined || entry.expectRev !== currentRev) {
        conflicts.push({
          nodeId: entry.nodeId,
          reason: entry.expectRev === undefined ? 'not-read' : 'stale',
          ...(entry.expectRev !== undefined
            ? { expectedRev: entry.expectRev }
            : {}),
          currentRev,
          ...(currentContent !== undefined ? { currentContent } : {}),
        });
      }
    }
  }
  return conflicts;
}

export interface InteractiveViewConflict {
  nodeId: string;
  expectedRevision: string;
  currentRevision: string;
  currentState: InteractiveViewJsonValue;
}

const INTERACTIVE_VIEW_RENDERER_ARTIFACT_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.html?$/i;

export class InteractiveViewValidationError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'renderer_not_found'
      | 'invalid_owner_thread'
      | 'invalid_state'
      | 'invalid_definition' = 'invalid_definition',
  ) {
    super(message);
    this.name = 'InteractiveViewValidationError';
  }
}

async function validateInteractiveViewPayload(options: {
  canvasId: string;
  handle: ReturnType<typeof space>;
  rawDefinition: unknown;
  effectiveSrc: string;
  originSource: ExecuteOriginator['source'];
  knownNodes: ReadonlyMap<string, { type: string; threadId?: string }>;
}): Promise<InteractiveViewDefinitionV1> {
  const {
    canvasId,
    handle,
    rawDefinition,
    effectiveSrc,
    originSource,
    knownNodes,
  } = options;

  if (rawDefinition && typeof rawDefinition === 'object') {
    const rawState = (rawDefinition as Record<string, unknown>)['state'];
    if (rawState && typeof rawState === 'object') {
      const stateRecord = rawState as Record<string, unknown>;
      if (stateRecord['schema'] !== undefined) {
        const schemaIssue = validateInteractiveViewStateSchema(
          stateRecord['schema'] as never,
        );
        if (schemaIssue) {
          throw new InteractiveViewValidationError(
            schemaIssue,
            'invalid_definition',
          );
        }
        if (stateRecord['value'] !== undefined) {
          const stateIssue = validateInteractiveViewState(
            stateRecord['schema'] as never,
            stateRecord['value'] as InteractiveViewJsonValue,
          );
          if (stateIssue) {
            throw new InteractiveViewValidationError(
              stateIssue,
              'invalid_state',
            );
          }
        }
      }
    }
  }

  const parsed = interactiveViewDefinitionV1Schema.safeParse(rawDefinition);
  if (!parsed.success) {
    throw new InteractiveViewValidationError(
      parsed.error.issues[0]?.message ?? 'Invalid interactiveView definition.',
      'invalid_definition',
    );
  }
  const definition = parsed.data;

  if (!INTERACTIVE_VIEW_RENDERER_ARTIFACT_RE.test(effectiveSrc)) {
    throw new InteractiveViewValidationError(
      `Interactive View renderer "${effectiveSrc}" must reference a stored .html artifact.`,
      'renderer_not_found',
    );
  }
  if (originSource === 'agent') {
    if ((await handle.artifacts.head(effectiveSrc)) === null) {
      throw new InteractiveViewValidationError(
        `Renderer artifact ${effectiveSrc} does not exist in this Canvas`,
        'renderer_not_found',
      );
    }
    if (definition.ownerThreadId) {
      const hasQuestionNode = [...knownNodes.values()].some(
        (node) =>
          node.type === 'question' &&
          node.threadId === definition.ownerThreadId,
      );
      const record = hasQuestionNode
        ? true
        : await agenetes.record(
            canvasAcpNamespace(canvasId),
            definition.ownerThreadId,
          );
      if (!record) {
        throw new InteractiveViewValidationError(
          `Owner thread ${definition.ownerThreadId} does not exist in this Canvas`,
          'invalid_owner_thread',
        );
      }
    }
    for (const binding of definition.bindings) {
      if (binding.source.kind === 'data-node') {
        const target = knownNodes.get(binding.source.nodeId);
        if (!target || target.type !== 'data') {
          throw new InteractiveViewValidationError(
            `Bound Data Node "${binding.source.nodeId}" does not exist in this Canvas`,
            'invalid_definition',
          );
        }
      }
    }
  }

  return definition;
}

function validateOptionalViewKey(rawViewKey: unknown): string | undefined {
  if (rawViewKey === undefined || rawViewKey === null) return undefined;
  if (typeof rawViewKey !== 'string') {
    throw new InteractiveViewValidationError(
      'viewKey must be a non-empty string.',
      'invalid_definition',
    );
  }
  const trimmed = rawViewKey.trim();
  if (trimmed.length === 0 || trimmed.length > 160) {
    throw new InteractiveViewValidationError(
      'viewKey must be between 1 and 160 characters.',
      'invalid_definition',
    );
  }
  return trimmed;
}

async function normalizeAndValidateInteractiveViewCommands(
  canvasId: string,
  handle: ReturnType<typeof space>,
  commands: readonly CanvasCommand[],
  prestateNodes: readonly CanvasNode[],
  originSource: ExecuteOriginator['source'],
): Promise<CanvasCommand[]> {
  const knownNodes = new Map<
    string,
    {
      type: string;
      src: string;
      threadId?: string;
      hasInteractiveView: boolean;
    }
  >();
  for (const node of prestateNodes) {
    const data = (node.data ?? {}) as Record<string, unknown>;
    knownNodes.set(node.id, {
      type: node.type ?? '',
      src: typeof data['src'] === 'string' ? data['src'] : '',
      ...(typeof data['threadId'] === 'string'
        ? { threadId: data['threadId'] }
        : {}),
      hasInteractiveView:
        data['interactiveView'] !== undefined &&
        data['interactiveView'] !== null,
    });
  }

  const out: CanvasCommand[] = [];
  for (const command of commands) {
    if (command.type === 'CREATE_NODES') {
      const nextNodes = [];
      for (const spec of command.nodes) {
        const rawData = (spec.data ?? {}) as Record<string, unknown>;
        if (spec.nodeType !== 'web') {
          if (
            rawData['interactiveView'] !== undefined ||
            rawData['viewKey'] !== undefined
          ) {
            throw new InteractiveViewValidationError(
              'interactiveView and viewKey are only supported on web nodes.',
              'invalid_definition',
            );
          }
          if (spec.id) {
            knownNodes.set(spec.id, {
              type: spec.nodeType,
              src: typeof rawData['src'] === 'string' ? rawData['src'] : '',
              ...(typeof rawData['threadId'] === 'string'
                ? { threadId: rawData['threadId'] }
                : {}),
              hasInteractiveView: false,
            });
          }
          nextNodes.push(spec);
          continue;
        }

        const viewKey = validateOptionalViewKey(rawData['viewKey']);
        const src = typeof rawData['src'] === 'string' ? rawData['src'] : '';
        const hasView =
          rawData['interactiveView'] !== undefined &&
          rawData['interactiveView'] !== null;
        if (!hasView) {
          if (spec.id) {
            knownNodes.set(spec.id, {
              type: 'web',
              src,
              hasInteractiveView: false,
            });
          }
          const nextData = { ...(spec.data ?? {}) } as Record<string, unknown>;
          if (rawData['interactiveView'] === null) {
            delete nextData['interactiveView'];
          }
          if (rawData['viewKey'] === null) {
            delete nextData['viewKey'];
          } else if (viewKey !== undefined) {
            nextData['viewKey'] = viewKey;
          }
          nextNodes.push({ ...spec, data: nextData });
          continue;
        }

        const normalizedView = await validateInteractiveViewPayload({
          canvasId,
          handle,
          rawDefinition: rawData['interactiveView'],
          effectiveSrc: src,
          originSource,
          knownNodes,
        });
        if (spec.id) {
          knownNodes.set(spec.id, {
            type: 'web',
            src,
            hasInteractiveView: true,
          });
        }
        nextNodes.push({
          ...spec,
          data: {
            ...spec.data,
            interactiveView: normalizedView,
            ...(viewKey !== undefined ? { viewKey } : {}),
          },
        });
      }
      out.push({ ...command, nodes: nextNodes });
      continue;
    }

    if (command.type === 'MERGE_NODE_DATA') {
      const nextPatches = [];
      for (const entry of command.patches) {
        const patchRecord = (entry.patch ?? {}) as Record<string, unknown>;
        const current = knownNodes.get(entry.nodeId);
        if (current && current.type !== 'web') {
          if (
            patchRecord['interactiveView'] !== undefined ||
            patchRecord['viewKey'] !== undefined
          ) {
            throw new InteractiveViewValidationError(
              'interactiveView and viewKey are only supported on web nodes.',
              'invalid_definition',
            );
          }
          nextPatches.push(entry);
          continue;
        }

        const viewKey = validateOptionalViewKey(patchRecord['viewKey']);
        const nextSrc =
          typeof patchRecord['src'] === 'string'
            ? patchRecord['src']
            : (current?.src ?? '');
        const clearingView = patchRecord['interactiveView'] === null;
        const settingView =
          patchRecord['interactiveView'] !== undefined &&
          patchRecord['interactiveView'] !== null;

        if (!settingView) {
          if (
            !clearingView &&
            current?.hasInteractiveView &&
            'src' in patchRecord
          ) {
            if (!INTERACTIVE_VIEW_RENDERER_ARTIFACT_RE.test(nextSrc)) {
              throw new InteractiveViewValidationError(
                `Interactive View renderer "${nextSrc}" must reference a stored .html artifact.`,
                'renderer_not_found',
              );
            }
            if (
              originSource === 'agent' &&
              (await handle.artifacts.head(nextSrc)) === null
            ) {
              throw new InteractiveViewValidationError(
                `Renderer artifact ${nextSrc} does not exist in this Canvas`,
                'renderer_not_found',
              );
            }
          }
          if (current) {
            knownNodes.set(entry.nodeId, {
              ...current,
              src: nextSrc,
              hasInteractiveView: clearingView
                ? false
                : current.hasInteractiveView,
            });
          }
          nextPatches.push(
            viewKey !== undefined
              ? { ...entry, patch: { ...entry.patch, viewKey } }
              : entry,
          );
          continue;
        }

        const normalizedView = await validateInteractiveViewPayload({
          canvasId,
          handle,
          rawDefinition: patchRecord['interactiveView'],
          effectiveSrc: nextSrc,
          originSource,
          knownNodes,
        });
        if (current) {
          knownNodes.set(entry.nodeId, {
            ...current,
            src: nextSrc,
            hasInteractiveView: true,
          });
        }
        nextPatches.push({
          ...entry,
          patch: {
            ...entry.patch,
            interactiveView: normalizedView,
            ...(viewKey !== undefined ? { viewKey } : {}),
          },
        });
      }
      out.push({ ...command, patches: nextPatches });
      continue;
    }

    out.push(command);
  }
  return out;
}

function collectInteractiveViewConflicts(
  commands: readonly CanvasCommand[],
  prestateNodes: readonly CanvasNode[],
): InteractiveViewConflict[] {
  const byId = new Map(prestateNodes.map((node) => [node.id, node]));
  const conflicts: InteractiveViewConflict[] = [];
  for (const command of commands) {
    if (command.type !== 'MERGE_NODE_DATA') continue;
    for (const entry of command.patches) {
      if (
        entry.expectViewRev === undefined ||
        !Object.prototype.hasOwnProperty.call(entry.patch, 'interactiveView')
      ) {
        continue;
      }
      const node = byId.get(entry.nodeId);
      const parsed = interactiveViewDefinitionV1Schema.safeParse(
        node?.data?.interactiveView,
      );
      if (!node || node.type !== 'web' || !parsed.success) continue;
      const currentRevision = interactiveViewRevision(parsed.data);
      if (entry.expectViewRev !== currentRevision) {
        conflicts.push({
          nodeId: entry.nodeId,
          expectedRevision: entry.expectViewRev,
          currentRevision,
          currentState: parsed.data.state.value,
        });
      }
    }
  }
  return conflicts;
}

function normalizeAndValidateDataCommands(
  commands: readonly CanvasCommand[],
  prestateNodes: readonly CanvasNode[],
): CanvasCommand[] {
  const stateById = new Map<
    string,
    { type: string; content: string; dataSchema?: DataNodeSchemaV1 }
  >();
  for (const node of prestateNodes) {
    const data = (node.data ?? {}) as Record<string, unknown>;
    stateById.set(node.id, {
      type: node.type ?? '',
      content: typeof data['content'] === 'string' ? data['content'] : '{}',
      dataSchema:
        data['dataSchema'] !== undefined
          ? (data['dataSchema'] as DataNodeSchemaV1)
          : undefined,
    });
  }

  return commands.map((command) => {
    if (command.type === 'CREATE_NODES') {
      return {
        ...command,
        nodes: command.nodes.map((spec) => {
          const rawData = (spec.data ?? {}) as Record<string, unknown>;
          if (spec.nodeType !== 'data') {
            if (rawData['dataSchema'] !== undefined) {
              throw new DataNodeValidationError(
                'dataSchema is only supported on data nodes.',
              );
            }
            if (spec.id) {
              stateById.set(spec.id, {
                type: spec.nodeType,
                content:
                  typeof rawData['content'] === 'string'
                    ? rawData['content']
                    : '',
              });
            }
            return spec;
          }

          const schema =
            rawData['dataSchema'] !== undefined
              ? validateDataSchemaOrThrow(rawData['dataSchema'])
              : undefined;
          const rawContent =
            rawData['content'] !== undefined ? rawData['content'] : '{}';
          if (typeof rawContent !== 'string') {
            throw new DataNodeValidationError(
              'Data node content must be a JSON string.',
            );
          }
          const normalized = parseAndNormalizeDataNodeContent(
            rawContent,
            schema,
          );
          if (!normalized.ok) {
            throw new DataNodeValidationError(normalized.message);
          }
          if (spec.id) {
            stateById.set(spec.id, {
              type: 'data',
              content: normalized.formatted,
              dataSchema: schema,
            });
          }
          return {
            ...spec,
            data: {
              ...spec.data,
              content: normalized.formatted,
              ...(schema !== undefined ? { dataSchema: schema } : {}),
            },
          };
        }),
      };
    }

    if (command.type === 'MERGE_NODE_DATA') {
      return {
        ...command,
        patches: command.patches.map((entry) => {
          const patchRecord = (entry.patch ?? {}) as Record<string, unknown>;
          const current = stateById.get(entry.nodeId);
          if (!current) {
            if (
              patchRecord['dataSchema'] !== undefined &&
              patchRecord['dataSchema'] !== null
            ) {
              validateDataSchemaOrThrow(patchRecord['dataSchema']);
            }
            return entry;
          }
          if (current.type !== 'data') {
            if (patchRecord['dataSchema'] !== undefined) {
              throw new DataNodeValidationError(
                'dataSchema is only supported on data nodes.',
              );
            }
            return entry;
          }
          if (!('content' in patchRecord) && !('dataSchema' in patchRecord)) {
            return entry;
          }
          const nextSchema =
            patchRecord['dataSchema'] === null
              ? undefined
              : patchRecord['dataSchema'] !== undefined
                ? validateDataSchemaOrThrow(patchRecord['dataSchema'])
                : current.dataSchema !== undefined
                  ? validateDataSchemaOrThrow(current.dataSchema)
                  : undefined;
          const rawContent =
            'content' in patchRecord ? patchRecord['content'] : current.content;
          if (typeof rawContent !== 'string') {
            throw new DataNodeValidationError(
              'Data node content must be a JSON string.',
            );
          }
          const normalized = parseAndNormalizeDataNodeContent(
            rawContent,
            nextSchema,
          );
          if (!normalized.ok) {
            throw new DataNodeValidationError(normalized.message);
          }
          stateById.set(entry.nodeId, {
            type: 'data',
            content: normalized.formatted,
            dataSchema: nextSchema,
          });
          return {
            ...entry,
            patch: {
              ...entry.patch,
              content: normalized.formatted,
            },
          };
        }),
      };
    }

    return command;
  });
}

function buildNodeContent(node: CanvasNode): NodeContent | null {
  const nodeId = typeof node.id === 'string' ? node.id : '';
  if (!nodeId) return null;
  const nodeType = typeof node.type === 'string' ? node.type : '';
  if (!MD_BACKED_NODE_TYPES.has(nodeType)) return null;

  const data = (node.data ?? {}) as Record<string, unknown>;
  const out: NodeContent = {
    nodeId,
    type: nodeType,
    label: typeof data['label'] === 'string' ? (data['label'] as string) : null,
    content: extractSidecarBody(nodeType, data),
  };
  if (typeof data['src'] === 'string') out['src'] = data['src'] as string;
  if (typeof data['summary'] === 'string') out['summary'] = data['summary'];
  if (Array.isArray(data['keywords'])) out['keywords'] = data['keywords'];
  if ('provenance' in data) out['provenance'] = data['provenance'];
  for (const key of [
    'properties',
    'propertyDisplayKeys',
    'dataSchema',
  ] as const) {
    if (data[key] !== undefined)
      (out as Record<string, unknown>)[key] = data[key];
  }
  const labelSource = data['labelSource'];
  if (
    labelSource === 'user' ||
    labelSource === 'auto' ||
    labelSource === 'agent'
  ) {
    out['labelSource'] = labelSource;
  }
  return out;
}

/** The record fields {@link buildNodeContent} takes from a node's data. */
const NODE_BACKED_RECORD_KEYS: ReadonlySet<string> = new Set([
  'nodeId',
  'type',
  'label',
  'content',
  'dataSchema',
  'src',
  'summary',
  'keywords',
  'provenance',
  'properties',
  'propertyDisplayKeys',
  'labelSource',
]);

/**
 * The record to store for a node a batch changed: what the node carries,
 * plus whatever the stored record holds that no node carries.
 *
 * Some record fields are derived by the server and read only by it: a
 * video's cover (`coverUrl`, `coverSourceSrc`), a web page's saved snapshot
 * (`mhtmlArtifact`), loader metadata. The node a command hands back does
 * not have them, so a record rebuilt from the node alone would drop them
 * whenever the node is recoloured or renamed. They describe the source the
 * record had, though: a node given another source starts without them, as a
 * node re-created under the id (`inserted`) does. Kept beside a new source,
 * a saved snapshot would pass for the new page's.
 */
function recordToStore(
  node: CanvasNode,
  stored: NodeContent | undefined,
  inserted: boolean,
): NodeContent | null {
  const record = buildNodeContent(node);
  if (!record || !stored || inserted) return record;
  if ((stored.src ?? '') !== (record.src ?? '')) return record;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stored))
    if (!NODE_BACKED_RECORD_KEYS.has(key)) kept[key] = value;
  return { ...kept, ...record };
}

/** Sidecar fields compared as they travel: by value, `undefined` as absent. */
function sameSidecarValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  const plain = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value)) as unknown;
  return isDeepStrictEqual(plain(a), plain(b));
}

/**
 * Ids of the sidecar-backed nodes whose saved content `deltas` created or
 * changed: every inserted node, and every replaced node with a different
 * {@link NODE_CONTENT_KEYS} field. A page decides the same from the same
 * rows, so each node whose save baseline it has to move is named here.
 */
export function contentChangedNodeIds(deltas: readonly Delta[]): string[] {
  const ids = new Set<string>();
  for (const delta of deltas) {
    if (delta.type === 'INSERT_NODE') {
      if (MD_BACKED_NODE_TYPES.has(delta.node.type ?? ''))
        ids.add(delta.node.id);
    } else if (delta.type === 'REPLACE_NODE') {
      if (!MD_BACKED_NODE_TYPES.has(replacedNodeType(delta) ?? '')) continue;
      const before = (delta.prev.data ?? {}) as Record<string, unknown>;
      const after = (delta.next.data ?? {}) as Record<string, unknown>;
      if (
        [...NODE_CONTENT_KEYS].some(
          (key) => !sameSidecarValue(before[key], after[key]),
        )
      )
        ids.add(delta.next.id);
    }
  }
  return [...ids];
}

/**
 * Content revisions of `nodeIds` as the records handed to storage give
 * them: the record this batch puts, or else the one read before it. Known
 * before the commit, so it is what a stored result record carries.
 */
function plannedContentRevisions(
  nodeIds: readonly string[],
  nodeMutations: readonly SpaceNodeMutation[],
  before: ReadonlyMap<string, NodeSnapshot>,
): Record<string, string> | undefined {
  if (nodeIds.length === 0) return undefined;
  const written = new Map<string, NodeContent | null>();
  for (const mutation of nodeMutations) {
    written.set(
      mutation.nodeId,
      mutation.kind === 'put' ? mutation.record : null,
    );
  }
  const revisions: Record<string, string> = {};
  for (const nodeId of nodeIds) {
    const record = written.has(nodeId)
      ? written.get(nodeId)
      : before.get(nodeId)?.record;
    revisions[nodeId] = nodeRevisionOf(record ?? {});
  }
  return revisions;
}

/**
 * Content revisions of `nodeIds` as stored: one read of exactly those
 * records after the commit, hashed the way a load hashes them
 * (`nodeContentRevisions` of `GET /api/canvas/:id`). The caller holds the
 * Space's write mutex, so what is read is what this batch left.
 *
 * `planned` stands in when the read fails — the batch is committed and must
 * not fail for it — and a difference from it is logged: it would mean the
 * backend does not store a revision-covered field as it was given.
 */
async function storedContentRevisions(
  handle: SpaceHandle,
  canvasId: string,
  nodeIds: readonly string[],
  planned?: Record<string, string>,
): Promise<Record<string, string> | undefined> {
  if (nodeIds.length === 0) return undefined;
  let stored: Map<string, NodeSnapshot>;
  try {
    stored = await handle.nodes.readMany(nodeIds);
  } catch (error) {
    log.warn(
      { canvasId, error },
      'Could not read back content revisions after a committed batch',
    );
    return planned;
  }
  const revisions: Record<string, string> = {};
  for (const nodeId of nodeIds) {
    revisions[nodeId] = nodeRevisionOf(stored.get(nodeId)?.record ?? {});
    if (planned && planned[nodeId] !== revisions[nodeId]) {
      log.warn(
        { canvasId, nodeId },
        'Stored content revision differs from the record handed to storage',
      );
    }
  }
  return revisions;
}

/**
 * Resolve the markdown body that should be written for `nodeType`.
 *
 * The three write paths — `canvas.route.ts` PUT, this AI executor, and
 * the web's `nodeContentQueue.buildRequest` — all derive the sidecar
 * body from `data.content`. Keeping that one rule shared (via
 * `TEXT_BEARING_NODE_TYPES`) is the whole reason question prompts now
 * live at `data.content` rather than the nested `data.input.content`
 * shape they once had.
 */
function extractSidecarBody(
  nodeType: string,
  data: Record<string, unknown>,
): string {
  if (!TEXT_BEARING_NODE_TYPES.has(nodeType)) return '';
  return typeof data['content'] === 'string' ? (data['content'] as string) : '';
}

// ── ID pre-assignment ────────────────────────────────────────────────────
//
// LLM-issued `CREATE_NODES` / `CONNECT_NODES` commands frequently omit
// ids (the prompt encourages this so the model does not have to invent
// stable identifiers). We assign them before the engine sees the batch
// so every downstream consumer — including the delta-log — references
// the same ids the engine will operate on.

function preAssignIds(commands: readonly CanvasCommand[]): CanvasCommand[] {
  const out: CanvasCommand[] = [];
  for (const cmd of commands) {
    if (cmd.type === 'CREATE_NODES') {
      const nodes = cmd.nodes.map((n) => {
        if (n.id) return n;
        return { ...n, id: createId('node') as CanvasNodeId };
      });
      out.push({ ...cmd, nodes });
      continue;
    }
    if (cmd.type === 'CONNECT_NODES') {
      const edges = cmd.edges.map((e) => {
        if (e.id) return e;
        return { ...e, id: createId('edge') as CanvasEdgeId };
      });
      out.push({ ...cmd, edges });
      continue;
    }
    out.push(cmd);
  }
  return out;
}

// ── Image node size normalization ────────────────────────────────────────
//
// Image nodes should render at their source image's real aspect ratio. Agents
// provide only a target `width`; the server reads the artifact and derives the
// matching `height`. Two entry points share one helper:
//   - CREATE_NODES: fill in the create-input `size.height` before the engine runs.
//   - MERGE_NODE_DATA(src): append a SET_NODE_GEOMETRY so an in-place `src` swap
//     re-fits height to the new image.

/** Read a `src` string off a node's `data` bag, or null when absent/empty. */
function imageDataSrc(data: unknown): string | null {
  const src = (data as Record<string, unknown> | undefined)?.['src'];
  return typeof src === 'string' && src ? src : null;
}

/**
 * Read the image artifact at `src` and return the height that preserves its
 * aspect ratio at `width`. Returns null when the file is missing, unreadable,
 * or not a recognized image — callers then keep whatever size they had. Never
 * throws.
 */
async function aspectHeightForWidth(
  canvasId: string,
  src: string,
  width: number,
): Promise<number | null> {
  try {
    const dim = await readImageDimensions(space(canvasId).artifacts, src);
    if (!dim?.width || !dim?.height || dim.width <= 0 || dim.height <= 0) {
      return null;
    }
    return Math.round(width * (dim.height / dim.width));
  } catch (error) {
    log.warn({ canvasId, src, error }, 'Failed to read image aspect ratio');
    return null;
  }
}

/**
 * Read just enough of an image blob to extract its intrinsic dimensions.
 *
 * `imageSize` only needs the format header (a few KB for PNG/GIF/WEBP/BMP; a
 * little more for some JPEGs), so we read a 64 KB head range instead of the
 * whole blob — a multi-MB artifact would otherwise be read fully into memory
 * here, and this runs inside the executor's per-canvas write lock. Only when the
 * head chunk is too small to carry the dimension marker (e.g. a JPEG with a
 * large EXIF thumbnail before its SOF) do we fall back to reading the entire
 * blob. Returns null when the blob is absent; can throw when the bytes are not
 * a recognized image — the caller treats both as null.
 */
async function readImageDimensions(
  blobs: BlobScope,
  name: string,
): Promise<{ width?: number; height?: number } | null> {
  const HEAD_BYTES = 64 * 1024;
  const opened = await blobs.open(name, { start: 0, end: HEAD_BYTES - 1 });
  if (!opened) return null;

  const chunks: Buffer[] = [];
  for await (const chunk of opened.body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  try {
    const dim = imageSize(Buffer.concat(chunks));
    if (dim?.width && dim?.height) return dim;
  } catch {
    // Head chunk too small / dimension marker not reached yet — fall through
    // to the (rare) full-blob read below.
  }

  const full = await blobs.read(name);
  return full ? imageSize(full) : null;
}

/**
 * CREATE_NODES: for image nodes given a `width` but no `height`, fill in the
 * height from the source image's real aspect ratio.
 */
async function normalizeImageNodeSizes(
  canvasId: string,
  commands: readonly CanvasCommand[],
): Promise<CanvasCommand[]> {
  const out: CanvasCommand[] = [];
  for (const cmd of commands) {
    if (cmd.type !== 'CREATE_NODES') {
      out.push(cmd);
      continue;
    }
    const nodes = await Promise.all(
      cmd.nodes.map(async (node) => {
        if (
          node.nodeType !== 'image' ||
          !node.size ||
          typeof node.size.height === 'number'
        ) {
          return node;
        }
        const src = imageDataSrc(node.data);
        if (!src) return node;
        const height = await aspectHeightForWidth(
          canvasId,
          src,
          node.size.width,
        );
        if (height === null) return node;
        return { ...node, size: { width: node.size.width, height } };
      }),
    );
    out.push({ ...cmd, nodes });
  }
  return out;
}

/**
 * MERGE_NODE_DATA(src): when an agent points an existing image node at a new
 * artifact its aspect ratio changes. Append a SET_NODE_GEOMETRY (keeping the
 * node's current width) so height tracks the new image. Skipped when the same
 * batch already sets that node's geometry explicitly.
 */
async function normalizeMergeImageGeometry(
  canvasId: string,
  commands: readonly CanvasCommand[],
  prestateNodes: readonly CanvasNode[],
  /** Every command of the request, when `commands` is one edit of it. */
  allCommands: readonly CanvasCommand[] = commands,
): Promise<CanvasCommand[]> {
  const nodeById = new Map<string, CanvasNode>();
  for (const node of prestateNodes) {
    if (typeof node.id === 'string') nodeById.set(node.id, node);
  }
  const explicitGeometry = new Set<string>();
  for (const cmd of allCommands) {
    if (cmd.type === 'SET_NODE_GEOMETRY') {
      for (const item of cmd.items) explicitGeometry.add(item.nodeId);
    }
  }

  const out: CanvasCommand[] = [];
  for (const cmd of commands) {
    out.push(cmd);
    if (cmd.type !== 'MERGE_NODE_DATA') continue;

    const items: Extract<
      CanvasCommand,
      { type: 'SET_NODE_GEOMETRY' }
    >['items'] = [];
    for (const entry of cmd.patches) {
      if (explicitGeometry.has(entry.nodeId)) continue;
      const src = entry.patch?.['src'];
      if (typeof src !== 'string' || !src) continue;
      const node = nodeById.get(entry.nodeId);
      if (node?.type !== 'image') continue;
      const width = (node.style as Record<string, unknown> | undefined)?.[
        'width'
      ];
      if (typeof width !== 'number' || width <= 0) continue;
      const height = await aspectHeightForWidth(canvasId, src, width);
      if (height === null) continue;
      items.push({ nodeId: entry.nodeId, size: { width, height } });
    }
    if (items.length > 0) out.push({ type: 'SET_NODE_GEOMETRY', items });
  }
  return out;
}

/**
 * SET_NODE_GEOMETRY: agents can pin an image node to an arbitrary width/height,
 * which would letterbox the image (it renders `object-contain`, so it never
 * distorts — it just gains whitespace bars). For any geometry item that sets a
 * `width` on an image node, recompute `height` from the source image's real
 * aspect ratio so the node box always hugs the image. Also fixes width-only
 * items, which would otherwise clear the pinned height and collapse the node.
 *
 * `src` is resolved by a forward walk so an in-batch create/`src`-swap that
 * precedes the resize uses the correct image. Nodes handled by
 * {@link normalizeMergeImageGeometry} are disjoint (that pass only appends
 * geometry for nodes WITHOUT an explicit item), so the two never double-read.
 */
async function normalizeSetGeometryImageSizes(
  canvasId: string,
  commands: readonly CanvasCommand[],
  prestateNodes: readonly CanvasNode[],
): Promise<CanvasCommand[]> {
  // nodeId → current image `src`; only image nodes are tracked.
  const imageSrcById = new Map<string, string>();
  for (const node of prestateNodes) {
    if (node.type !== 'image' || typeof node.id !== 'string') continue;
    const src = imageDataSrc(node.data);
    if (src) imageSrcById.set(node.id, src);
  }

  const out: CanvasCommand[] = [];
  for (const cmd of commands) {
    // Update the src map from creates / src-swaps BEFORE handling a resize,
    // so a create-then-resize (or merge-then-resize) in this batch resolves.
    if (cmd.type === 'CREATE_NODES') {
      for (const node of cmd.nodes) {
        if (node.nodeType !== 'image' || !node.id) continue;
        const src = imageDataSrc(node.data);
        if (src) imageSrcById.set(node.id, src);
      }
    } else if (cmd.type === 'MERGE_NODE_DATA') {
      for (const patch of cmd.patches) {
        if (!imageSrcById.has(patch.nodeId)) continue;
        const src = patch.patch?.['src'];
        if (typeof src === 'string' && src) imageSrcById.set(patch.nodeId, src);
      }
    }

    if (cmd.type !== 'SET_NODE_GEOMETRY') {
      out.push(cmd);
      continue;
    }

    const items = await Promise.all(
      cmd.items.map(async (item) => {
        if (!item.size || typeof item.size.width !== 'number') return item;
        const src = imageSrcById.get(item.nodeId);
        if (!src) return item;
        const height = await aspectHeightForWidth(
          canvasId,
          src,
          item.size.width,
        );
        if (height === null || height === item.size.height) return item;
        return { ...item, size: { width: item.size.width, height } };
      }),
    );
    out.push({ ...cmd, items });
  }
  return out;
}

// ── Edits ────────────────────────────────────────────────────────────────

/** A request's edits while the Server prepares them. */
interface PreparedEdits {
  edits: ExecuteEditInput[];
  /**
   * The request was a plain command list: every command is its own edit,
   * also one the Server adds while preparing.
   */
  perCommand: boolean;
}

/**
 * The one place a plain command list becomes edits: one edit per command,
 * each quoting the request's `basis`.
 */
function preparedEditsOf(input: ExecuteOnServerInput): PreparedEdits {
  if (input.edits) {
    if (input.commands !== undefined)
      throw new Error('Give an execute request edits or commands, not both');
    return {
      edits: input.edits.map((edit) => ({ ...edit })),
      perCommand: false,
    };
  }
  return {
    edits: editsPerCommand(input.commands ?? [], input.basis),
    perCommand: true,
  };
}

function flatCommands(edits: readonly ExecuteEditInput[]): CanvasCommand[] {
  return edits.flatMap((edit) => edit.commands);
}

/**
 * Run a transform over all commands of the request at once and put the
 * result back into the edits. The transform returns one command per command.
 */
async function transformCommands(
  prepared: PreparedEdits,
  transform: (
    commands: readonly CanvasCommand[],
  ) => CanvasCommand[] | Promise<CanvasCommand[]>,
): Promise<PreparedEdits> {
  const before = flatCommands(prepared.edits);
  const after = await transform(before);
  if (after.length !== before.length)
    throw new Error('A command transform changed the number of commands');
  let offset = 0;
  return {
    ...prepared,
    edits: prepared.edits.map((edit) => {
      const commands = after.slice(offset, offset + edit.commands.length);
      offset += edit.commands.length;
      return { ...edit, commands };
    }),
  };
}

// ── Public entry ─────────────────────────────────────────────────────────

/** One edit of a request: the commands of one intent, taken or refused whole. */
export interface ExecuteEditInput {
  /**
   * The read version the edit was made on (an opaque string from an earlier
   * `basis` output). When given, the edit is checked against the nodes it
   * targets — see `read-version.ts` — and refused with `stale-target` /
   * `stale-parent` if they changed since.
   */
  basis?: string;
  /**
   * Earlier edits of the same caller this one was made on top of: of this
   * request, or of an earlier one by its request id. It does not run when
   * one of them did not take effect.
   */
  after?: readonly CanvasExecuteEditRef[];
  commands: readonly CanvasCommand[];
}

export interface ExecuteOnServerInput {
  canvasId: string;
  /**
   * The request as edits. Each takes effect as a whole or not at all, and
   * an edit that does not leaves the others to apply.
   */
  edits?: readonly ExecuteEditInput[];
  /**
   * The request as a plain command list — the Agent route's `{ commands }`
   * and the Server's own callers. It is {@link edits} with one edit per
   * command (each quoting {@link basis}), so a command that fails is
   * skipped and the others still apply. Give `edits` or `commands`, not
   * both.
   */
  commands?: readonly CanvasCommand[];
  originator: ExecuteOriginator;
  /**
   * The turn of `originator.threadId`'s conversation this write is made in,
   * as its history names it. Set by {@link executeOnServer} itself for an
   * Agent's write; recorded on the nodes the write makes or changes.
   */
  sourceTurn?: string;
  runId?: string;
  /**
   * When true, derive {@link CanvasChangeRecord}s from the batch deltas
   * (label + inverse deltas + staleness fingerprint) and return them in
   * `changes`. Off by default — only the out-of-band `/execute` route
   * (ACP agents) opts in so the built-in agent path pays no cost.
   */
  computeChanges?: boolean;
  /** Internal coordination hook; ordinary callers always publish. */
  publish?: boolean;
  /** Validated cross-Space move retains the original execution identity. */
  agentNodeMoveState?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Makes the call safe to retry. The response is stored under
   * (`principalId`, `operationId`) in the same commit as the write it
   * describes; calling again with the same id and the same request returns
   * that stored response (`replayed: true`) instead of applying the batch a
   * second time. `operationId` must be a UUID.
   *
   * Honoured by {@link executeOnServer} only. Omitted, nothing is looked up
   * and nothing is stored.
   */
  request?: { operationId: string; principalId: string };
  /** With {@link commands}: the read version every command is checked against. */
  basis?: string;
  /** Return the read version of the state this call leaves behind. */
  issueBasis?: boolean;
  /**
   * The browser page the batch comes from: the transport's principal and
   * the page's own id. A node this page created or re-parented itself is
   * not stale for it, and what this batch creates or re-parents is recorded
   * as its change — provided every command was checked against a read
   * version.
   */
  page?: { principalId: string; pageId: string };
  /**
   * The thread id exactly as the caller sent it, when the entry point
   * checked it and `originator.threadId` holds only what survived the check.
   * Used to recognise a repeated request: a retry must match the original
   * even if the thread stopped belonging to the Space in between.
   */
  claimedThreadId?: string;
  /**
   * Keep the executed commands in the stored outcome, for an entry point
   * whose response echoes them (the Agent route). Without it a result
   * record holds no command.
   */
  echoCommands?: boolean;
  /**
   * Hold `coverUrl` to the agent command contract: PDF only, resolved to an
   * existing raster artifact, rejected otherwise. Set by the entry points
   * that validate against that contract; other agent-origin callers keep
   * their covers verbatim.
   */
  agentCovers?: boolean;
}

/** What became of one edit; mirrors `CanvasExecuteEditOutcome` on the wire. */
export interface ExecuteEditOutcome {
  /** None of the edit's commands failed. When false, nothing of it applied. */
  applied: boolean;
  reason?: CanvasCommandFailureReason;
  /** Position, within the edit, of the command that failed. */
  failedAt?: number;
  /** The edit's commands, as positions in the flat `results`. */
  start: number;
  count: number;
}

export interface ExecuteOnServerOutput {
  canvasId: string;
  fromVersion: number;
  toVersion: number;
  /**
   * In-memory rows: a replace names only the fields that changed, a
   * deletion still holds the node (so a caller can invert the batch). Use
   * `toWireDeltas` before sending them anywhere.
   */
  deltas: Delta[];
  /** One outcome per edit of the request, in order. */
  edits: ExecuteEditOutcome[];
  /**
   * The request stated its edits itself (not a plain command list), so its
   * caller is answered per edit.
   */
  statedAsEdits?: true;
  /** One entry per command across all edits, in order. */
  results: Array<{
    /**
     * The command as executed. Absent on a replayed output whose stored
     * outcome does not keep the commands.
     */
    command?: CanvasCommand;
    applied: boolean;
    reason?: CanvasCommandFailureReason;
    /**
     * For CREATE_NODES commands, the server-assigned id of every created
     * node (with its label) so the agent can reference them in a follow-up
     * CONNECT_NODES / SET_NODE_PARENT call instead of inventing ids. Image
     * nodes additionally carry their server-derived width/height/src for
     * exact follow-up layout. Also emitted for MERGE_NODE_DATA writes that
     * change an image src, and for INITIALIZE_PDF_NOTE (new or reused Note).
     */
    nodes?: Array<{
      nodeId: string;
      label?: string;
      width: number;
      height: number;
      src?: string;
    }>;
    /** Server-assigned IDs for edges created by CONNECT_NODES. */
    edges?: Array<{
      edgeId: string;
      source: string;
      target: string;
    }>;
  }>;
  /** Commands as the executor saw them — ids assigned, source-stamped. */
  commands: CanvasCommand[];
  /**
   * Subset of `PendingEffects` that clients need to drain locally.
   *
   * `mutatedNodes` names the nodes the batch created or whose data it
   * changed; a page reads them from its own state.
   */
  pendingEffects: {
    mutatedNodes: CanvasNode[];
    deletedNodeIds: string[];
    contentEditedNodeIds: string[];
    deferredFitFrameIds: string[];
  };
  /**
   * Per-change review records (label + inverse deltas + staleness
   * fingerprint). Only populated when `computeChanges` was requested.
   */
  changes?: CanvasChangeRecord[];
  /**
   * Compare-and-swap rejections. Non-empty only when an agent
   * `MERGE_NODE_DATA` content write targeted a stale (or never-read)
   * node; the whole batch is then a no-op (nothing applied) and the
   * caller reconciles from `currentContent` / `currentRev`.
   */
  conflicts?: ExecuteConflict[];
  viewConflicts?: InteractiveViewConflict[];
  /**
   * Stored content revision of every node whose saved content this batch
   * created or changed ({@link contentChangedNodeIds}), read back after the
   * commit. A response answered from a result record carries the revisions
   * of the records that commit handed to storage.
   */
  nodeContentRevisions?: Record<string, string>;
  /** Read version of the state this call left behind (`issueBasis`). */
  basis?: string;
  /** The request id this response is stored under, when one was supplied. */
  operationId?: string;
  /**
   * The run id the batch was journalled under. Present only when a request
   * id was supplied, so a replay reports the original run and not a new one.
   */
  runId?: string;
  /**
   * This answers an earlier call with the same request id, from its stored
   * outcome: `deltas` and `pendingEffects.mutatedNodes` are empty, and
   * {@link outcome} is what a caller is told.
   */
  replayed?: true;
  /** The stored outcome a replayed output was built from. */
  outcome?: ExecuteOutcome;
}

/** The request id was already used for a different request. */
export class ExecuteRequestReusedError extends Error {
  readonly operationId: string;
  constructor(operationId: string) {
    super(`Request id ${operationId} was already used for a different request`);
    this.name = 'ExecuteRequestReusedError';
    this.operationId = operationId;
  }
}

/**
 * Storage failed in a way that leaves it unknown whether the batch was
 * saved. The caller must ask again with the same request id; it must not
 * treat this as a rejection.
 */
export class ExecuteOutcomeUnknownError extends Error {
  readonly operationId: string;
  constructor(operationId: string, cause: unknown) {
    super(`The outcome of request ${operationId} is unknown`, { cause });
    this.name = 'ExecuteOutcomeUnknownError';
    this.operationId = operationId;
  }
}

/** The supplied read version does not name a version of this Space. */
export class ExecuteBasisError extends Error {
  readonly basis: string;
  constructor(basis: string) {
    super('The read version is not one this Space issued');
    this.name = 'ExecuteBasisError';
    this.basis = basis;
  }
}

// ── Reliable save ────────────────────────────────────────────────────────
//
// Everything below is reached only when the caller supplied a request id.

/** A request id, resolved once at the entry point. */
interface ReliableRequest {
  readonly key: SaveKey;
  readonly digest: string;
}

type SpaceHandle = ReturnType<typeof space>;

function reliableRequestOf(input: ExecuteOnServerInput): ReliableRequest {
  const key = normalizeSaveKey(input.request as SaveKey);
  return {
    key,
    // `runId` is correlation, not content: a retry may carry a new one.
    digest: digestJson({
      canvasId: input.canvasId,
      // A plain command list keeps the digest it always had, so a retry of
      // a request made before edits existed still matches its record.
      ...(input.edits
        ? { edits: input.edits }
        : { commands: input.commands ?? [], basis: input.basis ?? null }),
      source: input.originator.source,
      threadId: input.claimedThreadId ?? input.originator.threadId ?? null,
    }),
  };
}

/** Hand back a stored outcome, or refuse an id reused for something else. */
function replayStored(
  request: ReliableRequest,
  stored: StoredSaveResult,
): ExecuteOnServerOutput {
  if (stored.digest !== request.digest) {
    throw new ExecuteRequestReusedError(request.key.operationId);
  }
  const outcome = readStoredOutcome(stored.response);
  if (!outcome) {
    throw new Error(
      `The stored result of request ${request.key.operationId} cannot be read`,
    );
  }
  return replayedOutput(outcome);
}

async function lookupReplay(
  handle: SpaceHandle,
  request: ReliableRequest,
): Promise<ExecuteOnServerOutput | null> {
  const stored = await handle.save.lookup(request.key);
  return stored ? replayStored(request, stored) : null;
}

/**
 * The result record for `output`: its outcome, never the deltas or nodes of
 * the call. An outcome too large for a record is stored without its
 * optional parts, so a repeat of the request still finds it and does not
 * execute again. `null` — the batch is then saved the ordinary way, and a
 * retry is a new request — is left for an outcome that cannot be stored at
 * all.
 */
function saveResultFor(
  canvasId: string,
  request: ReliableRequest,
  output: ExecuteOnServerOutput,
  echoCommands: boolean,
): SaveResult | null {
  const whole = outcomeOf(output, echoCommands);
  const outcome = storableOutcome(whole);
  if (!outcome) {
    log.warn(
      { canvasId, operationId: request.key.operationId },
      'Execute outcome is not storable; saving without a result record',
    );
    return null;
  }
  if (outcome !== whole) {
    log.warn(
      { canvasId, operationId: request.key.operationId },
      'Execute outcome exceeds the result record limit; stored without its optional parts',
    );
  }
  return { key: request.key, digest: request.digest, response: outcome };
}

/**
 * Decide what a storage failure means for a call that carried a request id.
 *
 * The write may or may not have landed. The result record is stored in the
 * same commit, so its presence settles it: found means saved, absent means
 * not. Only when that question cannot be answered either is the outcome
 * reported as unknown.
 *
 * @returns the stored result when the write did land; otherwise throws.
 */
async function settleFailedSave(
  handle: SpaceHandle,
  request: ReliableRequest,
  failure: unknown,
): Promise<StoredSaveResult> {
  if (failure instanceof SaveIdReusedError) {
    throw new ExecuteRequestReusedError(request.key.operationId);
  }
  let stored: StoredSaveResult | null;
  try {
    stored = await handle.save.lookup(request.key);
  } catch {
    throw new ExecuteOutcomeUnknownError(request.key.operationId, failure);
  }
  if (!stored) throw failure;
  if (stored.digest !== request.digest) {
    throw new ExecuteRequestReusedError(request.key.operationId);
  }
  return stored;
}

/**
 * Store the outcome of a batch that changed nothing, and return what the
 * caller should be given.
 */
async function recordUnchangedOutcome(
  handle: SpaceHandle,
  request: ReliableRequest | undefined,
  output: ExecuteOnServerOutput,
  echoCommands: boolean,
): Promise<ExecuteOnServerOutput> {
  if (!request) return output;
  const result = saveResultFor(output.canvasId, request, output, echoCommands);
  if (!result) return output;
  try {
    const recorded = await handle.save.record({
      expectedVersion: output.fromVersion,
      result,
    });
    if (recorded.ok) return output;
    if (recorded.reason === 'result-exists') {
      return replayStored(request, recorded.stored);
    }
    // Nothing was applied and nothing was stored: a retry starts afresh.
    log.warn(
      {
        canvasId: output.canvasId,
        operationId: request.key.operationId,
        actualVersion: recorded.actualVersion,
      },
      'Space moved while recording an unchanged outcome; not stored',
    );
    return output;
  } catch (error) {
    // Found: the record landed and only its acknowledgement was lost.
    await settleFailedSave(handle, request, error);
    return output;
  }
}

/** Requests being executed right now, by Workspace, Space and request key. */
const requestsInFlight = new Map<string, Promise<unknown>>();

/**
 * Run `task` unless the same request is already running; in that case wait
 * for it first. The waiter then runs too — and finds the stored result — so
 * a request that failed without storing anything is simply attempted again.
 */
async function withRequestSingleFlight<T>(
  flightKey: string,
  task: () => Promise<T>,
): Promise<T> {
  for (;;) {
    const running = requestsInFlight.get(flightKey);
    if (!running) break;
    await running.catch(() => undefined);
  }
  const mine = task();
  requestsInFlight.set(flightKey, mine);
  try {
    return await mine;
  } finally {
    if (requestsInFlight.get(flightKey) === mine) {
      requestsInFlight.delete(flightKey);
    }
  }
}

export class CanvasChangeConflictError extends Error {}

export class CanvasNotFoundError extends Error {
  readonly canvasId: string;
  constructor(canvasId: string) {
    super(`Canvas not found: ${canvasId}`);
    this.name = 'CanvasNotFoundError';
    this.canvasId = canvasId;
  }
}

/** Pending effects as they travel: the mutated nodes by id. */
function toWirePendingEffects(effects: {
  mutatedNodes: readonly CanvasNode[];
  deletedNodeIds: readonly string[];
  contentEditedNodeIds: readonly string[];
  deferredFitFrameIds: readonly string[];
}): {
  mutatedNodeIds: string[];
  deletedNodeIds: string[];
  contentEditedNodeIds: string[];
  deferredFitFrameIds: string[];
} {
  return {
    mutatedNodeIds: [...new Set(effects.mutatedNodes.map((node) => node.id))],
    deletedNodeIds: [...effects.deletedNodeIds],
    contentEditedNodeIds: [...effects.contentEditedNodeIds],
    deferredFitFrameIds: [...effects.deferredFitFrameIds],
  };
}

/**
 * The answer of `POST /api/canvas/:canvasId/execute` for `output`: results
 * per edit, rows reduced to what changed, mutated nodes by id, and no echo
 * of the commands.
 */
export function toExecuteResponse(
  output: ExecuteOnServerOutput,
  runId?: string,
): PostCanvasExecuteResponse {
  // Everything but the deltas comes from the outcome, so a repeated request
  // (answered from the stored outcome) is told the same as the first call.
  const outcome = outcomeOf(output, false);
  return {
    canvasId: outcome.canvasId,
    fromVersion: outcome.fromVersion,
    toVersion: outcome.toVersion,
    ...(output.replayed ? {} : { deltas: toWireDeltas(output.deltas) }),
    edits: outcome.edits.map((edit) => ({
      applied: edit.applied,
      ...(edit.reason ? { reason: edit.reason } : {}),
      ...(edit.failedAt !== undefined ? { failedAt: edit.failedAt } : {}),
      results: outcome.results
        .slice(edit.start, edit.start + edit.count)
        .map((result) => ({
          applied: result.applied,
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.nodes ? { nodes: result.nodes } : {}),
          ...(result.edges ? { edges: result.edges } : {}),
        })),
    })),
    pendingEffects: outcome.pendingEffects,
    ...(outcome.nodeContentRevisions
      ? { nodeContentRevisions: outcome.nodeContentRevisions }
      : {}),
    ...((outcome.runId ?? runId) ? { runId: outcome.runId ?? runId } : {}),
    ...(outcome.operationId ? { operationId: outcome.operationId } : {}),
    ...(outcome.basis ? { basis: outcome.basis } : {}),
    ...(output.replayed ? { replayed: true as const } : {}),
    ...(outcome.incomplete ? { incomplete: true as const } : {}),
  };
}

type CanvasUpdateData = Extract<CanvasSyncEvent, { type: 'update' }>['data'];

/** What a write to a Space left: the part of it an update carries. */
type CanvasWrite = Pick<
  ExecuteOnServerOutput,
  | 'fromVersion'
  | 'toVersion'
  | 'deltas'
  | 'pendingEffects'
  | 'nodeContentRevisions'
>;

/**
 * The update that takes a page from the version before a write to the one
 * after it. Every writer builds its update here, so what an update carries
 * is decided in one place; `about` adds what only that writer knows (who
 * made the write, the request it answers, the review records it produced).
 */
function canvasUpdateOf(
  write: CanvasWrite,
  about?: Omit<Partial<CanvasUpdateData>, keyof CanvasWrite>,
): CanvasSyncEvent {
  return {
    type: 'update',
    data: {
      fromVersion: write.fromVersion,
      toVersion: write.toVersion,
      deltas: write.deltas,
      pendingEffects: toWirePendingEffects(write.pendingEffects),
      ...(write.nodeContentRevisions
        ? { nodeContentRevisions: write.nodeContentRevisions }
        : {}),
      ...about,
    },
  };
}

/** Publish a system lifecycle batch after its related metadata has settled. */
export function publishCanvasExecution(output: ExecuteOnServerOutput): void {
  if (output.toVersion === output.fromVersion) return;
  publishCanvasUpdate(
    output.canvasId,
    canvasUpdateOf(
      output,
      output.operationId ? { operationId: output.operationId } : undefined,
    ),
  );
}

/**
 * Execute a batch of canvas commands against `canvasId`'s authoritative
 * state. Atomic per-canvas (mutex-guarded). On success the canvas
 * `version` is bumped by one and a single row is appended to the
 * delta log.
 *
 * No-op batches (every command rejected or the diff is empty) leave the
 * version untouched and skip the log append — concurrent UI clients
 * see no change and never get spurious 409s from idempotent calls.
 */
export async function executeOnServer(
  input: ExecuteOnServerInput,
): Promise<ExecuteOnServerOutput> {
  assertCurrentCanvasCommands(flatCommands(preparedEditsOf(input).edits));
  const lease = acquireWorkspaceOperationLease();
  try {
    if (!input.request) return await executeUnlocked(input, undefined);

    const { canvasId } = input;
    const request = reliableRequestOf(input);
    return await withRequestSingleFlight(
      JSON.stringify([
        getWorkspaceKey(),
        canvasId,
        request.key.principalId,
        request.key.operationId,
      ]),
      async () => {
        // Before any preparation: a retry must not mint new ids or import
        // foreign sources a second time.
        const replay = await lookupReplay(space(canvasId), request);
        if (replay) return replay;
        return executeUnlocked(
          { ...input, runId: input.runId ?? createId('run') },
          request,
        );
      },
    );
  } finally {
    lease.release();
  }
}

/** Prepare a batch outside the Canvas mutex, then run it inside. */
async function executeUnlocked(
  input: ExecuteOnServerInput,
  request: ReliableRequest | undefined,
): Promise<ExecuteOnServerOutput> {
  const { canvasId, originator } = input;
  let prepared = await transformCommands(preparedEditsOf(input), preAssignIds);

  // Normalize agent-authored `data.src` values into artifact keys BEFORE the
  // per-canvas mutex: an ACP agent may point a node at an RFS upload
  // (`upload/foo.png`) or an online URL, neither of which the web can render.
  // `importForeignNodeSources` copies / downloads the bytes into `.artifacts/`
  // and rewrites `src` to the bare key. It only reads scratch bytes and writes
  // fresh artifact files (unique ids, no topology contention), so keeping it
  // outside the mutex means a slow online download never stalls concurrent
  // writes to the same canvas. Idempotent for values that are already artifact
  // keys / `/api/` URLs / `data:` URIs.
  const stagedCoverUploads: string[] = [];
  if (originator.source === 'agent') {
    prepared = await transformCommands(prepared, (commands) =>
      importForeignNodeSources(canvasId, commands, {
        agentCovers: input.agentCovers,
        stagedCoverUploads,
      }),
    );

    // For image nodes with only width specified, calculate height from actual
    // image aspect ratio. This ensures correct proportions for all image sources.
    prepared = await transformCommands(prepared, (commands) =>
      normalizeImageNodeSizes(canvasId, commands),
    );
  }

  // Read outside the mutex: it is a read of the conversation's history, and
  // a slow one must not hold up other writes to the Space.
  const sourceTurn =
    originator.source === 'agent' && originator.threadId
      ? await currentSourceTurn(canvasId, originator.threadId)
      : undefined;

  const output = await withCanvasMutex(canvasId, () =>
    executeLocked(
      sourceTurn ? { ...input, sourceTurn } : input,
      prepared,
      request,
    ),
  );
  // Cover uploads outlive a batch that threw or had a command rejected, so
  // the corrected retry can still name them.
  if (output.results.every((result) => result.applied))
    await reclaimStagedUploads(stagedCoverUploads);
  return output;
}

/**
 * Execute against a Canvas whose write mutex is already held by the caller.
 *
 * Cross-Canvas application services use this entry to keep both Canvas locks
 * across a coordinated operation. Ordinary callers must use
 * {@link executeOnServer}.
 */
export async function executeOnServerAlreadyLocked(
  input: ExecuteOnServerInput,
): Promise<ExecuteOnServerOutput> {
  return executeLocked(input, preparedEditsOf(input), undefined);
}

async function executeLocked(
  input: ExecuteOnServerInput,
  preparedEdits: PreparedEdits,
  request: ReliableRequest | undefined,
): Promise<ExecuteOnServerOutput> {
  const { canvasId } = input;
  const commands = flatCommands(preparedEdits.edits);
  assertCurrentCanvasCommands(commands);

  const handle = space(canvasId);
  if (request) {
    // The entry-point lookup ran before the mutex; the same request may have
    // been saved by another caller in between.
    const replay = await lookupReplay(handle, request);
    if (replay) return replay;
  }
  const canvas = await handle.read();
  if (!canvas) throw new CanvasNotFoundError(canvasId);

  // Executor prestate is whole-Space work: every md-backed node in the
  // topology needs its stored content before the engine sees it.
  const records = await handle.nodes.list();

  // Hydrate per-node content from .md sidecars before the engine sees
  // the prestate — handlers like MERGE_NODE_DATA need the current
  // `data.content` to merge against, but topology never carries it.
  const prestateNodes = hydrateCanvasNodes(
    records,
    canvas.state.nodes as CanvasNode[],
  );
  const draftPatches = new Map<string, Record<string, unknown>>();
  for (const command of commands) {
    if (command.type === 'CREATE_NODES') {
      for (const node of command.nodes) {
        if (
          prestateNodes.some(
            (current) => current.id === node.id && current.type === 'question',
          )
        ) {
          throw new Error(
            'An existing Agent Node identity cannot be recreated',
          );
        }
        if (node.id)
          draftPatches.set(node.id, {
            ...draftPatches.get(node.id),
            ...node.data,
          });
      }
    }
    if (command.type !== 'MERGE_NODE_DATA') continue;
    for (const entry of command.patches) {
      if (
        prestateNodes.some(
          (node) => node.id === entry.nodeId && node.type === 'question',
        )
      )
        validateAgentNodeEditableData(entry.patch);
      draftPatches.set(entry.nodeId, {
        ...draftPatches.get(entry.nodeId),
        ...entry.patch,
      });
    }
  }
  const releaseDrafts = await guardAgentNodeDraftEditsAlreadyLocked(
    canvasId,
    prestateNodes.flatMap((current) => {
      const patch = draftPatches.get(current.id);
      return patch ? [{ current, patch }] : [];
    }),
  );
  try {
    // Canonical confirmation can persist Bound while this mutex is held.
    const confirmedCanvas = await handle.read();
    if (!confirmedCanvas) throw new CanvasNotFoundError(canvasId);
    const promoted = confirmedCanvas.version !== canvas.version;
    const confirmedRecords = promoted ? await handle.nodes.list() : records;
    return await executePreparedOnServerAlreadyLocked(input, request, {
      handle,
      canvas: confirmedCanvas,
      edits: preparedEdits,
      prestateNodes: promoted
        ? hydrateCanvasNodes(
            confirmedRecords,
            confirmedCanvas.state.nodes as CanvasNode[],
          )
        : prestateNodes,
      prestateEdges: (confirmedCanvas.state.edges ?? []) as CanvasEdge[],
      records: confirmedRecords,
    });
  } finally {
    releaseDrafts();
  }
}

async function executePreparedOnServerAlreadyLocked(
  input: ExecuteOnServerInput,
  request: ReliableRequest | undefined,
  prepared: {
    handle: ReturnType<typeof space>;
    canvas: CanvasFile;
    edits: PreparedEdits;
    prestateNodes: CanvasNode[];
    prestateEdges: CanvasEdge[];
    /** The stored node records `prestateNodes` was hydrated from. */
    records: ReadonlyMap<string, NodeSnapshot>;
  },
): Promise<ExecuteOnServerOutput> {
  const { canvasId, originator, runId } = input;
  const { handle, canvas, prestateNodes, prestateEdges } = prepared;
  let edits = prepared.edits.edits;
  const { perCommand } = prepared.edits;
  const fromVersion = canvas.version;

  // Stamps are read only when the caller quotes or asks for a read version;
  // the first such call is what gives a Space its baseline.
  let stamps: SpaceStamps | null = null;
  if (
    edits.some((edit) => edit.basis !== undefined) ||
    input.basis !== undefined ||
    input.issueBasis === true
  ) {
    stamps = await handle.save.stamps();
    if (!stamps) throw new CanvasNotFoundError(canvasId);
  }
  // A plain command list quotes its read version once, for the request: it
  // has to be one of this Space's also when the list is empty.
  if (
    input.basis !== undefined &&
    !(stamps && resolveReadVersion(input.basis, stamps))
  ) {
    throw new ExecuteBasisError(input.basis);
  }
  const resolved = await resolveEdits({
    edits,
    stamps,
    principalId: input.page?.principalId ?? request?.key.principalId,
    lookup: (key) => handle.save.lookup(key),
  });
  if (!resolved.ok) throw new ExecuteBasisError(resolved.basis);
  /** Decoded read version and `after` of each edit, by the edit object. */
  const resolvedOf = new Map<ExecuteEditInput, ResolvedEdit | undefined>(
    edits.map((edit, index) => [edit, resolved.edits[index]] as const),
  );
  const page = input.page
    ? pageKeyOf(input.page.principalId, input.page.pageId)
    : undefined;
  /** Commands the Server appends below; not checked on their own. */
  const serverAppended = new Set<CanvasCommand>();

  /** Fields every response of this call carries, whatever its outcome. */
  const envelope = (version: number): Partial<ExecuteOnServerOutput> => ({
    ...(perCommand ? {} : { statedAsEdits: true as const }),
    ...(stamps && input.issueBasis === true
      ? { basis: encodeBasis(stamps.lineage, version) }
      : {}),
    ...(request
      ? {
          operationId: request.key.operationId,
          ...(runId ? { runId } : {}),
        }
      : {}),
  });

  /**
   * Replace the commands of every edit, one for one. The decoded read
   * version follows the edit.
   */
  const mapCommands = (
    transform: (command: CanvasCommand) => CanvasCommand,
  ): void => {
    edits = edits.map((edit) => {
      const next = { ...edit, commands: edit.commands.map(transform) };
      resolvedOf.set(next, resolvedOf.get(edit));
      return next;
    });
  };

  // Automatic preprocessing can arrive after an agent or user rename.
  // Filter only its label fields at the actual commit, not at request time.
  mapCommands((command) =>
    command.type !== 'MERGE_NODE_DATA'
      ? command
      : {
          ...command,
          patches: command.patches.map((entry) => {
            const node = prestateNodes.find(
              (candidate) => candidate.id === entry.nodeId,
            );
            if (
              entry.patch.labelSource !== 'auto' ||
              !isLabelProtected(node?.data.labelSource, node?.data.label)
            )
              return entry;
            const {
              label: _label,
              labelSource: _source,
              ...patch
            } = entry.patch;
            return { ...entry, patch };
          }),
        },
  );

  // Only the World's rules consult it, and only World has managed previews,
  // so an ordinary Space never pays for the catalogue read.
  const liveCanvasIds = isWorldCanvasId(canvasId)
    ? await readLiveSpaceIds()
    : EMPTY_CANVAS_IDS;

  assertWorldPreviewMutationsAllowed(
    canvasId,
    flatCommands(edits),
    prestateNodes,
    originator.source,
    liveCanvasIds,
  );

  if (originator.source === 'agent') {
    // Order matters: fix explicit image resizes first (edits items in
    // place), then let the merge pass append geometry for src-swaps that
    // have no explicit resize. The two target disjoint node sets.
    const resized = await normalizeSetGeometryImageSizes(
      canvasId,
      flatCommands(edits),
      prestateNodes,
    );
    let offset = 0;
    mapCommands(() => resized[offset++] as CanvasCommand);
    const authored = flatCommands(edits);
    const authoredSet = new Set(authored);
    const extended: ExecuteEditInput[] = [];
    for (const edit of edits) {
      const commands = await normalizeMergeImageGeometry(
        canvasId,
        edit.commands,
        prestateNodes,
        authored,
      );
      for (const command of commands) {
        if (!authoredSet.has(command)) serverAppended.add(command);
      }
      // What the Server adds follows from the command before it. In a plain
      // command list it is an edit of its own like every other command, so a
      // command that fails never undoes another; among stated edits it
      // belongs to the edit of the command it follows from.
      const pieces: ExecuteEditInput[] = perCommand
        ? commands.map((command) => ({ ...edit, commands: [command] }))
        : [{ ...edit, commands }];
      for (const piece of pieces) {
        resolvedOf.set(piece, resolvedOf.get(edit));
        extended.push(piece);
      }
    }
    edits = extended;
  }

  const commands = flatCommands(edits);
  /** Position of each edit's first command in `commands`. */
  const editStarts: number[] = [];
  edits.reduce((start, edit) => {
    editStarts.push(start);
    return start + edit.commands.length;
  }, 0);
  /** The outcome of a request refused before the engine ran. */
  const refusedEdits = (
    conflictIds: ReadonlySet<string>,
  ): ExecuteEditOutcome[] =>
    edits.map((edit, index) => {
      const failedAt = edit.commands.findIndex(
        (command) =>
          command.type === 'MERGE_NODE_DATA' &&
          command.patches.some((patch) => conflictIds.has(patch.nodeId)),
      );
      return {
        applied: false,
        ...(failedAt >= 0 ? { reason: 'conflict' as const, failedAt } : {}),
        start: editStarts[index] ?? 0,
        count: edit.commands.length,
      };
    });

  // Compare-and-swap pre-flight (agent writes only). A stale or
  // never-read content rewrite mutates NOTHING — the whole batch is a
  // no-op and the agent reconciles from the echoed `currentContent`.
  // ui / system writes are trusted and skip the guard.
  if (originator.source === 'agent') {
    const conflicts = collectMergeConflicts(commands, prestateNodes);
    if (conflicts.length > 0) {
      const conflictIds = new Set(conflicts.map((c) => c.nodeId));
      return recordUnchangedOutcome(
        handle,
        request,
        {
          canvasId,
          fromVersion,
          toVersion: fromVersion,
          deltas: [],
          edits: refusedEdits(conflictIds),
          results: commands.map((command) => ({
            command,
            applied: false,
            ...(command.type === 'MERGE_NODE_DATA' &&
            command.patches.some((p) => conflictIds.has(p.nodeId))
              ? { reason: 'conflict' as const }
              : {}),
          })),
          commands,
          pendingEffects: {
            mutatedNodes: [],
            deletedNodeIds: [],
            contentEditedNodeIds: [],
            deferredFitFrameIds: [],
          },
          conflicts,
          ...envelope(fromVersion),
        },
        input.echoCommands === true,
      );
    }
  }

  const viewConflicts = collectInteractiveViewConflicts(
    commands,
    prestateNodes,
  );
  if (viewConflicts.length > 0) {
    const conflictIds = new Set(
      viewConflicts.map((conflict) => conflict.nodeId),
    );
    return recordUnchangedOutcome(
      handle,
      request,
      {
        canvasId,
        fromVersion,
        toVersion: fromVersion,
        deltas: [],
        edits: refusedEdits(conflictIds),
        results: commands.map((command) => ({
          command,
          applied: false,
          ...(command.type === 'MERGE_NODE_DATA' &&
          command.patches.some((patch) => conflictIds.has(patch.nodeId))
            ? { reason: 'conflict' as const }
            : {}),
        })),
        commands,
        pendingEffects: {
          mutatedNodes: [],
          deletedNodeIds: [],
          contentEditedNodeIds: [],
          deferredFitFrameIds: [],
        },
        viewConflicts,
        ...envelope(fromVersion),
      },
      input.echoCommands === true,
    );
  }

  const normalizedDataCommands = normalizeAndValidateDataCommands(
    flatCommands(edits),
    prestateNodes,
  );
  let dataCmdOffset = 0;
  mapCommands(() => normalizedDataCommands[dataCmdOffset++] as CanvasCommand);

  const normalizedViewCommands =
    await normalizeAndValidateInteractiveViewCommands(
      canvasId,
      handle,
      flatCommands(edits),
      prestateNodes,
      originator.source,
    );
  let viewCmdOffset = 0;
  mapCommands(() => normalizedViewCommands[viewCmdOffset++] as CanvasCommand);

  const everyEditChecked = edits.every(
    (edit) => resolvedOf.get(edit)?.version !== undefined,
  );
  const admission: ReadVersionAdmission | undefined =
    stamps && edits.some((edit) => resolvedOf.get(edit)?.version !== undefined)
      ? createReadVersionAdmission({
          edits: edits.map((edit) => {
            const version = resolvedOf.get(edit)?.version;
            return {
              commands: edit.commands,
              ...(version !== undefined ? { version } : {}),
            };
          }),
          stamps,
          prestateNodes,
          ...(page ? { page } : {}),
          exempt: serverAppended,
        })
      : undefined;

  // Positions named by `after` are those of the request as it was sent. A
  // plain command list names none, so the edits the Server added to one
  // shift nothing.
  const { writeResult, commandResults, editResults, pendingEffects } =
    executeCanvasEdits(
      {
        source: originator.source,
        edits: edits.map((edit) => {
          const decoded = resolvedOf.get(edit);
          return {
            commands: edit.commands,
            ...(decoded?.after.length ? { after: decoded.after } : {}),
            ...(decoded?.blocked ? { blocked: true } : {}),
          };
        }),
      },
      {
        nodes: prestateNodes,
        edges: prestateEdges,
        canvasId,
      },
      {
        forceFitFrames: originator.source === 'agent',
        ...(admission ? { admitEdit: admission.admitEdit } : {}),
      },
    );
  const editOutcomes: ExecuteEditOutcome[] = editResults.map((edit, index) => ({
    applied: edit.applied,
    ...(edit.reason ? { reason: edit.reason } : {}),
    ...(edit.failedAt !== undefined ? { failedAt: edit.failedAt } : {}),
    start: editStarts[index] ?? 0,
    count: edit.results.length,
  }));

  // Pure host-agnostic cleanups (edge handle reroute) — same path the
  // web's `executeCommands` runs before its set().
  const sharedOut = applySharedPostEffectsFromWriteResult(writeResult);
  const originalNodes = new Map(prestateNodes.map((node) => [node.id, node]));
  const settledNodes = await Promise.all(
    writeResult.nodes.map(async (node) => {
      const original = originalNodes.get(node.id);
      if (original === node) return node;
      if (original?.type === 'question') {
        if (node.type !== 'question')
          throw new Error('An Agent Node cannot change type');
        return {
          ...node,
          data: preserveAgentNodeOwnedData(node.data, original.data),
        };
      }
      if (node.type !== 'question' || original) return node;
      const moved = input.agentNodeMoveState?.get(node.id);
      return moved
        ? { ...node, data: preserveAgentNodeOwnedData(node.data, moved) }
        : initializeAgentNodeCreationAlreadyLocked(canvasId, node, false, true);
    }),
  );
  // What an Agent made or changed names its conversation, on the node, so
  // the way back to that conversation outlives the review of the change and
  // does not depend on one being recorded.
  // No Agent's write sets or drops them itself, whichever entry it came
  // through and whether or not it names a conversation.
  const guardedNodes =
    originator.source === 'agent'
      ? keepAgentSources(prestateNodes, settledNodes)
      : settledNodes;
  const finalNodes =
    originator.source === 'agent' && originator.threadId
      ? stampAgentSources(
          prestateNodes,
          guardedNodes,
          originator.threadId,
          Date.now(),
          input.sourceTurn,
        )
      : guardedNodes;
  const threadOwners = new Set<string>();
  for (const node of finalNodes) {
    if (node.type !== 'question' || typeof node.data.threadId !== 'string')
      continue;
    if (threadOwners.has(node.data.threadId))
      throw new Error('A thread cannot belong to multiple Agent Nodes');
    threadOwners.add(node.data.threadId);
  }
  pendingEffects.mutatedNodes = pendingEffects.mutatedNodes.map(
    (node) => finalNodes.find((candidate) => candidate.id === node.id) ?? node,
  );
  const finalEdges = sharedOut.edges;
  const assertResultAllowed =
    originator.source === 'system'
      ? assertWorldPreviewResultAllowed
      : assertWorldPreviewTopologyAllowed;
  assertResultAllowed(canvasId, prestateNodes, finalNodes, liveCanvasIds);
  if (originator.source !== 'system')
    await assertChildSpaceEntriesAllowed(canvasId, prestateNodes, finalNodes);

  const deltas = diffCanvasState(
    { nodes: prestateNodes, edges: prestateEdges },
    { nodes: finalNodes, edges: finalEdges },
  );

  // Built once: id → final node, used to echo image dimensions back so
  // agents can lay out follow-up nodes with exact geometry.
  const finalById = new Map<string, CanvasNode>();
  for (const node of finalNodes) finalById.set(node.id as string, node);

  const results = commandResults.map((r) => {
    const result: ExecuteOnServerOutput['results'][0] = {
      command: r.command,
      applied: r.applied,
      ...(r.reason ? { reason: r.reason } : {}),
    };

    // Echo created node ids (+labels) so the agent can wire them up in a
    // follow-up CONNECT_NODES / SET_NODE_PARENT call with the real,
    // server-assigned ids instead of inventing ids that collide across
    // runs. Image nodes also carry server-derived dimensions/src.
    if (
      r.command.type === 'INITIALIZE_PDF_NOTE' &&
      (r.applied || r.reason === 'no-op')
    ) {
      const pdf = finalById.get(r.command.nodeId);
      const noteId = pdf && pdfNoteId(pdf);
      const note = noteId ? finalById.get(noteId) : undefined;
      if (note?.type === 'note') {
        result.nodes = [
          {
            nodeId: note.id,
            ...(typeof note.data.label === 'string'
              ? { label: note.data.label }
              : {}),
            width: typeof note.style?.width === 'number' ? note.style.width : 0,
            height:
              typeof note.style?.height === 'number' ? note.style.height : 0,
          },
        ];
      }
    } else if (r.applied && r.command.type === 'CREATE_NODES') {
      const nodes = r.command.nodes
        .map((n) => {
          const node = finalById.get(n.id as string);
          if (!node) return null;
          const style = (node.style ?? {}) as Record<string, unknown>;
          const label = node.data?.label;
          return {
            nodeId: node.id as string,
            ...(typeof label === 'string' ? { label } : {}),
            width: typeof style.width === 'number' ? style.width : 0,
            height: typeof style.height === 'number' ? style.height : 0,
            ...(node.type === 'image' && typeof node.data?.src === 'string'
              ? { src: node.data.src }
              : {}),
          };
        })
        .filter((n): n is NonNullable<typeof n> => n !== null);

      if (nodes.length > 0) result.nodes = nodes;
    } else if (r.applied && r.command.type === 'CONNECT_NODES') {
      const edges = r.command.edges.flatMap((edge) =>
        edge.id
          ? [
              {
                edgeId: edge.id,
                source: edge.source,
                target: edge.target,
              },
            ]
          : [],
      );
      if (edges.length > 0) result.edges = edges;
    } else if (r.applied && r.command.type === 'MERGE_NODE_DATA') {
      // Echo final image dimensions when a MERGE rewrote an image src.
      const nodes = r.command.patches
        .filter((p) => typeof p.patch?.['src'] === 'string')
        .map((p) => {
          const node = finalById.get(p.nodeId);
          if (node?.type !== 'image') return null;
          const style = (node.style ?? {}) as Record<string, unknown>;
          return {
            nodeId: p.nodeId,
            width: typeof style.width === 'number' ? style.width : 0,
            height: typeof style.height === 'number' ? style.height : 0,
            src: (node.data?.src as string) || '',
          };
        })
        .filter((n): n is NonNullable<typeof n> => n !== null);

      if (nodes.length > 0) result.nodes = nodes;
    }

    return result;
  });

  // Detect order-only mutations that `diffCanvasState` cannot see.
  //
  // `diffCanvasState` is id-keyed: it returns INSERT/DELETE/REPLACE rows
  // by comparing id sets and per-id reference identity. Commands whose
  // only effect is to reshuffle the nodes/edges array (today only
  // `REORDER_NODES`, which rebuilds the array with the same refs in a
  // new order) therefore emit zero structural deltas. Without this
  // guard the no-op fast path below would skip persistence entirely,
  // leaving the agent with `applied: true` while persisted topology
  // is unchanged.
  //
  // Paint order itself is a node field (`data.paintKey`) and shows up as a
  // delta; this only catches a rebuilt array whose entities are unchanged.
  const orderChanged =
    prestateNodes.length !== finalNodes.length ||
    prestateEdges.length !== finalEdges.length ||
    prestateNodes.some((n, i) => n.id !== finalNodes[i]?.id) ||
    prestateEdges.some((e, i) => e.id !== finalEdges[i]?.id);

  // No-op fast path. Returning early preserves the invariant that
  // `toVersion === fromVersion` IFF no row was appended to the log.
  if (deltas.length === 0 && !orderChanged) {
    return recordUnchangedOutcome(
      handle,
      request,
      {
        canvasId,
        fromVersion,
        toVersion: fromVersion,
        deltas,
        edits: editOutcomes,
        results,
        commands,
        pendingEffects: {
          mutatedNodes: pendingEffects.mutatedNodes,
          deletedNodeIds: pendingEffects.deletedNodeIds,
          contentEditedNodeIds: pendingEffects.contentEditedNodeIds,
          deferredFitFrameIds: pendingEffects.deferredFitFrameIds,
        },
        ...envelope(fromVersion),
      },
      input.echoCommands === true,
    );
  }

  const toVersion = fromVersion + 1;
  // What travels and is journalled: a deletion as an id. `deltas` keeps the
  // deleted nodes for the Review records and for in-process callers that
  // invert the batch.
  const wireDeltas = toWireDeltas(deltas);

  // Persist .md sidecars first so topology never references a markdown
  // file that does not exist on disk. The synchronous commit section is
  // wrapped in a before-image rollback: if topology or delta-log persistence
  // fails, the sidecars, record, and log prefix all return to `fromVersion`.
  //
  // `writeNode` throws `CanvasStoreIOError` on environmental failures
  // (ENOSPC, EACCES, …); we deliberately do NOT catch it so the
  // batch aborts before topology is mutated. The exception bubbles
  // through `handleCanvasCommands` and surfaces as an `isError: true`
  // tool result to the LLM (and as a 500 / error event upstream).
  // Structural `conflict` / `not-found` results are programmer errors
  // in the agent path (engine should have rejected them upstream and
  // `strictRename` is rarely set for agent-authored labels); we throw
  // a regular Error rather than letting the in-memory mutation drift
  // away from disk.
  // Pending effects preserve command order and can mention the same id in
  // both collections (DELETE then CREATE, or mutate then DELETE). Persist
  // only the effect matching the authoritative final topology so a
  // re-created node is not written and then immediately unlinked.
  const finalNodeIds = new Set(finalNodes.map((node) => node.id));
  const mutatedNodesToPersist = pendingEffects.mutatedNodes.filter((node) =>
    finalNodeIds.has(node.id),
  );
  const nodeIdsToDelete = pendingEffects.deletedNodeIds.filter(
    (nodeId) => !finalNodeIds.has(nodeId),
  );
  const insertedIds = insertedNodeIds(deltas);
  const nodeMutations: SpaceNodeMutation[] = [];
  for (const node of mutatedNodesToPersist) {
    const record = recordToStore(
      node,
      prepared.records.get(node.id)?.record,
      insertedIds.has(node.id),
    );
    if (!record) continue;
    nodeMutations.push({
      kind: 'put',
      nodeId: record.nodeId,
      record,
      strictLabel: record['labelSource'] === 'user',
      authoritativeInsert: insertedIds.has(record.nodeId),
    });
  }
  for (const nodeId of nodeIdsToDelete) {
    nodeMutations.push({ kind: 'delete', nodeId });
  }

  const nextCanvas: CanvasFile = {
    ...canvas,
    version: toVersion,
    state: {
      ...canvas.state,
      nodes: stripNodesForCanvas(finalNodes),
      edges: finalEdges,
    },
    updatedAt: Date.now(),
  };
  const logEntry: DeltaLogEntry = {
    version: toVersion,
    ts: Date.now(),
    ...(runId ? { runId } : {}),
    // The row says which commands ran; what they changed is in `deltas`,
    // and a command's payload (a created body) is not journalled twice.
    commands: commands.map((command) => ({ type: command.type })),
    deltas: wireDeltas as unknown[],
    originator,
  };
  // Derive review records (ACP change cards) only when asked. Edge
  // endpoint labels are resolved against the post-state nodes.
  const autoAcceptSpaceChanges =
    input.computeChanges === true && originator.source === 'agent'
      ? (await getAgentChangeReviewConfig()).autoAcceptSpaceChanges
      : false;
  const deriveChanges = (): CanvasChangeRecord[] | undefined => {
    const shouldComputeChanges =
      input.computeChanges === true && !autoAcceptSpaceChanges;
    if (!shouldComputeChanges) return undefined;
    const labelById = new Map<string, string>();
    for (const node of finalNodes) {
      const lbl = (node.data as Record<string, unknown> | undefined)?.['label'];
      if (typeof lbl === 'string' && lbl) labelById.set(node.id, lbl);
    }
    return extractCanvasChanges(deltas, {
      nodeLabelById: labelById,
      nodeTypeById: new Map(
        finalNodes.flatMap((node) =>
          typeof node.type === 'string' ? [[node.id, node.type] as const] : [],
        ),
      ),
    });
  };
  const contentNodeIds = contentChangedNodeIds(deltas);
  const outputWith = (
    changes: CanvasChangeRecord[] | undefined,
    nodeContentRevisions: Record<string, string> | undefined,
  ): ExecuteOnServerOutput => ({
    canvasId,
    fromVersion,
    toVersion,
    deltas,
    edits: editOutcomes,
    results,
    commands,
    pendingEffects: {
      mutatedNodes: pendingEffects.mutatedNodes,
      deletedNodeIds: pendingEffects.deletedNodeIds,
      contentEditedNodeIds: pendingEffects.contentEditedNodeIds,
      deferredFitFrameIds: pendingEffects.deferredFitFrameIds,
    },
    ...(changes ? { changes } : {}),
    ...(nodeContentRevisions ? { nodeContentRevisions } : {}),
    ...envelope(toVersion),
  });

  // Review records are part of the commit, and with a request id so is the
  // response, so both are complete before the write.
  const changes = deriveChanges();
  const reviewThreadId =
    originator.threadId && changes && changes.length > 0
      ? originator.threadId
      : undefined;
  // The result record is part of the commit, so it cannot hold what is read
  // back after it: it carries the revisions of the records handed to storage.
  const plannedRevisions = request
    ? plannedContentRevisions(contentNodeIds, nodeMutations, prepared.records)
    : undefined;
  const result = request
    ? saveResultFor(
        canvasId,
        request,
        outputWith(changes, plannedRevisions),
        input.echoCommands === true,
      )
    : null;

  // What this batch creates or re-parents is the page's own change only when
  // the page said what it had read for every edit: an unchecked edit
  // could have moved a node its author had not seen moved.
  const author =
    page && admission && everyEditChecked
      ? { by: page, except: admission.unseenMoves(finalNodes) }
      : undefined;

  let write: Awaited<ReturnType<SpaceHandle['write']>>;
  try {
    write = await handle.write({
      expectedVersion: fromVersion,
      nextRecord: nextCanvas,
      nodeMutations,
      delta: logEntry,
      ...(result ? { result } : {}),
      ...(author ? { author } : {}),
      ...(reviewThreadId && changes
        ? { reviews: [{ threadId: reviewThreadId, records: changes }] }
        : {}),
    });
  } catch (error) {
    if (!request || !result) throw error;
    // Found: the commit landed and only its acknowledgement was lost, so
    // this call finishes as the success it was. Otherwise this throws.
    const stored = await settleFailedSave(handle, request, error);
    if (stored.atVersion !== toVersion) return replayStored(request, stored);
    write = { ok: true };
  }
  if (!write.ok) {
    if (write.reason === 'not-found') {
      throw new CanvasNotFoundError(canvasId);
    }
    if (write.reason === 'result-exists' && request) {
      return replayStored(request, write.stored);
    }
    throw new Error(
      `[canvas-executor] ordered Space write rejected: ${write.reason}`,
    );
  }

  // Broadcast the delta to live frontends. Every accepted write broadcasts —
  // the initiating tab applies it from the sync stream, not the tool result.
  // No-op fast path above already returned for empty diffs.
  //
  // When attributed to a thread, this batch's records were folded into the
  // thread's coalesced change list (one net record per entity) by the write
  // itself; broadcast that full list so live cards replace their state with
  // it — matching what GET /changes returns.
  const nodeContentRevisions = await storedContentRevisions(
    handle,
    canvasId,
    contentNodeIds,
    plannedRevisions,
  );
  let broadcastChanges = changes;
  if (reviewThreadId) {
    broadcastChanges =
      write.reviews?.[reviewThreadId] ??
      // Only a commit whose acknowledgement was lost reports no list: the
      // records are stored, so the list is read back.
      (await handle.changes.read(reviewThreadId).catch(() => changes));
  }
  // What follows from the write (preprocessing of the nodes it created or
  // whose input it changed) is decided here, once, whoever wrote and however
  // many pages are open.
  const startFollowUp = commitReactions()?.batch({
    canvasId,
    deltas,
    prestateNodes,
    finalNodes,
    restoredNodeIds: commands.flatMap((command) =>
      command.type === 'RESTORE_NODES'
        ? (command.nodes ?? []).map((node) => node.id as string)
        : [],
    ),
  });
  if (input.publish !== false) {
    publishCanvasUpdate(
      canvasId,
      canvasUpdateOf(
        {
          fromVersion,
          toVersion,
          deltas: wireDeltas,
          pendingEffects,
          nodeContentRevisions,
        },
        {
          ...(originator.threadId ? { threadId: originator.threadId } : {}),
          ...(broadcastChanges ? { changes: broadcastChanges } : {}),
          ...(request ? { operationId: request.key.operationId } : {}),
          source: originator.source,
        },
      ),
    );
  }

  // After the update, so a page learns of the write before what follows
  // from it. The work runs in this call's context: its caller's settings
  // and credentials.
  startFollowUp?.();

  return outputWith(changes, nodeContentRevisions);
}

/**
 * Apply a list of {@link Delta}s directly against the canvas's
 * authoritative state — used to revert a change card's `revertDeltas`.
 *
 * Mirrors {@link executeOnServer}'s persistence (hydrate → apply →
 * persist content + topology → append delta-log → bump version) but
 * starts from deltas rather than commands, so revert needs no fragile
 * delta→command round-trip. Broadcasts the batch like the executor does,
 * unless `publish` is `false`, and starts what follows from it
 * ({@link commitReactions}). No-op (empty diff) leaves the version
 * untouched and does neither.
 */
export async function applyDeltasOnServer(input: {
  canvasId: string;
  deltas: readonly Delta[];
  originator: ExecuteOriginator;
  runId?: string;
  change?: CanvasChangeRecord;
  /** As {@link applyDeltasOnServerAlreadyLocked}'s `publish`. */
  publish?: boolean;
}): Promise<{
  canvasId: string;
  fromVersion: number;
  toVersion: number;
  deltas: Delta[];
  pendingEffects: {
    mutatedNodes: CanvasNode[];
    deletedNodeIds: string[];
    contentEditedNodeIds: string[];
    deferredFitFrameIds: string[];
  };
  /** As {@link ExecuteOnServerOutput.nodeContentRevisions}; publish it with the deltas. */
  nodeContentRevisions?: Record<string, string>;
}> {
  const { canvasId } = input;

  const lease = acquireWorkspaceOperationLease();
  try {
    return await withCanvasMutex(canvasId, () =>
      applyDeltasOnServerAlreadyLocked(input),
    );
  } finally {
    lease.release();
  }
}

/**
 * Apply inverse or forward deltas while the caller already owns the Canvas
 * mutex. This is the compensation counterpart of
 * {@link executeOnServerAlreadyLocked}.
 */
export async function applyDeltasOnServerAlreadyLocked(input: {
  canvasId: string;
  deltas: readonly Delta[];
  originator: ExecuteOriginator;
  runId?: string;
  change?: CanvasChangeRecord;
  /** Only the internal lifecycle writer may bypass editable inverse projection. */
  agentNodeProjection?: boolean;
  /** Move compensation restores validated execution state after rehome-back. */
  agentNodeMoveState?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * `false` withholds the `update` event. A Space move publishes its writes
   * only once it has succeeded, so undoing them is not published either.
   */
  publish?: boolean;
}): Promise<{
  canvasId: string;
  fromVersion: number;
  toVersion: number;
  deltas: Delta[];
  pendingEffects: {
    mutatedNodes: CanvasNode[];
    deletedNodeIds: string[];
    contentEditedNodeIds: string[];
    deferredFitFrameIds: string[];
  };
  /** As {@link ExecuteOnServerOutput.nodeContentRevisions}; publish it with the deltas. */
  nodeContentRevisions?: Record<string, string>;
}> {
  const { canvasId, originator, runId } = input;

  const handle = space(canvasId);
  let canvas = await handle.read();
  if (!canvas) throw new CanvasNotFoundError(canvasId);

  // Executor prestate is whole-Space work: every md-backed node in the
  // topology needs its stored content before the engine sees it.
  const records = await handle.nodes.list();

  let fromVersion = canvas.version;
  let prestateNodes = hydrateCanvasNodes(
    records,
    canvas.state.nodes as CanvasNode[],
  );
  const prestateEdges = (canvas.state.edges ?? []) as CanvasEdge[];

  if (
    input.change &&
    isChangeStale(input.change, prestateNodes, prestateEdges)
  ) {
    throw new CanvasChangeConflictError(
      'Change can no longer be reverted safely',
    );
  }
  const liveNodes = new Map(prestateNodes.map((node) => [node.id, node]));
  // Every row is merged into the node as it is now, so a revert puts back
  // the fields its change touched and leaves later edits of other fields
  // alone. A whole-node row (a Review record stored before rows became
  // partial, or one a caller built from two node objects) is reduced to the
  // fields that differ first.
  const incomingDeltas = slimDeltas(input.deltas);
  const editableDeltas = input.agentNodeProjection
    ? incomingDeltas
    : incomingDeltas.map((delta): Delta => {
        if (delta.type !== 'REPLACE_NODE') return delta;
        const current = liveNodes.get(delta.next.id);
        if (current?.type !== 'question') {
          if (current)
            liveNodes.set(
              current.id,
              mergeNodeFields(current, delta.prev, delta.next),
            );
          return delta;
        }
        // An Agent Node takes only its editable data from a replay; the
        // row names the whole `data` so the merge installs exactly that.
        const data = replayAgentNodeEditableData(
          current.data,
          delta.prev.data ?? {},
          delta.next.data ?? {},
        );
        const row: Delta = {
          ...delta,
          prev: { ...delta.prev, data: current.data },
          next: { ...delta.next, data },
        };
        liveNodes.set(current.id, mergeNodeFields(current, row.prev, row.next));
        return row;
      });
  const final = applyDeltas(
    { nodes: prestateNodes, edges: prestateEdges },
    editableDeltas,
  );
  if (!hasValidPdfNoteOwnership(final.nodes, prestateNodes)) {
    throw new CanvasChangeConflictError('Invalid PDF note ownership');
  }
  final.nodes = hidePdfNotes(final.nodes);
  const previousById = new Map(prestateNodes.map((node) => [node.id, node]));
  const replacedNodeIds = new Set(
    incomingDeltas.flatMap((delta) =>
      delta.type === 'REPLACE_NODE' ? [delta.next.id] : [],
    ),
  );
  const releaseDrafts = input.agentNodeProjection
    ? () => {}
    : await guardAgentNodeDraftEditsAlreadyLocked(
        canvasId,
        final.nodes.flatMap((node) => {
          const current = previousById.get(node.id);
          return current && replacedNodeIds.has(node.id)
            ? [
                {
                  current,
                  patch: {
                    ...node.data,
                    agentMode: node.data.agentMode,
                    agentBinding: node.data.agentBinding ?? {
                      kind: 'internal',
                    },
                    agentLaunchOverrides:
                      node.data.agentLaunchOverrides ?? null,
                  },
                },
              ]
            : [];
        }),
      );
  try {
    if (!input.agentNodeProjection) {
      const confirmedCanvas = await handle.read();
      if (!confirmedCanvas) throw new CanvasNotFoundError(canvasId);
      if (confirmedCanvas.version !== canvas.version) {
        canvas = confirmedCanvas;
        fromVersion = canvas.version;
        prestateNodes = hydrateCanvasNodes(
          await handle.nodes.list(),
          canvas.state.nodes as CanvasNode[],
        );
        previousById.clear();
        for (const node of prestateNodes) previousById.set(node.id, node);
      }
    }
    const projectedNodes = input.agentNodeProjection
      ? final.nodes
      : await Promise.all(
          final.nodes.map(async (node) => {
            const current = previousById.get(node.id);
            if (!current && node.type === 'question') {
              const moved = input.agentNodeMoveState?.get(node.id);
              if (moved) {
                await initializeAgentNodeCreationAlreadyLocked(
                  canvasId,
                  node,
                  moved.bindingState === 'bound',
                );
                return {
                  ...node,
                  data: preserveAgentNodeOwnedData(node.data, moved),
                };
              }
              return initializeAgentNodeCreationAlreadyLocked(
                canvasId,
                {
                  ...node,
                  data: {
                    ...projectAgentNodeEditableData(node.data),
                    threadId: node.data.threadId ?? createId('thread'),
                    bindingState: 'editing',
                  },
                },
                node.data.bindingState === 'bound',
              );
            }
            if (current?.type !== 'question') return node;
            if (
              current.data.bindingState === 'bound' &&
              changesAgentNodePreparation(current.data, {
                ...node.data,
                agentBinding: node.data.agentBinding ?? { kind: 'internal' },
                agentLaunchOverrides: node.data.agentLaunchOverrides ?? null,
              })
            )
              throw new Error(
                'Cannot undo execution preparation after binding',
              );
            return {
              ...node,
              type: current.type,
              data: preserveAgentNodeOwnedData(node.data, current.data),
            };
          }),
        );
    // A row may insert a node without an order key (a preview the World
    // creates, a node moved in from another Space): it is keyed here for
    // where it was put, as the executor's end of batch does. Before the
    // diff, so that the rows announced, the journal and the nodes returned
    // carry the keys that are stored.
    const finalNodes = settlePaintOrder(
      projectedNodes as NestableNode[],
      prestateNodes as NestableNode[],
    ) as CanvasNode[];
    const threadOwners = new Set<string>();
    for (const node of finalNodes) {
      if (node.type !== 'question' || typeof node.data.threadId !== 'string')
        continue;
      if (threadOwners.has(node.data.threadId))
        throw new Error('A thread cannot belong to multiple Agent Nodes');
      threadOwners.add(node.data.threadId);
    }
    const finalEdges = final.edges;

    // Reverts bypass commands, not topology policy.
    const liveCanvasIds = isWorldCanvasId(canvasId)
      ? await readLiveSpaceIds()
      : EMPTY_CANVAS_IDS;
    const assertResultAllowed =
      originator.source === 'system'
        ? assertWorldPreviewResultAllowed
        : assertWorldPreviewTopologyAllowed;
    assertResultAllowed(canvasId, prestateNodes, finalNodes, liveCanvasIds);
    if (originator.source !== 'system')
      await assertChildSpaceEntriesAllowed(canvasId, prestateNodes, finalNodes);

    // Recompute the authoritative diff so the log row and broadcast
    // reflect exactly what landed (tolerates already-applied / missing
    // targets in the input deltas).
    const deltas = diffCanvasState(
      { nodes: prestateNodes, edges: prestateEdges },
      { nodes: finalNodes, edges: finalEdges },
    );

    const mutatedNodes: CanvasNode[] = [];
    const deletedNodeIds: string[] = [];
    const contentEditedNodeIds: string[] = [];

    if (deltas.length === 0) {
      return {
        canvasId,
        fromVersion,
        toVersion: fromVersion,
        deltas,
        pendingEffects: {
          mutatedNodes,
          deletedNodeIds,
          contentEditedNodeIds,
          deferredFitFrameIds: [],
        },
      };
    }

    const toVersion = fromVersion + 1;

    // A replace row names only what changed; the node it leaves is the one
    // in the final state.
    const finalById = new Map(finalNodes.map((node) => [node.id, node]));
    const writtenNode = (d: Delta): CanvasNode | undefined =>
      d.type === 'INSERT_NODE'
        ? d.node
        : d.type === 'REPLACE_NODE'
          ? finalById.get(d.next.id)
          : undefined;
    for (const d of deltas) {
      const node = writtenNode(d);
      if (node) {
        mutatedNodes.push(node);
        if (d.type === 'REPLACE_NODE') contentEditedNodeIds.push(node.id);
      } else if (d.type === 'DELETE_NODE') {
        deletedNodeIds.push(d.node.id);
      }
    }
    const insertedIds = insertedNodeIds(deltas);
    const nodeMutations: SpaceNodeMutation[] = [];
    for (const d of deltas) {
      const node = writtenNode(d);
      if (node) {
        const record = recordToStore(
          node,
          records.get(node.id)?.record,
          insertedIds.has(node.id),
        );
        if (record) {
          nodeMutations.push({
            kind: 'put',
            nodeId: record.nodeId,
            record,
            strictLabel: record['labelSource'] === 'user',
            authoritativeInsert: insertedIds.has(record.nodeId),
          });
        }
      } else if (d.type === 'DELETE_NODE') {
        nodeMutations.push({ kind: 'delete', nodeId: d.node.id });
      }
    }

    const nextRecord: CanvasFile = {
      ...canvas,
      version: toVersion,
      state: {
        ...canvas.state,
        nodes: stripNodesForCanvas(finalNodes),
        edges: finalEdges,
      },
      updatedAt: Date.now(),
    };
    const write = await handle.write({
      expectedVersion: fromVersion,
      nextRecord,
      nodeMutations,
      delta: {
        version: toVersion,
        ts: Date.now(),
        ...(runId ? { runId } : {}),
        commands: [],
        deltas: toWireDeltas(deltas) as unknown[],
        originator,
      },
    });
    if (!write.ok) {
      if (write.reason === 'not-found') {
        throw new CanvasNotFoundError(canvasId);
      }
      throw new Error(
        `[canvas-executor] ordered Space write rejected: ${write.reason}`,
      );
    }

    const nodeContentRevisions = await storedContentRevisions(
      handle,
      canvasId,
      contentChangedNodeIds(deltas),
    );
    const pendingEffects = {
      mutatedNodes,
      deletedNodeIds,
      contentEditedNodeIds,
      deferredFitFrameIds: [],
    };
    // As in the executor: what follows from the write is decided here. A
    // replay only inserts a node that existed before (a reverted deletion,
    // a move taken back, an Agent Node associated again), so every inserted
    // node counts as restored. A projection takes part too: a conversation
    // that is named changes what the Frame around it reads.
    const startFollowUp = commitReactions()?.batch({
      canvasId,
      deltas,
      prestateNodes,
      finalNodes,
      restoredNodeIds: [...insertedIds],
    });
    const output = {
      canvasId,
      fromVersion,
      toVersion,
      deltas,
      pendingEffects,
      ...(nodeContentRevisions ? { nodeContentRevisions } : {}),
    };
    if (input.publish !== false) {
      publishCanvasUpdate(
        canvasId,
        canvasUpdateOf(
          output,
          input.agentNodeProjection ? { agentNodeProjection: true } : undefined,
        ),
      );
    }
    startFollowUp?.();
    return output;
  } finally {
    releaseDrafts();
  }
}
