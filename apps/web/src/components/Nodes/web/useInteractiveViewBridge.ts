// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect, useRef } from 'react';

import {
  VIEW_ACTION_METADATA,
  resolveInteractiveViewActionParams,
} from '@huabu/shared/interactive-view-actions';

import { ApiError } from '@/api/_client';
import {
  getInteractiveViewRuntime,
  invokeInteractiveViewAction,
} from '@/api/interactiveView';
import * as canvasStoreModule from '@/store/canvasStore';
import { subscribeCanvasSync } from '@/store/canvasSyncSubscription';
import { usePanelStore } from '@/store/panelStore';
import {
  adoptPooledRemoteNodeContent,
  getPooledSpaceNodes,
} from '@/store/pooledSpaceSaveBridge';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { revealNodesOnCanvas } from '@/utils/canvasViewport';

import type {
  CanvasSyncEvent,
  InteractiveViewBootstrapV1,
  InteractiveViewDataBindingV1,
  InteractiveViewDataSnapshotV1,
  InteractiveViewDataUpdateV1,
  InteractiveViewIntentV1,
  InteractiveViewJsonValue,
  InteractiveViewOutcomeV1,
  InteractiveViewResource,
} from '@huabu/shared';
import type { RefObject } from 'react';

const useCanvasStore = canvasStoreModule.default;

const MAX_RECENT_REQUESTS = 200;
const MAX_REQUESTS_PER_SECOND = 20;
const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 10_000;
const MAX_JSON_COLLECTION_SIZE = 1_000;
const MAX_JSON_STRING_LENGTH = 65_536;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isBoundedJsonValue(value: unknown): value is InteractiveViewJsonValue {
  const pending: Array<{ value: unknown; depth: number }> = [
    { value, depth: 0 },
  ];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    visited += 1;
    if (visited > MAX_JSON_NODES || current.depth > MAX_JSON_DEPTH) {
      return false;
    }
    if (
      current.value === null ||
      typeof current.value === 'boolean' ||
      (typeof current.value === 'number' && Number.isFinite(current.value))
    ) {
      continue;
    }
    if (typeof current.value === 'string') {
      if (current.value.length > MAX_JSON_STRING_LENGTH) return false;
      continue;
    }
    if (Array.isArray(current.value)) {
      if (current.value.length > MAX_JSON_COLLECTION_SIZE) return false;
      for (const entry of current.value) {
        pending.push({ value: entry, depth: current.depth + 1 });
      }
      continue;
    }
    const record = asRecord(current.value);
    if (!record) return false;
    const entries = Object.entries(record);
    if (entries.length > MAX_JSON_COLLECTION_SIZE) return false;
    for (const [key, entry] of entries) {
      if (key.length > 1_024) return false;
      pending.push({ value: entry, depth: current.depth + 1 });
    }
  }
  return true;
}

function parseIntent(value: unknown): InteractiveViewIntentV1 | null {
  const input = asRecord(value);
  if (
    input?.type !== 'huabu.view.intent' ||
    input.protocolVersion !== 1 ||
    typeof input.nodeId !== 'string' ||
    input.nodeId.length === 0 ||
    typeof input.requestId !== 'string' ||
    input.requestId.length === 0 ||
    input.requestId.length > 128 ||
    typeof input.actionId !== 'string' ||
    input.actionId.length === 0 ||
    input.actionId.length > 128 ||
    (input.bindingRevision !== undefined &&
      (typeof input.bindingRevision !== 'string' ||
        input.bindingRevision.length === 0)) ||
    (input.input !== undefined && !isBoundedJsonValue(input.input))
  ) {
    return null;
  }
  return input as InteractiveViewIntentV1;
}

function bootstrapOf(
  resource: InteractiveViewResource,
  data: Record<string, InteractiveViewDataSnapshotV1>,
): InteractiveViewBootstrapV1 {
  return {
    type: 'huabu.view.bootstrap',
    protocolVersion: 1,
    nodeId: resource.nodeId,
    revision: resource.revision,
    state: resource.definition.state.value,
    data,
    actions: resource.definition.actions.map(
      ({ actionId, kind, bindingId }) => ({
        actionId,
        kind,
        ...(bindingId ? { bindingId } : {}),
      }),
    ),
  };
}

function watchedNodeIdsOf(
  bindings: readonly InteractiveViewDataBindingV1[],
): Set<string> {
  const watched = new Set<string>();
  for (const binding of bindings) {
    if (binding.source.kind === 'data-node') {
      watched.add(binding.source.nodeId);
    } else if (binding.source.kind === 'canvas.nodes') {
      for (const id of binding.source.nodeIds) {
        watched.add(id);
      }
    }
  }
  return watched;
}

function syncEventTouchesWatchedNodes(
  event: CanvasSyncEvent,
  watched: ReadonlySet<string>,
): boolean {
  if (watched.size === 0) return false;
  if (event.type === 'invalidate') {
    if (!event.data.nodeIds || event.data.nodeIds.length === 0) return true;
    return event.data.nodeIds.some((id) => watched.has(id));
  }
  if (event.type === 'update') {
    const effects = event.data.pendingEffects;
    return (
      effects.mutatedNodeIds.some((id) => watched.has(id)) ||
      effects.deletedNodeIds.some((id) => watched.has(id)) ||
      effects.contentEditedNodeIds.some((id) => watched.has(id))
    );
  }
  return false;
}

function postOutcome(port: MessagePort, outcome: InteractiveViewOutcomeV1) {
  port.postMessage(outcome);
}

export function useInteractiveViewBridge(input: {
  enabled: boolean;
  canvasId: string | null;
  nodeId: string;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  onBootstrapError?: () => void;
}) {
  const { enabled, canvasId, nodeId, iframeRef, onBootstrapError } = input;
  const resourceRef = useRef<InteractiveViewResource | null>(null);
  const dataRef = useRef<Record<string, InteractiveViewDataSnapshotV1>>({});
  const portRef = useRef<MessagePort | null>(null);
  const runtimeCleanupRef = useRef<(() => void) | null>(null);
  const generationRef = useRef(0);
  const loadedFrameRef = useRef<HTMLIFrameElement | null>(null);

  const closePort = useCallback(() => {
    generationRef.current += 1;
    runtimeCleanupRef.current?.();
    runtimeCleanupRef.current = null;
    portRef.current?.close();
    portRef.current = null;
  }, []);

  useEffect(() => closePort, [closePort]);
  useEffect(() => {
    if (!enabled) closePort();
  }, [closePort, enabled]);

  const connect = useCallback(async () => {
    closePort();
    const frame = iframeRef.current;
    if (!enabled || !canvasId || !frame?.contentWindow) return;

    const generation = generationRef.current;
    let runtime;
    try {
      runtime = await getInteractiveViewRuntime(canvasId, nodeId);
    } catch (error) {
      if (generationRef.current !== generation || iframeRef.current !== frame) {
        return;
      }
      console.error('[interactive-view] bootstrap failed', error);
      onBootstrapError?.();
      return;
    }
    if (
      generationRef.current !== generation ||
      iframeRef.current !== frame ||
      !frame.contentWindow
    ) {
      return;
    }
    resourceRef.current = runtime.resource;
    dataRef.current = runtime.data;

    const channel = new MessageChannel();
    const port = channel.port1;
    portRef.current = port;
    const seen = new Set<string>();
    const requestTimes: number[] = [];
    const refreshData = async (bindingId?: string) => {
      const next = await getInteractiveViewRuntime(canvasId, nodeId);
      if (portRef.current !== port) return null;
      resourceRef.current = next.resource;
      const data =
        bindingId === undefined
          ? next.data
          : next.data[bindingId]
            ? { [bindingId]: next.data[bindingId] }
            : {};
      dataRef.current =
        bindingId === undefined ? next.data : { ...dataRef.current, ...data };
      const update: InteractiveViewDataUpdateV1 = {
        type: 'huabu.view.data',
        protocolVersion: 1,
        nodeId,
        data,
      };
      port.postMessage(update);
      return data;
    };

    port.onmessage = (event: MessageEvent<unknown>) => {
      const intent = parseIntent(event.data);
      if (!intent || intent.nodeId !== nodeId) return;
      if (seen.has(intent.requestId)) {
        postOutcome(port, {
          type: 'huabu.view.outcome',
          requestId: intent.requestId,
          status: 'error',
          code: 'duplicate_request',
          message: 'requestId has already been used',
        });
        return;
      }
      seen.add(intent.requestId);
      if (seen.size > MAX_RECENT_REQUESTS) {
        const oldest = seen.values().next().value;
        if (oldest) seen.delete(oldest);
      }

      const now = Date.now();
      while (requestTimes[0] !== undefined && requestTimes[0] <= now - 1_000) {
        requestTimes.shift();
      }
      if (requestTimes.length >= MAX_REQUESTS_PER_SECOND) {
        postOutcome(port, {
          type: 'huabu.view.outcome',
          requestId: intent.requestId,
          status: 'error',
          code: 'rate_limited',
          message: 'Too many Interactive View requests',
        });
        return;
      }
      requestTimes.push(now);

      const current = resourceRef.current;
      const grant = current?.definition.actions.find(
        (candidate) => candidate.actionId === intent.actionId,
      );
      if (!current || !grant) {
        postOutcome(port, {
          type: 'huabu.view.outcome',
          requestId: intent.requestId,
          status: 'unauthorized',
          code: 'action_not_granted',
          message: 'The requested action is not granted to this View',
        });
        return;
      }

      const meta = VIEW_ACTION_METADATA[grant.kind];
      if (!meta) {
        postOutcome(port, {
          type: 'huabu.view.outcome',
          requestId: intent.requestId,
          status: 'error',
          code: 'action_not_available',
          message: `${grant.kind} is not available in this release`,
        });
        return;
      }

      if (meta.executionLayer === 'browser') {
        const resolved = resolveInteractiveViewActionParams(
          grant.kind,
          intent.input ?? {},
          grant.params,
        );
        if (!resolved.ok) {
          postOutcome(port, {
            type: 'huabu.view.outcome',
            requestId: intent.requestId,
            status: 'error',
            code: 'invalid_input',
            message: resolved.message,
          });
          return;
        }

        if (grant.kind === 'data.refresh') {
          const targetBindingId =
            typeof resolved.value.bindingId === 'string' &&
            resolved.value.bindingId.length > 0
              ? resolved.value.bindingId
              : grant.bindingId;
          postOutcome(port, {
            type: 'huabu.view.outcome',
            requestId: intent.requestId,
            status: 'pending',
          });
          void refreshData(targetBindingId)
            .then((data) => {
              if (!data || portRef.current !== port) return;
              postOutcome(port, {
                type: 'huabu.view.outcome',
                requestId: intent.requestId,
                status: 'success',
                result: data as unknown as InteractiveViewJsonValue,
              });
            })
            .catch((error: unknown) => {
              if (portRef.current !== port) return;
              postOutcome(port, {
                type: 'huabu.view.outcome',
                requestId: intent.requestId,
                status: 'error',
                code: 'data_refresh_failed',
                message:
                  error instanceof Error
                    ? error.message
                    : 'Failed to refresh bound data',
              });
            });
          return;
        }

        const canvas = useCanvasStore.getState();
        const isPrimaryCanvas =
          canvas.canvasId === undefined || canvas.canvasId === canvasId;
        const spaceNodes = isPrimaryCanvas
          ? canvas.nodes
          : getPooledSpaceNodes(canvasId);
        const snapshot = grant.bindingId
          ? dataRef.current[grant.bindingId]
          : undefined;

        if (grant.kind === 'navigation.open-node') {
          const targetNodeId = resolved.value.nodeId;
          if (typeof targetNodeId !== 'string' || targetNodeId.length === 0) {
            postOutcome(port, {
              type: 'huabu.view.outcome',
              requestId: intent.requestId,
              status: 'error',
              code: 'invalid_input',
              message: 'navigation.open-node requires nodeId',
            });
            return;
          }
          if (grant.bindingId && grant.params?.nodeId === undefined) {
            if (
              !snapshot ||
              !snapshot.references.nodeIds.includes(targetNodeId)
            ) {
              postOutcome(port, {
                type: 'huabu.view.outcome',
                requestId: intent.requestId,
                status: 'unauthorized',
                code: 'navigation_target_not_bound',
                message: 'The navigation target is not present in bound data',
              });
              return;
            }
          }
          const targetNode = spaceNodes.find(
            (node) => node.id === targetNodeId,
          );
          if (!targetNode) {
            postOutcome(port, {
              type: 'huabu.view.outcome',
              requestId: intent.requestId,
              status: 'error',
              code: 'navigation_target_missing',
              message: 'The navigation target does not exist in this Space',
            });
            return;
          }
          if (isPrimaryCanvas) {
            canvas.selectNodes([targetNode.id], false);
            if (canvas.rfInstance && canvas.canvasWrapper) {
              revealNodesOnCanvas(
                canvas.rfInstance,
                canvas.canvasWrapper,
                [targetNode.id],
                400,
              );
            }
          }
          if (!isPrimaryCanvas || usePanelStore.getState().isStudio) {
            openPreviewNode(targetNode.id, { canvasId, transient: false });
          }
          postOutcome(port, {
            type: 'huabu.view.outcome',
            requestId: intent.requestId,
            status: 'success',
            result: { nodeId: targetNode.id },
          });
          return;
        }

        if (grant.kind === 'navigation.open-thread') {
          const requestedThreadId =
            typeof resolved.value.threadId === 'string' &&
            resolved.value.threadId.length > 0
              ? resolved.value.threadId
              : undefined;
          const requestedNodeId =
            typeof resolved.value.nodeId === 'string' &&
            resolved.value.nodeId.length > 0
              ? resolved.value.nodeId
              : undefined;
          if (!requestedThreadId && !requestedNodeId) {
            postOutcome(port, {
              type: 'huabu.view.outcome',
              requestId: intent.requestId,
              status: 'error',
              code: 'invalid_input',
              message: 'navigation.open-thread requires threadId or nodeId',
            });
            return;
          }
          const targetNode = requestedThreadId
            ? spaceNodes.find(
                (node) =>
                  (node.data as { threadId?: string }).threadId ===
                  requestedThreadId,
              )
            : spaceNodes.find((node) => node.id === requestedNodeId);
          const resolvedThreadId =
            requestedThreadId ??
            (targetNode?.data as { threadId?: string } | undefined)?.threadId;

          if (
            grant.bindingId &&
            grant.params?.threadId === undefined &&
            grant.params?.nodeId === undefined
          ) {
            if (
              !snapshot ||
              !resolvedThreadId ||
              !snapshot.references.threadIds.includes(resolvedThreadId)
            ) {
              postOutcome(port, {
                type: 'huabu.view.outcome',
                requestId: intent.requestId,
                status: 'unauthorized',
                code: 'navigation_target_not_bound',
                message: 'The navigation target is not present in bound data',
              });
              return;
            }
          }

          if (!targetNode || !resolvedThreadId) {
            postOutcome(port, {
              type: 'huabu.view.outcome',
              requestId: intent.requestId,
              status: 'error',
              code: 'navigation_target_missing',
              message: 'The navigation target does not exist in this Space',
            });
            return;
          }

          if (isPrimaryCanvas) {
            canvas.selectNodes([targetNode.id], false);
            openPreviewNode(targetNode.id);
            if (canvas.rfInstance && canvas.canvasWrapper) {
              revealNodesOnCanvas(
                canvas.rfInstance,
                canvas.canvasWrapper,
                [targetNode.id],
                400,
              );
            }
          } else {
            openPreviewNode(targetNode.id, { canvasId });
          }
          postOutcome(port, {
            type: 'huabu.view.outcome',
            requestId: intent.requestId,
            status: 'success',
            result: { threadId: resolvedThreadId, nodeId: targetNode.id },
          });
          return;
        }
      }

      postOutcome(port, {
        type: 'huabu.view.outcome',
        requestId: intent.requestId,
        status: 'pending',
      });
      void invokeInteractiveViewAction(canvasId, nodeId, {
        actionId: intent.actionId,
        ...(intent.input === undefined ? {} : { input: intent.input }),
        ...(intent.bindingRevision === undefined
          ? {}
          : { bindingRevision: intent.bindingRevision }),
      })
        .then((invoked) => {
          if (portRef.current !== port) return;
          if (invoked.resource) {
            resourceRef.current = invoked.resource;
          }
          if (invoked.data) {
            dataRef.current = { ...dataRef.current, ...invoked.data };
            const update: InteractiveViewDataUpdateV1 = {
              type: 'huabu.view.data',
              protocolVersion: 1,
              nodeId,
              data: invoked.data,
            };
            port.postMessage(update);
          }
          if (invoked.mutatedNodeIds && invoked.mutatedNodeIds.length > 0) {
            const currentCanvas = useCanvasStore.getState();
            const isPrimary =
              currentCanvas.canvasId === undefined ||
              currentCanvas.canvasId === canvasId;
            void (
              isPrimary
                ? Promise.resolve(
                    canvasStoreModule.adoptRemoteNodeContent?.(
                      canvasId,
                      invoked.mutatedNodeIds,
                    ),
                  )
                : adoptPooledRemoteNodeContent(canvasId, invoked.mutatedNodeIds)
            ).catch(() => undefined);
          }
          postOutcome(port, {
            type: 'huabu.view.outcome',
            requestId: intent.requestId,
            status: 'success',
            ...(invoked.data ? { data: invoked.data } : {}),
            result: invoked.result,
          });
        })
        .catch((error: unknown) => {
          if (portRef.current !== port) return;
          const conflict =
            error instanceof ApiError &&
            (error.code === 'view_conflict' ||
              error.code === 'data_node_conflict');
          const details =
            error instanceof ApiError && isBoundedJsonValue(error.details)
              ? error.details
              : null;
          const detailsRecord = asRecord(details);
          postOutcome(port, {
            type: 'huabu.view.outcome',
            requestId: intent.requestId,
            status: conflict ? 'conflict' : 'error',
            code:
              error instanceof ApiError
                ? (error.code ?? 'action_invoke_failed')
                : 'action_invoke_failed',
            message:
              error instanceof Error
                ? error.message
                : 'Failed to invoke Interactive View action',
            ...(typeof detailsRecord?.currentRevision === 'string'
              ? { currentRevision: detailsRecord.currentRevision }
              : {}),
            ...(detailsRecord &&
            Object.prototype.hasOwnProperty.call(
              detailsRecord,
              'currentValue',
            ) &&
            isBoundedJsonValue(detailsRecord.currentValue)
              ? { currentValue: detailsRecord.currentValue }
              : {}),
            ...(details !== null ? { details } : {}),
          });
        });
    };
    port.start();

    frame.contentWindow.postMessage(
      {
        type: 'huabu.view.connect',
        protocolVersion: 1,
        nodeId,
      },
      '*',
      [channel.port2],
    );
    port.postMessage(bootstrapOf(runtime.resource, runtime.data));

    const bindings = runtime.resource.definition.bindings;
    const watchedNodeIds = watchedNodeIdsOf(bindings);
    const unsubscribeSync =
      watchedNodeIds.size > 0
        ? subscribeCanvasSync(canvasId, (event) => {
            if (!syncEventTouchesWatchedNodes(event, watchedNodeIds)) return;
            void refreshData().catch((error) => {
              console.error('[interactive-view] sync refresh failed', error);
            });
          })
        : null;
    const pollInterval = bindings.reduce<number | null>((minimum, binding) => {
      const candidate = binding.refresh?.pollIntervalMs;
      if (candidate === undefined) return minimum;
      return minimum === null ? candidate : Math.min(minimum, candidate);
    }, null);
    const onFocus = () => {
      if (
        document.visibilityState === 'visible' &&
        bindings.some((binding) => binding.refresh?.onFocus)
      ) {
        void refreshData().catch((error) => {
          console.error('[interactive-view] focus refresh failed', error);
        });
      }
    };
    window.addEventListener('focus', onFocus);
    const timer =
      pollInterval === null
        ? null
        : window.setInterval(() => {
            if (document.visibilityState !== 'visible') return;
            void refreshData().catch((error) => {
              console.error('[interactive-view] polling refresh failed', error);
            });
          }, pollInterval);
    runtimeCleanupRef.current = () => {
      unsubscribeSync?.();
      window.removeEventListener('focus', onFocus);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [canvasId, closePort, enabled, iframeRef, nodeId, onBootstrapError]);

  const onLoad = useCallback(() => {
    if (!enabled || !iframeRef.current) return;
    // A second load on the same element is navigation, not a new trusted renderer.
    if (loadedFrameRef.current === iframeRef.current) {
      closePort();
      return;
    }
    loadedFrameRef.current = iframeRef.current;
    void connect();
  }, [closePort, connect, enabled, iframeRef]);

  return { connect, closePort, onLoad };
}
