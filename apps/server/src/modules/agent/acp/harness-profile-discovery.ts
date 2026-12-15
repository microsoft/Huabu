// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { CUSTOM_COMMAND_WRAPPER_ID } from '@agentlet/protocol';

import { getDeviceNamesOf } from './device-names.js';
import { createKeyedMutex } from '../../../utils/keyed-mutex.js';
import { connectedAgentletOwner } from '../../identity/agent-credentials.js';
import {
  formatAgentletDeviceDisplayName,
  renameDeviceInAutomaticAlias,
  resolveAgentletDeviceDisplayName,
} from '../agentlet-device-display.js';

import type {
  AgentProfile,
  AgentProfileRegistry,
} from '@agenetes/agent-profile';
import type {
  HarnessDiscoveryParams,
  HarnessDiscoveryResult,
} from '@agentlet/protocol';
import type { CustomData, JsonValue } from '@huabu/shared';
import type { FastifyBaseLogger } from 'fastify';

const SOURCE_KEY = 'discoveredAgent';

interface DiscoverySource {
  version: 1;
  agentletId: string;
  harnessId: string;
}

function parseSource(
  value: JsonValue | undefined,
): DiscoverySource | undefined {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.version !== 1 ||
    typeof value.agentletId !== 'string' ||
    !value.agentletId ||
    typeof value.harnessId !== 'string' ||
    !value.harnessId ||
    Object.keys(value).length !== 3
  ) {
    throw new Error('Invalid automatic Profile source');
  }
  return {
    version: 1,
    agentletId: value.agentletId,
    harnessId: value.harnessId,
  };
}

export function hasDiscoverySource(
  customData: CustomData | undefined,
): boolean {
  return (
    customData !== undefined &&
    Object.prototype.hasOwnProperty.call(customData, SOURCE_KEY)
  );
}

/** Preserve the host-owned source even when the caller replaces the opaque bag. */
export function mergeProfileCustomData(
  profile: AgentProfile,
  customData: CustomData | null,
): CustomData | null {
  const source = parseSource(profile.customData?.[SOURCE_KEY]);
  if (customData && hasDiscoverySource(customData)) {
    const supplied = parseSource(customData[SOURCE_KEY]);
    if (
      !source ||
      !supplied ||
      supplied.agentletId !== source.agentletId ||
      supplied.harnessId !== source.harnessId
    ) {
      throw new Error('Automatic Profile source cannot be changed');
    }
  }
  return source ? { ...customData, [SOURCE_KEY]: { ...source } } : customData;
}

/**
 * Bring the automatic Profiles of one device in line with the name it now
 * goes by. An automatic alias is written once, when the Profile is found, so
 * a rename (or a hostname change) would otherwise leave the old device name
 * in it. Only aliases still of the automatic form carrying one of
 * `previousNames` are changed; one the user has edited is not.
 */
export async function syncAutomaticAliasesToDeviceName(
  registry: Pick<AgentProfileRegistry, 'listProfiles' | 'patchProfile'>,
  agentletId: string,
  previousNames: readonly string[],
  newName: string,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<void> {
  for (const profile of await registry.listProfiles()) {
    if (profile.agentletId !== agentletId) continue;
    const source = parseSource(profile.customData?.[SOURCE_KEY]);
    if (source?.agentletId !== agentletId) continue;
    const alias = renameDeviceInAutomaticAlias(
      profile.alias,
      previousNames,
      newName,
    );
    if (alias === undefined) continue;
    try {
      await registry.patchProfile(profile.id, {
        alias,
        expectedRevision: profile.revision ?? 0,
      });
    } catch (error) {
      // A concurrent edit wins; the next connection looks again.
      log.warn(
        { agentletId, profileId: profile.id, err: error },
        '[acp] could not rename the device in an automatic alias',
      );
    }
  }
}

interface DiscoveryGateway {
  getAgentlets(filter: { status: 'connected' }): Array<{
    agentletId: string;
    metadata?: Readonly<Record<string, unknown>>;
    agentletProfile?: {
      machine?: {
        hostname?: string;
        platform?: string;
        arch?: string;
      };
    };
  }>;
  onAgentletsChanged(
    handler: (event: {
      agentletId: string;
      status: 'connected' | 'disconnected';
    }) => void,
  ): () => void;
  discoverHarnesses(
    agentletId: string,
    params: HarnessDiscoveryParams,
  ): Promise<HarnessDiscoveryResult>;
}

type ProfileRegistry = Pick<
  AgentProfileRegistry,
  'listProfiles' | 'createProfile' | 'patchProfile'
>;

interface DiscoveryOptions {
  gateway: DiscoveryGateway;
  getRegistry: () => ProfileRegistry | null;
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
  onProfilesDiscovered?: (profiles: AgentProfile[]) => unknown;
}

export function registerHarnessProfileDiscovery({
  gateway,
  getRegistry,
  log,
  onProfilesDiscovered,
}: DiscoveryOptions): () => void {
  const generations = new Map<string, number>();
  // A device's lookups and creates run one discovery at a time: creating a
  // Profile is acknowledged asynchronously, and a reconnect's discovery must
  // see the Profiles an earlier one just created rather than duplicate them.
  const serializeDevice = createKeyedMutex<string>();
  let disposed = false;

  const discover = async (agentletId: string, generation: number) => {
    const result = await gateway.discoverHarnesses(agentletId, {
      prepareWorkspaces: true,
    });
    await serializeDevice(agentletId, () =>
      commit(agentletId, generation, result),
    );
  };

  const commit = async (
    agentletId: string,
    generation: number,
    result: HarnessDiscoveryResult,
  ) => {
    // A disconnect, reconnect, or disposal makes this discovery obsolete; it
    // is checked again after every await, because one may land during any.
    const obsolete = () =>
      disposed || generations.get(agentletId) !== generation;
    if (obsolete()) return;
    const registry = getRegistry();
    if (!registry) throw new Error('Agent Profile registry is not ready');

    const connection = gateway
      .getAgentlets({ status: 'connected' })
      .find((candidate) => candidate.agentletId === agentletId);
    const machine = connection?.agentletProfile?.machine;
    const generatedName = formatAgentletDeviceDisplayName(machine);
    const deviceName = resolveAgentletDeviceDisplayName(
      agentletId,
      machine,
      // Names are kept per person, and no call of theirs is running here.
      await getDeviceNamesOf(
        connection
          ? connectedAgentletOwner({ metadata: connection.metadata ?? {} })
          : null,
      ),
    );
    if (obsolete()) return;
    // A Profile found before its device was renamed still carries the
    // machine's own name.
    await syncAutomaticAliasesToDeviceName(
      registry,
      agentletId,
      [generatedName],
      deviceName,
      log,
    );
    if (obsolete()) return;

    for (const harness of result.harnesses) {
      if (harness.id === CUSTOM_COMMAND_WRAPPER_ID) continue;
      for (const diagnostic of harness.diagnostics ?? []) {
        log.warn(
          { agentletId, harnessId: harness.id, ...diagnostic },
          '[acp] harness discovery diagnostic',
        );
      }
      if (harness.status !== 'ready') continue;
      if (!harness.workingDirPath) {
        log.warn(
          { agentletId, harnessId: harness.id },
          '[acp] discovered harness has no usable default workspace',
        );
        continue;
      }
      // Every create for this device runs inside this commit, so the lookup
      // sees each Profile an earlier harness or discovery created.
      const profiles = await registry.listProfiles();
      if (obsolete()) return;
      const existing = profiles.find((profile) => {
        const source = parseSource(profile.customData?.[SOURCE_KEY]);
        return (
          profile.agentletId === agentletId &&
          source?.agentletId === agentletId &&
          source.harnessId === harness.id &&
          profile.launch.kind === 'acp-harness' &&
          profile.launch.harnessId === harness.id
        );
      });
      if (existing) continue;
      const defaultAlias = `${harness.displayName} (${deviceName})`;
      const common = {
        agentletId,
        alias: profiles.some((profile) => profile.alias === defaultAlias)
          ? `${defaultAlias} [${harness.id}]`
          : defaultAlias,
        ...(harness.id === 'proxy' ? { visible: false } : {}),
        workingDirPath: harness.workingDirPath,
        metadata: { cliId: harness.id },
        customData: {
          [SOURCE_KEY]: { version: 1, agentletId, harnessId: harness.id },
        },
      };
      const profile = await registry.createProfile({
        ...common,
        launchKind: 'acp-harness',
        harnessId: harness.id,
        // Auto-approval is never a default: it lets whatever an Agent reads
        // run commands unasked. The user turns it on in Settings or in the
        // conversation.
      });
      log.info(
        { agentletId, harnessId: harness.id, profileId: profile.id },
        '[acp] automatically created Profile',
      );
      if (obsolete()) return;
    }
    const profiles = await registry.listProfiles();
    if (obsolete()) return;
    await onProfilesDiscovered?.(profiles);
  };

  const onChanged: Parameters<DiscoveryGateway['onAgentletsChanged']>[0] = ({
    agentletId,
    status,
  }) => {
    if (disposed) return;
    const generation = (generations.get(agentletId) ?? 0) + 1;
    generations.set(agentletId, generation);
    if (status === 'connected') {
      void discover(agentletId, generation).catch((error: unknown) => {
        if (disposed || generations.get(agentletId) !== generation) return;
        log.warn({ agentletId, err: error }, '[acp] harness discovery failed');
      });
    }
  };

  const unsubscribe = gateway.onAgentletsChanged(onChanged);
  for (const { agentletId } of gateway.getAgentlets({ status: 'connected' })) {
    onChanged({ agentletId, status: 'connected' });
  }
  return () => {
    disposed = true;
    generations.clear();
    unsubscribe();
  };
}
