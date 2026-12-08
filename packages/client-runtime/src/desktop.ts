// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  agentletConnectionCredentialsSchema,
  enrollmentCodeResponse,
  externalAgentRuntimeConfigSchema,
} from '@huabu/shared';

export {
  buildDaemonChildEnv,
  buildEnrolledDaemonChildEnv,
  buildHuabuBootstrapEnv,
  resolveRuntimeArtifacts,
} from './bootstrap.js';

export async function readDesktopDeviceInfo(
  daemonEntry: string,
): Promise<{ agentletId: string; displayName: string; version: string }> {
  const identity: { resolveDeviceIdentity(): unknown; version: unknown } =
    await import(
      pathToFileURL(join(dirname(daemonEntry), 'device-info.js')).href
    );
  const agentletId = identity.resolveDeviceIdentity();
  if (typeof agentletId !== 'string' || !agentletId.trim()) {
    throw new Error('The local runtime returned an invalid device identity.');
  }
  if (typeof identity.version !== 'string' || !identity.version.trim()) {
    throw new Error('The local runtime returned an invalid device version.');
  }
  return {
    agentletId,
    displayName: `${hostname()}: ${process.platform} ${process.arch}`,
    version: identity.version,
  };
}

export async function fetchDesktopAgentCredential(
  origin: string,
  fetchImpl: typeof fetch,
): Promise<readonly [token: string, maxAgents: number]> {
  const response = await fetchImpl(
    new URL('/api/acp/connection-credentials', origin),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: new URL(origin).origin,
      },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    throw new Error(
      `Device authorization failed (HTTP ${response.status}). Sign in to the server and try again.`,
    );
  }
  const parsed = agentletConnectionCredentialsSchema.safeParse(
    await response.json(),
  );
  if (!parsed.success) {
    throw new Error(
      'The server returned invalid device connection credentials.',
    );
  }
  return [parsed.data.token, parsed.data.maxAgents];
}

/**
 * Ask the signed-in Server for a one-time code that enrolls this desktop's
 * own device ID, with the agent limit to start it with. Returns null when the
 * Server does not enroll devices, so the caller can use the reusable
 * credential instead.
 */
export async function fetchDesktopEnrollment(
  origin: string,
  agentletId: string,
  fetchImpl: typeof fetch,
): Promise<{ code: string; maxAgents: number } | null> {
  const serverOrigin = new URL(origin).origin;
  const request = (path: string, init: RequestInit) =>
    fetchImpl(new URL(path, serverOrigin), {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Origin: serverOrigin,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  const issued = await request('/api/agentlet/enrollment-codes', {
    method: 'POST',
    body: JSON.stringify({ agentletId }),
  });
  if (issued.status === 404) {
    await issued.body?.cancel();
    return null;
  }
  if (!issued.ok) {
    await issued.body?.cancel();
    throw new Error(
      `Device authorization failed (HTTP ${issued.status}). Sign in to the server and try again.`,
    );
  }
  const code = enrollmentCodeResponse.safeParse(await issued.json());
  if (!code.success)
    throw new Error('The server returned an invalid device enrollment code.');
  const config = await request('/api/acp/runtime-config', { method: 'GET' });
  const limits = externalAgentRuntimeConfigSchema.safeParse(
    config.ok ? await config.json() : null,
  );
  if (!limits.success)
    throw new Error(
      `Device authorization failed (HTTP ${config.status}). Sign in to the server and try again.`,
    );
  return { code: code.data.code, maxAgents: limits.data.maxAgents };
}
