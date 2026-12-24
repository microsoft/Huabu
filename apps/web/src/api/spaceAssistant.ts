// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { apiErrorFromResponse, apiFetch, apiUrl } from './_client';
import { routes } from './_routes';
import { readSSEStream } from './_sse';

import type {
  SpaceAssistantSettings,
  SpaceDispatchBody,
  SpaceDispatchQuery,
  SpaceDispatchView,
} from '@huabu/shared';

export function getSpaceAssistantSettings(): Promise<SpaceAssistantSettings> {
  return apiFetch(routes.spaceAssistantSettings, {
    cache: 'no-store',
    fallbackMessage: 'Failed to load the Space Assistant settings',
  });
}

export function updateSpaceAssistantSettings(
  settings: SpaceAssistantSettings,
): Promise<SpaceAssistantSettings> {
  return apiFetch(routes.spaceAssistantSettings, {
    method: 'PUT',
    json: settings,
    fallbackMessage: 'Failed to save the Space Assistant settings',
  });
}

/** Hand the server a message; it finishes the dispatch whether or not the page stays. */
export function submitSpaceDispatch(
  body: SpaceDispatchBody,
  signal?: AbortSignal,
): Promise<SpaceDispatchView> {
  return apiFetch(routes.spaceAssistantDispatches, {
    method: 'POST',
    json: body,
    signal,
    fallbackMessage: 'Failed to send to the Space Assistant',
  });
}

/** Warm the Space's router; the answer does not matter to the caller. */
export function preheatSpaceAssistant(canvasId: string): Promise<void> {
  return apiFetch(routes.spaceAssistantPreheat, {
    method: 'POST',
    json: { canvasId },
    raw: true,
    fallbackMessage: 'Failed to warm the Space Assistant',
  });
}

export function getSpaceDispatch(
  requestId: string,
  { canvasId, workspaceId }: SpaceDispatchQuery,
): Promise<SpaceDispatchView> {
  return apiFetch(
    routes.spaceAssistantDispatch(requestId, canvasId, workspaceId),
    {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
      fallbackMessage: 'Unable to check the Space Assistant dispatch',
    },
  );
}

/** Follow a dispatch until Inbox admission or settlement. */
export async function watchSpaceDispatch(
  requestId: string,
  { canvasId, workspaceId }: SpaceDispatchQuery,
  onView: (view: SpaceDispatchView) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    apiUrl(
      routes.spaceAssistantDispatchEvents(requestId, canvasId, workspaceId),
    ),
    { signal, cache: 'no-store' },
  );
  if (!response.ok)
    throw await apiErrorFromResponse(
      response,
      'Unable to follow the Space Assistant',
    );
  await readSSEStream<SpaceDispatchView>(
    response,
    (event) => {
      if (event.type === 'view') onView(event.data);
    },
    signal,
  );
}
