// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { CustomData } from '../types/api/agent-profile.js';

/** Reserved `customData` key under which a Profile's description is stored. */
export const AGENT_DESCRIPTION_CUSTOM_DATA_KEY = 'description';

/** Longest description a Profile keeps; longer input is cut to this length. */
export const AGENT_DESCRIPTION_MAX_LENGTH = 200;

function normalize(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, AGENT_DESCRIPTION_MAX_LENGTH)
    .trimEnd();
}

/**
 * Read what a Profile's owner wrote about what it is for, as one trimmed line.
 * Absent, empty, or non-text values read as `undefined`.
 */
export function readAgentDescription(
  customData: CustomData | undefined,
): string | undefined {
  const raw = customData?.[AGENT_DESCRIPTION_CUSTOM_DATA_KEY];
  if (typeof raw !== 'string') return undefined;
  return normalize(raw) || undefined;
}

/**
 * Build the `customData` that carries `description`, preserving other keys.
 * An empty description removes the key.
 */
export function withAgentDescription(
  customData: CustomData | undefined,
  description: string,
): CustomData {
  const { [AGENT_DESCRIPTION_CUSTOM_DATA_KEY]: _previous, ...rest } =
    customData ?? {};
  const next = normalize(description);
  return next ? { ...rest, [AGENT_DESCRIPTION_CUSTOM_DATA_KEY]: next } : rest;
}
