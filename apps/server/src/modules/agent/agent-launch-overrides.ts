// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  isAgentWorkingDirectory,
  MAX_AGENT_WORKING_DIR_PATH_LENGTH,
} from '@huabu/shared/agent-working-directory';

import type { AgentLaunchOverrides } from '@huabu/shared';

export { MAX_AGENT_WORKING_DIR_PATH_LENGTH };
export const MAX_AGENT_ADDITIONAL_PREAMBLE_BYTES = 16 * 1024;
export const MAX_AGENT_MODEL_OVERRIDE_LENGTH = 256;
export const MAX_AGENT_THOUGHT_LEVEL_OVERRIDE_LENGTH = 64;

const SAFE_LAUNCH_PREFERENCE_TOKEN_RE = /^[A-Za-z0-9@%_./:=+-]+$/;

export class InvalidAgentLaunchOverridesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAgentLaunchOverridesError';
  }
}

function parseOptionalLaunchPreferenceToken(
  field: 'model' | 'thoughtLevel',
  value: unknown,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new InvalidAgentLaunchOverridesError(
      `${field} must be a non-empty token string`,
    );
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    !SAFE_LAUNCH_PREFERENCE_TOKEN_RE.test(trimmed)
  ) {
    throw new InvalidAgentLaunchOverridesError(
      `${field} must be 1..${maxLength} safe token characters without spaces or control characters`,
    );
  }
  return trimmed;
}

/** Validate persisted or incoming launch overrides at the application boundary. */
export function parseAgentLaunchOverrides(
  value: unknown,
): AgentLaunchOverrides | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidAgentLaunchOverridesError(
      'Agent launch overrides must be an object',
    );
  }

  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(
    (key) =>
      key !== 'workingDirPath' &&
      key !== 'additionalInitialPreamble' &&
      key !== 'model' &&
      key !== 'thoughtLevel',
  );
  if (unknownKeys.length > 0) {
    throw new InvalidAgentLaunchOverridesError(
      `Unknown Agent launch override: ${unknownKeys[0]}`,
    );
  }

  const workingDirPath = record.workingDirPath;
  if (
    workingDirPath !== undefined &&
    !isAgentWorkingDirectory(workingDirPath)
  ) {
    throw new InvalidAgentLaunchOverridesError(
      `workingDirPath must be an absolute path no longer than ${MAX_AGENT_WORKING_DIR_PATH_LENGTH} characters`,
    );
  }

  const additionalInitialPreamble = record.additionalInitialPreamble;
  if (
    additionalInitialPreamble !== undefined &&
    (typeof additionalInitialPreamble !== 'string' ||
      additionalInitialPreamble.trim().length === 0 ||
      Buffer.byteLength(additionalInitialPreamble, 'utf8') >
        MAX_AGENT_ADDITIONAL_PREAMBLE_BYTES)
  ) {
    throw new InvalidAgentLaunchOverridesError(
      `additionalInitialPreamble must be non-empty and no longer than ${MAX_AGENT_ADDITIONAL_PREAMBLE_BYTES} UTF-8 bytes`,
    );
  }

  const model = parseOptionalLaunchPreferenceToken(
    'model',
    record.model,
    MAX_AGENT_MODEL_OVERRIDE_LENGTH,
  );
  const thoughtLevel = parseOptionalLaunchPreferenceToken(
    'thoughtLevel',
    record.thoughtLevel,
    MAX_AGENT_THOUGHT_LEVEL_OVERRIDE_LENGTH,
  );

  if (
    workingDirPath === undefined &&
    additionalInitialPreamble === undefined &&
    model === undefined &&
    thoughtLevel === undefined
  ) {
    return undefined;
  }
  return {
    ...(typeof workingDirPath === 'string' ? { workingDirPath } : {}),
    ...(typeof additionalInitialPreamble === 'string'
      ? { additionalInitialPreamble }
      : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
  };
}
