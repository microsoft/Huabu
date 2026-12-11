// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomBytes } from 'node:crypto';

import { getDaemonAuth } from '@agenetes/agentlet-host';
import { parse } from 'dotenv';

import {
  quoteConnectionShellArgument,
  reconnectDeviceOption,
} from '@huabu/shared/connection-shell';

import { getExternalAgentRuntimeConfig } from './modules/agent/acp/runtime-config.js';
import {
  normalizePublicOrigin,
  resolveConfiguredPublicOrigin,
} from './modules/security/public-origin.js';
import { SECRET_IDS } from './security/secret-ids.js';
import { getPersistedSecret, setSecret } from './security/secret-store.js';

import type {
  AgentletConnectionCommandResponse,
  AgentletConnectionCommandRequest,
  ConnectionTokenSource,
} from '@huabu/shared';

/**
 * The global connection token used to authenticate the embedded
 * agentlet transport (L2 `@agenetes/agentlet-host`) and every agent
 * reachback that reuses it (e.g. the `/api/rfs/*` bearer gate).
 *
 * This is L1-owned config injected downward via `mountAgenetes()`.
 * Unlike the previous per-fork mint, it is stable for the lifetime of
 * the server process, so agent reachback credentials survive an
 * agentlet daemon restart.
 *
 * Environment overrides win over the automatically managed credential.
 * Historical Settings overrides remain ignored and retained.
 */
let generatedToken: string | null = null;
let activeToken: string | null = null;
let activeSource: ConnectionTokenSource | null = null;
/** Whether the managed token is in the SecretStore, not only in memory. */
let managedTokenPersisted = false;
let persistingManagedToken: Promise<void> | null = null;

function getGeneratedToken(): string {
  generatedToken ??= randomBytes(32).toString('hex');
  return generatedToken;
}

function getEnvironmentToken(): string | null {
  return process.env.HUABU_CONNECTION_TOKEN?.trim() || null;
}

export function getConnectionToken(): string {
  if (activeToken) return activeToken;
  const environment = getEnvironmentToken();
  const stored = environment
    ? null
    : getPersistedSecret(SECRET_IDS.managedConnectionToken);
  if (!environment && !stored) {
    throw new Error(
      'Connection token must be initialized and persisted before use',
    );
  }
  activeToken = environment ?? stored;
  activeSource = environment ? 'environment' : 'managed';
  if (!activeToken) throw new Error('Connection token is unavailable');
  return activeToken;
}

export async function initializeConnectionToken(): Promise<void> {
  if (!activeToken) {
    const environment = getEnvironmentToken();
    if (environment) {
      activeToken = environment;
      activeSource = 'environment';
    } else {
      // A generated token stays in memory until something outside this process
      // is given it (see `ensureConnectionTokenPersisted`): until then no one
      // holds it, so a restart can mint another without breaking anything.
      const stored = getPersistedSecret(SECRET_IDS.managedConnectionToken);
      activeToken = stored ?? getGeneratedToken();
      activeSource = 'managed';
      managedTokenPersisted = stored !== null;
    }
  }
  getDaemonAuth().setDaemonToken(getConnectionToken());
}

/**
 * Persist a generated managed token before it is handed to anything that
 * outlives this process (a copied connection command, a device credential), so
 * that it still works after a restart. A no-op for an environment token, one
 * already stored, and once done. A failed write rejects and is retried by the
 * next call; the token is not given out until it is stored.
 */
export async function ensureConnectionTokenPersisted(): Promise<void> {
  if (activeSource !== 'managed' || !activeToken || managedTokenPersisted)
    return;
  const token = activeToken;
  persistingManagedToken ??= (async () => {
    try {
      await setSecret(SECRET_IDS.managedConnectionToken, token);
      managedTokenPersisted = true;
    } finally {
      persistingManagedToken = null;
    }
  })();
  await persistingManagedToken;
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

export class InvalidAgentletConnectionOriginError extends Error {}
export class InvalidAgentletConnectionEnvFileError extends Error {}

function dotenvValue(key: string, value: string): string {
  for (const quote of ["'", '`', '"', '']) {
    if (quote && value.includes(quote)) continue;
    const line = `${key}=${quote}${value}${quote}\n`;
    if (parse(line)[key] === value) return line;
  }
  throw new InvalidAgentletConnectionEnvFileError(
    'This credential cannot be represented safely in a dotenv file; use Copy connection command instead',
  );
}

/**
 * The credential a copied command carries. A `token` is reusable; an
 * `enrollment` code works once, until `expiresAt`, and only with the
 * Server's configured public origin, which every device proof names.
 */
export type AgentletConnectionCredential =
  | { kind?: 'token'; token: string; source: ConnectionTokenSource }
  | { kind: 'enrollment'; code: string; expiresAt: string; origin: string };

export async function buildAgentletConnectionCommand(
  request: AgentletConnectionCommandRequest,
  credential: AgentletConnectionCredential = {
    token: getConnectionToken(),
    source: activeSource ?? 'generated',
  },
): Promise<AgentletConnectionCommandResponse> {
  await ensureConnectionTokenPersisted();
  const enrollment = credential.kind === 'enrollment';
  let normalizedOrigin: string;
  try {
    const browserOrigin = normalizePublicOrigin(request.origin);
    normalizedOrigin = enrollment
      ? credential.origin
      : (resolveConfiguredPublicOrigin() ?? browserOrigin);
  } catch {
    throw new InvalidAgentletConnectionOriginError(
      'Origin must be an HTTP(S) origin without a path',
    );
  }
  const origin = new URL(normalizedOrigin);
  const insecure = origin.protocol === 'http:';
  const [secretName, secret] = enrollment
    ? (['HUABU_ENROLLMENT_CODE', credential.code] as const)
    : (['HUABU_CONNECTION_TOKEN', credential.token] as const);
  let content: string;
  if (request.format === 'env-file') {
    // A one-time code has no use in a file that is meant to be kept.
    if (enrollment)
      throw new InvalidAgentletConnectionEnvFileError(
        'An enrollment code is copied only as a command',
      );
    content =
      dotenvValue('HUABU_PUBLIC_ORIGIN', normalizedOrigin) +
      dotenvValue(secretName, secret);
  } else {
    const { maxAgents } = await getExternalAgentRuntimeConfig();
    // An enrolled device restarts with the same command minus the code.
    const command = `pnpm start:daemon${enrollment ? ' --device-auth' : ''} --max-agents ${maxAgents}${reconnectDeviceOption(request.agentletId, request.shell)}`;
    const quotedOrigin = quoteConnectionShellArgument(
      normalizedOrigin,
      request.shell,
    );
    const quotedSecret = quoteConnectionShellArgument(secret, request.shell);
    content =
      request.shell === 'posix'
        ? `HUABU_PUBLIC_ORIGIN=${quotedOrigin} ${secretName}=${quotedSecret} ${command}`
        : [
            '& {',
            "  $huabuPreviousOrigin = [Environment]::GetEnvironmentVariable('HUABU_PUBLIC_ORIGIN', 'Process')",
            `  $huabuPreviousToken = [Environment]::GetEnvironmentVariable('${secretName}', 'Process')`,
            '  try {',
            `    $env:HUABU_PUBLIC_ORIGIN = ${quotedOrigin}`,
            `    $env:${secretName} = ${quotedSecret}`,
            `    ${command}`,
            '  } finally {',
            "    [Environment]::SetEnvironmentVariable('HUABU_PUBLIC_ORIGIN', $huabuPreviousOrigin, 'Process')",
            `    [Environment]::SetEnvironmentVariable('${secretName}', $huabuPreviousToken, 'Process')`,
            '  }',
            '}',
          ].join('\n');
  }
  return {
    content,
    source: enrollment ? 'managed' : credential.source,
    warnings: [
      ...(isLoopbackHostname(origin.hostname) ? (['loopback'] as const) : []),
      ...(insecure ? (['insecure'] as const) : []),
    ],
    ...(enrollment ? { expiresAt: credential.expiresAt } : {}),
  };
}

export function _resetConnectionTokenForTests(): void {
  generatedToken = null;
  activeToken = null;
  activeSource = null;
  managedTokenPersisted = false;
  persistingManagedToken = null;
}
