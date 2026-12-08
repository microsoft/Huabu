// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  agentletConnectionCredentialsSchema,
  enrollmentCodeResponse,
  enrollmentListSchema,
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
  // Proofs name the Server's public origin, and the device dials the host
  // it signs for. Desktop keeps its signed-in session on the address it was
  // given, so an alias cannot enroll; nothing is sent to the other origin.
  if (code.data.origin !== serverOrigin)
    throw new Error(
      `This server enrolls devices only at its public address ${code.data.origin}. Connect Huabu Desktop to ${code.data.origin} to connect this device.`,
    );
  return {
    code: code.data.code,
    maxAgents: await fetchDesktopAgentLimit(origin, fetchImpl),
  };
}

/** The signed-in person's agent limit, to start an enrolled device with. */
export async function fetchDesktopAgentLimit(
  origin: string,
  fetchImpl: typeof fetch,
): Promise<number> {
  const serverOrigin = new URL(origin).origin;
  const config = await fetchImpl(
    new URL('/api/acp/runtime-config', serverOrigin),
    {
      method: 'GET',
      headers: { Origin: serverOrigin },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    },
  );
  const limits = externalAgentRuntimeConfigSchema.safeParse(
    config.ok ? await config.json() : null,
  );
  if (!limits.success)
    throw new Error(
      `Device authorization failed (HTTP ${config.status}). Sign in to the server and try again.`,
    );
  return limits.data.maxAgents;
}

/**
 * Whether the signed-in member may resume this device's saved enrollment
 * record, `recordText` being what the Agentlet worker saved. Only the
 * member's own enrollment list decides: the record's generation must be one
 * of theirs, or, for a first redemption that never finished, they must
 * already have a generation for this device ID (device ownership never
 * changes). Anything else, including a list that cannot be read, is false
 * so the record is kept and nothing starts.
 */
export async function desktopRecordBelongsToMember(
  origin: string,
  recordText: string,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  let record: {
    agentletId?: unknown;
    enrollment?: { id?: unknown };
    pendingEnrollment?: unknown;
  };
  try {
    record = JSON.parse(recordText) as typeof record;
  } catch {
    return false;
  }
  const serverOrigin = new URL(origin).origin;
  let list;
  try {
    const response = await fetchImpl(
      new URL('/api/agentlet/enrollments', serverOrigin),
      {
        method: 'GET',
        headers: { Origin: serverOrigin },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      },
    );
    list = enrollmentListSchema.safeParse(
      response.ok ? await response.json() : null,
    );
  } catch {
    return false;
  }
  if (!list.success) return false;
  const enrollmentId = record.enrollment?.id;
  if (typeof enrollmentId === 'string')
    return list.data.some((entry) => entry.enrollmentId === enrollmentId);
  return (
    !!record.pendingEnrollment &&
    typeof record.agentletId === 'string' &&
    list.data.some((entry) => entry.agentletId === record.agentletId)
  );
}
