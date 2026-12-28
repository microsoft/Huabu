// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Centralized API route builders.
 *
 * Every front-end fetch should construct its URL from this module instead
 * of hard-coding template strings. Benefits:
 *   - One canonical URL per server route (no drift if a path is renamed).
 *   - `encodeURIComponent` is applied uniformly so callers never forget it.
 *   - Path-typos surface at compile time.
 */

const enc = encodeURIComponent;

export const routes = {
  deviceFiles: '/acp/files',
  // ── Deployment ────────────────────────────────────────────────────
  deploymentReadiness: '/deployment/readiness',
  canaryRedeployStatus: '/deployment/canary',
  canaryRedeployConfig: '/deployment/canary/config',
  canaryRedeployCheck: '/deployment/canary/check',
  canaryRedeploy: '/deployment/canary/redeploy',
  agentDefaults: '/agent/defaults',
  spaceAssistantSettings: '/space-assistant/settings',
  spaceAssistantDispatches: '/space-assistant/dispatches',
  spaceAssistantDispatch: (
    requestId: string,
    canvasId: string,
    workspaceId: string,
  ) =>
    `/space-assistant/dispatches/${enc(requestId)}?canvasId=${enc(canvasId)}&workspaceId=${enc(workspaceId)}`,
  spaceAssistantDispatchEvents: (
    requestId: string,
    canvasId: string,
    workspaceId: string,
  ) =>
    `/space-assistant/dispatches/${enc(requestId)}/events?canvasId=${enc(canvasId)}&workspaceId=${enc(workspaceId)}`,
  spaceAssistantPreheat: '/space-assistant/preheat',
  agentConversationOwner: (canvasId: string, threadId: string) =>
    `/agent/owner/${enc(threadId)}?canvasId=${enc(canvasId)}`,
  agentConversationOwnerStream: (canvasId: string, threadId: string) =>
    `/agent/owner/${enc(threadId)}/stream?canvasId=${enc(canvasId)}`,

  // ── Workspace ─────────────────────────────────────────────────────
  workspace: '/workspace',
  workspacePickFolder: '/workspace/pick-folder',
  workspaceValidatePath: '/workspace/validate-path',
  workspaces: '/workspaces',
  workspaceById: (workspaceId: string) => `/workspaces/${enc(workspaceId)}`,
  workspaceActivate: (workspaceId: string) =>
    `/workspaces/${enc(workspaceId)}/activate`,

  // ── People (Bubble administration) ────────────────────────────────
  people: '/people',
  peopleAdmission: '/people/admission',
  personMember: (principalId: string) => `/people/${enc(principalId)}/member`,
  personWorkspace: (principalId: string, workspaceId: string) =>
    `/people/${enc(principalId)}/workspaces/${enc(workspaceId)}`,
  personAgentCredentialsReset: (principalId: string) =>
    `/people/${enc(principalId)}/agent-credentials/reset`,

  // ── LLM ───────────────────────────────────────────────────────────
  llmConfig: '/llm/config',
  llmImageConfig: '/llm/image-config',
  llmUtilityConfig: '/llm/utility-config',
  llmProviders: '/llm/providers',
  llmModels: (provider: string) => `/llm/models?provider=${enc(provider)}`,
  llmOAuthDeviceCode: '/llm/oauth/device-code',
  llmOAuthPoll: '/llm/oauth/poll',
  llmOAuthStatus: '/llm/oauth/status',
  llmOAuthLogout: '/llm/oauth/logout',

  // ── Integrations (third-party API keys) ──────────────────────────
  integrationsConfig: '/integrations/config',
  inkOcrConfig: '/integrations/ink-ocr/config',
  services: '/services',
  service: (serviceId: string) => `/services/${enc(serviceId)}`,

  // ── Canvas ────────────────────────────────────────────────────────
  canvasList: '/canvas',
  workspaceActiveAgents: (excludeCanvasId?: string) =>
    excludeCanvasId
      ? `/canvas/active-agents?excludeCanvasId=${enc(excludeCanvasId)}`
      : '/canvas/active-agents',
  spaceCardQuery: '/canvas/cards/query',
  spaceTitle: (canvasId: string) => `/canvas/${enc(canvasId)}/title`,
  canvasImport: '/canvas/import',
  canvas: (canvasId: string) => `/canvas/${enc(canvasId)}`,
  canvasAccess: (canvasId: string) => `/canvas/${enc(canvasId)}/access`,
  canvasChildren: (canvasId: string) => `/canvas/${enc(canvasId)}/children`,
  canvasParent: (canvasId: string) => `/canvas/${enc(canvasId)}/parent`,
  canvasDeletionPreview: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/deletion-preview`,
  canvasDeleteTree: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/delete-tree`,
  recentCanvasConversation: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/recent-conversation`,
  canvasExecute: (canvasId: string) => `/canvas/${enc(canvasId)}/execute`,
  canvasMoveSelection: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/move-selection`,
  canvasExport: (canvasId: string) => `/canvas/${enc(canvasId)}/export`,
  canvasNode: (canvasId: string, nodeId: string) =>
    `/canvas/${enc(canvasId)}/nodes/${enc(nodeId)}`,
  canvasNodeContent: (canvasId: string, nodeId: string) =>
    `/canvas/${enc(canvasId)}/nodes/${enc(nodeId)}/content`,
  agentNodeResultViewed: (canvasId: string, nodeId: string) =>
    `/canvas/${enc(canvasId)}/nodes/${enc(nodeId)}/viewed`,
  agentNodeAssociation: (canvasId: string, nodeId: string) =>
    `/canvas/${enc(canvasId)}/nodes/${enc(nodeId)}/association`,
  canvasRevealNodes: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/reveal-nodes`,
  canvasSearch: (canvasId: string) => `/canvas/${enc(canvasId)}/search`,
  canvasArtifact: (
    canvasId: string,
    kind: 'image' | 'pdf' | 'office' | 'video' | 'audio' | 'html',
  ) => `/canvas/${enc(canvasId)}/artifact/${kind}`,
  canvasArtifactFile: (canvasId: string, filename: string) =>
    `/canvas/${enc(canvasId)}/artifact/${enc(filename)}`,
  canvasArtifactCloneFrom: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/artifact/clone-from`,
  canvasEvents: (canvasId: string) => `/canvas/${enc(canvasId)}/events`,
  canvasExternalStream: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/external/stream`,
  canvasExternalImport: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/external/import`,
  canvasSyncStream: (canvasId: string, pageId: string) =>
    `/canvas/${enc(canvasId)}/sync/stream?pageId=${enc(pageId)}`,
  canvasContentChanges: (
    canvasId: string,
    since: { epoch: string; seq: number },
  ) =>
    `/canvas/${enc(canvasId)}/content/changes?epoch=${enc(since.epoch)}&seq=${since.seq}`,
  canvasPresence: (canvasId: string) => `/canvas/${enc(canvasId)}/presence`,
  canvasPresenceLeave: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/presence/leave`,
  canvasChangesQuery: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/changes/query`,
  canvasChangesSeen: (canvasId: string) =>
    `/canvas/${enc(canvasId)}/changes/seen`,
  canvasThreadChanges: (canvasId: string, threadId: string) =>
    `/canvas/${enc(canvasId)}/threads/${enc(threadId)}/changes`,
  canvasThreadChange: (canvasId: string, threadId: string, changeId: string) =>
    `/canvas/${enc(canvasId)}/threads/${enc(threadId)}/changes/${enc(changeId)}`,
  canvasThreadChangeRevert: (
    canvasId: string,
    threadId: string,
    changeId: string,
  ) =>
    `/canvas/${enc(canvasId)}/threads/${enc(threadId)}/changes/${enc(changeId)}/revert`,

  // ── Web (preview / reader / page) ────────────────────────────────
  webPreview: (canvasId: string, nodeId: string) =>
    `/web/preview?canvasId=${enc(canvasId)}&nodeId=${enc(nodeId)}`,
  webReader: (canvasId: string, nodeId: string) =>
    `/web/reader?canvasId=${enc(canvasId)}&nodeId=${enc(nodeId)}`,
  webPage: (canvasId: string, nodeId: string) =>
    `/web/page?canvasId=${enc(canvasId)}&nodeId=${enc(nodeId)}`,

  // ── Interactive Views ────────────────────────────────────────────
  interactiveView: (canvasId: string, nodeId: string) =>
    `/interactive-views/${enc(canvasId)}/${enc(nodeId)}`,
  interactiveViewRuntime: (canvasId: string, nodeId: string) =>
    `/interactive-views/${enc(canvasId)}/${enc(nodeId)}/runtime`,
  interactiveViewState: (canvasId: string, nodeId: string) =>
    `/interactive-views/${enc(canvasId)}/${enc(nodeId)}/state`,
  interactiveViewBinding: (
    canvasId: string,
    nodeId: string,
    bindingId: string,
  ) =>
    `/interactive-views/${enc(canvasId)}/${enc(nodeId)}/bindings/${enc(bindingId)}`,
  interactiveViewAction: (canvasId: string, nodeId: string, actionId: string) =>
    `/interactive-views/${enc(canvasId)}/${enc(nodeId)}/actions/${enc(actionId)}`,
  interactiveViewInvoke: (canvasId: string, nodeId: string) =>
    `/interactive-views/${enc(canvasId)}/${enc(nodeId)}/invoke`,

  // ── Agent ─────────────────────────────────────────────────────────
  agent: '/agent',
  agentMessage: (threadId: string, messageId: string, canvasId?: string) =>
    `/agent/messages/${enc(threadId)}/${enc(messageId)}${canvasId ? `?canvasId=${enc(canvasId)}` : ''}`,
  agentInbox: (canvasId: string, threadId: string, suffix = '') =>
    `/agent/inbox/${enc(threadId)}${suffix}?canvasId=${enc(canvasId)}`,
  conversationTitles: '/agent/threads/titles/query',
  conversationTitle: (threadId: string, canvasId: string) =>
    `/agent/threads/${enc(threadId)}/title?canvasId=${enc(canvasId)}`,
  agentHistory: (threadId: string, canvasId?: string) => {
    const params = canvasId ? `?canvasId=${enc(canvasId)}` : '';
    return `/agent/history/${enc(threadId)}${params}`;
  },
  agentHistoryPage: (
    threadId: string,
    canvasId: string,
    limit: number,
    before?: string,
  ) => {
    const params = new URLSearchParams({
      canvasId,
      limit: String(limit),
      detailLevel: 'summary',
    });
    if (before) params.set('before', before);
    return `/agent/history/${enc(threadId)}/page?${params.toString()}`;
  },
  agentHistoryTurn: (threadId: string, canvasId: string, turnRef: string) =>
    `/agent/history/${enc(threadId)}/turn?${new URLSearchParams({ canvasId, turnRef }).toString()}`,
  agentHistoryFork: (threadId: string, canvasId?: string) => {
    const params = canvasId ? `?canvasId=${enc(canvasId)}` : '';
    return `/agent/history/${enc(threadId)}/fork${params}`;
  },
  agentStop: (threadId: string, canvasId?: string) => {
    const params = canvasId ? `?canvasId=${enc(canvasId)}` : '';
    return `/agent/stop/${enc(threadId)}${params}`;
  },
  agentStream: (threadId: string, canvasId?: string) => {
    const params = canvasId ? `?canvasId=${enc(canvasId)}` : '';
    return `/agent/stream/${enc(threadId)}${params}`;
  },
  agentContextTokens: (threadId: string, canvasId?: string) => {
    const params = canvasId ? `?canvasId=${enc(canvasId)}` : '';
    return `/agent/context-tokens/${enc(threadId)}${params}`;
  },
  agentChangeReviewConfig: '/agent-change-review/config',

  // ── ACP (external agent bridge) ───────────────────────────────────
  acpAgentCli: (target: { profileId?: string; agentletId?: string }) => {
    const params = target.profileId
      ? `profileId=${enc(target.profileId)}`
      : `agentletId=${enc(target.agentletId ?? '')}`;
    return `/acp/agent-cli?${params}`;
  },
  // Owner-only Profiles and device metadata.
  acpProfiles: '/acp/profiles',
  acpDevice: (agentletId: string) => `/acp/devices/${enc(agentletId)}`,
  acpProfileItem: (id: string) => `/acp/profiles/${enc(id)}`,
  // Embedded agentlet daemon — health + manual restart.
  acpAgentlet: '/acp/agentlet',
  acpAgentletRestart: '/acp/agentlet/restart',
  acpRuntimeConfig: '/acp/runtime-config',
  acpConnectionCommand: '/acp/connection-command',
  acpConnectionCredentialsReset: '/acp/connection-credentials/reset',
  // Bubble with a configured public origin serves these enrollment routes.
  agentletEnrollments: '/agentlet/enrollments',
  agentletEnrollment: (enrollmentId: string) =>
    `/agentlet/enrollments/${enc(enrollmentId)}`,
  acpThreadCachedMeta: (
    threadId: string,
    canvasId?: string,
    profileId?: string,
  ) => {
    const qs: string[] = [];
    if (canvasId) qs.push(`canvasId=${enc(canvasId)}`);
    if (profileId) qs.push(`profileId=${enc(profileId)}`);
    const params = qs.length ? `?${qs.join('&')}` : '';
    return `/acp/threads/${enc(threadId)}/cached-meta${params}`;
  },
  acpThreadPermission: (threadId: string, canvasId: string) =>
    `/acp/threads/${enc(threadId)}/permission?canvasId=${enc(canvasId)}`,
  acpThreadSteer: (threadId: string, canvasId: string) =>
    `/acp/threads/${enc(threadId)}/steer?canvasId=${enc(canvasId)}`,
  acpThreadMode: (threadId: string) => `/acp/threads/${enc(threadId)}/mode`,
  acpThreadModel: (threadId: string) => `/acp/threads/${enc(threadId)}/model`,
  acpThreadConfigOption: (threadId: string) =>
    `/acp/threads/${enc(threadId)}/config-option`,
  acpProfileCapabilities: (profileId: string) =>
    `/acp/profiles/${enc(profileId)}/capabilities`,
  acpProfileCapabilitiesDiscover: (profileId: string) =>
    `/acp/profiles/${enc(profileId)}/capabilities/discover`,

  // ── Built-in agent per-thread settings ────────────────────────────
  agentThreadSettings: (threadId: string, canvasId?: string) =>
    `/agent/threads/${enc(threadId)}/settings${
      canvasId ? `?canvasId=${enc(canvasId)}` : ''
    }`,
  agentThreadModel: (threadId: string) =>
    `/agent/threads/${enc(threadId)}/model`,
  agentThreadReasoningEffort: (threadId: string) =>
    `/agent/threads/${enc(threadId)}/reasoning-effort`,

  // ── Skills (user-invokable catalogue) ─────────────────────────────
  skillsList: (scope?: string) => {
    const params = scope ? `?scope=${enc(scope)}` : '';
    return `/skills/${params}`;
  },
} as const;
