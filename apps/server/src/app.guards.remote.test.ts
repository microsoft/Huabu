// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, inject, it, vi } from 'vitest';

import { mountTestWorkspace } from './modules/storage/testing.js';

import type { app as serverApp } from './app.js';

const publicOrigin = 'https://huabu.example';
const remoteAddress = '192.0.2.1';
const member = { authorization: 'Bearer test-guard-owner' };
let app: typeof serverApp;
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
  vi.stubEnv('HUABU_ALLOWED_HOSTS', 'huabu-backend,2001:db8::11');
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

it('admits an authenticated request addressed to a configured bare IPv6 alias', async () => {
  const identity = (host: string) =>
    app.inject({
      url: '/api/identity',
      remoteAddress,
      headers: { ...member, host },
    });
  const unknown = await identity('[2001:db8::12]:3001');
  expect(unknown.statusCode).toBe(403);
  expect(unknown.json().code).toBe('INVALID_HOST');
  const allowed = await identity('[2001:0db8:0:0:0:0:0:11]:3001');
  expect(allowed.statusCode).toBe(200);
  expect(allowed.json().principal.principalId).toBe('owner');
});

it('admits an authenticated write from the IPv6 alias through the Origin fallback', async () => {
  const issue = (origin: string) =>
    app.inject({
      method: 'POST',
      url: '/api/agentlet/enrollment-codes',
      remoteAddress,
      headers: { ...member, host: 'huabu-backend:3001', origin },
      payload: {},
    });
  const unknown = await issue('https://[2001:db8::12]:8443');
  expect(unknown.statusCode).toBe(403);
  expect(unknown.json().code).toBe('BAD_ORIGIN');
  const allowed = await issue('https://[2001:db8::11]:8443');
  expect(allowed.statusCode).toBe(200);
  expect(allowed.json()).toMatchObject({
    origin: publicOrigin,
    principalId: 'owner',
  });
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
  const credentials = await app.inject({
    method: 'POST',
    url: '/api/acp/connection-credentials',
    remoteAddress,
    headers: member,
    payload: {},
  });
  expect(credentials.statusCode).toBe(200);
  const authorization = 'Bearer ' + credentials.json().token;
  const state = await app.inject({ url: '/api/workspace', headers: member });
  expect(state.statusCode).toBe(200);
  const { workspaceId } = state.json();
  expect(workspaceId).toBeTruthy();
  const space = await app.inject({
    method: 'POST',
    url: '/api/canvas',
    remoteAddress,
    headers: member,
    payload: {},
  });
  expect(space.statusCode).toBe(201);
  const { canvasId } = space.json();
  expect(canvasId).toBeTruthy();
  const base = `/api/rfs/w/${workspaceId}/${canvasId}`;
  for (const [path, status, code] of [
    ['/services/missing/lease', 404, 'service_not_found'],
    ['/task/example/run/example/complete', 404, 'task_not_found'],
  ] as const) {
    const url = base + path;
    const valid = await app.inject({
      method: 'POST',
      url,
      remoteAddress,
      headers: { authorization },
    });
    expect(valid.statusCode).toBe(status);
    expect(valid.json().code).toBe(code);
    const invalid = await app.inject({
      method: 'POST',
      url,
      remoteAddress,
      headers: { authorization: 'Bearer unknown' },
    });
    expect(invalid.statusCode).toBe(401);
    expect(invalid.json().code).toBe('IDENTITY_REQUIRED');
  }
});
