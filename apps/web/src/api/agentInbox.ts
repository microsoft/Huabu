// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { apiFetch } from './_client';
import { routes } from './_routes';

import type {
  AgentRequest,
  InboxReceipt,
  InboxPollResponse,
  InboxSnapshot,
  InboxSteerResponse,
} from '@huabu/shared';

export const agentInboxApi = {
  submit: (request: AgentRequest) =>
    apiFetch<InboxReceipt>(routes.agent, {
      method: 'POST',
      json: { ...request, queueOnly: true },
    }),
  get: (canvasId: string, threadId: string, revision?: number) =>
    apiFetch<InboxPollResponse>(
      routes.agentInbox(canvasId, threadId) +
        (revision === undefined ? '' : `&revision=${revision}`),
    ),
  control: (
    canvasId: string,
    threadId: string,
    operation: 'pause' | 'resume',
  ) =>
    apiFetch<InboxSnapshot>(routes.agentInbox(canvasId, threadId), {
      method: 'POST',
      json: { operation },
    }),
  remove: (canvasId: string, threadId: string, id: string) =>
    apiFetch<InboxSnapshot>(
      routes.agentInbox(
        canvasId,
        threadId,
        `/messages/${encodeURIComponent(id)}`,
      ),
      { method: 'DELETE' },
    ),
  steer: (canvasId: string, threadId: string, id: string) =>
    apiFetch<InboxSteerResponse>(
      routes.agentInbox(
        canvasId,
        threadId,
        `/messages/${encodeURIComponent(id)}/steer`,
      ),
      { method: 'POST' },
    ),
};
