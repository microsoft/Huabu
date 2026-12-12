// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { resolveConnectedAgentletId } from '@agenetes/agentlet-host';

import { requireOwnAgentlet } from '../../identity/agent-credentials.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import { agenetes } from '../agenetes/index.js';

/** The device an external thread runs on, read from its persisted record. */
export function resolveThreadAgentletId(
  record: Awaited<ReturnType<typeof agenetes.record>> | undefined,
): string | undefined {
  const driverSpec = record?.spec.spec;
  if (
    driverSpec &&
    typeof driverSpec === 'object' &&
    typeof (driverSpec as { agentletId?: unknown }).agentletId === 'string'
  ) {
    const agentletId = (driverSpec as { agentletId: string }).agentletId;
    return resolveConnectedAgentletId(agentletId) ?? agentletId;
  }
  return undefined;
}

/**
 * Refuse a caller who does not own the device the thread runs on: a device is
 * private to the person who connected it, whatever Space the thread is in.
 */
export async function requireThreadDeviceAccess(
  canvasId: string | undefined,
  threadId: string,
): Promise<void> {
  if (!canvasId) return;
  const record = await agenetes.record(canvasAcpNamespace(canvasId), threadId);
  const agentletId = resolveThreadAgentletId(record);
  if (agentletId) await requireOwnAgentlet(agentletId);
}
