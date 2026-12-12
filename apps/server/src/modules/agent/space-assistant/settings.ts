// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  DEFAULT_SPACE_ASSISTANT_SETTINGS,
  HUABU_AGENT_PROFILE_ID,
  spaceAssistantSettingsSchema,
} from '@huabu/shared';

import { getLogger } from '../../../utils/logger.js';
import { settingsRecordKey } from '../../identity/personal-settings.js';
import { getServerRecords } from '../../storage/index.js';
import { listAvailableAgentProfiles } from '../selectable-agent-profile.js';

import type { SpaceAssistantSettings } from '@huabu/shared';

const log = getLogger('space-assistant-settings');

export async function getSpaceAssistantSettings(): Promise<SpaceAssistantSettings> {
  const key = settingsRecordKey('space-assistant');
  try {
    const stored = await getServerRecords().get(key);
    if (stored === null) return DEFAULT_SPACE_ASSISTANT_SETTINGS;
    const parsed = spaceAssistantSettingsSchema.safeParse(stored);
    if (parsed.success) return parsed.data;
    log.warn(
      { issues: parsed.error.issues },
      'Invalid Space Assistant settings',
    );
  } catch (error) {
    log.warn({ error }, 'Unreadable Space Assistant settings');
  }
  // Off is the safe reading of a setting that cannot be read.
  return DEFAULT_SPACE_ASSISTANT_SETTINGS;
}

export async function setSpaceAssistantSettings(
  value: SpaceAssistantSettings,
): Promise<SpaceAssistantSettings> {
  const parsed = spaceAssistantSettingsSchema.parse(value);
  await getServerRecords().put(settingsRecordKey('space-assistant'), parsed);
  return parsed;
}

/**
 * The Agent Profile the routers run on: the one the person chose, else the
 * first connected Claude Profile. The router's session options are Claude's,
 * so another harness would ignore them and answer far slower. `null` when
 * there is none, and the feature then degrades to the person's own Agent.
 */
export async function resolveRouterProfileId(
  settings: SpaceAssistantSettings,
): Promise<string | null> {
  if (settings.routerProfileId) return settings.routerProfileId;
  const profiles = await listAvailableAgentProfiles();
  const claude = profiles.find(
    (profile) =>
      profile.id !== HUABU_AGENT_PROFILE_ID && /claude/i.test(profile.alias),
  );
  return claude?.id ?? null;
}
