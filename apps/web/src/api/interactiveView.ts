// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { apiFetch } from './_client';
import { routes } from './_routes';

import type {
  InteractiveViewActionRequest,
  InteractiveViewActionResponse,
  InteractiveViewInvokeRequest,
  InteractiveViewInvokeResponse,
  InteractiveViewResource,
  InteractiveViewRuntimeSnapshot,
  ReplaceInteractiveViewDataNodeRequest,
  ReplaceInteractiveViewDataNodeResponse,
  ReplaceInteractiveViewStateRequest,
} from '@huabu/shared';

export function invokeInteractiveViewAction(
  canvasId: string,
  nodeId: string,
  request: InteractiveViewInvokeRequest,
): Promise<InteractiveViewInvokeResponse> {
  return apiFetch<InteractiveViewInvokeResponse>(
    routes.interactiveViewInvoke(canvasId, nodeId),
    {
      method: 'POST',
      json: request,
      fallbackMessage: 'Failed to invoke Interactive View action',
    },
  );
}

export function submitInteractiveViewAction(
  canvasId: string,
  nodeId: string,
  actionId: string,
  request: InteractiveViewActionRequest,
): Promise<InteractiveViewActionResponse> {
  return apiFetch<InteractiveViewActionResponse>(
    routes.interactiveViewAction(canvasId, nodeId, actionId),
    {
      method: 'POST',
      json: request,
      fallbackMessage: 'Failed to submit Interactive View action',
    },
  );
}

export function getInteractiveView(
  canvasId: string,
  nodeId: string,
): Promise<InteractiveViewResource> {
  return apiFetch<InteractiveViewResource>(
    routes.interactiveView(canvasId, nodeId),
    { fallbackMessage: 'Failed to load Interactive View' },
  );
}

export function replaceInteractiveViewState(
  canvasId: string,
  nodeId: string,
  request: ReplaceInteractiveViewStateRequest,
): Promise<InteractiveViewResource> {
  return apiFetch<InteractiveViewResource>(
    routes.interactiveViewState(canvasId, nodeId),
    {
      method: 'PUT',
      json: request,
      fallbackMessage: 'Failed to save Interactive View state',
    },
  );
}

export function getInteractiveViewRuntime(
  canvasId: string,
  nodeId: string,
): Promise<InteractiveViewRuntimeSnapshot> {
  return apiFetch<InteractiveViewRuntimeSnapshot>(
    routes.interactiveViewRuntime(canvasId, nodeId),
    { fallbackMessage: 'Failed to refresh Interactive View data' },
  );
}

export function replaceInteractiveViewDataNode(
  canvasId: string,
  nodeId: string,
  bindingId: string,
  request: ReplaceInteractiveViewDataNodeRequest,
): Promise<ReplaceInteractiveViewDataNodeResponse> {
  return apiFetch<ReplaceInteractiveViewDataNodeResponse>(
    routes.interactiveViewBinding(canvasId, nodeId, bindingId),
    {
      method: 'PUT',
      json: request,
      fallbackMessage: 'Failed to save bound Data Node',
    },
  );
}
