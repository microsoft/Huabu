// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * `GET   /api/acp/profiles`            — list profiles + daemon snapshot
 * `POST  /api/acp/profiles`            — create
 * `PATCH /api/acp/profiles/:id`        — update
 * `DELETE /api/acp/profiles/:id`       — delete (template only — live
 *                                        threads keep running off their
 *                                        own binding-recipe snapshots)
 *
 * Every verb uses the caller's own Profiles and devices. Profiles contain
 * commands executed on those devices, so unauthenticated callers must never
 * read or mutate them.
 *
 * In local mode the list includes the supervised agentlet's health snapshot. Profiles
 * retain their own explicit machine identity.
 *
 * Profiles are templates: once a thread is first realized against a profile
 * we snapshot the recipe onto the thread record and the two become
 * independent. Deleting the profile here therefore does NOT stop any
 * running agent process — each thread carries its own recipe.
 */

import { isDeepStrictEqual } from 'node:util';

import { AgentProfileError } from '@agenetes/agent-profile';
import {
  getAgentProfileRegistry,
  getAgentletGateway,
  getDaemonSupervisor,
  resolveConnectedAgentletId,
} from '@agenetes/agentlet-host';

import {
  agentProfileParamsSchema,
  createAcpProfileBodySchema,
  patchAgentProfileBodySchema,
  agentletDeviceParamsSchema,
  renameAgentletDeviceBodySchema,
} from '@huabu/shared';

import { getDeviceNames, renameDevice } from './device-names.js';
import {
  hasDiscoverySource,
  mergeProfileCustomData,
  syncAutomaticAliasesToDeviceName,
} from './harness-profile-discovery.js';
import { readPickerDeviceId } from './picker-device.js';
import {
  discoverProfileCapabilities,
  ProfileCapabilitiesError,
  readProfileCapabilities,
} from './profile-capabilities.js';
import { invalidateProfileSchemaCache } from './profile-schema-cache.js';
import {
  connectedDeviceAccess,
  readDeviceAccess,
  requireOwnAgentlet,
} from '../../identity/agent-credentials.js';
import { personalSettingsOwner } from '../../identity/personal-settings.js';
import { canChangeOwnSettings } from '../../security/owner.js';
import {
  getAgentDefaults,
  initializeAgentDefaults,
} from '../agent-defaults.js';
import {
  formatAgentletDeviceDisplayName,
  resolveAgentletDeviceDisplayName,
} from '../agentlet-device-display.js';

import type { AgentletConnection } from '@agenetes/agentlet-host';
import type {
  AcpProfileMutationResponse,
  AcpProfilesListResponse,
  AcpProfileCapabilitiesResponse,
  AgentProfileView,
  AgentletDevice,
  ApiResult,
  RenameAgentletDeviceBody,
} from '@huabu/shared';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

function denyRemote(request: FastifyRequest, reply: FastifyReply): boolean {
  if (canChangeOwnSettings(request)) return false;
  reply.status(403).send({
    message:
      'Forbidden: authorization to manage your agent profiles is required',
  });
  return true;
}

function getConnectedAgentlets(): AgentletConnection[] {
  const access = connectedDeviceAccess();
  return (
    getAgentletGateway()?.getAgentlets({ status: 'connected' }) ?? []
  ).filter((connection) => access.canUse(connection.agentletId));
}

function isAgentletConnected(agentletId: string): boolean {
  return getConnectedAgentlets().some(
    (connection) => connection.agentletId === agentletId,
  );
}

async function validateHarnessLaunch(
  launch: AgentProfileView['launch'],
  agentletId: string,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  if (launch.kind === 'acp-command') return true;
  try {
    const gateway = getAgentletGateway();
    if (!gateway) throw new Error('Agentlet Gateway is not ready');
    const resolvedAgentletId = resolveConnectedAgentletId(agentletId);
    if (!resolvedAgentletId)
      throw new Error('The selected Agentlet is not connected');
    const result = await gateway.discoverHarnesses(resolvedAgentletId, {
      prepareWorkspaces: false,
    });
    const harness = result.harnesses.find(
      (entry) => entry.id === launch.harnessId,
    );
    if (harness?.status !== 'ready') {
      reply.status(409).send({
        code: 'harness_launch_unavailable',
        message:
          'The selected Agentlet cannot validate this structured harness Profile. Update Agentlet and check the harness installation.',
      });
      return false;
    }
    if (launch.options?.autoApprove && !harness.capabilities.autoApprove) {
      reply.status(400).send({
        code: 'harness_option_unsupported',
        message:
          'This harness does not support an auto-approval launch option.',
      });
      return false;
    }
    return true;
  } catch (error) {
    request.log.warn(
      { err: error, agentletId },
      'Harness launch validation failed',
    );
    reply.status(503).send({
      code: 'harness_validation_unavailable',
      message: 'Agentlet could not validate the harness configuration.',
    });
    return false;
  }
}

const acpProfilesRoutes: FastifyPluginAsync = async (app) => {
  app.patch<{ Reply: ApiResult<RenameAgentletDeviceBody> }>(
    '/devices/:agentletId',
    async (request, reply) => {
      if (denyRemote(request, reply)) return;
      const params = agentletDeviceParamsSchema.safeParse(request.params);
      const body = renameAgentletDeviceBodySchema.safeParse(request.body);
      if (!params.success || !body.success) {
        return reply.status(400).send({
          code: 'validation_failed',
          message: 'Device names must contain 1 to 120 characters.',
        });
      }
      await requireOwnAgentlet(params.data.agentletId);
      if (!isAgentletConnected(params.data.agentletId)) {
        return reply.status(404).send({
          code: 'device_not_connected',
          message: 'The selected device is no longer connected.',
        });
      }
      try {
        const { agentletId } = params.data;
        const machine = getConnectedAgentlets().find(
          (connection) => connection.agentletId === agentletId,
        )?.agentletProfile?.machine;
        const previous = resolveAgentletDeviceDisplayName(
          agentletId,
          machine,
          await getDeviceNames(),
        );
        await renameDevice(agentletId, body.data.displayName);
        // The name is saved either way; Profiles follow it on a best effort,
        // and the next connection finishes what this leaves.
        const registry = getAgentProfileRegistry();
        if (registry) {
          await syncAutomaticAliasesToDeviceName(
            registry,
            agentletId,
            [previous, formatAgentletDeviceDisplayName(machine)],
            body.data.displayName,
            request.log,
          ).catch((error: unknown) => {
            request.log.warn(
              { err: error, agentletId },
              'Failed to follow a device rename in Profile aliases',
            );
          });
        }
        return body.data;
      } catch (error) {
        request.log.error({ err: error }, 'Failed to save device name');
        return reply.status(500).send({
          code: 'device_name_save_failed',
          message: 'Failed to save device name.',
        });
      }
    },
  );
  for (const method of ['GET', 'POST'] as const) {
    app.route<{
      Params: { id: string };
      Reply: ApiResult<AcpProfileCapabilitiesResponse>;
    }>({
      method,
      url: `/profiles/:id/capabilities${method === 'POST' ? '/discover' : ''}`,
      handler: async (request, reply) => {
        if (denyRemote(request, reply)) return;
        const parsed = agentProfileParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          request.log.warn(
            { issues: parsed.error.issues },
            'Invalid capability Profile',
          );
          return reply.status(400).send({
            message: 'Invalid Agent Profile',
            code: 'validation_failed',
          });
        }
        try {
          return method === 'GET'
            ? await readProfileCapabilities(parsed.data.id)
            : await discoverProfileCapabilities(parsed.data.id, request.log);
        } catch (error) {
          request.log.warn(
            { err: error, profileId: parsed.data.id },
            'Agent capability discovery failed',
          );
          return reply
            .status(
              error instanceof ProfileCapabilitiesError ? error.status : 503,
            )
            .send({
              code:
                error instanceof ProfileCapabilitiesError
                  ? error.code
                  : 'capability_discovery_failed',
              message:
                error instanceof Error
                  ? error.message
                  : 'Failed to load agent options',
            });
        }
      },
    });
  }
  // ── List ─────────────────────────────────────────────────────────────
  app.get<{ Reply: ApiResult<AcpProfilesListResponse> }>(
    '/profiles',
    async (request, reply) => {
      if (denyRemote(request, reply)) return;
      const registry = getAgentProfileRegistry();
      if (!registry) {
        return reply.status(503).send({
          message: 'Agent Profile registry is not ready',
          code: 'profile_registry_unavailable',
        });
      }
      const profiles = await registry.listProfiles();
      const connectedAccess = connectedDeviceAccess();
      const connections = (getAgentletGateway()?.getAgentlets() ?? []).filter(
        (connection) => connectedAccess.canUse(connection.agentletId),
      );
      const connected = connections.filter(
        (connection) => connection.status === 'connected',
      );
      let deviceNames: Record<string, string>;
      try {
        deviceNames = await getDeviceNames();
      } catch (error) {
        request.log.error({ err: error }, 'Failed to read device names');
        return reply.status(500).send({
          code: 'device_names_unavailable',
          message: 'Failed to read device names.',
        });
      }
      // Reported whether or not that device is connected, so the local
      // device stays identifiable while it is offline. Folder picking still
      // requires the matching device to be connected.
      let folderPickerAgentletId: string | null = null;
      try {
        folderPickerAgentletId = personalSettingsOwner()
          ? null
          : await readPickerDeviceId();
      } catch (error) {
        request.log.warn(
          { err: error },
          'Local folder picker device identity is unavailable',
        );
      }
      const profileCounts = new Map<string, number>();
      for (const profile of profiles) {
        if (profile.visible === false) continue;
        const agentletId = resolveConnectedAgentletId(profile.agentletId);
        if (!agentletId) continue;
        profileCounts.set(agentletId, (profileCounts.get(agentletId) ?? 0) + 1);
      }
      const devices = connections
        .map((connection) => ({
          agentletId: connection.agentletId,
          displayName: resolveAgentletDeviceDisplayName(
            connection.agentletId,
            connection.agentletProfile?.machine,
            deviceNames,
          ),
          ...(connection.agentletProfile?.machine?.hostname
            ? { hostname: connection.agentletProfile.machine.hostname }
            : {}),
          ...(connection.agentletProfile?.machine?.platform
            ? { platform: connection.agentletProfile.machine.platform }
            : {}),
          ...(connection.agentletProfile?.machine?.arch
            ? { arch: connection.agentletProfile.machine.arch }
            : {}),
          version: connection.agentletProfile?.bridge.version ?? 'unknown',
          connectedAt: connection.connectedAt.toISOString(),
          profileCount: profileCounts.get(connection.agentletId) ?? 0,
        }))
        .sort(
          (left, right) =>
            (left.hostname ?? left.agentletId).localeCompare(
              right.hostname ?? right.agentletId,
            ) || left.agentletId.localeCompare(right.agentletId),
        );
      const connectedIds = new Set(
        connected.map((device) => device.agentletId),
      );
      const connectedDevices = devices.filter((device) =>
        connectedIds.has(device.agentletId),
      );
      const knownDevices = new Map<string, AgentletDevice>(
        devices.map(
          ({
            connectedAt: _connectedAt,
            profileCount: _profileCount,
            ...device
          }) => [device.agentletId, device],
        ),
      );
      // Named devices need not be connected, so their ownership is read
      // from storage, once for the whole list.
      const recordedAccess = await readDeviceAccess();
      for (const [agentletId, displayName] of Object.entries(deviceNames)) {
        if (recordedAccess.canUse(agentletId) && !knownDevices.has(agentletId))
          knownDevices.set(agentletId, { agentletId, displayName });
      }
      return {
        profiles: profiles.filter((profile) => profile.visible !== false),
        selectableProfileIds: profiles
          .filter(
            (profile) =>
              profile.visible !== false &&
              resolveConnectedAgentletId(profile.agentletId),
          )
          .map((profile) => profile.id),
        connectedDevices,
        knownDevices: [...knownDevices.values()],
        folderPickerAgentletId,
        // Bubble mounts no supervised worker (`supervise: false`), so a
        // status would only ever read offline and offer a restart nobody can use.
        agentlet: personalSettingsOwner()
          ? null
          : getDaemonSupervisor().getStatus(),
        agentDefaults: await getAgentDefaults(),
      };
    },
  );

  // ── Create ──────────────────────────────────────────────────────────
  app.post<{ Reply: ApiResult<AcpProfileMutationResponse> }>(
    '/profiles',
    async (request, reply) => {
      if (denyRemote(request, reply)) return;
      const parsed = createAcpProfileBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          message: 'Invalid profile body',
          code: 'validation_failed',
        });
      }
      if (hasDiscoverySource(parsed.data.customData)) {
        return reply.status(400).send({
          message: 'Automatic Profile source is reserved',
          code: 'invalid_profile_source',
        });
      }
      const registry = getAgentProfileRegistry();
      if (!registry) {
        return reply.status(503).send({
          message: 'Agent Profile registry is not ready',
          code: 'profile_registry_unavailable',
        });
      }
      const agentletId = parsed.data.agentletId;
      await requireOwnAgentlet(agentletId);
      if (!isAgentletConnected(agentletId)) {
        return reply.status(409).send({
          code: 'agentlet_unavailable',
          message: 'The selected Agentlet is not connected.',
        });
      }
      const launch = parsed.data.launch;
      if (launch.kind === 'acp-harness' && launch.harnessId === 'proxy') {
        return reply.status(400).send({
          code: 'reserved_profile',
          message: 'The filesystem proxy is automatically managed',
        });
      }
      if (!(await validateHarnessLaunch(launch, agentletId, request, reply)))
        return;
      const common = {
        alias: parsed.data.alias,
        agentletId,
        workingDirPath: parsed.data.workingDirPath,
        ...(parsed.data.metadata && { metadata: parsed.data.metadata }),
        ...(parsed.data.customData === undefined
          ? {}
          : { customData: parsed.data.customData }),
      };
      const created = await registry.createProfile(
        launch.kind === 'acp-command'
          ? { ...common, launchKind: 'acp-command', command: launch.command }
          : {
              ...common,
              launchKind: 'acp-harness',
              harnessId: launch.harnessId,
              options: launch.options,
            },
      );
      await initializeAgentDefaults(await registry.listProfiles());
      return created;
    },
  );

  // ── Update ──────────────────────────────────────────────────────────
  app.patch<{
    Params: { id: string };
    Reply: ApiResult<AcpProfileMutationResponse>;
  }>('/profiles/:id', async (request, reply) => {
    if (denyRemote(request, reply)) return;
    const params = agentProfileParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.status(400).send({
        message: 'Invalid Profile id',
        code: 'validation_failed',
      });
    }
    const parsed = patchAgentProfileBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        message: 'Invalid profile patch body',
        code: 'validation_failed',
      });
    }
    const registry = getAgentProfileRegistry();
    if (!registry) {
      return reply.status(503).send({
        message: 'Agent Profile registry is not ready',
        code: 'profile_registry_unavailable',
      });
    }
    const existing = await registry.getProfile(params.data.id);
    if (!existing) {
      return reply.status(404).send({
        message: `No profile with id ${params.data.id}`,
        code: 'profile_not_found',
      });
    }
    if ((existing.revision ?? 0) !== parsed.data.expectedRevision) {
      return reply.status(409).send({
        code: 'profile_conflict',
        message: 'Profile changed. Reload it before saving.',
      });
    }
    const launch = parsed.data.launch ?? existing.launch;
    if (
      launch.kind !== existing.launch.kind ||
      (launch.kind === 'acp-harness' &&
        existing.launch.kind === 'acp-harness' &&
        launch.harnessId !== existing.launch.harnessId)
    ) {
      return reply.status(400).send({
        code: 'profile_wrapper_immutable',
        message: 'Create a new Profile to change its wrapper.',
      });
    }
    const executionChanged =
      !isDeepStrictEqual(launch, existing.launch) ||
      (parsed.data.workingDirPath !== undefined &&
        parsed.data.workingDirPath !== existing.workingDirPath);
    if (
      executionChanged &&
      !(await validateHarnessLaunch(
        launch,
        existing.agentletId,
        request,
        reply,
      ))
    )
      return;
    let customData = parsed.data.customData;
    if (customData !== undefined) {
      try {
        customData = mergeProfileCustomData(existing, customData);
      } catch (error) {
        request.log.warn(
          { err: error, profileId: existing.id },
          'Invalid Profile source update',
        );
        return reply.status(400).send({
          message: 'Automatic Profile source cannot be changed',
          code: 'invalid_profile_source',
        });
      }
    }
    try {
      const updated = await registry.patchProfile(params.data.id, {
        expectedRevision: parsed.data.expectedRevision,
        ...(parsed.data.alias === undefined
          ? {}
          : { alias: parsed.data.alias }),
        ...(customData === undefined ? {} : { customData }),
        ...(parsed.data.metadata === undefined
          ? {}
          : { metadata: parsed.data.metadata }),
        ...(parsed.data.launch === undefined
          ? {}
          : { launch: parsed.data.launch }),
        ...(parsed.data.workingDirPath === undefined
          ? {}
          : { workingDirPath: parsed.data.workingDirPath }),
      });
      if (executionChanged) invalidateProfileSchemaCache(existing.id);
      return updated;
    } catch (error) {
      if (!(error instanceof AgentProfileError)) throw error;
      request.log.warn(
        { err: error, profileId: existing.id },
        'Profile update rejected',
      );
      return reply.status(error.code === 'profile_conflict' ? 409 : 400).send({
        code: error.code,
        message: error.message,
      });
    }
  });

  // ── Delete ──────────────────────────────────────────────────────────
  app.delete<{
    Params: { id: string };
    Reply: ApiResult<{ deleted: boolean }>;
  }>('/profiles/:id', async (request, reply) => {
    if (denyRemote(request, reply)) return;
    const params = agentProfileParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.status(400).send({
        message: 'Invalid Profile id',
        code: 'validation_failed',
      });
    }
    // Profile is a template only — threads created against it have
    // already snapshotted the recipe and continue running their own
    // CLI processes. Nothing to stop here.
    const registry = getAgentProfileRegistry();
    if (!registry) {
      return reply.status(503).send({
        message: 'Agent Profile registry is not ready',
        code: 'profile_registry_unavailable',
      });
    }
    const deleted = await registry.deleteProfile(params.data.id);
    if (!deleted) {
      return reply.status(404).send({
        message: `No profile with id ${request.params.id}`,
        code: 'profile_not_found',
      });
    }
    // Drop the per-profile schema cache too so the deleted profile
    // does not leave an orphan entry that could be resurrected if a
    // future create somehow reused the same id.
    invalidateProfileSchemaCache(request.params.id);
    return { deleted: true };
  });
};

export default acpProfilesRoutes;
