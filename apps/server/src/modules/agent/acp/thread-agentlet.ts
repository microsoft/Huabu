// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { resolveConnectedAgentletId } from '@agenetes/agentlet-host';

import type { agenetes } from '../agenetes/drivers.js';

export function resolveThreadAgentletId(
  record: Awaited<ReturnType<typeof agenetes.record>> | undefined,
): string | undefined {
  const spec = record?.spec.spec;
  if (
    !spec ||
    typeof spec !== 'object' ||
    !('agentletId' in spec) ||
    typeof spec.agentletId !== 'string'
  )
    return undefined;
  return resolveConnectedAgentletId(spec.agentletId) ?? spec.agentletId;
}
