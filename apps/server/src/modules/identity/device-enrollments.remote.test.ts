// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

import { mountAgentletGateway } from '@agenetes/agentlet-host';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, inject, it, vi } from 'vitest';

import {
  enrollmentKeySchema,
  enrollmentListSchema,
  enrollmentProofInput,
  enrollmentTokensSchema,
} from '@huabu/shared';

import * as credentials from './agent-credentials.js';
import {
  agentletOwner,
  authenticateUserAgentlet,
  ownDeviceCredential,
  resetAgentCredentials,
} from './agent-credentials.js';
import { DeviceEnrollments } from './device-enrollments.js';
import { digest, thumbprint } from './enrollment-crypto.js';
import { openPersonalSettings, useCaller } from './personal-settings.js';
import { UNRESTRICTED_ACCESS } from './service.js';
import { getConnectionToken } from '../../connection-token.js';
import { mountTestWorkspace } from '../storage/testing.js';
import { registerWorkspaceRequiredGuard } from '../workspace-required.js';

import { createIdentity, registerIdentity } from './index.js';

import type { IdentityService } from './service.js';
import type { AgentletHelloContext } from '@agenetes/agentlet-host';

const origin = 'https://enrollment.example';
const members = new Set(['alice', 'bob']);
function identity(principalId: string) {
  return {
    principal: { principalId, kind: 'user' as const },
    member: members.has(principalId),
    owner: principalId === 'bob',
    access: UNRESTRICTED_ACCESS,
  };
}
const service: IdentityService = {
  provider: 'bubble',
  challenge: 'Bearer',
  resolvePrincipal: async (id) => identity(id),
  authenticate: async ({ authorization }) =>
    authorization ? identity(authorization.slice(7)) : null,
};
const alice = { authorization: 'Bearer alice' };
const bob = { authorization: 'Bearer bob' };
const url = inject('postgresUrl');
const sql = new Pool({ connectionString: url });
const app = Fastify();
const store = new DeviceEnrollments(url, origin, service);
const verifyHello = authenticateUserAgentlet(service, store);
let afterDecision: (() => void) | undefined;
let address: string;
let workspace: Awaited<ReturnType<typeof mountTestWorkspace>>;
let gateway: ReturnType<typeof mountAgentletGateway>;

beforeAll(async () => {
  vi.stubEnv('HUABU_CONNECTION_TOKEN', 'test-enrollment-secret');
  workspace = await mountTestWorkspace({
    structured: { kind: 'disk' },
    blobs: { kind: 'disk' },
  });
  // A fresh Bubble without a public origin and a local host never enroll.
  const env = { HUABU_IDENTITY_PROVIDER: 'bubble', HUABU_POSTGRES_URL: url };
  expect(createIdentity(env).enrollments).toBeUndefined();
  expect(
    createIdentity({ HUABU_PUBLIC_ORIGIN: origin }).enrollments,
  ).toBeUndefined();
  const off = Fastify();
  registerIdentity(off, { service, getConnectionToken });
  for (const [method, path] of [
    ['GET', 'enrollments'],
    ['POST', 'enrollments'],
    ['POST', 'enrollment-codes'],
    ['POST', 'challenge'],
    ['POST', 'token'],
    ['DELETE', 'enrollments/' + randomUUID()],
  ] as const) {
    expect(
      (
        await off.inject({
          method,
          url: '/api/agentlet/' + path,
          headers: alice,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await off.inject({ method, url: '/api/agentlet/' + path })).statusCode,
    ).toBe(404);
  }
  const enrollmentTables = await sql.query(`SELECT tablename FROM pg_tables
    WHERE schemaname='huabu_identity' AND tablename IN ('agentlet_enrollments','agentlet_enrollment_codes','agentlet_refresh_challenges')`);
  expect(enrollmentTables.rows).toEqual([]);
  await off.close();
  registerIdentity(app, { service, getConnectionToken, enrollments: store });
  registerWorkspaceRequiredGuard(app);
  app.get('/api/rfs/w/:workspaceId/:canvasId/probe', async () => true);
  app.get('/resource', async () => true);
  app.get(
    '/bubble/test',
    { config: { identity: 'route-owned' } },
    async () => true,
  );
  gateway = mountAgentletGateway(app, {
    enableDeviceEnrollment: true,
    authenticate: async (...args) => {
      const result = await verifyHello(...args);
      afterDecision?.();
      return result;
    },
  });
  address = (await app.listen({ host: '127.0.0.1', port: 0 })).replace(
    'http:',
    'ws:',
  );
});
afterAll(async () => {
  await app.close();
  await sql.end();
  await workspace?.close();
  vi.unstubAllEnvs();
});

function keyPair() {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = enrollmentKeySchema.parse(
    keys.publicKey.export({ format: 'jwk' }),
  );
  return {
    publicKey,
    sign: (input: string) =>
      sign('sha256', Buffer.from(input), {
        key: keys.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
  };
}
type Key = ReturnType<typeof keyPair>;
function redemption(id: string, code: string, key: Key) {
  return {
    code,
    agentletId: id,
    publicKey: key.publicKey,
    proof: key.sign(
      enrollmentProofInput(
        'enroll',
        origin,
        digest(code),
        id,
        thumbprint(key.publicKey),
      ),
    ),
  };
}
async function enroll(id: string, key = keyPair()) {
  const code = (await store.issueCode('alice', id)).code;
  return { id, key, tokens: await store.redeem(redemption(id, code, key)) };
}
type Device = Awaited<ReturnType<typeof enroll>>;
function hello(
  d: Device,
  role: 'agentlet' | 'session',
  nonce: string,
  sessionId = role === 'session' ? 's1' : '',
): AgentletHelloContext {
  const accessToken = d.tokens.accessToken;
  return {
    role,
    nonce,
    sessionId,
    auth: {
      scheme: 'es256-p256-v1',
      accessToken,
      signature: d.key.sign(
        enrollmentProofInput(
          'hello',
          origin,
          nonce,
          digest(accessToken),
          role,
          d.id,
          sessionId,
        ),
      ),
    },
  };
}
async function connect(d: Device, role: 'agentlet' | 'session') {
  const socket = new WebSocket(address + '/api/acp/agent?auth=v2&role=' + role);
  return new Promise<WebSocket>((resolve, reject) => {
    socket.onerror = () => reject(new Error('WebSocket failed'));
    socket.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.method === 'agentlet/challenge') {
        const { auth } = hello(d, role, msg.params.nonce);
        const params =
          role === 'agentlet'
            ? { agentletId: d.id, agentletProfile: {}, auth }
            : { sessionId: 's1', sessionProfile: { agentletId: d.id }, auth };
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: role === 'agentlet' ? 'agentlet/hello' : 'agent/hello',
            params,
          }),
        );
      } else if (msg.result) resolve(socket);
      else if (msg.error) reject(new Error(msg.error.message));
    };
  });
}
async function refreshRequest(
  d: Device,
  operationId: string,
  refreshToken = d.tokens.refreshToken,
  key = d.key,
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/agentlet/challenge',
    payload: { enrollmentId: d.tokens.enrollmentId },
  });
  expect(response.statusCode).toBe(200);
  const nonce: string = response.json().nonce;
  return {
    nonce,
    refreshToken,
    operationId,
    proof: key.sign(
      enrollmentProofInput(
        'refresh',
        origin,
        nonce,
        digest(refreshToken),
        d.id,
        operationId,
      ),
    ),
  };
}

it('recovers one code and refresh operation across lost responses and a fresh service instance', async () => {
  const id = 'receipt-device',
    key = keyPair();
  const issued = await app.inject({
    method: 'POST',
    url: '/api/agentlet/enrollment-codes',
    headers: alice,
    payload: { agentletId: id },
  });
  expect(issued.statusCode).toBe(200);
  expect(issued.headers['cache-control']).toBe('no-store');
  // The response names the authenticated principal the code belongs to.
  expect(issued.json().principalId).toBe('alice');
  const code = issued.json().code;
  expect(
    (
      await sql.query(
        'SELECT code_hash FROM huabu_identity.agentlet_enrollment_codes WHERE agentlet_id=$1',
        [id],
      )
    ).rows,
  ).toEqual([{ code_hash: digest(code) }]);
  await expect(
    store.redeem(redemption('wrong-id', code, key)),
  ).rejects.toThrow();
  const body = redemption(id, code, key);
  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      app.inject({
        method: 'POST',
        url: '/api/agentlet/enrollments',
        payload: body,
      }),
    ),
  );
  const tokens = responses.map((r) => enrollmentTokensSchema.parse(r.json()));
  for (const token of tokens) expect(token).toEqual(tokens[0]);
  const d = { id, key, tokens: tokens[0] };
  expect(await agentletOwner(id)).toBe('alice');
  expect(
    (await store.list('alice')).filter((e) => e.agentletId === id),
  ).toHaveLength(1);
  await expect(store.redeem(redemption(id, code, keyPair()))).rejects.toThrow();
  const restarted = new DeviceEnrollments(url, origin, service);
  try {
    await restarted.initialize();
    expect(await restarted.redeem(body)).toEqual(d.tokens);
    const operationId = randomUUID();
    const requests = await Promise.all(
      Array.from({ length: 20 }, () => refreshRequest(d, operationId)),
    );
    const replies = await Promise.all(
      requests.map(async (r, i) => {
        if (i % 2) return restarted.refresh(r);
        const response = await app.inject({
          method: 'POST',
          url: '/api/agentlet/token',
          payload: r,
        });
        expect(response.statusCode).toBe(200);
        return enrollmentTokensSchema.parse(response.json());
      }),
    );
    for (const reply of replies) expect(reply).toEqual(replies[0]);
    expect(replies[0].refreshToken).not.toBe(d.tokens.refreshToken);
    expect(
      await restarted.refresh(
        await refreshRequest(d, operationId.toUpperCase()),
      ),
    ).toEqual(replies[0]);
    await expect(restarted.refresh(requests[0])).rejects.toThrow();
    await expect(restarted.redeem(body)).rejects.toThrow();
    expect(
      await restarted.refresh(await refreshRequest(d, operationId)),
    ).toEqual(replies[0]);
    // Same operation ID used again on the current predecessor must rotate it.
    const next = await restarted.refresh(
      await refreshRequest(d, operationId, replies[0].refreshToken),
    );
    expect(next.refreshToken).not.toBe(replies[0].refreshToken);
    await expect(
      store.refresh(
        await refreshRequest(d, operationId, d.tokens.refreshToken, keyPair()),
      ),
    ).rejects.toThrow();
    expect(await store.active(d.tokens.enrollmentId)).toBeDefined();
    await expect(
      store.refresh(await refreshRequest(d, operationId)),
    ).rejects.toThrow();
    expect(await store.active(d.tokens.enrollmentId)).toBeUndefined();
  } finally {
    await restarted.close();
  }
});

it('recovers the exact rotation response after months offline and renews with the recovered successor', async () => {
  const d = await enroll('offline-retry');
  const op = randomUUID();
  const firstRotation = await refreshRequest(d, op);
  // Give only this first rotation a historical timestamp before the server
  // signs the access token, so the exact original pair can be checked later.
  await sql.query(`
    CREATE FUNCTION huabu_identity.date_test_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.issued_at := NEW.issued_at - interval '90 days'; RETURN NEW; END $$;
    CREATE TRIGGER date_test_rotation BEFORE UPDATE OF issued_at ON huabu_identity.agentlet_enrollments
    FOR EACH ROW WHEN (OLD.agentlet_id='offline-retry' AND OLD.operation_id IS NULL)
    EXECUTE FUNCTION huabu_identity.date_test_rotation();
  `);
  const original = await store
    .refresh(firstRotation)
    .finally(() =>
      sql.query('DROP FUNCTION huabu_identity.date_test_rotation() CASCADE'),
    );
  expect(Date.parse(original.expiresAt)).toBeLessThan(Date.now());
  const stale = await refreshRequest(d, op);
  await sql.query(
    "UPDATE huabu_identity.agentlet_refresh_challenges SET expires_at=now()-interval '1 second' WHERE nonce=$1",
    [stale.nonce],
  );
  await store.pruneExpired();
  await expect(store.refresh(stale)).rejects.toThrow();
  const recovered = await store.refresh(await refreshRequest(d, op));
  expect(recovered).toEqual(original);
  await expect(
    connect({ ...d, tokens: recovered }, 'agentlet'),
  ).rejects.toThrow();
  const renewed = await store.refresh(
    await refreshRequest(d, randomUUID(), recovered.refreshToken),
  );
  expect(renewed.refreshToken).not.toBe(recovered.refreshToken);
  const socket = await connect({ ...d, tokens: renewed }, 'agentlet');
  // A subsequent rotation has now superseded even this exact operation.
  await expect(store.refresh(await refreshRequest(d, op))).rejects.toThrow();
  await vi.waitFor(() => expect(socket.readyState).toBe(3));
});

it('prunes the initial code receipt after sixty seconds', async () => {
  const id = 'expired-receipt';
  const { code } = await store.issueCode('alice', id);
  const body = redemption(id, code, keyPair());
  const initial = await store.redeem(body);
  await sql.query(
    "UPDATE huabu_identity.agentlet_enrollments SET issued_at=now()-interval '61 seconds' WHERE id=$1",
    [initial.enrollmentId],
  );
  await store.pruneExpired();
  const { rows } = await sql.query(
    'SELECT sealed_successor FROM huabu_identity.agentlet_enrollments WHERE id=$1',
    [initial.enrollmentId],
  );
  expect(rows).toEqual([{ sealed_successor: null }]);
  await expect(store.redeem(body)).rejects.toThrow();
});

it('requires a challenge for the correct enrollment and a matching predecessor operation', async () => {
  const d = await enroll('op-bound'),
    sibling = await enroll('op-sibling');
  const op = randomUUID();
  await store.refresh(await refreshRequest(d, op));
  // The key really signed this request, but the challenge belongs to its sibling.
  const { nonce } = await store.challenge(sibling.tokens.enrollmentId);
  const wrongOp = randomUUID();
  const refreshToken = d.tokens.refreshToken;
  await expect(
    store.refresh({
      nonce,
      refreshToken,
      operationId: wrongOp,
      proof: d.key.sign(
        enrollmentProofInput(
          'refresh',
          origin,
          nonce,
          digest(refreshToken),
          d.id,
          wrongOp,
        ),
      ),
    }),
  ).rejects.toThrow();
  expect(await store.active(d.tokens.enrollmentId)).toBeDefined();
  // A database previously pruned by the time-limited implementation can
  // still identify an exact operation even if it cannot recover its response.
  await sql.query(
    'UPDATE huabu_identity.agentlet_enrollments SET sealed_successor=NULL WHERE id=$1',
    [d.tokens.enrollmentId],
  );
  await expect(store.refresh(await refreshRequest(d, op))).rejects.toThrow();
  expect(await store.active(d.tokens.enrollmentId)).toBeDefined();
  await expect(
    store.refresh(await refreshRequest(d, wrongOp)),
  ).rejects.toThrow();
  expect(await store.active(d.tokens.enrollmentId)).toBeUndefined();
  expect(await store.active(sibling.tokens.enrollmentId)).toBeDefined();
});

it('limits codes, listings and revocation to the issuing member and survives an interrupted claim', async () => {
  const d = await enroll('owned-device');
  const bobList = await app.inject({
    url: '/api/agentlet/enrollments',
    headers: bob,
  });
  expect(bobList.json()).toEqual([]);
  expect(
    (
      await app.inject({
        method: 'DELETE',
        url: '/api/agentlet/enrollments/' + d.tokens.enrollmentId,
        headers: bob,
      })
    ).statusCode,
  ).toBe(404);
  await expect(store.issueCode('bob', d.id)).rejects.toThrow();
  const foreign = await store.issueCode('bob');
  await expect(
    store.redeem(redemption(d.id, foreign.code, keyPair())),
  ).rejects.toThrow();
  const key = keyPair(),
    id = 'interrupted';
  const { code } = await store.issueCode('alice');
  const body = redemption(id, code, key);
  // Interrupt after the separate ownership write, before the SQL commit.
  const original = identity;
  const fail = vi
    .spyOn(service, 'resolvePrincipal')
    .mockImplementation(async (owner) => {
      if (await agentletOwner(id))
        throw new Error('injected lookup interruption');
      return original(owner);
    });
  try {
    await expect(store.redeem(body)).rejects.toThrow('interruption');
  } finally {
    fail.mockRestore();
  }
  expect(await agentletOwner(id)).toBe('alice');
  expect((await store.list('alice')).some((e) => e.agentletId === id)).toBe(
    false,
  );
  await expect(
    store.redeem(redemption('redirected', code, key)),
  ).rejects.toThrow();
  expect((await store.redeem(body)).refreshToken).toBeTruthy();
  const expired = await store.issueCode('bob');
  await sql.query(
    'UPDATE huabu_identity.agentlet_enrollment_codes SET expires_at=now() WHERE code_hash=$1',
    [digest(expired.code)],
  );
  await expect(
    store.redeem(redemption('expired', expired.code, key)),
  ).rejects.toThrow();
  const blocked = await store.issueCode('bob');
  members.delete('bob');
  try {
    await expect(
      store.redeem(redemption('blocked', blocked.code, key)),
    ).rejects.toThrow();
  } finally {
    members.add('bob');
  }
  expect(await agentletOwner('blocked')).toBeNull();
  const attempts = await Promise.allSettled(
    Array.from({ length: 15 }, () => store.issueCode('bob')),
  );
  expect(
    attempts.filter((r) => r.status === 'rejected').length,
  ).toBeGreaterThanOrEqual(5);
});

it.each(['agentlet', 'session'] as const)(
  'requires token and fresh bound proof on the %s socket',
  async (role) => {
    const d = await enroll('proof-' + role);
    const sibling = await enroll('key-' + role);
    const context = hello(d, role, 'socket-one');
    const { signature, accessToken } = context.auth as {
      signature: string;
      accessToken: string;
    };
    const scheme = 'es256-p256-v1';
    const refuse = (ctx: AgentletHelloContext) =>
      expect(verifyHello(d.id, '', ctx)).rejects.toThrow();
    await refuse({ ...context, auth: { scheme, signature } });
    await refuse({ ...context, auth: { scheme, accessToken } });
    await refuse({
      ...context,
      auth: { scheme: 'unknown', accessToken, signature },
    });
    await refuse({ ...context, nonce: 'socket-two' });
    await refuse({
      ...context,
      role: role === 'session' ? 'agentlet' : 'session',
    });
    await refuse({ ...context, sessionId: 'another-session' });
    await expect(connect({ ...d, key: sibling.key }, role)).rejects.toThrow();
    await refuse(hello({ ...d, key: sibling.key }, role, context.nonce));
    await refuse(hello({ ...d, tokens: sibling.tokens }, role, context.nonce));
    for (const input of [
      enrollmentProofInput(
        'hello',
        origin,
        context.nonce,
        digest(sibling.tokens.accessToken),
        role,
        d.id,
        context.sessionId ?? '',
      ),
      enrollmentProofInput(
        'hello',
        'https://different.example',
        context.nonce,
        digest(accessToken),
        role,
        d.id,
        context.sessionId ?? '',
      ),
      enrollmentProofInput(
        'refresh',
        origin,
        context.nonce,
        digest(accessToken),
        d.id,
        randomUUID(),
      ),
    ])
      await refuse({
        ...context,
        auth: { scheme, accessToken, signature: d.key.sign(input) },
      });
    expect((await verifyHello(d.id, '', context)).metadata).toMatchObject({
      enrollmentId: d.tokens.enrollmentId,
    });
    for (const path of [
      '/api/identity',
      '/resource',
      '/api/rfs/w/w1/c1/probe',
      '/bubble/test',
      '/api/agentlet/enrollments',
    ]) {
      for (const token of [accessToken, d.tokens.refreshToken]) {
        expect(
          (
            await app.inject({
              url: path,
              headers: { authorization: 'Bearer ' + token },
            })
          ).statusCode,
        ).toBe(401);
      }
    }
  },
);

it('closes both roles for replacement and proven reuse while preserving sibling sockets', async () => {
  const first = await enroll('replace-me'),
    sibling = await enroll('stay-connected');
  const old = await Promise.all([
    connect(first, 'agentlet'),
    connect(first, 'session'),
  ]);
  const keep = await Promise.all([
    connect(sibling, 'agentlet'),
    connect(sibling, 'session'),
  ]);
  const v1 = await openPersonalSettings(async () => {
    useCaller(identity('alice'));
    return ownDeviceCredential();
  });
  await expect(verifyHello(first.id, v1)).rejects.toThrow();
  await expect(verifyHello('still-legacy', v1)).resolves.toBeTruthy();
  const next = await enroll(first.id);
  await vi.waitFor(() => expect(old.map((s) => s.readyState)).toEqual([3, 3]));
  await expect(
    verifyHello(first.id, '', hello(first, 'session', 'later')),
  ).rejects.toThrow();
  const live = await Promise.all([
    connect(next, 'agentlet'),
    connect(next, 'session'),
  ]);
  expect(gateway.getSession(next.id, 's1')?.metadata.enrollmentId).toBe(
    next.tokens.enrollmentId,
  );
  expect(gateway.getAgentlet(next.id)?.metadata.enrollmentId).toBe(
    next.tokens.enrollmentId,
  );
  // Expiry gates a new hello; connected sockets continue through it.
  const time = vi
    .spyOn(Date, 'now')
    .mockReturnValue(Date.parse(next.tokens.expiresAt));
  try {
    await expect(
      verifyHello(next.id, '', hello(next, 'session', 'expired')),
    ).rejects.toThrow();
  } finally {
    time.mockRestore();
  }
  expect(live.map((s) => s.readyState)).toEqual([1, 1]);
  await store.refresh(await refreshRequest(next, randomUUID()));
  await expect(
    store.refresh(await refreshRequest(next, randomUUID())),
  ).rejects.toThrow();
  await vi.waitFor(() => expect(live.map((s) => s.readyState)).toEqual([3, 3]));
  await expect(store.challenge(next.tokens.enrollmentId)).rejects.toThrow();
  await expect(verifyHello(next.id, v1)).rejects.toThrow();
  expect(keep.map((s) => s.readyState)).toEqual([1, 1]);
  const revoked = await app.inject({
    method: 'DELETE',
    url: '/api/agentlet/enrollments/' + sibling.tokens.enrollmentId,
    headers: alice,
  });
  expect(revoked.statusCode).toBe(204);
  await vi.waitFor(() => expect(keep.map((s) => s.readyState)).toEqual([3, 3]));
  const generations = new Map(
    (await store.list('alice')).map((e) => [e.enrollmentId, e]),
  );
  for (const d of [first, next, sibling])
    expect(generations.get(d.tokens.enrollmentId)).toMatchObject({
      revokedAt: expect.any(String),
      active: false,
    });
});

it('closes both roles immediately when the owner revokes with an uppercase enrollment ID', async () => {
  const d = await enroll('mixed-case-revoke');
  const live = await Promise.all([
    connect(d, 'agentlet'),
    connect(d, 'session'),
  ]);
  const revoked = await app.inject({
    method: 'DELETE',
    url: '/api/agentlet/enrollments/' + d.tokens.enrollmentId.toUpperCase(),
    headers: alice,
  });
  expect(revoked.statusCode).toBe(204);
  // Well inside the 30-second identity sweep, so only the revocation fence closes them.
  await vi.waitFor(
    () => expect(live.map((s) => s.readyState)).toEqual([3, 3]),
    {
      timeout: 1_000,
    },
  );
});

it.each(['agentlet', 'session'] as const)(
  'fences the %s hello before decision and before gateway registration',
  async (role) => {
    for (const timing of ['deciding', 'registering']) {
      const d = await enroll('race-' + role + '-' + timing);
      let release!: () => void, entered!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lastRead = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const confirm = store.confirmHello.bind(store);
      const probe = vi
        .spyOn(store, 'confirmHello')
        .mockImplementationOnce(async (id) => {
          const active = await confirm(id);
          entered();
          await held;
          return active;
        });
      const handshake = connect(d, role);
      const fence = credentials.disconnectEnrollment;
      const delivery = vi.spyOn(credentials, 'disconnectEnrollment');
      try {
        await lastRead;
        if (timing === 'registering') {
          // Deliver the notification for a real committed revocation in the
          // microtask between the verifier's return and gateway registration.
          delivery.mockImplementationOnce((...args) => {
            afterDecision = () => fence(...args);
          });
        }
        await store.revoke('alice', d.tokens.enrollmentId);
        release();
        if (timing === 'deciding') await expect(handshake).rejects.toThrow();
        else {
          const socket = await handshake;
          await vi.waitFor(() => expect(socket.readyState).toBe(3));
        }
        const connection =
          role === 'session'
            ? gateway.getSession(d.id, 's1')
            : gateway.getAgentlet(d.id);
        expect(connection?.status).not.toBe('connected');
      } finally {
        release();
        afterDecision = undefined;
        delivery.mockRestore();
        probe.mockRestore();
      }
    }
  },
);

it('retains the device history fence when a Bubble restarts without its public origin', async () => {
  // Bubble's other integration suites own their own grants and migrations.
  // This database lives only inside Vitest's disposable PostgreSQL container.
  await sql.query('CREATE DATABASE enrollment_bubble_test');
  const db = new URL(url);
  db.pathname = '/enrollment_bubble_test';
  const env = {
    HUABU_IDENTITY_PROVIDER: 'bubble',
    HUABU_POSTGRES_URL: db.href,
    HUABU_BUBBLE_OWNER: 'enrollment-owner',
    HUABU_BUBBLE_AUTH:
      '[{"driver":"master-key","masterKey":"enrollment-test-only","defaultPrincipalId":"enrollment-owner"}]',
  };
  const identity = createIdentity({ ...env, HUABU_PUBLIC_ORIGIN: origin });
  const host = Fastify();
  if (!identity.bubble || !identity.enrollments)
    throw new Error('Expected enabled Bubble identity');
  registerIdentity(host, { ...identity, getConnectionToken });
  host.register(identity.bubble, { prefix: '/bubble' });
  registerWorkspaceRequiredGuard(host);
  try {
    const code = await host.inject({
      method: 'POST',
      url: '/api/agentlet/enrollment-codes',
      headers: { authorization: 'Bearer enrollment-test-only' },
      payload: {},
    });
    expect(code.statusCode).toBe(200);
    const response = await host.inject({
      method: 'POST',
      url: '/api/agentlet/enrollments',
      payload: redemption('bubble-device', code.json().code, keyPair()),
    });
    expect(response.statusCode).toBe(200);
    const tokens = enrollmentTokensSchema.parse(response.json());
    const token = tokens.accessToken;
    await identity.enrollments.revoke('enrollment-owner', tokens.enrollmentId);
    expect(
      (
        await host.inject({
          url: '/bubble/v1/info',
          headers: { authorization: 'Bearer ' + token },
        })
      ).statusCode,
    ).toBe(401);
  } finally {
    await host.close();
  }
  const offline = createIdentity(env);
  if (!offline.bubble || !offline.authenticateAgentlet)
    throw new Error('Expected Bubble identity');
  expect(offline.enrollments).toBeUndefined();
  const restarted = Fastify();
  registerIdentity(restarted, { ...offline, getConnectionToken });
  restarted.register(offline.bubble, { prefix: '/bubble' });
  try {
    await restarted.ready();
    const legacy = await openPersonalSettings(async () => {
      useCaller({
        member: true,
        owner: true,
        access: UNRESTRICTED_ACCESS,
        principal: { principalId: 'enrollment-owner', kind: 'user' },
      });
      return ownDeviceCredential();
    });
    await expect(
      offline.authenticateAgentlet('bubble-device', legacy),
    ).rejects.toThrow();
    await expect(
      offline.authenticateAgentlet('legacy-bubble-device', legacy),
    ).resolves.toBeTruthy();
  } finally {
    await restarted.close();
  }
});

it('checks current membership and reset versions before renewing or admitting', async () => {
  const d = await enroll('reset-me');
  const request = await refreshRequest(d, randomUUID());
  const confirm = store.confirmHello.bind(store);
  const probe = vi
    .spyOn(store, 'confirmHello')
    .mockImplementationOnce(async (id) => {
      members.delete('alice');
      return confirm(id);
    });
  try {
    await expect(
      verifyHello(d.id, '', hello(d, 'session', 'membership-race')),
    ).rejects.toThrow();
  } finally {
    members.add('alice');
    probe.mockRestore();
  }
  members.delete('alice');
  try {
    await expect(store.refresh(request)).rejects.toThrow();
    await expect(
      verifyHello(d.id, '', hello(d, 'agentlet', 'nonce')),
    ).rejects.toThrow();
  } finally {
    members.add('alice');
  }
  const listed = async () => {
    const response = await app.inject({
      url: '/api/agentlet/enrollments',
      headers: alice,
    });
    expect(response.statusCode).toBe(200);
    return enrollmentListSchema
      .parse(response.json())
      .find((e) => e.enrollmentId === d.tokens.enrollmentId);
  };
  expect(await listed()).toMatchObject({ revokedAt: null, active: true });
  const candidate = await store.issueCode('alice');
  await resetAgentCredentials('alice');
  // The reset leaves the row unrevoked; the listing still reports it unusable.
  expect(await listed()).toMatchObject({ revokedAt: null, active: false });
  await expect(store.refresh(request)).rejects.toThrow();
  await expect(
    store.redeem(redemption('stale-code', candidate.code, d.key)),
  ).rejects.toThrow();
  await expect(
    verifyHello(d.id, '', hello(d, 'session', 'nonce')),
  ).rejects.toThrow();
});
