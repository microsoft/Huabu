// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  ACP_CAPABILITIES,
  acpDriverFactory,
  type AcpCreateSpec,
  type AcpTurnCtx,
} from '@agenetes/acp-driver';
import { mountAgenetes } from '@agenetes/agenetes';
import { piDriverFactory, type PiTurnCtx } from '@agenetes/pi-driver';

import {
  conversationEventLogStore,
  conversationThreadStore,
  conversationTurnStore,
} from './conversation-stores.js';
import { type AgentHandle } from './handle.js';
import { HISTORY_LOAD_SANITY_LIMIT } from './history-replay.js';
import { withInkResponse } from './ink-response-driver.js';
import { huabuPiDriverPorts } from './pi-driver.js';
import { withWorkspaceStateReports } from './workspace-driver.js';
import { setSourceTurnProvider } from '../../canvas/source-turn.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import { resolveReachbackRuntimeEnvironment } from '../acp/reachback-env.js';
import { getExternalAgentRuntimeConfig } from '../acp/runtime-config.js';

import type { AcpRuntimePolicy } from '@agenetes/acp-driver';
import type { Agenetes } from '@agenetes/agenetes';
import type { PiWorkloadSpec } from '@agenetes/pi-driver';
import type { AgentHandle as RuntimeAgentHandle } from '@agenetes/runtime';
import type { Message } from '@earendil-works/pi-ai';

export const INTERNAL_DRIVER_KIND = 'internal';
export const EXTERNAL_DRIVER_KIND = 'external';

export type AcpWorkloadSpec = AcpCreateSpec;
export type BuiltinWorkloadSpec = PiWorkloadSpec;
export type AcpHandle = AgentHandle<void, AcpTurnCtx>;
export type BuiltinHandle = AgentHandle<Message[], PiTurnCtx>;
export type AgenetesHandle = RuntimeAgentHandle;

export const acpRuntimePolicy: AcpRuntimePolicy = {
  resolveRuntimeEnvironment: resolveReachbackRuntimeEnvironment,
  getIdleTimeoutSecs: async () =>
    (await getExternalAgentRuntimeConfig()).idleTimeoutSecs,
};

const externalDriver = acpDriverFactory(acpRuntimePolicy);

export const agenetes: Agenetes = mountAgenetes({
  drivers: {
    [INTERNAL_DRIVER_KIND]: withWorkspaceStateReports(
      withInkResponse(piDriverFactory({ ports: huabuPiDriverPorts })),
    ),
    [EXTERNAL_DRIVER_KIND]: withWorkspaceStateReports(
      withInkResponse(externalDriver),
    ),
  },
  // Dispatchers, not one backing: which store owns a conversation depends on
  // where its Space lives, and that is a runtime fact (`conversation-stores`).
  threadStore: conversationThreadStore,
  eventLogStore: conversationEventLogStore,
  turnStore: conversationTurnStore,
  // Corruption guard, not a context budget: replay restores whatever the
  // live handle would still be holding, and trimming that is the
  // conversation's problem, not recovery's.
  autoRecoverPolicy: {
    enabled: true,
    safeHistoryLoadLimit: HISTORY_LOAD_SANITY_LIMIT,
    onThresholdExceeded: 'deny',
  },
});

// The turn an Agent's Space write is made in is the group in flight on the
// thread's newest history page, under the id the page will keep giving it
// once it is folded. A write made while no turn runs belongs to none: the
// last finished turn did not make it.
setSourceTurnProvider(async (canvasId, threadId) => {
  const page = await agenetes.historyPage(
    canvasAcpNamespace(canvasId),
    threadId,
    { limit: 1, withTail: true },
  );
  const latest = page.groups[page.groups.length - 1];
  return latest?.isActive ? latest.id : undefined;
});

export { ACP_CAPABILITIES };
