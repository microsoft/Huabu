// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, inject, it, vi } from 'vitest';

import { mountTestWorkspace } from './modules/storage/testing.js';

const publicOrigin = 'https://huabu.example';
const remoteAddress = '192.0.2.1';
const member = { authorization: 'Bearer test-guard-owner' };
let app: typeof import('./app.js').app;
let workspace: Awaited<ReturnType<typeof mountTestWorkspace>>;

// Boot the actual app registration tree, including Bubble's nested routes. A
// guard registered on a sibling plugin would pass a standalone guard test.
beforeAll(async () => {
  const db = new URL(inject('postgresUrl'));
  const admin = new Pool({ connectionString: db.href });
  try {
    await admin.query('CREATE DATABASE guard_test');
  } finally {
    await admin.end();
  }
  db.pathname = '/guard_test';
  vi.stubEnv('HUABU_IDENTITY_PROVIDER', 'bubble');
  vi.stubEnv('HUABU_POSTGRES_URL', db.href);
  vi.stubEnv('HUABU_PUBLIC_ORIGIN', publicOrigin);
  vi.stubEnv('HUABU_ALLOWED_HOSTS', 'huabu-backend');
  vi.stubEnv('HUABU_AGENTLET_DEVICE_ENROLLMENT', 'true');
  vi.stubEnv('HUABU_CONNECTION_TOKEN', 'guard-test-instance');
  vi.stubEnv('HUABU_BUBBLE_OWNER', 'owner');
  vi.stubEnv(
    'HUABU_BUBBLE_AUTH',
    JSON.stringify([
      {
        driver: 'master-key',
        masterKey: 'test-guard-owner',
        defaultPrincipalId: 'owner',
      },
    ]),
  );
  workspace = await mountTestWorkspace({
    structured: { kind: 'disk' },
    blobs: { kind: 'disk' },
  });
  ({ app } = await import('./app.js'));
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await workspace?.close();
  vi.unstubAllEnvs();
});

it('checks Host before admission across Huabu, device, and Bubble HTTP routes', async () => {
  for (const url of [
    '/api/identity',
    '/api/agentlet/enrollments',
    '/bubble/v1/info',
  ]) {
    const response = await app.inject({
      url,
      headers: { host: 'unknown.example', 'x-forwarded-host': 'huabu.example' },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('INVALID_HOST');
  }
  for (const host of [
    'localhost:3001',
    'huabu.example',
    'huabu-backend:3001',
  ]) {
    expect(
      (await app.inject({ url: '/bubble/v1/info', headers: { host } }))
        .statusCode,
    ).toBe(200);
  }
});

it('checks browser signals before the Bearer exception on writes', async () => {
  for (const [method, url] of [
    ['POST', '/api/agentlet/enrollment-codes'],
    ['DELETE', '/api/agentlet/enrollments/example'],
    ['POST', '/bubble/v1/principals'],
    ['POST', '/api/agentlet/token'],
  ] as const) {
    const response = await app.inject({
      method,
      url,
      remoteAddress,
      headers: {
        ...member,
        'sec-fetch-site': 'cross-site',
        origin: publicOrigin,
      },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('CROSS_SITE_BLOCKED');
  }
  const url = '/api/agentlet/challenge';
  const refused = await app.inject({
    method: 'POST',
    url,
    remoteAddress,
    headers: { ...member, origin: 'https://unknown.example' },
  });
  expect(refused.json().code).toBe('BAD_ORIGIN');
  // Device requests present their origin; proof and payload validation still run.
  for (const origin of [publicOrigin, 'http://[::1]:3001']) {
    const allowed = await app.inject({
      method: 'POST',
      url,
      remoteAddress,
      headers: { origin },
      payload: {},
    });
    expect(allowed.statusCode).toBe(400);
    expect(allowed.json().message).toBe('Invalid enrollment request');
  }
});

it('allows native Bearer requests through to authentication and keeps ambient writes local', async () => {
  const url = '/api/agentlet/enrollment-codes';
  const post = (headers: Record<string, string>, peer = remoteAddress) =>
    app.inject({
      method: 'POST',
      url,
      headers,
      remoteAddress: peer,
      payload: {},
    });
  expect((await post(member)).statusCode).toBe(200);
  const cookie = { cookie: 'huabu_session=test-guard-owner' };
  expect((await post(cookie, '127.0.0.1')).statusCode).toBe(200);
  for (const headers of [
    cookie,
    { ...member, ...cookie },
    { authorization: 'Basic dGVzdA==' },
    { authorization: 'Bearer ' },
  ]) {
    expect((await post(headers)).json().code).toBe('NO_ORIGIN_NON_LOCAL');
  }
  for (const route of [
    '/api/rfs/w/work/space/services/reader/lease',
    '/api/rfs/w/work/space/task/example/run/example/complete',
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: route,
      remoteAddress,
      headers: { authorization: 'Bearer unknown' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('IDENTITY_REQUIRED');
  }
});
