// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  agentletConnectionCredentialsSchema,
  enrollmentCodeResponse,
  enrollmentListSchema,
  externalAgentRuntimeConfigSchema,
  identityResponseSchema,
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
/**
 * Who an issued but unredeemed first enrollment code belongs to. Desktop
 * saves it in its protected store before the worker can save the code, so
 * an interrupted first enrollment resumes only for the same signed-in
 * principal. It carries no secret.
 */
export interface DesktopEnrollmentIssuer {
  /** The principal the Server issued the code to, named by the issuing
   * response itself (not by a separate identity read). */
  principalId: string;
  /** SHA-256 of the code, base64url: ties this entry to one issuance. */
  codeDigest: string;
  /** The code's expiry the Server reported, ISO UTC. */
  expiresAt: string;
}

/** SHA-256 of an enrollment code, base64url, as {@link DesktopEnrollmentIssuer} keeps it. */
export function enrollmentCodeDigest(code: string): string {
  return createHash('sha256').update(code).digest('base64url');
}

export async function fetchDesktopEnrollment(
  origin: string,
  agentletId: string,
  fetchImpl: typeof fetch,
): Promise<{
  code: string;
  maxAgents: number;
  issuer: DesktopEnrollmentIssuer;
} | null> {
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
    issuer: {
      principalId: code.data.principalId,
      codeDigest: enrollmentCodeDigest(code.data.code),
      expiresAt: code.data.expiresAt,
    },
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
 * What an explicit Connect may do with this device's saved enrollment
 * record, `recordText` being what the Agentlet worker saved:
 * - `resume`: it is the signed-in member's own, so start from it (no code).
 * - `enroll`: it holds nothing to resume, so request a new code.
 * - `discard`: an unredeemed first code that cannot be resumed here and
 *   that no one can still use: issued by an older Desktop that recorded no
 *   issuer, or already expired. It may be removed after the person confirms.
 * - `refuse`: another member's, or ownership cannot be checked. Nothing may
 *   change and nothing starts.
 *
 * A record with an enrollment generation belongs to the member whose own
 * list shows that generation. An unredeemed first code has no generation
 * yet; it belongs to the principal it was issued to, as `issuerText` (a
 * saved {@link DesktopEnrollmentIssuer}) records for that very code, and
 * that principal must be the one the Server reports as signed in now.
 */
export type DesktopRecordDecision = 'resume' | 'enroll' | 'discard' | 'refuse';

export async function desktopRecordDecision(
  origin: string,
  recordText: string,
  issuerText: string | null,
  fetchImpl: typeof fetch,
  now: () => number = Date.now,
): Promise<DesktopRecordDecision> {
  let record: {
    enrollment?: { id?: unknown };
    pendingEnrollment?: { code?: unknown };
  };
  try {
    record = JSON.parse(recordText) as typeof record;
  } catch {
    return 'refuse';
  }
  if (!record || typeof record !== 'object') return 'refuse';
  const serverOrigin = new URL(origin).origin;
  const read = async <T>(
    path: string,
    schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  ): Promise<T | null> => {
    try {
      const response = await fetchImpl(new URL(path, serverOrigin), {
        method: 'GET',
        headers: { Origin: serverOrigin },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      const parsed = schema.safeParse(
        response.ok ? await response.json() : null,
      );
      return parsed.success ? (parsed.data as T) : null;
    } catch {
      return null;
    }
  };
  const enrollmentId = record.enrollment?.id;
  if (enrollmentId !== undefined) {
    if (typeof enrollmentId !== 'string') return 'refuse';
    const list = await read('/api/agentlet/enrollments', enrollmentListSchema);
    return list?.some((entry) => entry.enrollmentId === enrollmentId)
      ? 'resume'
      : 'refuse';
  }
  const code = record.pendingEnrollment?.code;
  if (code === undefined) return record.pendingEnrollment ? 'refuse' : 'enroll';
  if (typeof code !== 'string') return 'refuse';
  const issuer = parseIssuer(issuerText);
  if (!issuer || issuer.codeDigest !== enrollmentCodeDigest(code))
    return 'discard';
  const identity = await read('/api/identity', identityResponseSchema);
  if (!identity) return 'refuse';
  if (identity.principal.principalId === issuer.principalId) return 'resume';
  return Date.parse(issuer.expiresAt) <= now() ? 'discard' : 'refuse';
}

function parseIssuer(text: string | null): DesktopEnrollmentIssuer | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as Partial<DesktopEnrollmentIssuer>;
    return typeof value.principalId === 'string' &&
      value.principalId &&
      typeof value.codeDigest === 'string' &&
      typeof value.expiresAt === 'string' &&
      !Number.isNaN(Date.parse(value.expiresAt))
      ? (value as DesktopEnrollmentIssuer)
      : null;
  } catch {
    return null;
  }
}
