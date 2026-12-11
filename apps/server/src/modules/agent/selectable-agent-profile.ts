// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  getAgentletGateway,
  getAgentProfileRegistry,
  resolveConnectedAgentletId,
} from '@agenetes/agentlet-host';

import {
  buildAcpSessionSelectors,
  HUABU_AGENT_PROFILE_ID,
  REASONING_EFFORT_VALUES,
  readAgentDescription,
} from '@huabu/shared';

import { getDeviceNames } from './acp/device-names.js';
import {
  discoverProfileCapabilities,
  profileSessionMetaSnapshot,
  readProfileObservation,
} from './acp/profile-capabilities.js';
import { profileSessionPreferences } from './acp/profile-session-preferences.js';
import { resolveAgentletDeviceDisplayName } from './agentlet-device-display.js';
import { getLLMConfig, getModelsForProviderLive } from './llm.js';
import { getLogger } from '../../utils/logger.js';

import type { AgentProfile } from '@agenetes/agent-profile';
import type {
  AcpSessionMetaSnapshot,
  CustomData,
  RfsAgentSelectorOption,
  RfsAvailableAgentProfile,
} from '@huabu/shared';
import type { FastifyBaseLogger } from 'fastify';

export interface SelectableAgentProfile {
  id: string;
  alias: string;
  customData?: CustomData;
  executionRevision?: number;
  launch?: AgentProfile['launch'];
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

function projectSelectorFields(
  sessionMeta: AcpSessionMetaSnapshot,
  fallbackDefaults?: { model?: string; thoughtLevel?: string },
): Pick<
  AvailableAgentProfileSummary,
  'models' | 'defaultModel' | 'thoughtLevels' | 'defaultThoughtLevel'
> {
  const selectors = buildAcpSessionSelectors(sessionMeta);
  const modelSelector = selectors.find(
    (s) =>
      s.kind === 'select' &&
      (s.category === 'model' || s.id.toLowerCase() === 'model'),
  );
  const thoughtSelector = selectors.find(
    (s) =>
      s.kind === 'select' &&
      (s.category === 'thought_level' ||
        s.id.toLowerCase() === 'thought_level'),
  );
  const toOption = (opt: {
    value: string;
    label: string;
    description?: string;
  }): RfsAgentSelectorOption => ({
    id: opt.value,
    label: opt.label,
    ...(opt.description ? { description: opt.description } : {}),
  });
  const models =
    modelSelector && modelSelector.options.length > 0
      ? modelSelector.options.map(toOption)
      : undefined;
  const defaultModel =
    modelSelector &&
    typeof modelSelector.currentValue === 'string' &&
    modelSelector.currentValue.length > 0
      ? modelSelector.currentValue
      : fallbackDefaults?.model;
  const thoughtLevels =
    thoughtSelector && thoughtSelector.options.length > 0
      ? thoughtSelector.options.map(toOption)
      : undefined;
  const defaultThoughtLevel =
    thoughtSelector &&
    typeof thoughtSelector.currentValue === 'string' &&
    thoughtSelector.currentValue.length > 0
      ? thoughtSelector.currentValue
      : fallbackDefaults?.thoughtLevel;

  return {
    ...(models ? { models } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(thoughtLevels ? { thoughtLevels } : {}),
    ...(defaultThoughtLevel ? { defaultThoughtLevel } : {}),
  };
}

async function resolveBuiltinProfileSelectorFields(): Promise<
  Pick<
    AvailableAgentProfileSummary,
    'models' | 'defaultModel' | 'thoughtLevels' | 'defaultThoughtLevel'
  >
> {
  const cfg = await getLLMConfig();
  if (!cfg.provider) return {};
  const providerModels = await getModelsForProviderLive(cfg.provider);
  const models =
    providerModels.length > 0
      ? providerModels.map((m) => ({
          id: m.id,
          label: m.name || m.id,
        }))
      : undefined;
  return {
    ...(models ? { models } : {}),
    ...(cfg.model ? { defaultModel: cfg.model } : {}),
    thoughtLevels: REASONING_EFFORT_VALUES.map((id) => ({ id, label: id })),
  };
}

export interface ListAvailableAgentProfilesOptions {
  selfProfileId?: string;
  includeBuiltinCapabilities?: boolean;
  discover?: boolean;
  logger?: FastifyBaseLogger;
}

/**
 * The Profiles an Agent may start a peer with, each saying where it runs and
 * what it is for. `selfProfileId` marks the Profile the asking Agent runs as.
 * The launch command is never part of an entry.
 */
export async function listAvailableAgentProfiles(
  registry: AgentProfileRegistryPort | null = getConnectedProfileRegistry(),
  {
    selfProfileId,
    includeBuiltinCapabilities = false,
    discover = false,
    logger,
  }: ListAvailableAgentProfilesOptions = {},
): Promise<AvailableAgentProfileSummary[]> {
  const builtinSelectors =
    includeBuiltinCapabilities || discover
      ? await resolveBuiltinProfileSelectorFields()
      : {};
  const huabu: AvailableAgentProfileSummary = {
    id: HUABU_AGENT_PROFILE_ID,
    alias: 'Built-In Pi',
    ...(selfProfileId === HUABU_AGENT_PROFILE_ID ? { self: true } : {}),
    ...builtinSelectors,
  };
  if (!registry) {
    return [huabu];
  }
  const selectable = await registry.listSelectableProfiles();
  const deviceNameOf = selectable.some((profile) => profile.agentletId)
    ? await registry.readDeviceNames?.()
    : undefined;
  const externalEntries = await Promise.all(
    selectable.map(async (profile, index) => {
      const device = profile.agentletId
        ? deviceNameOf?.(profile.agentletId)
        : undefined;
      const description = readAgentDescription(profile.customData);
      const asAgentProfile = profile as unknown as AgentProfile;
      const remembered = profile.launch
        ? profileSessionPreferences(asAgentProfile)
        : undefined;
      let sessionMeta: AcpSessionMetaSnapshot | undefined;
      if (discover) {
        const effectiveLogger = logger ?? getLogger('selectable-agent-profile');
        try {
          const discovered = await discoverProfileCapabilities(
            profile.id,
            effectiveLogger,
          );
          if (discovered.source === 'profile') {
            sessionMeta = discovered.sessionMeta;
          }
        } catch (err) {
          effectiveLogger.warn(
            { err, profileId: profile.id },
            'Best-effort Profile capability discovery failed during listing',
          );
        }
      }
      if (!sessionMeta) {
        const observation = readProfileObservation(asAgentProfile);
        if (observation && (observation.metaUpdatedAt ?? 0) > 0) {
          sessionMeta = profileSessionMetaSnapshot(asAgentProfile, observation);
        }
      }
      const selectorFields = sessionMeta
        ? projectSelectorFields(sessionMeta, remembered)
        : {
            ...(remembered?.model ? { defaultModel: remembered.model } : {}),
            ...(remembered?.thoughtLevel
              ? { defaultThoughtLevel: remembered.thoughtLevel }
              : {}),
          };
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
        ...selectorFields,
      };
    }),
  );
  return [huabu, ...externalEntries];
}
