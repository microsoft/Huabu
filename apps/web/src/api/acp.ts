// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * ACP (external agent bridge) API client.
 *
 * The bridge now uses an **embedded agentlet daemon** managed by the
 * server's `DaemonSupervisor`. The user never sees the daemon directly
 * — instead they author command Profiles which
 * describe how to spawn one external agent CLI on demand. This module
 * wraps the owner-only profile/device endpoints plus the existing
 * thread-scoped cached capability and control routes.
 *
 * Endpoint surface:
 *  - `GET /api/acp/agent-cli` — read the daemon's detected agent catalogue
 *     and populate the profile editor's picker with installation state.
 *  - `GET/POST/PATCH/DELETE /api/acp/profiles` — CRUD for spawn
 *     recipes with revision-checked launch and working-directory edits.
 *  - `GET/POST /api/acp/daemon` — daemon liveness + manual restart.
 *  - `POST /api/acp/connection-command` — explicit owner-only command reveal.
 *  - `GET /api/acp/threads/:threadId/cached-meta` — cached capabilities.
 *  - thread control POSTs — canonical realization plus per-session knobs.
 */

import { ApiError, apiFetch } from './_client';
import { routes } from './_routes';

import type {
  AcpAgentCliListResponse,
  AcpAgentCliQuery,
  AcpAgentletStatus,
  AcpAgentletStatusResponse,
  AcpPermissionDecisionRequest,
  AcpPermissionDecisionResponse,
  AcpProfileMutationResponse,
  AcpProfilesListResponse,
  AcpSteerRequest,
  AcpSteerResponse,
  CreateAcpProfileBody,
  PatchAgentProfileBody,
  AcpThreadCachedMetaResponse,
  SetAcpSessionConfigOptionRequest,
  SetAcpSessionConfigOptionResponse,
  SetAcpSessionModelRequest,
  SetAcpSessionModelResponse,
  SetAcpSessionModeRequest,
  SetAcpSessionModeResponse,
  ExternalAgentRuntimeConfig,
  ConnectionShell,
  ConnectionCopyFormat,
  ConnectionCredentialKind,
  AgentletConnectionCommandResponse,
  AcpProfileCapabilitiesResponse,
  EnrollmentList,
  RenameAgentletDeviceBody,
} from '@huabu/shared';

export type {
  AcpAgentCliQuery,
  AcpAgentCliInfo,
  AcpAgentCliListResponse,
  AcpAgentProfile,
  AcpAgentletStatus,
  AcpAgentletStatusResponse,
  AcpModelInfo,
  AcpProfileMutationResponse,
  AcpProfilesListResponse,
  CreateAcpCommandProfileBody,
  CreateAcpProfileBody,
  PatchAgentProfileBody,
  AgentProfileView,
  AcpSessionConfigOption,
  AcpSessionMetaSnapshot,
  AcpSessionMode,
  AcpThreadCachedMetaResponse,
  AvailableCommand,
  SetAcpSessionConfigOptionRequest,
  SetAcpSessionConfigOptionResponse,
  SetAcpSessionModelRequest,
  SetAcpSessionModelResponse,
  SetAcpSessionModeRequest,
  SetAcpSessionModeResponse,
  ExternalAgentRuntimeConfig,
  ConnectionShell,
  ConnectionCopyFormat,
  AgentletConnectionCommandResponse,
  ConnectedAgentletDevice,
  AcpProfileCapabilitiesResponse,
} from '@huabu/shared';

// ── Agent CLI detection ──────────────────────────────────────────────

/**
 * Read the explicitly selected Agentlet's catalogue.
 */
export async function listAcpAgentClis(
  target: AcpAgentCliQuery,
): Promise<AcpAgentCliListResponse> {
  return apiFetch<AcpAgentCliListResponse>(routes.acpAgentCli(target), {
    fallbackMessage: 'Failed to detect installed agent CLIs',
  });
}

// ── Profile CRUD ─────────────────────────────────────────────────────

/** Snapshot every Profile, selectability, and the current agentlet status. */
export async function listAcpProfiles(): Promise<AcpProfilesListResponse> {
  return apiFetch<AcpProfilesListResponse>(routes.acpProfiles, {
    fallbackMessage: 'Failed to list agent profiles',
  });
}

export async function renameAgentletDevice(
  agentletId: string,
  body: RenameAgentletDeviceBody,
): Promise<RenameAgentletDeviceBody> {
  return apiFetch<RenameAgentletDeviceBody>(routes.acpDevice(agentletId), {
    method: 'PATCH',
    json: body,
    fallbackMessage: 'Failed to rename device',
  });
}

/**
 * Create a command Profile on its explicitly selected Agentlet.
 */
export async function createAcpProfile(
  payload: CreateAcpProfileBody,
): Promise<AcpProfileMutationResponse> {
  return apiFetch<AcpProfileMutationResponse>(routes.acpProfiles, {
    method: 'POST',
    json: payload,
    fallbackMessage: 'Failed to create agent profile',
  });
}

/**
 * Patch a Profile at its expected revision; omitted fields remain intact.
 */
export async function updateAcpProfile(
  id: string,
  payload: PatchAgentProfileBody,
): Promise<AcpProfileMutationResponse> {
  return apiFetch<AcpProfileMutationResponse>(routes.acpProfileItem(id), {
    method: 'PATCH',
    json: payload,
    fallbackMessage: 'Failed to update agent profile',
  });
}

/**
 * Delete a profile and (best-effort) ask the daemon to stop the
 * underlying agent process. Returns `{deleted: false}` when the id
 * didn't exist (e.g. the user double-clicked Delete) — caller can
 * treat that as success.
 */
export async function deleteAcpProfile(
  id: string,
): Promise<{ deleted: boolean }> {
  return apiFetch<{ deleted: boolean }>(routes.acpProfileItem(id), {
    method: 'DELETE',
    fallbackMessage: 'Failed to delete agent profile',
  });
}

// ── Agentlet status ──────────────────────────────────────────────────

/**
 * Fetch the embedded agentlet's liveness snapshot. The UI uses this
 * to render the amber troubleshooting banner when `online: false`
 * and `lastError` is non-empty.
 */
export async function getAcpAgentletStatus(): Promise<AcpAgentletStatus> {
  return apiFetch<AcpAgentletStatusResponse>(routes.acpAgentlet, {
    fallbackMessage: 'Failed to read agentlet status',
  });
}

/**
 * Force the supervisor to re-fork the agentlet immediately, resetting
 * backoff state. Triggered by the "Restart worker" button in
 * Settings → External Agents.
 */
export async function restartAcpAgentlet(): Promise<AcpAgentletStatus> {
  return apiFetch<AcpAgentletStatusResponse>(routes.acpAgentletRestart, {
    method: 'POST',
    fallbackMessage: 'Failed to restart agentlet',
  });
}

export async function getExternalAgentRuntimeConfig(): Promise<ExternalAgentRuntimeConfig> {
  return apiFetch<ExternalAgentRuntimeConfig>(routes.acpRuntimeConfig, {
    fallbackMessage: 'Failed to read external-agent runtime settings',
  });
}

export async function updateExternalAgentRuntimeConfig(
  config: ExternalAgentRuntimeConfig,
): Promise<ExternalAgentRuntimeConfig> {
  return apiFetch<ExternalAgentRuntimeConfig>(routes.acpRuntimeConfig, {
    method: 'PUT',
    json: config,
    fallbackMessage: 'Failed to update external-agent runtime settings',
  });
}

export async function createAgentletConnectionCommand(
  shell: ConnectionShell,
  format: ConnectionCopyFormat,
  agentletId?: string,
  credential?: ConnectionCredentialKind,
): Promise<AgentletConnectionCommandResponse> {
  return apiFetch<AgentletConnectionCommandResponse>(
    routes.acpConnectionCommand,
    {
      method: 'POST',
      json: {
        origin: window.location.origin,
        shell,
        format,
        agentletId,
        ...(credential ? { credential } : {}),
      },
      fallbackMessage: 'Failed to create the Agentlet connection command',
    },
  );
}

/**
 * The caller's device enrollments, every generation included, or null when
 * the Server does not enroll devices (its routes are absent).
 */
export async function listDeviceEnrollments(): Promise<EnrollmentList | null> {
  try {
    return await apiFetch<EnrollmentList>(routes.agentletEnrollments, {
      fallbackMessage: 'Failed to load enrolled devices',
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** Revoke one enrollment: its device disconnects and can no longer renew. */
export async function revokeDeviceEnrollment(
  enrollmentId: string,
): Promise<void> {
  await apiFetch<void>(routes.agentletEnrollment(enrollmentId), {
    method: 'DELETE',
    fallbackMessage: 'Failed to revoke device access',
  });
}

/**
 * Revoke every connection command and agent credential the caller was given,
 * and disconnect their devices (Bubble mode).
 */
export async function resetOwnDeviceCredentials(): Promise<void> {
  await apiFetch<void>(routes.acpConnectionCredentialsReset, {
    method: 'POST',
    fallbackMessage: 'Failed to reset device credentials',
  });
}

/**
 * Fetch the GET-only capability observation for a thread and its Profile.
 * This never creates a workload or starts an ACP process.
 */
export async function getAcpThreadCachedMeta(
  threadId: string,
  canvasId?: string,
  profileId?: string,
): Promise<AcpThreadCachedMetaResponse> {
  return apiFetch<AcpThreadCachedMetaResponse>(
    routes.acpThreadCachedMeta(threadId, canvasId, profileId),
    { fallbackMessage: 'Failed to fetch ACP session meta cache' },
  );
}

/**
 * Answer an outstanding `session/request_permission` surfaced via a
 * `permission_request` SSE event. Pass either `optionId` (user picked
 * an option) or `cancelled: true` (dismissed). `resolved: false` means
 * no suspended request matched — already answered, timed out, or the
 * session ended; the caller can safely ignore it.
 */
export async function respondAcpPermission(
  threadId: string,
  decision: AcpPermissionDecisionRequest,
  canvasId: string,
): Promise<AcpPermissionDecisionResponse> {
  return apiFetch<AcpPermissionDecisionResponse>(
    routes.acpThreadPermission(threadId, canvasId),
    {
      method: 'POST',
      json: decision,
      fallbackMessage: 'Failed to submit permission decision',
    },
  );
}

/**
 * Deliver a message into the turn running on this thread, without starting a
 * new one. Any outcome other than `injected` means nothing was sent.
 */
export async function steerAcpThread(
  threadId: string,
  request: AcpSteerRequest,
  canvasId: string,
): Promise<AcpSteerResponse> {
  return apiFetch<AcpSteerResponse>(routes.acpThreadSteer(threadId, canvasId), {
    method: 'POST',
    json: request,
    fallbackMessage: 'Failed to steer the running turn',
  });
}

// ── Session-meta set-RPCs ──────────────────────────────────────────
//
// Thin wrappers around POST `/threads/:threadId/{mode,model,config-option}`.
// The agent confirms successful switches via SSE (`session_mode_update`
// / `config_options_update`) — UI updates its dropdowns from THAT, not
// the optimistic ack returned by these calls. We keep the ack typed so
// callers can show a loading spinner that clears on resolve / reject.

/** Switch the session's currently-active mode (e.g. Copilot "plan"). */
export async function setAcpSessionMode(
  threadId: string,
  payload: SetAcpSessionModeRequest,
): Promise<SetAcpSessionModeResponse> {
  return apiFetch<SetAcpSessionModeResponse>(routes.acpThreadMode(threadId), {
    method: 'POST',
    json: payload,
    fallbackMessage: 'Failed to switch session mode',
  });
}

/** Switch the session's currently-active model. */
export async function setAcpSessionModel(
  threadId: string,
  payload: SetAcpSessionModelRequest,
): Promise<SetAcpSessionModelResponse> {
  return apiFetch<SetAcpSessionModelResponse>(routes.acpThreadModel(threadId), {
    method: 'POST',
    json: payload,
    fallbackMessage: 'Failed to switch session model',
  });
}

/** Change a single session config knob (e.g. thought-level, auto-approve). */
export async function setAcpSessionConfigOption(
  threadId: string,
  payload: SetAcpSessionConfigOptionRequest,
): Promise<SetAcpSessionConfigOptionResponse> {
  return apiFetch<SetAcpSessionConfigOptionResponse>(
    routes.acpThreadConfigOption(threadId),
    {
      method: 'POST',
      json: payload,
      fallbackMessage: 'Failed to update session config option',
    },
  );
}

export async function loadAcpProfileCapabilities(
  profileId: string,
): Promise<AcpProfileCapabilitiesResponse> {
  const cached = await apiFetch<AcpProfileCapabilitiesResponse>(
    routes.acpProfileCapabilities(profileId),
    { fallbackMessage: 'Failed to read agent options' },
  );
  if (cached.source === 'profile') return cached;
  return apiFetch<AcpProfileCapabilitiesResponse>(
    routes.acpProfileCapabilitiesDiscover(profileId),
    { method: 'POST', fallbackMessage: 'Failed to load agent options' },
  );
}
