// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import deepEqual from 'fast-deep-equal';
import { t } from 'i18next';
import { useEffect } from 'react';
import { create } from 'zustand';

import {
  stripLegacyPortalTopology,
  type AgentChatContext,
  type CanvasAccess,
  type CanvasCommand,
  type CanvasContentPosition,
  type PostCanvasExecuteRequest,
} from '@huabu/shared';
import {
  applyDeltas,
  applySharedPostEffectsFromWriteResult,
  executeCanvasEdits,
  hasValidNodeProperties,
  normalizeTreeOrder,
  replacedNodeType,
  type CanvasChangeRecord,
  type Delta,
  type NestableNode,
} from '@huabu/shared/canvas-engine';

import { ApiError } from '@/api/_client';
import {
  CanvasConflictError,
  NodeDuplicateFilesError,
  getCanvas,
  postCanvasExecute,
} from '@/api/canvas';
import { getCanvasContentChanges } from '@/api/canvasSync';
import { dismissToast, toast } from '@/components/Common/Toast';
import {
  resolveUiIntent,
  type AddNodeInput,
  type UiResolverState,
} from '@/handler/canvasCommand/uiIntent';
import { copyToClipboard } from '@/utils/io/clipboard';
import { pageLifecycle } from '@/utils/pageLifecycle';

import { useAcpThreadChangesStore } from './acpThreadChangesStore';
import { useCanvasPresenceStore } from './canvasPresence/canvasPresenceStore';
import * as canvasStoreModule from './canvasStore';
import useCanvasStore, {
  type AgentSourceSelection,
  type NodeMetadataPatch,
} from './canvasStore';
import { normalizeNodeHeights } from './canvasStore/load/normalizeNodeHeights';
import { reconcileQuestionStatus } from './canvasStore/load/reconcileQuestionStatus';
import { stripLegacyNodeLocks } from './canvasStore/load/stripLegacyNodeLocks';
import {
  contentFieldOfUnit,
  MD_BACKED_NODE_TYPES,
  NODE_CONTENT_KEYS,
} from './canvasStore/save/nodeContentFields';
import {
  createNodeContentQueue,
  type NodeContentQueue,
  type RemoteContentOutcome,
} from './canvasStore/save/nodeContentQueue';
import {
  expandNodeRows,
  toFieldLevelDeltas,
} from './canvasStore/sync/fieldLevelDeltas';
import {
  EXISTENCE_UNIT,
  InFlightSet,
  deriveHeldKeys,
  nodeUnitKey,
  type WithheldUnit,
} from './canvasStore/sync/inFlight';
import { CANVAS_PAGE_ID } from './canvasStore/sync/pageId';
import { writeUnit, type UnitNode } from './canvasStore/sync/propertyUnits';
import {
  heldByNodeUnit,
  withheldByNode,
} from './canvasStore/sync/remoteContent';
import {
  commandsForServer,
  withClientIds,
} from './canvasStore/sync/serverCommands';
import { subscribeCanvasSync } from './canvasSyncSubscription';
import { invalidateConversationTitle } from './conversationTitleStore';
import {
  hasDirtyDataPreviewSessions,
  dataPreviewDraftKey,
  isDataPreviewNodeDirty,
  useDataPreviewDraftStore,
} from './dataPreviewDraftStore';
import { useIdentityStore } from './identityStore';
import {
  clearNoteImageSizes,
  receiveNoteImageSizes,
} from './noteImageSizesStore';
import { usePanelStore } from './panelStore';
import { registerPooledSpaceSaveBridge } from './pooledSpaceSaveBridge';
import { usePreviewWorkspaceStore } from './previewWorkspace/store';
import { useWorkspaceStore } from './workspaceStore';

import type { Edge, Node } from '@xyflow/react';

const NODE_CONTENT_DEBOUNCE_MS = 500;
const CONTENT_FETCH_CONCURRENCY = 4;
const MAX_POOLED_SYNC_SUBSCRIPTIONS = 2;
const POOLED_REFRESH_INTERVAL_MS = 15_000;
const EMPTY_NODES: readonly Node[] = [];
const EMPTY_EDGES: readonly Edge[] = [];

export interface PooledSpaceDocument {
  canvasId: string;
  title: string;
  nodes: Node[];
  edges: Edge[];
  version: number;
  basis: string | null;
  contentPosition: CanvasContentPosition | null;
  access: CanvasAccess | null;
  isLoading: boolean;
  notFound: boolean;
  loadError?: string | null;
}

interface SpaceDocumentStoreState {
  documents: Record<string, PooledSpaceDocument>;
  resetAll: () => void;
}

interface PooledSpaceRuntime {
  canvasId: string;
  workspaceId: string | null;
  consumers: number;
  queue: NodeContentQueue;
  inFlight: InFlightSet;
  deletedElsewhere: Map<string, string>;
  unsubscribeSync: (() => void) | null;
  loadPromise: Promise<void> | null;
  executeChain: Promise<void>;
  ownOperationIds: Set<string>;
  operations: PooledOperation[];
  executeError: unknown | null;
  refused: boolean;
  refusedCreatedIds: string[];
  executing: boolean;
  loadGeneration: number;
}

interface PooledOperation {
  operationId: string;
  commands: CanvasCommand[];
  createdNodes: Node[];
  request?: PostCanvasExecuteRequest;
}

const runtimes = new Map<string, PooledSpaceRuntime>();
let pooledRefreshTimer: ReturnType<typeof setInterval> | null = null;
let pooledRefreshRun: object | null = null;

function isCurrentRuntime(runtime: PooledSpaceRuntime): boolean {
  return (
    runtimes.get(runtime.canvasId) === runtime &&
    useWorkspaceStore.getState().workspaceId === runtime.workspaceId
  );
}

function getPrimaryCanvasState():
  | ReturnType<typeof useCanvasStore.getState>
  | undefined {
  return typeof useCanvasStore.getState === 'function'
    ? useCanvasStore.getState()
    : undefined;
}

function isPrimaryCanvasOwner(
  canvasId: string,
  primary: ReturnType<typeof getPrimaryCanvasState> = getPrimaryCanvasState(),
): primary is NonNullable<ReturnType<typeof getPrimaryCanvasState>> {
  if (!canvasId || !primary) return false;
  if (primary.canvasId === canvasId) return true;
  if (primary.canvasId) return false;
  const isStudio =
    typeof usePanelStore.getState === 'function'
      ? Boolean(usePanelStore.getState()?.isStudio)
      : false;
  return !isStudio && !useSpaceDocumentStore.getState().documents[canvasId];
}

function readPrimaryCanWrite(
  state: ReturnType<typeof useCanvasStore.getState> | undefined,
): boolean {
  if (!state) return false;
  if (
    'selectCanWriteCanvas' in canvasStoreModule &&
    typeof canvasStoreModule.selectCanWriteCanvas === 'function'
  ) {
    return canvasStoreModule.selectCanWriteCanvas(state);
  }
  return true;
}

export function canWriteSpaceAccess(
  canvasId: string,
  access: CanvasAccess | null | undefined,
): boolean {
  if (!canvasId) return false;
  if (access !== null && access !== undefined) {
    return access.write;
  }
  return useIdentityStore.getState().identity?.provider !== 'bubble';
}

function canWritePooledDocument(
  canvasId: string,
  doc: PooledSpaceDocument | undefined,
): boolean {
  return Boolean(
    doc &&
    !doc.notFound &&
    !doc.isLoading &&
    canWriteSpaceAccess(canvasId, doc.access),
  );
}

export const useSpaceDocumentStore = create<SpaceDocumentStoreState>((set) => ({
  documents: {},
  resetAll: () => {
    const previous = [...runtimes.values()];
    runtimes.clear();
    if (pooledRefreshTimer !== null) clearInterval(pooledRefreshTimer);
    pooledRefreshTimer = null;
    pooledRefreshRun = null;
    for (const runtime of previous) {
      runtime.unsubscribeSync?.();
      runtime.unsubscribeSync = null;
      runtime.queue.suspendCanvas(runtime.canvasId);
      for (const node of useSpaceDocumentStore.getState().documents[
        runtime.canvasId
      ]?.nodes ?? []) {
        runtime.queue.forgetNode(node.id);
      }
      forgetPooledDeletedElsewhere(runtime);
    }
    set({ documents: {} });
  },
}));

function setPooledDocument(
  canvasId: string,
  updater:
    | PooledSpaceDocument
    | ((prev: PooledSpaceDocument | undefined) => PooledSpaceDocument),
): PooledSpaceDocument {
  const prev = useSpaceDocumentStore.getState().documents[canvasId];
  const next = typeof updater === 'function' ? updater(prev) : updater;
  useSpaceDocumentStore.setState((state) => ({
    documents: {
      ...state.documents,
      [canvasId]: next,
    },
  }));
  return next;
}

function defaultPooledDocument(canvasId: string): PooledSpaceDocument {
  return {
    canvasId,
    title: '',
    nodes: [],
    edges: [],
    version: 0,
    basis: null,
    contentPosition: null,
    access: null,
    isLoading: true,
    notFound: false,
    loadError: null,
  };
}

function updatePooledNodes(
  canvasId: string,
  nextNodes: Node[],
  options?: { raw?: boolean; nextEdges?: Edge[] },
): void {
  const runtime = getOrCreateRuntime(canvasId);
  const prevDoc =
    useSpaceDocumentStore.getState().documents[canvasId] ??
    defaultPooledDocument(canvasId);
  const prevNodes = prevDoc.nodes;
  setPooledDocument(canvasId, {
    ...prevDoc,
    nodes: nextNodes,
    ...(options?.nextEdges ? { edges: options.nextEdges } : {}),
  });
  if (!options?.raw && !prevDoc.isLoading && prevNodes !== nextNodes) {
    const nextIds = new Set(nextNodes.map((n) => n.id));
    for (const node of prevNodes) {
      if (!nextIds.has(node.id)) {
        runtime.queue.forgetNode(node.id);
      }
    }
    runtime.queue.scheduleChanges(canvasId, prevNodes, nextNodes);
  }
}

function pooledNodeNoticeName(node: Node | undefined): string {
  const label = (node?.data as { label?: unknown } | undefined)?.label;
  return typeof label === 'string' && label.trim()
    ? t('canvasSync.noteName', { name: label.trim() })
    : t('canvasSync.untitledNote');
}

function isPooledNodeExistenceHeld(
  runtime: PooledSpaceRuntime,
  nodeId: string,
): boolean {
  return (
    runtime.queue.hasUnsaved(nodeId) ||
    isDataPreviewNodeDirty(runtime.canvasId, nodeId) ||
    useCanvasPresenceStore.getState().localEditingNodeId === nodeId
  );
}

function holdsPooledLocally(
  runtime: PooledSpaceRuntime,
): (key: string) => boolean {
  return heldByNodeUnit((nodeId, unit) =>
    unit === EXISTENCE_UNIT
      ? isPooledNodeExistenceHeld(runtime, nodeId)
      : runtime.queue.holdsUnit(nodeId, unit),
  );
}

function holdPooledDeletedNode(
  canvasId: string,
  runtime: PooledSpaceRuntime,
  nodeId: string,
): void {
  if (runtime.deletedElsewhere.has(nodeId)) return;
  runtime.queue.setDeletedElsewhere(nodeId, true);
  const node = useSpaceDocumentStore
    .getState()
    .documents[canvasId]?.nodes.find((n) => n.id === nodeId);
  const readDraftText = (): string | null => {
    const draftKey = dataPreviewDraftKey(canvasId, nodeId);
    if (draftKey && isDataPreviewNodeDirty(canvasId, nodeId)) {
      return useDataPreviewDraftStore.getState().sessions[draftKey].draftText;
    }
    const live = useSpaceDocumentStore
      .getState()
      .documents[canvasId]?.nodes.find((n) => n.id === nodeId);
    const content = (live?.data as { content?: unknown } | undefined)?.content;
    return typeof content === 'string' && content.trim() ? content : null;
  };
  const hasDraft = readDraftText() !== null;
  runtime.deletedElsewhere.set(
    nodeId,
    toast(
      t('canvasSync.deletedWhileEditing', { name: pooledNodeNoticeName(node) }),
      {
        tone: 'warning',
        duration: 0,
        ...(hasDraft
          ? {
              action: {
                label: t('canvasSync.copyMyText'),
                onClick: () => {
                  const text = readDraftText();
                  if (text !== null) void copyToClipboard(text);
                },
              },
            }
          : {}),
      },
    ),
  );
}

function unholdPooledDeletedNode(
  runtime: PooledSpaceRuntime,
  nodeId: string,
): void {
  const toastId = runtime.deletedElsewhere.get(nodeId);
  if (toastId === undefined) return;
  runtime.deletedElsewhere.delete(nodeId);
  dismissToast(toastId);
  runtime.queue.setDeletedElsewhere(nodeId, false);
}

function forgetPooledDeletedElsewhere(runtime: PooledSpaceRuntime): void {
  for (const toastId of runtime.deletedElsewhere.values()) {
    dismissToast(toastId);
  }
  runtime.deletedElsewhere.clear();
}

function removePooledNodesDeletedElsewhere(
  canvasId: string,
  runtime: PooledSpaceRuntime,
  nodeIds: readonly string[],
): void {
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!doc) return;
  const gone = doc.nodes.filter((node) => nodeIds.includes(node.id));
  if (gone.length === 0) return;
  const goneIds = new Set(gone.map((node) => node.id));
  const notices = gone.map((node) => {
    const content = (node.data as { content?: unknown } | undefined)?.content;
    return {
      name: pooledNodeNoticeName(node),
      text:
        runtime.queue.hasUnsaved(node.id) &&
        typeof content === 'string' &&
        content.trim()
          ? content
          : null,
    };
  });
  const nodes = doc.nodes.filter(
    (node) => !goneIds.has(node.id) && !goneIds.has(node.parentId ?? ''),
  );
  const edges = doc.edges.filter(
    (edge) => !goneIds.has(edge.source) && !goneIds.has(edge.target),
  );
  setPooledDocument(canvasId, { ...doc, nodes, edges });
  for (const node of doc.nodes) {
    if (nodes.includes(node)) continue;
    runtime.queue.forgetNode(node.id);
    const toastId = runtime.deletedElsewhere.get(node.id);
    if (toastId !== undefined) dismissToast(toastId);
    runtime.deletedElsewhere.delete(node.id);
  }
  usePreviewWorkspaceStore
    .getState()
    .validate(new Set(nodes.map((node) => node.id)), canvasId);
  for (const { name, text } of notices) {
    toast(t('canvasSync.deletedElsewhere', { name }), {
      tone: 'warning',
      duration: 0,
      ...(text !== null
        ? {
            action: {
              label: t('canvasSync.copyMyText'),
              onClick: () => void copyToClipboard(text),
            },
          }
        : {}),
    });
  }
}

function releasePooledDeletedNodes(): void {
  queueMicrotask(() => {
    for (const [canvasId, runtime] of runtimes) {
      if (runtime.deletedElsewhere.size === 0) continue;
      const localHeld = holdsPooledLocally(runtime);
      for (const nodeId of [...runtime.deletedElsewhere.keys()]) {
        const freed = runtime.inFlight.takeWithheld(
          nodeId,
          (key, unit) => unit.unit === EXISTENCE_UNIT && !localHeld(key),
        );
        if (freed.length > 0) {
          applyWithheldPooledUnits(canvasId, runtime, freed);
        }
      }
    }
  });
}

useCanvasPresenceStore.subscribe((state, previous) => {
  if (state.localEditingNodeId !== previous.localEditingNodeId)
    releasePooledDeletedNodes();
});
useDataPreviewDraftStore.subscribe((state, previous) => {
  if (state.sessions !== previous.sessions) releasePooledDeletedNodes();
});

function getOrCreateRuntime(canvasId: string): PooledSpaceRuntime {
  const existing = runtimes.get(canvasId);
  if (existing) return existing;

  const queue = createNodeContentQueue({
    delayMs: NODE_CONTENT_DEBOUNCE_MS,
    pageId: CANVAS_PAGE_ID,
    waitForCreation: (_id, nodeId) => {
      if (!isCurrentRuntime(runtime))
        return Promise.reject(new Error('Space Workspace changed'));
      return awaitSpaceNodeCreation(canvasId, nodeId);
    },
    retryCreation: () => {
      if (isCurrentRuntime(runtime) && runtime.executeError)
        startPooledOperations(canvasId, runtime);
    },
    onHoldsEnded: (targetCanvasId, nodeId, saved) => {
      const current = runtimes.get(targetCanvasId);
      if (current !== runtime || !isCurrentRuntime(runtime)) return;
      const localHeld = holdsPooledLocally(current);
      const freed = current.inFlight
        .takeWithheld(
          nodeId,
          (key, unit) =>
            (contentFieldOfUnit(unit.unit) !== null ||
              unit.unit === EXISTENCE_UNIT) &&
            !localHeld(key),
        )
        .filter((unit) => !saved(contentFieldOfUnit(unit.unit)?.field ?? ''));
      if (freed.length > 0) {
        applyWithheldPooledUnits(targetCanvasId, current, freed);
      }
    },
    getState: () => {
      const doc =
        (isCurrentRuntime(runtime)
          ? useSpaceDocumentStore.getState().documents[canvasId]
          : undefined) ?? defaultPooledDocument(canvasId);
      return {
        canvasId: isCurrentRuntime(runtime) ? canvasId : '',
        isLoading: doc.isLoading,
        nodes: doc.nodes,
        _setStateRaw: ({ nodes }) => {
          if (!isCurrentRuntime(runtime)) return;
          updatePooledNodes(canvasId, nodes, { raw: true });
        },
        patchNodeSilent: (nodeId, patch) => {
          if (!isCurrentRuntime(runtime)) return;
          const current =
            useSpaceDocumentStore.getState().documents[canvasId] ??
            defaultPooledDocument(canvasId);
          updatePooledNodes(
            canvasId,
            current.nodes.map((n) =>
              n.id === nodeId
                ? { ...n, data: { ...(n.data ?? {}), ...patch } }
                : n,
            ),
            { raw: true },
          );
        },
      };
    },
  });

  const runtime: PooledSpaceRuntime = {
    canvasId,
    workspaceId: useWorkspaceStore.getState().workspaceId,
    consumers: 0,
    queue,
    inFlight: new InFlightSet(),
    deletedElsewhere: new Map<string, string>(),
    unsubscribeSync: null,
    loadPromise: null,
    executeChain: Promise.resolve(),
    ownOperationIds: new Set<string>(),
    operations: [],
    executeError: null,
    refused: false,
    refusedCreatedIds: [],
    executing: false,
    loadGeneration: 0,
  };
  runtimes.set(canvasId, runtime);
  return runtime;
}

export function retainSpaceDocument(canvasId: string): () => void {
  const runtime = getOrCreateRuntime(canvasId);
  runtime.consumers += 1;
  refreshPooledSubscriptions();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    runtime.consumers -= 1;
    if (isCurrentRuntime(runtime)) refreshPooledSubscriptions();
  };
}

function refreshPooledSubscriptions(): void {
  const primaryId = getPrimaryCanvasState()?.canvasId;
  const wanted = [...runtimes.values()].filter((runtime) => {
    const doc = useSpaceDocumentStore.getState().documents[runtime.canvasId];
    return (
      isCurrentRuntime(runtime) &&
      runtime.consumers > 0 &&
      runtime.canvasId !== primaryId &&
      doc &&
      !doc.isLoading &&
      !doc.notFound
    );
  });
  const live = new Set(wanted.slice(0, MAX_POOLED_SYNC_SUBSCRIPTIONS));
  for (const runtime of runtimes.values()) {
    if (!live.has(runtime)) {
      runtime.unsubscribeSync?.();
      runtime.unsubscribeSync = null;
    }
  }
  for (const runtime of live) connectPooledSync(runtime.canvasId);
  if (wanted.length > live.size) {
    pooledRefreshTimer ??= setInterval(() => {
      void refreshOverflowSpaces();
    }, POOLED_REFRESH_INTERVAL_MS);
  } else if (pooledRefreshTimer !== null) {
    clearInterval(pooledRefreshTimer);
    pooledRefreshTimer = null;
  }
}

async function refreshOverflowSpaces(): Promise<void> {
  if (pooledRefreshRun) return;
  const run = {};
  pooledRefreshRun = run;
  try {
    const waiting = [...runtimes.values()].filter(
      (runtime) =>
        isCurrentRuntime(runtime) &&
        runtime.consumers > 0 &&
        !runtime.unsubscribeSync &&
        runtime.canvasId !== getPrimaryCanvasState()?.canvasId,
    );
    for (
      let start = 0;
      start < waiting.length;
      start += CONTENT_FETCH_CONCURRENCY
    ) {
      await Promise.all(
        waiting
          .slice(start, start + CONTENT_FETCH_CONCURRENCY)
          .map(async (runtime) => {
            if (!isCurrentRuntime(runtime) || runtime.consumers === 0) return;
            await catchUpPooledContent(runtime.canvasId);
            if (isCurrentRuntime(runtime) && runtime.consumers > 0) {
              await ensureSpaceLoaded(runtime.canvasId, {
                force: true,
                ifChanged: true,
              });
            }
          }),
      );
    }
  } finally {
    if (pooledRefreshRun === run) pooledRefreshRun = null;
  }
}

async function catchUpPooledContent(canvasId: string): Promise<void> {
  const runtime = runtimes.get(canvasId);
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (
    !runtime ||
    !isCurrentRuntime(runtime) ||
    !doc ||
    doc.isLoading ||
    !doc.contentPosition ||
    useCanvasStore.getState().canvasId === canvasId
  ) {
    return;
  }
  const since = doc.contentPosition;
  try {
    const answer = await getCanvasContentChanges(canvasId, since);
    if (!isCurrentRuntime(runtime)) return;
    const current = useSpaceDocumentStore.getState().documents[canvasId];
    if (!current || current.isLoading || current.contentPosition !== since) {
      return;
    }
    let nodeIds = answer.changedNodeIds ?? [];
    if (answer.reset) {
      nodeIds = current.nodes
        .filter((node) => MD_BACKED_NODE_TYPES.has(node.type ?? ''))
        .map((node) => node.id);
    }
    for (
      let start = 0;
      start < nodeIds.length;
      start += CONTENT_FETCH_CONCURRENCY
    ) {
      const slice = nodeIds.slice(start, start + CONTENT_FETCH_CONCURRENCY);
      if (!isCurrentRuntime(runtime)) return;
      await Promise.all(
        slice.map((nodeId) =>
          runtime.queue.adoptRemoteContent(canvasId, nodeId),
        ),
      );
    }
    const after = useSpaceDocumentStore.getState().documents[canvasId];
    if (
      isCurrentRuntime(runtime) &&
      after &&
      !after.isLoading &&
      after.contentPosition === since
    ) {
      setPooledDocument(canvasId, {
        ...after,
        contentPosition: answer.position,
      });
    }
  } catch (error) {
    console.warn(
      '[spaceDocumentStore] content catch-up failed',
      canvasId,
      error,
    );
  }
}

function connectPooledSync(canvasId: string): void {
  if (getPrimaryCanvasState()?.canvasId === canvasId) return;
  const runtime = getOrCreateRuntime(canvasId);
  if (runtime.unsubscribeSync) return;

  runtime.unsubscribeSync = subscribeCanvasSync(canvasId, (event) => {
    if (!isCurrentRuntime(runtime)) return;
    if (getPrimaryCanvasState()?.canvasId === canvasId) return;
    const doc = useSpaceDocumentStore.getState().documents[canvasId];
    if (!doc) return;

    if (event.type === 'snapshot') {
      if (doc.isLoading) return;
      if (event.data.version !== doc.version) {
        void ensureSpaceLoaded(canvasId, { force: true });
        return;
      }
      void catchUpPooledContent(canvasId);
      return;
    }

    if (event.type === 'invalidate') {
      const {
        nodeIds,
        originPageId,
        reviewThreadId,
        conversationTitleThreadId,
      } = event.data;
      if (reviewThreadId) {
        void useAcpThreadChangesStore.getState().load(canvasId, reviewThreadId);
      }
      if (conversationTitleThreadId) {
        invalidateConversationTitle(canvasId, conversationTitleThreadId);
      }
      if (
        !nodeIds?.length ||
        originPageId === CANVAS_PAGE_ID ||
        doc.isLoading
      ) {
        return;
      }
      void Promise.all(
        nodeIds.map((nodeId) =>
          runtime.queue.adoptRemoteContent(canvasId, nodeId),
        ),
      );
      return;
    }

    if (event.type !== 'update') return;
    const { fromVersion, toVersion, deltas } = event.data;

    for (const delta of deltas as Delta[]) {
      if (
        delta.type === 'REPLACE_NODE' &&
        replacedNodeType(delta) === 'question' &&
        delta.prev.data?.label !== delta.next.data?.label
      ) {
        const threadId =
          delta.next.data?.threadId ??
          (
            doc.nodes.find((n) => n.id === delta.next.id)?.data as
              | { threadId?: unknown }
              | undefined
          )?.threadId;
        if (typeof threadId === 'string') {
          invalidateConversationTitle(canvasId, threadId);
        }
      }
    }

    if (
      event.data.title !== undefined &&
      toVersion > doc.version &&
      event.data.title !== null
    ) {
      useWorkspaceStore.getState().setSpaceTitle(canvasId, event.data.title);
    }

    const opId = event.data.operationId;
    const isOwn = Boolean(opId && runtime.ownOperationIds.has(opId));

    if (toVersion <= doc.version) {
      if (isOwn && opId) {
        runtime.ownOperationIds.delete(opId);
        const freed = runtime.inFlight.release(opId, new Set());
        applyWithheldPooledUnits(canvasId, runtime, freed);
      }
      return;
    }

    if (fromVersion === doc.version) {
      if (isOwn && opId) {
        runtime.ownOperationIds.delete(opId);
      }
      applyPooledDeltas(canvasId, runtime, {
        deltas: deltas as Delta[],
        toVersion,
        title: event.data.title,
        operationId: opId,
        isOwn,
        nodeContentRevisions: event.data.nodeContentRevisions,
      });
    } else if (toVersion > doc.version) {
      // Never fast-forward version over an unseen gap — even for our own
      // operation echo — because intermediate remote versions would be lost.
      void ensureSpaceLoaded(canvasId, { force: true });
    }

    if (event.data.threadId && Array.isArray(event.data.changes)) {
      useAcpThreadChangesStore
        .getState()
        .replaceFromBroadcast(
          event.data.threadId,
          event.data.changes as CanvasChangeRecord[],
          [],
          canvasId,
        );
    }
  });
}

function applyWithheldPooledUnits(
  canvasId: string,
  runtime: PooledSpaceRuntime,
  units: readonly WithheldUnit[],
): void {
  if (units.length === 0) return;
  const deleted = units
    .filter((unit) => unit.unit === EXISTENCE_UNIT && !unit.value.present)
    .map((unit) => unit.nodeId);
  if (deleted.length > 0) {
    removePooledNodesDeletedElsewhere(canvasId, runtime, deleted);
  }
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!doc) return;
  const byNode = new Map<string, WithheldUnit[]>();
  for (const unit of units) {
    if (unit.unit === EXISTENCE_UNIT) continue;
    const list = byNode.get(unit.nodeId);
    if (list) list.push(unit);
    else byNode.set(unit.nodeId, [unit]);
  }
  if (byNode.size === 0) return;
  const nextNodes = doc.nodes.map((node) => {
    const nodeUnits = byNode.get(node.id);
    if (!nodeUnits) return node;
    let updated = node as unknown as UnitNode;
    for (const unit of nodeUnits) {
      updated = writeUnit(updated, unit.unit, unit.value);
    }
    return updated as unknown as Node;
  });
  setPooledDocument(canvasId, { ...doc, nodes: nextNodes });
}

function applyPooledDeltas(
  canvasId: string,
  runtime: PooledSpaceRuntime,
  input: {
    deltas: Delta[];
    toVersion: number;
    basis?: string | null;
    title?: string | null;
    operationId?: string;
    isOwn: boolean;
    nodeContentRevisions?: Readonly<Record<string, string>>;
  },
): void {
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!doc) return;
  const unsavedIds = new Set(runtime.queue.unsavedNodeIds(canvasId));
  const localHeld = holdsPooledLocally(runtime);
  const exceptEntryId = input.isOwn ? input.operationId : undefined;
  const result = toFieldLevelDeltas({
    deltas: expandNodeRows(input.deltas, doc.nodes),
    localNodes: doc.nodes as unknown as UnitNode[],
    localEdges: doc.edges,
    isHeld: (key) =>
      runtime.inFlight.isHeld(key, exceptEntryId) || localHeld(key),
    stripInsertedSelection: !input.isOwn,
  });
  const applied = applyDeltas(
    { nodes: doc.nodes as NestableNode[], edges: doc.edges },
    result.deltas,
  );
  const orderedNodes = normalizeNodeHeights(
    normalizeTreeOrder(applied.nodes as NestableNode[]) as Node[],
  );
  const nextTitle =
    input.title !== undefined && input.title !== null ? input.title : doc.title;
  setPooledDocument(canvasId, {
    ...doc,
    title: nextTitle,
    nodes: orderedNodes,
    edges: applied.edges as Edge[],
    version: input.toVersion,
    basis: input.basis !== undefined ? input.basis : doc.basis,
  });
  for (const unit of result.withheld) {
    runtime.inFlight.withhold(unit);
  }
  for (const [nodeId, units] of withheldByNode(result.withheld)) {
    if (
      units.has(EXISTENCE_UNIT) &&
      localHeld(nodeUnitKey(nodeId, EXISTENCE_UNIT))
    ) {
      holdPooledDeletedNode(canvasId, runtime, nodeId);
    }
  }
  for (const nodeId of result.insertedNodeIds) {
    runtime.inFlight.forgetWithheld(nodeUnitKey(nodeId, EXISTENCE_UNIT));
    unholdPooledDeletedNode(runtime, nodeId);
  }
  if (input.isOwn && input.operationId) {
    const freed = runtime.inFlight.release(input.operationId, result.covered);
    applyWithheldPooledUnits(canvasId, runtime, freed);
  }
  const revisions = input.nodeContentRevisions;
  if (revisions) {
    const cleanUpdated = orderedNodes.filter(
      (n) => Object.hasOwn(revisions, n.id) && !unsavedIds.has(n.id),
    );
    if (cleanUpdated.length > 0) {
      runtime.queue.setBaselines(cleanUpdated, revisions);
    }
  }
  usePreviewWorkspaceStore
    .getState()
    .validate(new Set(orderedNodes.map((n) => n.id)), canvasId);
}

export async function ensureSpaceLoaded(
  canvasId: string,
  options?: { force?: boolean; throwOnError?: boolean; ifChanged?: boolean },
): Promise<void> {
  if (!canvasId || getPrimaryCanvasState()?.canvasId === canvasId) return;

  const runtime = getOrCreateRuntime(canvasId);
  const workspaceId = useWorkspaceStore.getState().workspaceId;
  const existing = useSpaceDocumentStore.getState().documents[canvasId];
  if (
    existing &&
    !existing.isLoading &&
    !existing.loadError &&
    !options?.force
  ) {
    refreshPooledSubscriptions();
    return;
  }
  if (runtime.loadPromise && !options?.force) {
    return runtime.loadPromise;
  }
  const generation = ++runtime.loadGeneration;
  const isCurrent = () =>
    runtimes.get(canvasId) === runtime &&
    runtime.loadGeneration === generation &&
    useWorkspaceStore.getState().workspaceId === workspaceId &&
    getPrimaryCanvasState()?.canvasId !== canvasId;

  if (!existing) {
    setPooledDocument(canvasId, defaultPooledDocument(canvasId));
  } else if (!options?.force || existing.loadError) {
    setPooledDocument(canvasId, {
      ...existing,
      isLoading: true,
      notFound: false,
      loadError: null,
    });
  }

  let promise: Promise<void> | null = null;
  promise = (async () => {
    try {
      const response = await getCanvas(canvasId);
      if (!isCurrent()) return;
      if (!response) {
        setPooledDocument(canvasId, (prev) => ({
          ...(prev ?? defaultPooledDocument(canvasId)),
          isLoading: false,
          notFound: true,
          access: { read: false, write: false, manage: false },
          loadError: null,
        }));
        if (options?.throwOnError)
          throw new Error('Space not found during reconciliation');
        return;
      }

      const currentDoc = useSpaceDocumentStore.getState().documents[canvasId];
      if (
        currentDoc &&
        !currentDoc.isLoading &&
        !currentDoc.notFound &&
        !currentDoc.loadError &&
        (response.version < currentDoc.version ||
          (options?.ifChanged && response.version === currentDoc.version))
      ) {
        return;
      }

      const state = response.state as {
        nodes?: Node[];
        edges?: Edge[];
      };
      const topology = stripLegacyPortalTopology(
        state.nodes ?? [],
        state.edges ?? [],
      );
      let loadedNodes = normalizeNodeHeights(
        normalizeTreeOrder(
          reconcileQuestionStatus(
            stripLegacyNodeLocks(topology.nodes),
          ) as NestableNode[],
        ) as Node[],
      );
      let loadedEdges = topology.edges;
      runtime.inFlight.clear();
      for (const operation of runtime.operations) {
        const beforeNodes = loadedNodes;
        const beforeEdges = loadedEdges;
        const replay = executeCanvasEdits(
          { source: 'ui', edits: [{ commands: operation.commands }] },
          {
            nodes: loadedNodes as NestableNode[],
            edges: loadedEdges,
            canvasId,
          },
        );
        loadedNodes = replay.writeResult.nodes as Node[];
        loadedEdges = applySharedPostEffectsFromWriteResult(replay.writeResult)
          .edges as Edge[];
        runtime.inFlight.hold(
          operation.operationId,
          deriveHeldKeys(
            { nodes: beforeNodes as unknown as UnitNode[], edges: beforeEdges },
            { nodes: loadedNodes as unknown as UnitNode[], edges: loadedEdges },
          ),
        );
      }
      const unsavedIds = new Set([
        ...runtime.queue.unsavedNodeIds(canvasId),
        ...(useSpaceDocumentStore.getState().documents[canvasId]?.nodes ?? [])
          .filter((node) => isPooledNodeExistenceHeld(runtime, node.id))
          .map((node) => node.id),
      ]);
      let retainsLocalNotes = false;
      if (unsavedIds.size > 0) {
        const previousById = new Map(
          (
            useSpaceDocumentStore.getState().documents[canvasId]?.nodes ?? []
          ).map((n) => [n.id, n]),
        );
        loadedNodes = loadedNodes.map((n) => {
          if (!unsavedIds.has(n.id)) return n;
          const previous = previousById.get(n.id);
          if (!previous) return n;
          const merge = toFieldLevelDeltas({
            deltas: [
              { type: 'REPLACE_NODE', prev: previous, next: n } as Delta,
            ],
            localNodes: [previous as unknown as UnitNode],
            localEdges: [],
            isHeld: heldByNodeUnit(runtime.queue.holdsUnit),
          });
          const merged = applyDeltas(
            { nodes: [previous as NestableNode], edges: [] },
            merge.deltas,
          ).nodes[0] as Node;
          if (merged.type === 'note' && merged.data.content !== n.data.content)
            retainsLocalNotes = true;
          return merged;
        });
        for (const id of unsavedIds) {
          const previous = previousById.get(id);
          if (previous && !loadedNodes.some((node) => node.id === id)) {
            if (previous.type === 'note') retainsLocalNotes = true;
            loadedNodes.push(previous);
            if (isDataPreviewNodeDirty(canvasId, id)) {
              runtime.inFlight.withhold({
                nodeId: id,
                unit: EXISTENCE_UNIT,
                value: { present: false },
              });
              holdPooledDeletedNode(canvasId, runtime, id);
            }
          }
        }
      }

      const title = response.title || 'Untitled';
      useWorkspaceStore.getState().setSpaceTitle(canvasId, title);

      receiveNoteImageSizes(
        canvasId,
        response.noteImageSizes,
        !retainsLocalNotes,
      );
      setPooledDocument(canvasId, {
        canvasId,
        title,
        nodes: loadedNodes,
        edges: loadedEdges,
        version: response.version,
        basis: response.basis ?? null,
        contentPosition: response.contentPosition ?? null,
        access: response.access ?? null,
        isLoading: false,
        notFound: false,
        loadError: null,
      });

      const cleanNodes =
        unsavedIds.size > 0
          ? loadedNodes.filter((n) => !unsavedIds.has(n.id))
          : loadedNodes;
      runtime.queue.setBaselines(cleanNodes, response.nodeContentRevisions);
      if (unsavedIds.size === 0) {
        runtime.queue.clearUnsavedStatus(loadedNodes.map((n) => n.id));
      }

      usePreviewWorkspaceStore
        .getState()
        .validate(new Set(loadedNodes.map((n) => n.id)), canvasId);

      refreshPooledSubscriptions();
    } catch (error) {
      if (!isCurrent()) return;
      console.error(
        '[spaceDocumentStore] Failed to load Space:',
        canvasId,
        error,
      );
      const loadError =
        error instanceof Error && error.message
          ? error.message
          : 'Failed to load Space';
      setPooledDocument(canvasId, (prev) => ({
        ...(prev ?? defaultPooledDocument(canvasId)),
        isLoading: false,
        loadError,
      }));
      if (options?.throwOnError) throw error;
    } finally {
      if (runtime.loadPromise === promise) {
        runtime.loadPromise = null;
      }
    }
  })();

  runtime.loadPromise = promise;
  return promise;
}

function useIsPrimarySpace(canvasId: string | null | undefined): boolean {
  const activeCanvasId = useCanvasStore((s) => s.canvasId);
  const isStudio = usePanelStore((s) => s.isStudio);
  const hasPooled = useSpaceDocumentStore((s) =>
    Boolean(canvasId && s.documents[canvasId]),
  );
  return Boolean(
    canvasId &&
    (canvasId === activeCanvasId ||
      (!activeCanvasId && !isStudio && !hasPooled)),
  );
}

export function useEnsureSpaceLoaded(
  canvasId: string | null | undefined,
): void {
  const isPrimary = useIsPrimarySpace(canvasId);
  const workspaceId = useWorkspaceStore((s) => s.workspaceId);
  useEffect(() => {
    if (!canvasId || isPrimary) return;
    const release = retainSpaceDocument(canvasId);
    void ensureSpaceLoaded(canvasId);
    return release;
  }, [canvasId, isPrimary, workspaceId]);
}

export function useSpaceNode(
  canvasId: string | null | undefined,
  nodeId: string | undefined,
): Node | undefined {
  const isPrimary = useIsPrimarySpace(canvasId);
  useEnsureSpaceLoaded(!isPrimary ? canvasId : null);

  const primaryNode = useCanvasStore((s) =>
    isPrimary && nodeId ? s.nodes.find((n) => n.id === nodeId) : undefined,
  );
  const pooledNode = useSpaceDocumentStore((s) =>
    !isPrimary && canvasId && nodeId
      ? s.documents[canvasId]?.nodes.find((n) => n.id === nodeId)
      : undefined,
  );
  return isPrimary ? primaryNode : pooledNode;
}

export function useSpaceNodes(
  canvasId: string | null | undefined,
): readonly Node[] {
  const isPrimary = useIsPrimarySpace(canvasId);
  useEnsureSpaceLoaded(!isPrimary ? canvasId : null);

  const primaryNodes = useCanvasStore((s) =>
    isPrimary ? s.nodes : EMPTY_NODES,
  );
  const pooledNodes = useSpaceDocumentStore((s) =>
    !isPrimary && canvasId
      ? (s.documents[canvasId]?.nodes ?? EMPTY_NODES)
      : EMPTY_NODES,
  );
  return isPrimary ? primaryNodes : pooledNodes;
}

export function useSpaceEdges(
  canvasId: string | null | undefined,
): readonly Edge[] {
  const isPrimary = useIsPrimarySpace(canvasId);
  useEnsureSpaceLoaded(!isPrimary ? canvasId : null);

  const primaryEdges = useCanvasStore((s) =>
    isPrimary ? s.edges : EMPTY_EDGES,
  );
  const pooledEdges = useSpaceDocumentStore((s) =>
    !isPrimary && canvasId
      ? (s.documents[canvasId]?.edges ?? EMPTY_EDGES)
      : EMPTY_EDGES,
  );
  return isPrimary ? primaryEdges : pooledEdges;
}

export function useSpaceCanWrite(canvasId: string | null | undefined): boolean {
  const isPrimary = useIsPrimarySpace(canvasId);
  useEnsureSpaceLoaded(!isPrimary ? canvasId : null);

  const primaryCanWrite = useCanvasStore((s) =>
    isPrimary
      ? 'selectCanWriteCanvas' in canvasStoreModule &&
        typeof canvasStoreModule.selectCanWriteCanvas === 'function'
        ? canvasStoreModule.selectCanWriteCanvas(s)
        : true
      : false,
  );
  const pooledCanWrite = useSpaceDocumentStore((s) =>
    !isPrimary && canvasId
      ? canWritePooledDocument(canvasId, s.documents[canvasId])
      : false,
  );
  const identityProvider = useIdentityStore((s) => s.identity?.provider);
  void identityProvider;

  if (!canvasId) return false;
  if (isPrimary) return primaryCanWrite;
  return pooledCanWrite;
}

export function useSpaceIsLoading(
  canvasId: string | null | undefined,
): boolean {
  const isPrimary = useIsPrimarySpace(canvasId);
  useEnsureSpaceLoaded(!isPrimary ? canvasId : null);

  const primaryLoading = useCanvasStore((s) =>
    isPrimary ? s.isLoading : false,
  );
  const pooledLoading = useSpaceDocumentStore((s) =>
    !isPrimary && canvasId ? (s.documents[canvasId]?.isLoading ?? true) : false,
  );
  if (!canvasId) return false;
  return isPrimary ? primaryLoading : pooledLoading;
}

export function getSpaceSnapshot(canvasId: string | null | undefined): {
  canvasId: string;
  version: number;
  title: string;
  nodes: readonly Node[];
  edges: readonly Edge[];
  canWrite: boolean;
  isLoading: boolean;
  notFound: boolean;
} {
  if (!canvasId) {
    return {
      canvasId: '',
      version: 0,
      title: '',
      nodes: EMPTY_NODES,
      edges: EMPTY_EDGES,
      canWrite: false,
      isLoading: false,
      notFound: false,
    };
  }
  const primary = getPrimaryCanvasState();
  if (isPrimaryCanvasOwner(canvasId, primary)) {
    return {
      canvasId,
      version: primary.version,
      title: primary.canvasTitle ?? '',
      nodes: primary.nodes ?? EMPTY_NODES,
      edges: primary.edges ?? EMPTY_EDGES,
      canWrite: readPrimaryCanWrite(primary),
      isLoading: Boolean(primary.isLoading),
      notFound: Boolean(primary.canvasNotFound),
    };
  }
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!doc) {
    return {
      canvasId,
      version: 0,
      title: useWorkspaceStore.getState().spaceTitles[canvasId] ?? '',
      nodes: EMPTY_NODES,
      edges: EMPTY_EDGES,
      canWrite: false,
      isLoading: true,
      notFound: false,
    };
  }
  return {
    canvasId,
    version: doc.version,
    title: doc.title,
    nodes: doc.nodes,
    edges: doc.edges,
    canWrite: canWritePooledDocument(canvasId, doc),
    isLoading: doc.isLoading,
    notFound: doc.notFound,
  };
}

function startPooledOperations(
  canvasId: string,
  runtime: PooledSpaceRuntime,
): void {
  if (runtime.refused || runtime.executing) return;
  runtime.executing = true;
  runtime.executeError = null;
  const run = async () => {
    while (
      runtime.operations.length > 0 &&
      runtimes.get(canvasId) === runtime
    ) {
      const operation = runtime.operations[0];
      const latest = useSpaceDocumentStore.getState().documents[canvasId];
      if (!latest) throw new Error('Space is no longer loaded');
      operation.request ??= {
        operationId: operation.operationId,
        originator: { tabId: CANVAS_PAGE_ID },
        edits: [
          {
            commands: operation.commands,
            ...(latest.basis ? { basis: latest.basis } : {}),
          },
        ],
      };
      const response = await postCanvasExecute(canvasId, operation.request);
      if (runtimes.get(canvasId) !== runtime) return;
      if (response.edits.some((edit) => !edit.applied)) {
        runtime.operations.shift();
        runtime.ownOperationIds.delete(operation.operationId);
        runtime.inFlight.release(operation.operationId, new Set());
        runtime.refused = true;
        runtime.refusedCreatedIds = operation.createdNodes.map(
          (node) => node.id,
        );
        await ensureSpaceLoaded(canvasId, { force: true, throwOnError: true });
        throw new Error('Space command was refused by the server');
      }
      runtime.operations.shift();
      const current = useSpaceDocumentStore.getState().documents[canvasId];
      if (current) {
        if (response.toVersion === response.fromVersion) {
          runtime.ownOperationIds.delete(operation.operationId);
          const freed = runtime.inFlight.release(
            operation.operationId,
            new Set(),
          );
          setPooledDocument(canvasId, {
            ...current,
            basis: response.basis ?? current.basis,
          });
          applyWithheldPooledUnits(canvasId, runtime, freed);
        } else if (
          current.version === response.fromVersion &&
          response.deltas !== undefined
        ) {
          runtime.ownOperationIds.delete(operation.operationId);
          applyPooledDeltas(canvasId, runtime, {
            deltas: response.deltas as Delta[],
            toVersion: response.toVersion,
            basis: response.basis ?? current.basis,
            operationId: operation.operationId,
            isOwn: true,
            nodeContentRevisions: response.nodeContentRevisions,
          });
        } else if (current.version >= response.toVersion) {
          runtime.ownOperationIds.delete(operation.operationId);
          const freed = runtime.inFlight.release(
            operation.operationId,
            new Set(),
          );
          setPooledDocument(canvasId, {
            ...current,
            basis: response.basis ?? current.basis,
          });
          applyWithheldPooledUnits(canvasId, runtime, freed);
        } else {
          // A version gap exists between local state and the server response
          // (or deltas were omitted on a replayed response): reload instead of
          // advancing doc.version past unseen SSE updates.
          runtime.ownOperationIds.delete(operation.operationId);
          runtime.inFlight.release(operation.operationId, new Set());
          void ensureSpaceLoaded(canvasId, { force: true });
        }
        runtime.queue.setBaselines(
          operation.createdNodes,
          response.nodeContentRevisions,
        );
      }
    }
  };
  const promise = run()
    .catch((error: unknown) => {
      runtime.executeError = error;
      console.error(
        '[spaceDocumentStore] Failed to execute Space commands:',
        canvasId,
        error,
      );
      throw error;
    })
    .finally(() => {
      runtime.executing = false;
      if (
        runtimes.get(canvasId) === runtime &&
        runtime.operations.length > 0 &&
        !runtime.executeError &&
        !runtime.refused
      ) {
        startPooledOperations(canvasId, runtime);
      }
    });
  runtime.executeChain = promise;
  void promise.catch(() => undefined);
}

function submitPooledCommands(
  canvasId: string,
  inputCommands: readonly CanvasCommand[],
): void {
  if (inputCommands.length === 0) return;
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!canWritePooledDocument(canvasId, doc) || !doc) return;

  const runtime = getOrCreateRuntime(canvasId);
  const commands = withClientIds([...inputCommands]);
  const forServer = commandsForServer(
    commands,
    NODE_CONTENT_KEYS,
    (nodeId) =>
      doc.nodes.find((node) => node.id === nodeId)?.type === 'question',
  );
  const prevIds = new Set(doc.nodes.map((n) => n.id));
  const { writeResult, commandResults, pendingEffects } = executeCanvasEdits(
    { source: 'ui', edits: [{ commands }] },
    { nodes: doc.nodes as NestableNode[], edges: doc.edges, canvasId },
  );
  if (!commandResults.some((r) => r.applied)) return;
  const sharedOut = applySharedPostEffectsFromWriteResult(writeResult);
  const nextNodes = normalizeNodeHeights(
    normalizeTreeOrder(writeResult.nodes as NestableNode[]) as Node[],
  );
  const createdNodes = nextNodes.filter((n) => !prevIds.has(n.id));
  if (createdNodes.length > 0) {
    runtime.queue.prepareServerCreatedNodes(createdNodes);
  }
  updatePooledNodes(canvasId, nextNodes, {
    raw: true,
    nextEdges: sharedOut.edges as Edge[],
  });
  for (const deletedId of pendingEffects.deletedNodeIds) {
    runtime.queue.forgetNode(deletedId);
  }
  usePreviewWorkspaceStore
    .getState()
    .validate(new Set(nextNodes.map((n) => n.id)), canvasId);

  if (forServer.commands.length === 0) return;

  const operationId = crypto.randomUUID();
  runtime.ownOperationIds.add(operationId);
  runtime.inFlight.hold(
    operationId,
    deriveHeldKeys(
      { nodes: doc.nodes as unknown as UnitNode[], edges: doc.edges },
      {
        nodes: nextNodes as unknown as UnitNode[],
        edges: sharedOut.edges as Edge[],
      },
    ),
  );
  runtime.operations.push({
    operationId,
    commands: structuredClone(forServer.commands),
    createdNodes: structuredClone(createdNodes),
  });
  if (
    runtime.operations.length === 1 &&
    !runtime.executeError &&
    !runtime.refused
  ) {
    startPooledOperations(canvasId, runtime);
  }
}

export function updateSpaceNodeData(
  canvasId: string,
  nodeId: string,
  patch: Record<string, unknown>,
): void {
  if (!canvasId || !nodeId) return;
  const primary = getPrimaryCanvasState();
  if (primary?.canvasId === canvasId) {
    primary.updateNodeData(nodeId, patch);
    return;
  }
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!canWritePooledDocument(canvasId, doc) || !doc) return;
  const contentPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => NODE_CONTENT_KEYS.has(key)),
  );
  const structuralPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => !NODE_CONTENT_KEYS.has(key)),
  );
  if (Object.keys(structuralPatch).length > 0) {
    submitPooledCommands(canvasId, [
      {
        type: 'MERGE_NODE_DATA',
        patches: [
          { nodeId: nodeId as `node-${string}`, patch: structuralPatch },
        ],
      },
    ]);
  }
  if (Object.keys(contentPatch).length === 0) return;
  const current = useSpaceDocumentStore.getState().documents[canvasId];
  if (!current) return;
  const nextNodes = current.nodes.map((node) =>
    node.id === nodeId
      ? {
          ...node,
          data: {
            ...(node.data ?? {}),
            ...contentPatch,
          },
        }
      : node,
  );
  updatePooledNodes(canvasId, nextNodes);
}

export function patchSpaceNodeSilent(
  canvasId: string,
  nodeId: string,
  patch: Record<string, unknown>,
): void {
  if (!canvasId || !nodeId) return;
  const primary = getPrimaryCanvasState();
  if (primary?.canvasId === canvasId) {
    primary.patchNodeSilent(nodeId, patch);
    return;
  }
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!doc) return;
  updatePooledNodes(
    canvasId,
    doc.nodes.map((node) =>
      node.id === nodeId
        ? { ...node, data: { ...(node.data ?? {}), ...patch } }
        : node,
    ),
    { raw: true },
  );
}

export function endSpaceNodeEditing(canvasId: string, nodeId: string): void {
  if (!canvasId || !nodeId) return;
  if (getPrimaryCanvasState()?.canvasId === canvasId) {
    if (
      'endNodeEditing' in canvasStoreModule &&
      typeof canvasStoreModule.endNodeEditing === 'function'
    ) {
      canvasStoreModule.endNodeEditing(nodeId);
    }
    return;
  }
  const runtime = runtimes.get(canvasId);
  if (runtime) {
    runtime.queue.markEditingEnded(canvasId, nodeId);
  }
}

export function flushSpaceNodeContent(
  canvasId: string,
  nodeId: string,
): Promise<void> {
  if (!canvasId || !nodeId) return Promise.resolve();
  if (getPrimaryCanvasState()?.canvasId === canvasId) {
    if (
      'flushNodeContent' in canvasStoreModule &&
      typeof canvasStoreModule.flushNodeContent === 'function'
    ) {
      return canvasStoreModule.flushNodeContent(nodeId);
    }
    return Promise.resolve();
  }
  const runtime = runtimes.get(canvasId);
  if (!runtime) return Promise.resolve();
  const inFlight = runtime.queue.whenInFlightSaved(nodeId);
  if (inFlight.onlyInFlight) return inFlight.done;
  if (!runtime.queue.hasUnsaved(nodeId)) return Promise.resolve();
  return runtime.queue
    .flushNow(canvasId, nodeId, { source: 'auto' })
    .catch(() => undefined);
}

export async function tryRenameSpaceNode(
  canvasId: string,
  nodeId: string,
  nextName: string,
): Promise<boolean> {
  if (!canvasId || !nodeId) return false;
  const primary = getPrimaryCanvasState();
  if (primary?.canvasId === canvasId) {
    return primary.tryRename('node', nodeId, nextName);
  }

  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!doc || !canWritePooledDocument(canvasId, doc)) {
    return false;
  }
  const target = doc.nodes.find((n) => n.id === nodeId);
  if (!target) return false;

  const trimmed = nextName.trim();
  if (!trimmed) return false;

  const normalize = (s: string) => s.normalize('NFC').toLowerCase();
  const currentLabel =
    typeof target.data?.['label'] === 'string'
      ? (target.data['label'] as string)
      : '';
  const currentLabelSource = (
    target.data as Record<string, unknown> | undefined
  )?.['labelSource'];
  const currentPendingInkIntentLabel = (
    target.data as Record<string, unknown> | undefined
  )?.['pendingInkIntentLabel'];

  const runtime = getOrCreateRuntime(canvasId);

  if (normalize(currentLabel) === normalize(trimmed)) {
    if (currentLabel !== trimmed || currentPendingInkIntentLabel === true) {
      updateSpaceNodeData(canvasId, nodeId, {
        label: trimmed,
        labelSource: 'user',
        pendingInkIntentLabel: false,
      });
      try {
        await runtime.queue.flushNow(canvasId, nodeId, { source: 'user' });
      } catch {
        return false;
      }
    }
    return true;
  }

  const collision = doc.nodes.find((n) => {
    if (n.id === nodeId) return false;
    const label = n.data?.['label'];
    return typeof label === 'string' && normalize(label) === normalize(trimmed);
  });
  if (collision) {
    toast(
      `Name "${trimmed}" is already used by another node on this canvas. Choose a different name.`,
      { tone: 'warning', duration: 5000 },
    );
    return false;
  }

  updateSpaceNodeData(canvasId, nodeId, {
    label: trimmed,
    labelSource: 'user',
    pendingInkIntentLabel: false,
  });
  try {
    await runtime.queue.flushNow(canvasId, nodeId, { source: 'user' });
    return true;
  } catch (err) {
    if (
      err instanceof CanvasConflictError &&
      err.code === 'NODE_LABEL_CONFLICT'
    ) {
      const latest = useSpaceDocumentStore.getState().documents[canvasId];
      if (latest) {
        updatePooledNodes(
          canvasId,
          latest.nodes.map((n) => {
            if (n.id !== nodeId) return n;
            const {
              labelSource: _omitted,
              pendingInkIntentLabel: _pendingOmitted,
              ...rest
            } = (n.data ?? {}) as Record<string, unknown>;
            return {
              ...n,
              data: {
                ...rest,
                label: currentLabel,
                ...(currentLabelSource !== undefined
                  ? { labelSource: currentLabelSource }
                  : {}),
                ...(currentPendingInkIntentLabel !== undefined
                  ? { pendingInkIntentLabel: currentPendingInkIntentLabel }
                  : {}),
              },
            };
          }),
          { raw: true },
        );
      }
      const taken = err.conflictWith ?? trimmed;
      toast(
        `Name "${taken}" is already used by another node on this canvas. Choose a different name.`,
        { tone: 'warning', duration: 5000 },
      );
      return false;
    }
    console.error('[spaceDocumentStore] Failed to rename node:', err);
    return false;
  }
}

export async function commitSpaceNodeProperties(
  canvasId: string,
  nodeId: string,
  patch: Pick<NodeMetadataPatch, 'properties' | 'propertyDisplayKeys'>,
): Promise<boolean> {
  if (!canvasId || !nodeId) return false;
  if (getPrimaryCanvasState()?.canvasId === canvasId) {
    if (
      'commitNodeProperties' in canvasStoreModule &&
      typeof canvasStoreModule.commitNodeProperties === 'function'
    ) {
      return canvasStoreModule.commitNodeProperties(nodeId, patch);
    }
    return Promise.resolve(false);
  }

  const workspaceId = useWorkspaceStore.getState().workspaceId;
  const initialDoc = useSpaceDocumentStore.getState().documents[canvasId];
  const original = initialDoc?.nodes.find((n) => n.id === nodeId);
  const runtime = getOrCreateRuntime(canvasId);
  let pending = false;

  const attempt = async (): Promise<boolean> => {
    if (pending) return false;
    pending = true;
    let submitted = false;
    try {
      const doc = useSpaceDocumentStore.getState().documents[canvasId];
      const node = doc?.nodes.find((item) => item.id === nodeId);
      if (
        !doc ||
        doc.isLoading ||
        useWorkspaceStore.getState().workspaceId !== workspaceId ||
        !node ||
        !original ||
        !canWritePooledDocument(canvasId, doc)
      ) {
        throw new Error(t('node.propertiesRetryUnavailable'));
      }
      const currentProperties = node.data.properties as
        | Record<string, unknown>
        | undefined;
      const originalProperties = original.data.properties as
        | Record<string, unknown>
        | undefined;
      if (
        Object.keys(patch.properties ?? {}).some(
          (key) =>
            !deepEqual(currentProperties?.[key], originalProperties?.[key]),
        ) ||
        (patch.propertyDisplayKeys &&
          !deepEqual(
            node.data.propertyDisplayKeys,
            original.data.propertyDisplayKeys,
          ))
      ) {
        throw new Error(t('node.propertiesRetryUnavailable'));
      }
      if (!hasValidNodeProperties(patch, true)) {
        throw new Error('Invalid node properties');
      }
      submitted = true;
      await runtime.queue.commitProperties(canvasId, nodeId, patch);
      if (useWorkspaceStore.getState().workspaceId !== workspaceId) {
        submitted = false;
        throw new Error(t('node.propertiesRetryUnavailable'));
      }
      return true;
    } catch (error) {
      console.error(
        '[spaceDocumentStore] Property edit failed:',
        nodeId,
        error,
      );
      const retryable =
        submitted &&
        !(error instanceof CanvasConflictError) &&
        !(error instanceof NodeDuplicateFilesError) &&
        !(
          error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500
        );
      toast(
        submitted
          ? t('node.propertiesSaveFailed')
          : error instanceof Error
            ? error.message
            : String(error),
        {
          tone: 'danger',
          duration: 0,
          dismissible: true,
          ...(retryable
            ? {
                action: {
                  label: t('messages.retry'),
                  onClick: () => {
                    void attempt();
                  },
                },
              }
            : {}),
        },
      );
      return false;
    } finally {
      pending = false;
    }
  };

  return attempt();
}

export function executeSpaceCommands(
  canvasId: string,
  commands: readonly CanvasCommand[],
): void {
  if (!canvasId || commands.length === 0) return;
  const primary = getPrimaryCanvasState();
  if (primary?.canvasId === canvasId) {
    primary.executeCommands([...commands], 'ui');
    return;
  }
  submitPooledCommands(canvasId, commands);
}

export function deleteSpaceNodes(canvasId: string, nodeIds: string[]): void {
  if (!canvasId || nodeIds.length === 0) return;
  const primary = getPrimaryCanvasState();
  if (isPrimaryCanvasOwner(canvasId, primary)) {
    primary.deleteNodes?.(nodeIds);
    return;
  }
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!doc || !canWritePooledDocument(canvasId, doc)) return;
  const uiState: UiResolverState = {
    nodes: doc.nodes,
    edges: doc.edges,
  };
  const execution = resolveUiIntent({ type: 'DELETE_NODES', nodeIds }, uiState);
  if (execution.rejectionKey) {
    toast(t(execution.rejectionKey), { tone: 'warning' });
    return;
  }
  submitPooledCommands(canvasId, execution.commands);
}

export function addSpaceNode(
  canvasId: string,
  input: AddNodeInput,
): string | undefined {
  if (!canvasId) return undefined;
  const primary = getPrimaryCanvasState();
  if (isPrimaryCanvasOwner(canvasId, primary)) {
    const prevLen = primary.nodes?.length ?? 0;
    primary.addNode?.(input);
    if (input.id) return input.id;
    const nextNodes = getPrimaryCanvasState()?.nodes ?? [];
    return nextNodes.length > prevLen
      ? nextNodes[nextNodes.length - 1]?.id
      : `node-${crypto.randomUUID()}`;
  }
  const id = input.id ?? `node-${crypto.randomUUID()}`;
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (!doc || !canWritePooledDocument(canvasId, doc)) return undefined;
  const uiState: UiResolverState = {
    nodes: doc.nodes,
    edges: doc.edges,
  };
  const execution = resolveUiIntent(
    {
      type: 'ADD_NODES',
      inputs: [{ ...input, id }],
    },
    uiState,
  );
  if (execution.rejectionKey) {
    toast(t(execution.rejectionKey), { tone: 'warning' });
    return undefined;
  }
  submitPooledCommands(canvasId, execution.commands);
  return id;
}

export function adoptSpaceRemoteNodeContent(
  canvasId: string,
  nodeIds: readonly string[],
): Promise<RemoteContentOutcome[]> {
  if (!canvasId || nodeIds.length === 0) return Promise.resolve([]);
  const runtime = runtimes.get(canvasId);
  if (getPrimaryCanvasState()?.canvasId === canvasId || !runtime) {
    if (
      'adoptRemoteNodeContent' in canvasStoreModule &&
      typeof canvasStoreModule.adoptRemoteNodeContent === 'function'
    ) {
      return canvasStoreModule.adoptRemoteNodeContent(canvasId, nodeIds);
    }
    return Promise.resolve([]);
  }
  return Promise.all(
    nodeIds.map((nodeId) => runtime.queue.adoptRemoteContent(canvasId, nodeId)),
  );
}

export function hasUnsavedPooledSpaceEdits(): boolean {
  const primaryCanvasId = getPrimaryCanvasState()?.canvasId;
  for (const [canvasId, runtime] of runtimes.entries()) {
    if (canvasId === primaryCanvasId) continue;
    if (
      runtime.operations.length > 0 ||
      runtime.executeError !== null ||
      runtime.queue.hasUnsavedContent(canvasId) ||
      hasDirtyDataPreviewSessions(canvasId)
    ) {
      return true;
    }
  }
  return false;
}

export async function awaitSpaceNodeCreation(
  canvasId: string,
  nodeId: string,
): Promise<void> {
  if (!canvasId || getPrimaryCanvasState()?.canvasId === canvasId) return;
  const runtime = runtimes.get(canvasId);
  if (runtime) {
    if (runtime.refusedCreatedIds.includes(nodeId)) {
      throw runtime.executeError ?? new Error('Space creation was refused');
    }
    while (
      runtime.operations.some((op) =>
        op.createdNodes.some((n) => n.id === nodeId),
      )
    ) {
      await runtime.executeChain;
    }
  }
}

async function drainPooledSpaceRuntime(
  canvasId: string,
  runtime: PooledSpaceRuntime,
): Promise<void> {
  const doc = useSpaceDocumentStore.getState().documents[canvasId];
  if (runtime.refused && !runtime.executing) {
    if (runtime.refusedCreatedIds.some((id) => runtime.queue.hasUnsaved(id))) {
      throw runtime.executeError ?? new Error('Space creation was refused');
    }
    await ensureSpaceLoaded(canvasId, { force: true, throwOnError: true });
    runtime.refused = false;
    runtime.refusedCreatedIds = [];
    runtime.executeError = null;
    if (runtime.operations.length) startPooledOperations(canvasId, runtime);
    else runtime.executeChain = Promise.resolve();
  }
  if (runtime.executeError && !runtime.refused)
    startPooledOperations(canvasId, runtime);
  if (!doc?.isLoading) {
    runtime.queue.retryFailedSaves(canvasId);
  }
  do {
    await runtime.executeChain;
  } while (runtime.operations.length > 0);
  await runtime.queue.flushAll();
  if (runtime.queue.hasPendingRestoredContent()) {
    throw new Error(
      'Restored node content is waiting for its node to be restored. Retry before leaving this Space.',
    );
  }
  await runtime.queue.flushAllForSubmission(canvasId);
}

export async function drainSpacePendingSaves(canvasId: string): Promise<void> {
  if (!canvasId) return;
  const runtime = runtimes.get(canvasId);
  if (!runtime || getPrimaryCanvasState()?.canvasId === canvasId) {
    if (
      'drainPendingSaves' in canvasStoreModule &&
      typeof canvasStoreModule.drainPendingSaves === 'function'
    ) {
      await canvasStoreModule.drainPendingSaves(canvasId);
    }
    return;
  }
  await drainPooledSpaceRuntime(canvasId, runtime);
}

export async function drainPooledSpaceSaves(): Promise<void> {
  const primaryCanvasId = getPrimaryCanvasState()?.canvasId;
  const drains: Promise<void>[] = [];
  for (const [canvasId, runtime] of runtimes.entries()) {
    if (canvasId === primaryCanvasId) continue;
    drains.push(drainPooledSpaceRuntime(canvasId, runtime));
  }
  await Promise.all(drains);
}

export async function discardPooledSpaceSaves(): Promise<void> {
  const primaryCanvasId = getPrimaryCanvasState()?.canvasId;
  for (const [canvasId, runtime] of runtimes.entries()) {
    if (canvasId === primaryCanvasId) continue;
    const hasUnsaved =
      runtime.queue.hasUnsavedContent(canvasId) ||
      runtime.operations.length > 0 ||
      runtime.executeError !== null;
    const hasDirtyDrafts = hasDirtyDataPreviewSessions(canvasId);
    if (!hasUnsaved && !hasDirtyDrafts) continue;
    const resume = runtime.queue.suspendCanvas(canvasId);
    try {
      await runtime.executeChain.catch(() => undefined);
      runtime.operations = [];
      runtime.executeError = null;
      runtime.refused = false;
      runtime.refusedCreatedIds = [];
      runtime.ownOperationIds.clear();
      forgetPooledDeletedElsewhere(runtime);
      runtime.queue.discardCanvas(canvasId);
      useDataPreviewDraftStore.getState().clearSessionsForCanvas(canvasId);
      if (hasUnsaved) {
        runtime.unsubscribeSync?.();
        runtime.unsubscribeSync = null;
        useSpaceDocumentStore.setState((state) => {
          if (!(canvasId in state.documents)) return state;
          const next = { ...state.documents };
          delete next[canvasId];
          return { documents: next };
        });
      }
    } finally {
      resume();
    }
  }
}

export async function saveSpaceForSubmission(canvasId: string): Promise<void> {
  if (!canvasId) return;
  const runtime = runtimes.get(canvasId);
  if (!runtime || getPrimaryCanvasState()?.canvasId === canvasId) {
    if (
      'saveCanvasForSubmission' in canvasStoreModule &&
      typeof canvasStoreModule.saveCanvasForSubmission === 'function'
    ) {
      await canvasStoreModule.saveCanvasForSubmission(canvasId);
    }
    return;
  }
  try {
    await drainPooledSpaceRuntime(canvasId, runtime);
  } catch (error) {
    if ('CanvasSubmissionSaveError' in canvasStoreModule) {
      throw new canvasStoreModule.CanvasSubmissionSaveError(canvasId, error);
    }
    throw error;
  }
}

export function setSpaceNodesEdgesRaw(
  canvasId: string,
  next: { nodes: Node[]; edges: Edge[] },
): void {
  if (!canvasId) return;
  const primary = getPrimaryCanvasState();
  if (isPrimaryCanvasOwner(canvasId, primary)) {
    primary._setStateRaw?.(next);
    return;
  }
  setPooledDocument(canvasId, (prev) =>
    prev
      ? { ...prev, nodes: next.nodes, edges: next.edges }
      : {
          ...defaultPooledDocument(canvasId),
          nodes: next.nodes,
          edges: next.edges,
        },
  );
}

export function getSpaceAgentChatContext(
  canvasId: string,
  selection: AgentSourceSelection,
): AgentChatContext {
  const primary = getPrimaryCanvasState();
  if (isPrimaryCanvasOwner(canvasId, primary)) {
    return primary.getAgentChatContext(selection);
  }
  const snap = getSpaceSnapshot(canvasId);
  if (
    'buildAgentChatContextForNodes' in canvasStoreModule &&
    typeof canvasStoreModule.buildAgentChatContextForNodes === 'function'
  ) {
    return canvasStoreModule.buildAgentChatContextForNodes(
      [...snap.nodes],
      selection,
    );
  }
  return { selectedNodes: [] };
}

// Saving is completed before primary ownership is published by loadCanvas.
if (
  typeof useCanvasStore.getState === 'function' &&
  typeof useCanvasStore.subscribe === 'function'
) {
  let previousPrimaryCanvasId = useCanvasStore.getState()?.canvasId ?? null;
  useCanvasStore.subscribe((state) => {
    const nextCanvasId = state?.canvasId ?? null;
    if (nextCanvasId === previousPrimaryCanvasId) return;
    previousPrimaryCanvasId = nextCanvasId;
    const runtime = nextCanvasId ? runtimes.get(nextCanvasId) : undefined;
    if (runtime) {
      runtime.unsubscribeSync?.();
      runtime.unsubscribeSync = null;
    }
    refreshPooledSubscriptions();
  });
}

let previousWorkspaceId =
  typeof useWorkspaceStore.getState === 'function'
    ? (useWorkspaceStore.getState()?.workspaceId ?? null)
    : null;
if (typeof useWorkspaceStore.subscribe === 'function') {
  useWorkspaceStore.subscribe((state) => {
    if (state.workspaceId === previousWorkspaceId) return;
    previousWorkspaceId = state.workspaceId;
    clearNoteImageSizes();
    useSpaceDocumentStore.getState().resetAll();
  });
}

registerPooledSpaceSaveBridge({
  hasUnsavedEdits: hasUnsavedPooledSpaceEdits,
  drainSaves: drainPooledSpaceSaves,
  preparePrimaryLoad: (canvasId) => {
    const runtime = runtimes.get(canvasId);
    if (!runtime || getPrimaryCanvasState()?.canvasId === canvasId)
      return undefined;
    return drainPooledSpaceRuntime(canvasId, runtime);
  },
  discardSaves: discardPooledSpaceSaves,
  getNodes: (canvasId) => getSpaceSnapshot(canvasId).nodes,
  adoptRemoteNodeContent: adoptSpaceRemoteNodeContent,
});

if (
  'registerExternalSaveDrain' in canvasStoreModule &&
  typeof canvasStoreModule.registerExternalSaveDrain === 'function'
) {
  canvasStoreModule.registerExternalSaveDrain(drainPooledSpaceSaves);
}

pageLifecycle.register('pooledSpaces', {
  flush: async () => {
    await drainPooledSpaceSaves();
  },
});

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    const primaryCanvasId = getPrimaryCanvasState()?.canvasId;
    for (const [canvasId, runtime] of runtimes.entries()) {
      if (canvasId === primaryCanvasId) continue;
      runtime.queue.flushAllKeepalive();
    }
  });
}
