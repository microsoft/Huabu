// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  getAgentletGateway,
  getAgentProfileRegistry,
  resolveConnectedAgentletId,
} from '@agenetes/agentlet-host';

import { HUABU_AGENT_PROFILE_ID, readAgentDescription } from '@huabu/shared';

import { getDeviceNames } from './acp/device-names.js';
import { resolveAgentletDeviceDisplayName } from './agentlet-device-display.js';

import type { CustomData, RfsAvailableAgentProfile } from '@huabu/shared';

export interface SelectableAgentProfile {
  id: string;
  alias: string;
  customData?: CustomData;
  /** The connected device the Profile runs on. */
  agentletId?: string;
  /** Directory on that device the Profile starts in. */
  workingDirPath?: string;
}

/** Resolves a connected device to the name it goes by, if it has one. */
export type DeviceNameResolver = (agentletId: string) => string | undefined;

/** The registry as Agent selection sees it. */
export interface AgentProfileRegistryPort {
  /**
   * Visible Profiles the caller may use whose device is connected, in
   * registry order. One call reads the registry once.
   */
  listSelectableProfiles(): Promise<SelectableAgentProfile[]>;
  /**
   * The names connected devices go by, read once for a whole listing. A
   * registry that knows no devices leaves this out.
   */
  readDeviceNames?(): Promise<DeviceNameResolver>;
}

function getConnectedProfileRegistry(): AgentProfileRegistryPort | null {
  const registry = getAgentProfileRegistry();
  if (!registry) return null;
  return {
    listSelectableProfiles: async () =>
      (await registry.listProfiles()).flatMap((profile) => {
        if (profile.visible === false) return [];
        const agentletId = resolveConnectedAgentletId(profile.agentletId);
        return agentletId ? [{ ...profile, agentletId }] : [];
      }),
    readDeviceNames: async () => {
      const savedNames = await getDeviceNames();
      const machines = new Map(
        (getAgentletGateway()?.getAgentlets({ status: 'connected' }) ?? []).map(
          (connection) => [
            connection.agentletId,
            connection.agentletProfile?.machine,
          ],
        ),
      );
      // A device that neither has a saved name nor reports a hostname only
      // has the generic placeholder, which tells a chooser nothing.
      return (agentletId) => {
        const machine = machines.get(agentletId);
        return Object.hasOwn(savedNames, agentletId) ||
          machine?.hostname?.trim()
          ? resolveAgentletDeviceDisplayName(agentletId, machine, savedNames)
          : undefined;
      };
    },
  };
}

/** One entry of the list an Agent chooses a peer from. */
export type AvailableAgentProfileSummary = RfsAvailableAgentProfile;

export class SelectableAgentProfileError extends Error {
  constructor(
    public readonly code: 'registry_unavailable' | 'profile_not_selectable',
    message: string,
  ) {
    super(message);
    this.name = 'SelectableAgentProfileError';
  }
}

export async function requireSelectableAgentProfile(
  profileId: string,
  registry: AgentProfileRegistryPort | null = getConnectedProfileRegistry(),
): Promise<SelectableAgentProfile> {
  if (!registry) {
    throw new SelectableAgentProfileError(
      'registry_unavailable',
      'Agent Profile registry is not ready',
    );
  }

  const profile = (await registry.listSelectableProfiles()).find(
    ({ id }) => id === profileId,
  );
  if (!profile) {
    throw new SelectableAgentProfileError(
      'profile_not_selectable',
      `Agent Profile ${profileId} is not selectable`,
    );
  }
  return profile;
}

export async function requireAvailableAgentProfile(
  profileId: string,
  registry: AgentProfileRegistryPort | null = getConnectedProfileRegistry(),
): Promise<void> {
  if (profileId === HUABU_AGENT_PROFILE_ID) return;
  await requireSelectableAgentProfile(profileId, registry);
}

/** The Profile a new conversation uses when none is chosen. */
export async function getFirstSelectableAgentProfile(
  registry: AgentProfileRegistryPort | null = getConnectedProfileRegistry(),
): Promise<SelectableAgentProfile | null> {
  return (await registry?.listSelectableProfiles())?.[0] ?? null;
}

export async function getFirstSelectableAgentProfileId(
  registry: AgentProfileRegistryPort | null = getConnectedProfileRegistry(),
): Promise<string | null> {
  return (await getFirstSelectableAgentProfile(registry))?.id ?? null;
}

/**
 * The Profiles an Agent may start a peer with, each saying where it runs and
 * what it is for. `selfProfileId` marks the Profile the asking Agent runs as.
 * The launch command is never part of an entry.
 */
export async function listAvailableAgentProfiles(
  registry: AgentProfileRegistryPort | null = getConnectedProfileRegistry(),
  { selfProfileId }: { selfProfileId?: string } = {},
): Promise<AvailableAgentProfileSummary[]> {
  const huabu: AvailableAgentProfileSummary = {
    id: HUABU_AGENT_PROFILE_ID,
    alias: 'Built-In Pi',
    ...(selfProfileId === HUABU_AGENT_PROFILE_ID ? { self: true } : {}),
  };
  if (!registry) {
    return [huabu];
  }
  const selectable = await registry.listSelectableProfiles();
  const deviceNameOf = selectable.some((profile) => profile.agentletId)
    ? await registry.readDeviceNames?.()
    : undefined;
  return [
    huabu,
    ...selectable.map((profile, index) => {
      const device = profile.agentletId
        ? deviceNameOf?.(profile.agentletId)
        : undefined;
      const description = readAgentDescription(profile.customData);
      return {
        id: profile.id,
        alias: profile.alias,
        ...(index === 0 ? { default: true } : {}),
        ...(profile.id === selfProfileId ? { self: true } : {}),
        ...(device ? { device } : {}),
        ...(profile.workingDirPath
          ? { workingDirPath: profile.workingDirPath }
          : {}),
        ...(description ? { description } : {}),
      };
    }),
  ];
}
