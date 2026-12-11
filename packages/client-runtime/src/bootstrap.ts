// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export {
  normalizePublicOrigin,
  resolveConfiguredPublicOrigin,
  InvalidPublicOriginError,
} from './public-origin.js';

export interface RuntimeArtifacts {
  daemonEntry: string | null;
  serviceSdkEntry: string | null;
  rfsEntry: string | null;
}

export function resolveServerDataDir(
  repoRoot: string,
  configuredPath?: string,
): string {
  return resolve(repoRoot, configuredPath || 'apps/server/data');
}

export function resolveRuntimeArtifacts(options: {
  repoRoot?: string;
  bundleDir?: string;
  daemonOverride?: string;
}): RuntimeArtifacts {
  const firstExisting = (paths: (string | undefined)[]): string | null =>
    paths.find((path): path is string =>
      Boolean(path && isAbsolute(path) && existsSync(path)),
    ) ?? null;
  const { repoRoot, bundleDir } = options;
  return {
    daemonEntry: firstExisting([
      options.daemonOverride,
      bundleDir && resolve(bundleDir, 'agentlet/index.js'),
      repoRoot &&
        resolve(repoRoot, 'external/agentlet/packages/local/dist/index.js'),
    ]),
    serviceSdkEntry: firstExisting([
      bundleDir && resolve(bundleDir, 'client-runtime/service-sdk.js'),
      repoRoot &&
        resolve(repoRoot, 'packages/client-runtime/dist/service-sdk.js'),
    ]),
    rfsEntry: firstExisting([
      bundleDir && resolve(bundleDir, 'client-runtime/rfs.js'),
      repoRoot && resolve(repoRoot, 'packages/client-runtime/dist/rfs.js'),
    ]),
  };
}

export const HUABU_BOOTSTRAP_ENV_KEYS = {
  serviceSdkEntry: 'HUABU_SERVICE_SDK_URL',
  rfsEntry: 'HUABU_RFS_ENTRY',
} as const;

export function buildHuabuBootstrapEnv(
  artifacts: RuntimeArtifacts,
): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  if (artifacts.serviceSdkEntry)
    env[HUABU_BOOTSTRAP_ENV_KEYS.serviceSdkEntry] = pathToFileURL(
      artifacts.serviceSdkEntry,
    ).href;
  if (artifacts.rfsEntry)
    env[HUABU_BOOTSTRAP_ENV_KEYS.rfsEntry] = artifacts.rfsEntry;
  return Object.freeze(env);
}

/** Daemon credentials that only the launcher may set. */
const DAEMON_CREDENTIAL_KEYS = new Set([
  'AGENTLET_TOKEN',
  'AGENTLET_ENROLLMENT_CODE',
]);

function launcherEnv(
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(inherited)) {
    const normalized = platform === 'win32' ? key.toUpperCase() : key;
    if (
      normalized.startsWith('HUABU_') ||
      DAEMON_CREDENTIAL_KEYS.has(normalized)
    )
      continue;
    env[key] = value;
  }
  return env;
}

export function buildDaemonChildEnv(
  inherited: NodeJS.ProcessEnv,
  token: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = launcherEnv(inherited, platform);
  env.AGENTLET_TOKEN = token;
  return env;
}

/**
 * Environment for a daemon that authenticates with its device enrollment.
 * It carries no token; a one-time code, when given, is read and removed by
 * the daemon at startup and never reaches its agents.
 */
export function buildEnrolledDaemonChildEnv(
  inherited: NodeJS.ProcessEnv,
  enrollmentCode?: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = launcherEnv(inherited, platform);
  if (enrollmentCode) env.AGENTLET_ENROLLMENT_CODE = enrollmentCode;
  return env;
}
