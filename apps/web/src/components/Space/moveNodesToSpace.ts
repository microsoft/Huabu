// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { getDescendantIds, includePdfNotes } from '@huabu/shared/canvas-engine';

import { ApiError } from '@/api/_client';
import { moveCanvasSelection } from '@/api/canvas';
import { dismissToast, toast } from '@/components/Common/Toast';
import { useSidebarSelectionStore } from '@/components/Panels/sidebarMultiSelection';
import { resolvePreferredSpacePath } from '@/hooks/usePreferredSpacePath';
import { i18n } from '@/i18n';
import useCanvasStore, {
  drainPendingSaves,
  requestCanvasResync,
} from '@/store/canvasStore';
import { useCanvasSyncStore } from '@/store/canvasSyncStore';
import {
  cancelDataDraftResolution,
  isDataDraftResolutionHostMounted,
  isDataPreviewNodeDirty,
  requestDataDraftResolution,
} from '@/store/dataPreviewDraftStore';
import { usePanelStore } from '@/store/panelStore';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import {
  drainSpacePendingSaves,
  ensureSpaceLoaded,
  getSpaceSnapshot,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { pageLifecycle } from '@/utils/pageLifecycle';
import { resolveSpaceTitle } from '@/utils/spaceHierarchy';

import {
  cancelMoveConfirmation,
  isMoveConfirmationHostMounted,
  requestMoveConfirmation,
} from './MoveConfirmationModal';

import type {
  MoveSelectionAffectedNode,
  MoveSelectionBlockedDetails,
  MoveSelectionBody,
  MoveSelectionErrorCode,
  MoveSelectionLinkedPdfPair,
  MoveSelectionResolutionDetails,
} from '@huabu/shared';
import type { Node } from '@xyflow/react';
import type { NavigateFunction } from 'react-router-dom';

const MOVE_ERROR_MESSAGES = {
  MOVE_SOURCE_STALE: 'moveSelection.errors.sourceStale',
  MOVE_SOURCE_NODE_MISSING: 'moveSelection.errors.sourceNodeMissing',
  MOVE_NODE_NOT_MOVABLE: 'moveSelection.errors.nodeNotMovable',
  MOVE_DESTINATION_MISSING: 'moveSelection.errors.destinationMissing',
  MOVE_DESTINATION_SAME_AS_SOURCE: 'moveSelection.errors.sameDestination',
  MOVE_HIERARCHY_CYCLE: 'moveSelection.errors.hierarchyCycle',
  MOVE_DESTINATION_CREATE_FAILED:
    'moveSelection.errors.destinationCreateFailed',
  MOVE_DESTINATION_CLEANUP_FAILED: 'moveSelection.errors.reconcile',
  MOVE_AGENT_RUNNING: 'moveSelection.errors.agentRunning',
  MOVE_AGENT_TASK_OWNED: 'moveSelection.errors.agentTaskOwned',
  MOVE_AGENT_PENDING_CHANGES: 'moveSelection.errors.agentPendingChanges',
  MOVE_AGENT_HISTORY_INVALID: 'moveSelection.errors.agentHistoryInvalid',
  MOVE_AGENT_CLOSE_FAILED: 'moveSelection.errors.agentCloseFailed',
  MOVE_AGENT_REHOME_FAILED: 'moveSelection.errors.agentRehomeFailed',
  MOVE_ARTIFACT_MISSING: 'moveSelection.errors.artifactMissing',
  MOVE_DESTINATION_CONFLICT: 'moveSelection.errors.destinationConflict',
  MOVE_COMPENSATION_FAILED: 'moveSelection.errors.reconcile',
  MOVE_OUTCOME_UNKNOWN: 'moveSelection.errors.reconcile',
  MOVE_FAILED: 'moveSelection.failed',
} as const satisfies Record<MoveSelectionErrorCode, string>;

const MOVE_NAMED_ERROR_MESSAGES = {
  MOVE_NODE_NOT_MOVABLE: 'moveSelection.errorsNamed.nodeNotMovable',
  MOVE_HIERARCHY_CYCLE: 'moveSelection.errorsNamed.hierarchyCycle',
  MOVE_AGENT_RUNNING: 'moveSelection.errorsNamed.agentRunning',
  MOVE_AGENT_TASK_OWNED: 'moveSelection.errorsNamed.agentTaskOwned',
} as const satisfies Partial<Record<MoveSelectionErrorCode, string>>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAffectedNode(value: unknown): value is MoveSelectionAffectedNode {
  return (
    isPlainRecord(value) &&
    typeof value.nodeId === 'string' &&
    value.nodeId.length > 0 &&
    typeof value.label === 'string' &&
    (value.nodeType === undefined || typeof value.nodeType === 'string')
  );
}

function isLinkedPdfPair(value: unknown): value is MoveSelectionLinkedPdfPair {
  return (
    isPlainRecord(value) &&
    isAffectedNode(value.noteNode) &&
    isAffectedNode(value.pdfNode)
  );
}

function isResolutionDetails(
  value: unknown,
): value is MoveSelectionResolutionDetails {
  if (!isPlainRecord(value) || value.kind !== 'resolution_required') {
    return false;
  }
  const hasPendingChanges =
    value.pendingChanges !== undefined &&
    isPlainRecord(value.pendingChanges) &&
    typeof value.pendingChanges.changeCount === 'number' &&
    value.pendingChanges.changeCount > 0 &&
    Array.isArray(value.pendingChanges.affectedNodes) &&
    value.pendingChanges.affectedNodes.length > 0 &&
    value.pendingChanges.affectedNodes.every(isAffectedNode);
  if (value.pendingChanges !== undefined && !hasPendingChanges) return false;

  const hasLinkedPdf =
    value.linkedPdfNotes !== undefined &&
    Array.isArray(value.linkedPdfNotes) &&
    value.linkedPdfNotes.length > 0 &&
    value.linkedPdfNotes.every(isLinkedPdfPair);
  if (value.linkedPdfNotes !== undefined && !hasLinkedPdf) return false;

  const hasMissingArtifacts =
    value.missingArtifacts !== undefined &&
    isPlainRecord(value.missingArtifacts) &&
    Array.isArray(value.missingArtifacts.affectedNodes) &&
    value.missingArtifacts.affectedNodes.length > 0 &&
    value.missingArtifacts.affectedNodes.every(isAffectedNode);
  if (value.missingArtifacts !== undefined && !hasMissingArtifacts) {
    return false;
  }

  return hasPendingChanges || hasLinkedPdf || hasMissingArtifacts;
}

function isBlockedDetails(
  value: unknown,
): value is MoveSelectionBlockedDetails {
  return (
    isPlainRecord(value) &&
    value.kind === 'blocked' &&
    Array.isArray(value.blockingNodes) &&
    value.blockingNodes.length > 0 &&
    value.blockingNodes.every(isAffectedNode)
  );
}

function formatBlockingNodes(
  nodes: readonly MoveSelectionAffectedNode[],
): string {
  const names = nodes.map((node) => `“${node.label.trim() || node.nodeId}”`);
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} (+${names.length - 3})`;
}

const pendingSources = new Set<string>();
const successToastIds = new Set<string>();
let feedbackGeneration = 0;

/** Leaving the source page also invalidates feedback from in-flight moves. */
export function dismissMoveSuccessToasts() {
  feedbackGeneration++;
  cancelMoveConfirmation();
  cancelDataDraftResolution('move');
  for (const id of successToastIds) dismissToast(id);
  successToastIds.clear();
}

/**
 * Expands a move selection to the complete source-Space node closure moved by
 * the server: selected roots, Frame descendants, and owned hidden PDF Notes.
 */
export function resolveMovedSourceNodeIds(
  nodes: Node[],
  selectedNodeIds: Iterable<string>,
  options?: { includeLinkedPdfOwners?: boolean },
): Set<string> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const expanded = new Set<string>(selectedNodeIds);
  for (const id of selectedNodeIds) {
    if (byId.get(id)?.type === 'frame') {
      for (const descendantId of getDescendantIds(nodes, id)) {
        expanded.add(descendantId);
      }
    }
  }
  const initialMoved = includePdfNotes(nodes, expanded);
  if (!options?.includeLinkedPdfOwners) return initialMoved;

  let addedPdfOwner = false;
  for (const node of nodes) {
    const noteNodeId = (node.data as { noteNodeId?: unknown } | undefined)
      ?.noteNodeId;
    if (
      node.type === 'pdf' &&
      typeof noteNodeId === 'string' &&
      initialMoved.has(noteNodeId) &&
      !initialMoved.has(node.id)
    ) {
      expanded.add(node.id);
      addedPdfOwner = true;
    }
  }
  return addedPdfOwner ? includePdfNotes(nodes, expanded) : initialMoved;
}

interface MoveConfirmationFlags {
  acceptPendingChanges?: boolean;
  includeLinkedPdfOwners?: boolean;
  allowMissingArtifacts?: boolean;
}

function resolveDestinationLabel(
  destination: MoveSelectionBody['destination'],
): string {
  if (destination.kind === 'new') return destination.title;
  return resolveSpaceTitle(
    useWorkspaceStore.getState().spaceTitles[destination.canvasId],
    i18n.t('spacePreview.untitledSpace'),
  );
}

export async function moveNodesToSpace(
  canvasId: string,
  selectedNodeIds: string[],
  destination: MoveSelectionBody['destination'],
  navigate: NavigateFunction,
): Promise<boolean> {
  if (pendingSources.has(canvasId)) return false;
  pendingSources.add(canvasId);
  const workspaceId = useWorkspaceStore.getState().workspaceId;
  const generation = feedbackGeneration;
  const isPooledSource = useCanvasStore.getState().canvasId !== canvasId;
  const sourceIsCurrent = () => {
    const source = getSpaceSnapshot(canvasId);
    return (
      generation === feedbackGeneration &&
      useWorkspaceStore.getState().workspaceId === workspaceId &&
      source.canWrite &&
      (isPooledSource
        ? usePanelStore.getState().isStudio &&
          !source.isLoading &&
          !source.notFound
        : useCanvasStore.getState().canvasId === canvasId)
    );
  };
  const drainSource = () =>
    isPooledSource ? drainSpacePendingSaves(canvasId) : drainPendingSaves();
  let moveRequested = false;

  const executeAttempt = (
    flags: MoveConfirmationFlags,
  ): Promise<
    | { kind: 'completed'; moved: boolean }
    | { kind: 'confirm_required'; details: MoveSelectionResolutionDetails }
  > =>
    pageLifecycle.run('updating', async () => {
      if (!sourceIsCurrent()) {
        toast(i18n.t('moveSelection.errors.sourceStale'), {
          tone: 'danger',
          duration: 0,
        });
        return { kind: 'completed', moved: false };
      }
      await drainSource();
      let source = getSpaceSnapshot(canvasId);
      if (!sourceIsCurrent()) {
        toast(i18n.t('moveSelection.errors.sourceStale'), {
          tone: 'danger',
          duration: 0,
        });
        return { kind: 'completed', moved: false };
      }
      const movedSourceNodeIds = resolveMovedSourceNodeIds(
        [...source.nodes],
        selectedNodeIds,
        { includeLinkedPdfOwners: flags.includeLinkedPdfOwners },
      );
      const dirtyDataNodeIds = [...movedSourceNodeIds].filter((nodeId) =>
        isDataPreviewNodeDirty(canvasId, nodeId),
      );
      if (dirtyDataNodeIds.length > 0) {
        if (!isDataDraftResolutionHostMounted()) {
          toast(i18n.t('dataNode.unsavedDraftBlocked'), {
            tone: 'danger',
            duration: 0,
          });
          return { kind: 'completed', moved: false };
        }
        const draftOutcome = await requestDataDraftResolution({
          reason: 'move',
          canvasId,
          nodeIds: dirtyDataNodeIds,
          destinationTitle: resolveDestinationLabel(destination),
        });
        if (draftOutcome === 'cancelled') {
          return { kind: 'completed', moved: false };
        }
        await drainSource();
        source = getSpaceSnapshot(canvasId);
        if (!sourceIsCurrent()) {
          toast(i18n.t('moveSelection.errors.sourceStale'), {
            tone: 'danger',
            duration: 0,
          });
          return { kind: 'completed', moved: false };
        }
      }
      const releasePendingMove = usePreviewWorkspaceStore
        .getState()
        .markPendingNodeMove(canvasId, movedSourceNodeIds);
      moveRequested = true;
      let result: Awaited<ReturnType<typeof moveCanvasSelection>>;
      try {
        result = await moveCanvasSelection(canvasId, {
          selectedNodeIds,
          destination,
          createSourcePreview:
            destination.kind === 'new' && destination.asChild === true,
          expectedSourceVersion: source.version,
          ...(movedSourceNodeIds.size > 0
            ? { expectedMovedNodeIds: [...movedSourceNodeIds] }
            : {}),
          ...(flags.acceptPendingChanges ? { acceptPendingChanges: true } : {}),
          ...(flags.includeLinkedPdfOwners
            ? { includeLinkedPdfOwners: true }
            : {}),
          ...(flags.allowMissingArtifacts
            ? { allowMissingArtifacts: true }
            : {}),
        });
      } catch (error) {
        if (
          error instanceof ApiError &&
          isResolutionDetails(error.details) &&
          isMoveConfirmationHostMounted() &&
          (!flags.acceptPendingChanges ||
            !flags.includeLinkedPdfOwners ||
            !flags.allowMissingArtifacts)
        ) {
          return { kind: 'confirm_required', details: error.details };
        }
        throw error;
      } finally {
        releasePendingMove();
      }
      if (useWorkspaceStore.getState().workspaceId !== workspaceId) {
        return { kind: 'completed', moved: true };
      }
      usePreviewWorkspaceStore
        .getState()
        .closeMovedSourceNodes(canvasId, movedSourceNodeIds);
      const sidebar = useSidebarSelectionStore.getState();
      if (sidebar.canvasId === canvasId)
        sidebar.pruneToNodeIds(
          canvasId,
          new Set(
            source.nodes
              .filter((node) => !movedSourceNodeIds.has(node.id))
              .map((node) => node.id),
          ),
        );
      await Promise.all(
        [canvasId, result.destination.canvasId]
          .filter(
            (id) =>
              Boolean(useSpaceDocumentStore.getState().documents[id]) &&
              useCanvasStore.getState().canvasId !== id,
          )
          .map((id) =>
            ensureSpaceLoaded(id, { force: true, throwOnError: true }),
          ),
      );
      if (useWorkspaceStore.getState().workspaceId !== workspaceId)
        return { kind: 'completed', moved: true };
      useWorkspaceStore
        .getState()
        .setSpaceTitle(result.destination.canvasId, result.destination.title);
      void useWorkspaceStore
        .getState()
        .refreshSpaceTitles([canvasId, result.destination.canvasId]);
      if (
        generation !== feedbackGeneration ||
        (!isPooledSource && useCanvasStore.getState().canvasId !== canvasId)
      ) {
        return { kind: 'completed', moved: true };
      }
      const toastId = toast(
        i18n.t('moveSelection.success', {
          count: result.movedNodeCount,
          conversations: result.movedConversationCount,
        }),
        {
          tone: 'success',
          duration: 8000,
          action: {
            label: i18n.t('moveSelection.openDestination'),
            onClick: () => {
              if (generation !== feedbackGeneration) return;
              if (useWorkspaceStore.getState().workspaceId !== workspaceId) {
                toast(i18n.t('spaceHierarchy.workspaceChanged'), {
                  tone: 'warning',
                });
                return;
              }
              navigate(resolvePreferredSpacePath(result.destination.canvasId), {
                state: {
                  returnToSpace: canvasId,
                  workspaceId,
                  focusNodeIds: result.roots.map(
                    (root) => root.destinationNodeId,
                  ),
                },
              });
            },
          },
        },
      );
      successToastIds.add(toastId);
      return { kind: 'completed', moved: true };
    });

  try {
    let flags: MoveConfirmationFlags = {};
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await executeAttempt(flags);
      if (outcome.kind === 'completed') return outcome.moved;

      const confirmed = await requestMoveConfirmation({
        canvasId,
        workspaceId,
        destinationTitle: resolveDestinationLabel(destination),
        details: outcome.details,
      });
      if (!confirmed) return false;
      flags = {
        acceptPendingChanges:
          flags.acceptPendingChanges || Boolean(outcome.details.pendingChanges),
        includeLinkedPdfOwners:
          flags.includeLinkedPdfOwners ||
          Boolean(outcome.details.linkedPdfNotes?.length),
        allowMissingArtifacts:
          flags.allowMissingArtifacts ||
          Boolean(outcome.details.missingArtifacts),
      };
    }
    return false;
  } catch (error) {
    const code =
      moveRequested && error instanceof ApiError ? error.code : undefined;
    if (
      code === 'MOVE_SOURCE_STALE' &&
      useCanvasSyncStore.getState().canvasId === canvasId
    ) {
      requestCanvasResync(canvasId);
    }
    if (
      code === 'MOVE_SOURCE_STALE' &&
      isPooledSource &&
      useWorkspaceStore.getState().workspaceId === workspaceId
    ) {
      await ensureSpaceLoaded(canvasId, { force: true });
    }
    const knownCode =
      typeof code === 'string' &&
      Object.prototype.hasOwnProperty.call(MOVE_ERROR_MESSAGES, code)
        ? (code as MoveSelectionErrorCode)
        : undefined;
    const namedKey =
      knownCode &&
      error instanceof ApiError &&
      isBlockedDetails(error.details) &&
      Object.prototype.hasOwnProperty.call(MOVE_NAMED_ERROR_MESSAGES, knownCode)
        ? MOVE_NAMED_ERROR_MESSAGES[
            knownCode as keyof typeof MOVE_NAMED_ERROR_MESSAGES
          ]
        : undefined;
    const message = namedKey
      ? i18n.t(namedKey, {
          nodes: formatBlockingNodes(
            (error as ApiError & { details: MoveSelectionBlockedDetails })
              .details.blockingNodes,
          ),
        })
      : i18n.t(
          knownCode ? MOVE_ERROR_MESSAGES[knownCode] : 'moveSelection.failed',
        );
    toast(message, { tone: 'danger', duration: 0 });
    return false;
  } finally {
    pendingSources.delete(canvasId);
  }
}
