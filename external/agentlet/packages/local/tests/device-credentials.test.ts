import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
} from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deviceProofInput,
  type DevicePublicKey,
} from '@agentlet/protocol';
import {
  DeviceAuthorizationError,
  DeviceCredentials,
  RenewalRefusedError,
} from '../src/device-credentials.js';
import type { DeviceCredentialVault } from '../src/credential-vault.js';

const ORIGIN = 'https://host.example';
const AGENTLET_ID = '7f8f6d63-4b8c-4b1e-9a43-2a7a6f2f0c11';
const digest = (text: string) =>
  createHash('sha256').update(text).digest('base64url');
const code = () => randomBytes(32).toString('base64url');

/** Synthetic record store standing in for the OS keyring. */
class MemoryVault implements DeviceCredentialVault {
  readonly label = 'test vault';
  value: string | null = null;
  writes = 0;
  failWrites = false;
  private queue: Promise<unknown> = Promise.resolve();
  /** Shared by every DeviceCredentials using this vault, like a real lock. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }
  async read() {
    return this.value;
  }
  async write(value: string | null) {
    if (this.failWrites) throw new Error('vault write failed');
    this.writes++;
    this.value = value;
  }
}

interface Generation {
  id: string;
  key: DevicePublicKey;
  refresh: string;
  previous: string | null;
  operationId: string | null;
  receipt: { refresh: string; access: string; expiresAt: string } | null;
  revoked: boolean;
}

/**
 * Minimal host that keeps the renewal rules the device depends on: proofs
 * verified with the enrolled key, single-use challenges, rotation, exact
 * recovery of the immediate predecessor with the same operation, and
 * revocation on any other reuse. Responses can be dropped after commit.
 */
class FakeHost {
  codes = new Set<string>();
  generations = new Map<string, Generation>();
  challenges = new Map<string, string>();
  clock = 1_000_000;
  accessSeconds = 600;
  dropNextResponse: string | null = null;
  refuseTokens = 0;
  calls: string[] = [];

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const route = url.pathname.replace('/api/agentlet/', '');
    this.calls.push(route);
    expect(new Headers(init?.headers).get('origin')).toBe(ORIGIN);
    const body = JSON.parse(String(init?.body));
    const reply = (status: number, json?: unknown) =>
      new Response(json === undefined ? null : JSON.stringify(json), {
        status,
      });
    let result: Response;
    if (route === 'enrollments') result = this.redeem(body, reply);
    else if (route === 'challenge') {
      const generation = this.generations.get(body.enrollmentId);
      if (!generation || generation.revoked) result = reply(401);
      else {
        const nonce = randomBytes(32).toString('base64url');
        this.challenges.set(nonce, generation.id);
        result = reply(200, { nonce });
      }
    } else result = this.refresh(body, reply);
    if (this.dropNextResponse === route) {
      this.dropNextResponse = null;
      throw new TypeError('fetch failed: connection reset');
    }
    return result;
  };

  private verify(key: DevicePublicKey, text: string, signature: string) {
    return verify(
      'sha256',
      Buffer.from(text),
      { key: createPublicKey({ key: { ...key }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    );
  }

  private issue(generation: Generation) {
    const access = `access.${generation.id}.${this.clock}`;
    const expiresAt = new Date(
      (this.clock + this.accessSeconds) * 1000,
    ).toISOString();
    return { access, expiresAt };
  }

  private redeem(body: any, reply: (s: number, j?: unknown) => Response) {
    const jkt = digest(
      JSON.stringify({
        crv: 'P-256',
        kty: 'EC',
        x: body.publicKey.x,
        y: body.publicKey.y,
      }),
    );
    if (
      !this.codes.has(body.code) ||
      !this.verify(
        body.publicKey,
        deviceProofInput('enroll', ORIGIN, digest(body.code), AGENTLET_ID, jkt),
        body.proof,
      )
    )
      return reply(401);
    this.codes.delete(body.code);
    for (const old of this.generations.values()) old.revoked = true;
    const generation: Generation = {
      id: randomUUID(),
      key: body.publicKey,
      refresh: `refresh.${randomUUID()}`,
      previous: null,
      operationId: null,
      receipt: null,
      revoked: false,
    };
    this.generations.set(generation.id, generation);
    const { access, expiresAt } = this.issue(generation);
    return reply(200, {
      enrollmentId: generation.id,
      accessToken: access,
      refreshToken: generation.refresh,
      expiresAt,
    });
  }

  private refresh(body: any, reply: (s: number, j?: unknown) => Response) {
    const id = this.challenges.get(body.nonce);
    const generation = id ? this.generations.get(id) : undefined;
    if (!generation || generation.revoked) return reply(401);
    if (
      !this.verify(
        generation.key,
        deviceProofInput(
          'refresh',
          ORIGIN,
          body.nonce,
          digest(body.refreshToken),
          AGENTLET_ID,
          body.operationId,
        ),
        body.proof,
      )
    )
      return reply(401);
    this.challenges.delete(body.nonce);
    if (this.refuseTokens > 0) {
      this.refuseTokens--;
      return reply(401);
    }
    if (body.refreshToken === generation.refresh) {
      const { access, expiresAt } = this.issue(generation);
      generation.previous = generation.refresh;
      generation.operationId = body.operationId;
      generation.refresh = `refresh.${randomUUID()}`;
      generation.receipt = {
        refresh: generation.refresh,
        access,
        expiresAt,
      };
      return reply(200, {
        enrollmentId: generation.id,
        accessToken: access,
        refreshToken: generation.refresh,
        expiresAt,
      });
    }
    if (
      body.refreshToken === generation.previous &&
      body.operationId === generation.operationId &&
      generation.receipt
    )
      return reply(200, {
        enrollmentId: generation.id,
        accessToken: generation.receipt.access,
        refreshToken: generation.receipt.refresh,
        expiresAt: generation.receipt.expiresAt,
      });
    generation.revoked = true;
    return reply(401);
  }
}

let dir: string;
let host: FakeHost;
let vault: MemoryVault;

function device(overrides: { vault?: DeviceCredentialVault } = {}) {
  return new DeviceCredentials({
    enrollmentUrl: `${ORIGIN}/api/agentlet`,
    agentletId: AGENTLET_ID,
    vault: overrides.vault ?? vault,
    fetch: host.fetch,
    now: () => host.clock * 1000,
  });
}

function stored() {
  return JSON.parse(vault.value!);
}

async function enrolled() {
  const issued = code();
  host.codes.add(issued);
  const credentials = device();
  await credentials.prepare(issued);
  return credentials;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentlet-credentials-'));
  host = new FakeHost();
  vault = new MemoryVault();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('DeviceCredentials', () => {
  it('enrolls with a new key and keeps secrets out of the record keys', async () => {
    const credentials = await enrolled();
    const record = stored();
    expect(record).toMatchObject({
      version: 1,
      origin: ORIGIN,
      agentletId: AGENTLET_ID,
      enrollment: { pendingOperationId: null },
    });
    expect(record.pendingEnrollment).toBeUndefined();
    expect(record.key.d).toBeTruthy();
    const access = await credentials.access();
    expect(access.enrollmentId).toBe(record.enrollment.id);
    expect(host.calls).toEqual(['enrollments']);
  });

  it('refuses to start without an enrollment', async () => {
    await expect(device().prepare()).rejects.toBeInstanceOf(
      DeviceAuthorizationError,
    );
  });

  it('recovers a redemption whose response was lost, with the same key', async () => {
    const issued = code();
    host.codes.add(issued);
    host.dropNextResponse = 'enrollments';
    // The host also replays a consumed code to the same key for a short time;
    // model that by keeping the code valid for the retry.
    const replay = host.codes;
    await expect(device().prepare(issued)).rejects.toThrow(/Could not reach/);
    const pending = stored().pendingEnrollment;
    expect(pending.code).toBe(issued);
    replay.add(issued);
    // A restarted process without the code finishes the saved redemption.
    await device().prepare();
    expect(stored().pendingEnrollment).toBeUndefined();
    expect(stored().key).toEqual(pending.key);
  });

  it('forgets a refused enrollment code', async () => {
    await expect(device().prepare(code())).rejects.toBeInstanceOf(
      DeviceAuthorizationError,
    );
    expect(stored().pendingEnrollment).toBeUndefined();
  });

  it('shares one renewal among concurrent sockets', async () => {
    const credentials = await enrolled();
    host.clock += 560;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => credentials.access()),
    );
    expect(host.calls.filter((call) => call === 'token')).toHaveLength(1);
    expect(new Set(results.map((access) => access.refreshToken)).size).toBe(1);
  });

  it('rereads the record under the lock so another process never reuses a rotated token', async () => {
    const first = await enrolled();
    const second = device();
    await second.prepare();
    host.clock += 560;
    await first.access();
    // `second` still holds the old pair in memory; it must adopt, not renew.
    const adopted = await second.access();
    expect(adopted.refreshToken).toBe(stored().enrollment.refreshToken);
    expect(host.calls.filter((call) => call === 'token')).toHaveLength(1);
    expect([...host.generations.values()][0]!.revoked).toBe(false);
  });

  it('saves the operation before sending and recovers a lost renewal exactly', async () => {
    await enrolled();
    host.clock += 560;
    host.dropNextResponse = 'token';
    const predecessor = stored().enrollment.refreshToken;
    await expect(device().access()).rejects.toThrow(/Could not reach/);
    const saved = stored().enrollment;
    expect(saved.refreshToken).toBe(predecessor);
    expect(saved.pendingOperationId).toMatch(/^[0-9a-f-]{36}$/);
    // A new process (the old one died before saving) retries the same operation.
    const generation = [...host.generations.values()][0]!;
    const committed = generation.receipt!;
    const recovered = await device().access();
    expect(recovered.refreshToken).toBe(committed.refresh);
    expect(recovered.accessToken).toBe(committed.access);
    expect(stored().enrollment.pendingOperationId).toBeNull();
    expect(generation.revoked).toBe(false);
  });

  it('rotates a recovered refresh credential whose access already expired', async () => {
    await enrolled();
    host.clock += 560;
    host.dropNextResponse = 'token';
    await expect(device().access()).rejects.toThrow();
    // Offline long past the recovered access expiry.
    host.clock += 90 * 24 * 3600;
    const access = await device().access();
    expect(access.expiresAt).toBeGreaterThan(host.clock * 1000);
    expect(host.calls.filter((call) => call === 'token')).toHaveLength(3);
    expect([...host.generations.values()][0]!.revoked).toBe(false);
  });

  it('stops at once when the generation is no longer challenged', async () => {
    const credentials = await enrolled();
    [...host.generations.values()][0]!.revoked = true;
    host.clock += 560;
    await expect(credentials.access()).rejects.toBeInstanceOf(
      DeviceAuthorizationError,
    );
  });

  it('retries a refused renewal with the same operation, then stops', async () => {
    const credentials = await enrolled();
    host.clock += 560;
    host.refuseTokens = 3;
    await expect(credentials.access()).rejects.toBeInstanceOf(
      RenewalRefusedError,
    );
    const operation = stored().enrollment.pendingOperationId;
    await expect(credentials.access()).rejects.toBeInstanceOf(
      RenewalRefusedError,
    );
    expect(stored().enrollment.pendingOperationId).toBe(operation);
    await expect(credentials.access()).rejects.toBeInstanceOf(
      DeviceAuthorizationError,
    );
  });

  it('renews after a refused hello even while access looks valid', async () => {
    const credentials = await enrolled();
    const before = await credentials.access();
    credentials.refused(before);
    const after = await credentials.access();
    expect(after.refreshToken).not.toBe(before.refreshToken);
  });

  it('does not send a request it could not save first', async () => {
    const credentials = await enrolled();
    host.clock += 560;
    vault.failWrites = true;
    await expect(credentials.access()).rejects.toThrow(/vault write failed/);
    expect(host.calls).toEqual(['enrollments']);
  });

  it('signs hellos that bind the nonce, role, session and access token', async () => {
    const credentials = await enrolled();
    const access = await credentials.access();
    const auth = credentials.helloAuth(access, 'nonce-1', 'session', 'sess-9');
    const key = [...host.generations.values()][0]!.key;
    const signed = (nonce: string, role: string, session: string) =>
      verify(
        'sha256',
        Buffer.from(
          deviceProofInput(
            'hello',
            ORIGIN,
            nonce,
            digest(access.accessToken),
            role as 'session',
            AGENTLET_ID,
            session,
          ),
        ),
        { key: createPublicKey({ key: { ...key }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
        Buffer.from(auth.signature, 'base64url'),
      );
    expect(auth.scheme).toBe('es256-p256-v1');
    expect(auth.accessToken).toBe(access.accessToken);
    expect(signed('nonce-1', 'session', 'sess-9')).toBe(true);
    expect(signed('nonce-2', 'session', 'sess-9')).toBe(false);
    expect(signed('nonce-1', 'agentlet', '')).toBe(false);
    expect(signed('nonce-1', 'session', 'sess-8')).toBe(false);
  });

  it('rejects a record that belongs to another host', async () => {
    await enrolled();
    const other = new DeviceCredentials({
      enrollmentUrl: 'https://other.example/api/agentlet',
      agentletId: AGENTLET_ID,
      vault,
      fetch: host.fetch,
    });
    await expect(other.prepare()).rejects.toBeInstanceOf(
      DeviceAuthorizationError,
    );
  });

  it('requires https unless explicitly insecure', () => {
    expect(
      () =>
        new DeviceCredentials({
          enrollmentUrl: 'http://host.example/api/agentlet',
          agentletId: AGENTLET_ID,
          vault,
        }),
    ).toThrow(/https/);
  });

  it('stops instead of retrying a request the host rejects as malformed', async () => {
    const credentials = await enrolled();
    host.clock += 560;
    const fetch400: typeof fetch = async () => new Response(null, { status: 400 });
    const malformed = new DeviceCredentials({
      enrollmentUrl: `${ORIGIN}/api/agentlet`,
      agentletId: AGENTLET_ID,
      vault,
      fetch: fetch400,
      now: () => host.clock * 1000,
    });
    void credentials;
    await expect(malformed.access()).rejects.toBeInstanceOf(
      DeviceAuthorizationError,
    );
  });

  it('accepts only device IDs the host can enroll', () => {
    const make = (agentletId: string) =>
      new DeviceCredentials({
        enrollmentUrl: `${ORIGIN}/api/agentlet`,
        agentletId,
        vault,
      });
    expect(() => make('x'.repeat(256))).not.toThrow();
    expect(() => make('x'.repeat(257))).toThrow(/1 to 256/);
  });
});
