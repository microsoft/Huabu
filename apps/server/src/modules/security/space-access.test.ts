// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  claimSpace,
  readableSpaces,
  registerSpaceAccess,
} from './space-access.js';
import {
  getRequestAuthorizations,
  setRequestIdentity,
} from '../identity/request.js';
import { UNRESTRICTED_ACCESS } from '../identity/service.js';
import { markUnavailableSpaceRecord } from '../storage/ports/space-record-errors.js';

import type { FastifyInstance } from 'fastify';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** Carol may write `mine` and read `shared`; the header picks the owner flag. */
function host() {
  const claimed: string[] = [];
  const app = Fastify();
  apps.push(app);
  app.addHook('onRequest', async (request) => {
    setRequestIdentity(request, {
      principal: { principalId: 'carol', kind: 'user' },
      member: true,
      owner: request.headers['x-owner'] === 'yes',
      access: {
        can: async (level, { id }) =>
          id === 'mine' ||
          (id === 'shared' && level === 'read') ||
          (id === 'edit' && level !== 'manage'),
        claim: async ({ id }) => {
          claimed.push(id);
        },
        workspaces: async () => 'all',
      },
    });
  });
  registerSpaceAccess(app);
  const ok = async () => ({ ok: true });
  app.get('/api/canvas/:canvasId', ok);
  app.post('/api/canvas/:canvasId/execute', ok);
  app.delete(
    '/api/canvas/:canvasId',
    { config: { spaceAccess: 'manage' } },
    ok,
  );
  app.post(
    '/api/canvas/:canvasId/search',
    { config: { spaceAccess: 'read' } },
    ok,
  );
  app.get('/api/agent/history/:threadId', ok);
  app.get('/api/agent/history/:threadId/turn', ok);
  app.post('/api/agent', ok);
  app.post('/api/acp/threads/:threadId/permission', ok);
  app.get('/api/acp/profiles', ok);
  app.post('/api/acp/profiles', ok);
  app.get('/api/canvas/:canvasId/threads/:threadId/changes', ok);
  app.post('/api/canvas-titles', ok);
  app.post('/api/rfs/:canvasId/services/:serviceId/lease', ok);
  app.post('/api/interactive-views/:canvasId/:nodeId/actions/:actionId', ok);
  app.post('/api/canvas/:canvasId/move-selection', ok);
  app.patch('/api/canvas/:canvasId/parent', ok);
  app.post('/api/canvas/:canvasId/artifact/clone-from', ok);
  app.get('/api/canvas', async (request) =>
    readableSpaces(request, [
      { canvasId: 'other' },
      { canvasId: 'mine' },
      { canvasId: 'shared' },
    ]),
  );
  app.post('/api/canvas', async (request) => {
    await claimSpace(request, 'created');
    return {};
  });
  return { app, claimed };
}

describe('Space access', () => {
  it.each(['settled', 'batch', 'single'] as const)(
    'isolates only unavailable record errors in display listings (%s)',
    async (mode) => {
      const unavailable = new SyntaxError('unavailable');
      markUnavailableSpaceRecord(unavailable);
      let failure: Error = unavailable;
      const app = Fastify();
      apps.push(app);
      app.addHook('onRequest', async (request) => {
        const can = async (_level: unknown, resource: { id: string }) => {
          if (resource.id === 'broken') throw failure;
          return resource.id === 'allowed';
        };
        setRequestIdentity(request, {
          principal: { principalId: 'viewer', kind: 'user' },
          member: true,
          owner: false,
          access: {
            can,
            ...(mode !== 'single'
              ? {
                  canMany: async (level, resources) =>
                    Promise.all(
                      resources.map((resource) => can(level, resource)),
                    ),
                }
              : {}),
            ...(mode === 'settled'
              ? {
                  canManySettled: async (level, resources) =>
                    Promise.allSettled(
                      resources.map((resource) => can(level, resource)),
                    ),
                }
              : {}),
            claim: async () => {},
            workspaces: async () => 'all',
          },
        });
      });
      const spaces = ['allowed', 'broken', 'denied'].map((canvasId) => ({
        canvasId,
      }));
      app.get('/display', (request) =>
        readableSpaces(request, spaces, () => {}),
      );
      app.get('/strict', (request) => readableSpaces(request, spaces));

      expect((await app.inject('/display')).json()).toEqual([
        { canvasId: 'allowed' },
      ]);
      expect((await app.inject('/strict')).statusCode).toBe(500);
      failure = new Error('policy failure');
      expect((await app.inject('/display')).statusCode).toBe(500);
    },
  );

  it('needs manage, not only write, on a route that declares it', async () => {
    const { app } = host();
    const remove = async (id: string) =>
      (await app.inject({ method: 'DELETE', url: `/api/canvas/${id}` }))
        .statusCode;
    expect(await remove('mine')).toBe(200);
    expect(await remove('edit')).toBe(403);
    expect(await remove('shared')).toBe(403);
    expect(await remove('other')).toBe(404);
  });

  it('reads and writes only the Spaces the identity provider allows', async () => {
    const { app } = host();
    const status = async (method: 'GET' | 'POST', id: string) =>
      (
        await app.inject({
          method,
          url:
            method === 'POST'
              ? `/api/canvas/${id}/execute`
              : `/api/canvas/${id}`,
          payload: method === 'POST' ? {} : undefined,
        })
      ).statusCode;
    expect(await status('GET', 'mine')).toBe(200);
    expect(await status('POST', 'mine')).toBe(200);
    expect(await status('GET', 'shared')).toBe(200);
    expect(await status('POST', 'shared')).toBe(403);
    expect(await status('POST', 'edit')).toBe(200);
    expect(await status('POST', 'other')).toBe(404);
    // An unreadable Space looks exactly like a missing one.
    const hidden = await app.inject('/api/canvas/other');
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json()).toEqual({ message: 'Canvas not found' });
    // A route that declares itself read-only needs only read access.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/canvas/shared/search',
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
  });

  it('authorizes the one Space a request names, and refuses conflicting ones', async () => {
    const { app } = host();
    const search = (query: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: `/api/canvas/mine/search${query}`,
        payload,
      });
    expect((await search('', { canvasId: 'mine' })).statusCode).toBe(200);
    // A handler reading the body must never see a Space other than the one
    // authorized from the path or query.
    expect((await search('', { canvasId: 'other' })).statusCode).toBe(400);
    expect((await search('?canvasId=other', {})).statusCode).toBe(400);
    expect((await search('?canvasId=mine&canvasId=other', {})).statusCode).toBe(
      400,
    );
    const titles = (query: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: `/api/canvas-titles${query}`,
        headers: { 'x-owner': 'yes' },
        payload,
      });
    expect((await titles('', { canvasId: 'other' })).statusCode).toBe(404);
    expect(
      (await titles('?canvasId=mine', { canvasId: 'other' })).statusCode,
    ).toBe(400);
    expect((await titles('', { canvasId: ['mine'] })).statusCode).toBe(400);
  });

  it('authorizes member agent operations by Space while device ownership is enforced by agent services', async () => {
    const { app } = host();
    const as = (owner: 'yes' | 'no') => ({ 'x-owner': owner });
    const member = async (request: {
      method?: 'GET' | 'POST';
      url: string;
      payload?: object;
    }) => (await app.inject({ ...request, headers: as('no') })).statusCode;
    // Conversations, through a Space they may use.
    expect(await member({ url: '/api/agent/history/t1?canvasId=mine' })).toBe(
      200,
    );
    expect(
      await member({
        method: 'POST',
        url: '/api/agent',
        payload: { canvasId: 'mine' },
      }),
    ).toBe(200);
    expect(await member({ url: '/api/canvas/mine/threads/t1/changes' })).toBe(
      200,
    );
    // Not through one they may not, nor without naming one.
    expect(await member({ url: '/api/agent/history/t1?canvasId=other' })).toBe(
      404,
    );
    expect(await member({ url: '/api/agent/history/t1' })).toBe(400);
    expect(
      await member({
        url: '/api/agent/history/t1/turn?canvasId=mine&turnRef=ref',
      }),
    ).toBe(200);
    expect(
      await member({
        url: '/api/agent/history/t1/turn?canvasId=other&turnRef=ref',
      }),
    ).toBe(404);
    expect(
      await member({ url: '/api/agent/history/t1/turn?turnRef=ref' }),
    ).toBe(400);
    // Profile routes enforce device ownership separately from Space access.
    expect(await member({ url: '/api/acp/profiles' })).toBe(200);
    for (const request of [
      { method: 'POST', url: '/api/acp/profiles' },
      { method: 'POST', url: '/api/acp/threads/t1/permission?canvasId=mine' },
      { method: 'POST', url: '/api/rfs/mine/services/web-search/lease' },
      { method: 'POST', url: '/api/interactive-views/mine/n1/actions/a1' },
    ] as const) {
      expect(await member(request)).toBe(200);
    }
    expect(
      (
        await app.inject({
          url: '/api/agent/history/t1?canvasId=mine',
          headers: as('yes'),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          url: '/api/agent/history/t1?canvasId=other',
          headers: as('yes'),
        })
      ).statusCode,
    ).toBe(404);
    // An administrator's agents are private too: a conversation is still
    // addressed through its Space.
    expect(
      (await app.inject({ url: '/api/agent/history/t1', headers: as('yes') }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/interactive-views/mine/n1/actions/a1',
          headers: as('yes'),
        })
      ).statusCode,
    ).toBe(200);
  });

  it('records each Space it let a request into', async () => {
    const { app } = host();
    app.get('/api/canvas/:canvasId/granted', async (request) =>
      getRequestAuthorizations(request),
    );
    const response = await app.inject('/api/canvas/mine/granted');
    expect(response.json()).toEqual([
      { level: 'read', resource: { type: 'space', id: 'mine' } },
    ]);
  });

  it('also authorizes the other Space a request moves content to or from', async () => {
    const { app } = host();
    const post = (
      url: string,
      payload: object,
      method: 'POST' | 'PATCH' = 'POST',
    ) => app.inject({ method, url, payload });
    expect(
      (
        await post('/api/canvas/mine/move-selection', {
          destination: { kind: 'existing', canvasId: 'shared' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await post('/api/canvas/mine/move-selection', {
          destination: { kind: 'new', title: 'New' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await post(
          '/api/canvas/mine/parent',
          { parentSpaceId: 'other' },
          'PATCH',
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await post('/api/canvas/mine/artifact/clone-from', {
          srcCanvasId: 'shared',
          srcKey: 'a.png',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await post('/api/canvas/mine/artifact/clone-from', {
          srcCanvasId: 'other',
          srcKey: 'a.png',
        })
      ).statusCode,
    ).toBe(404);
  });

  it('leaves unrestricted callers such as the local machine token unguarded', async () => {
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      setRequestIdentity(request, {
        principal: { principalId: 'huabu-agentlet', kind: 'bot' },
        member: true,
        owner: false,
        access: UNRESTRICTED_ACCESS,
      });
    });
    registerSpaceAccess(app);
    app.get('/api/agent/history/:threadId', async () => ({ ok: true }));
    app.post('/api/canvas/:canvasId/execute', async () => ({ ok: true }));
    expect((await app.inject('/api/agent/history/t1')).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/canvas/any/execute',
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
  });

  it('lists readable Spaces and claims created ones for the caller', async () => {
    const { app, claimed } = host();
    expect((await app.inject('/api/canvas')).json()).toEqual([
      { canvasId: 'mine' },
      { canvasId: 'shared' },
    ]);
    await app.inject({ method: 'POST', url: '/api/canvas', payload: {} });
    expect(claimed).toEqual(['created']);
  });
});

it('requires a Space even for a brand new member conversation without a thread id', async () => {
  const { app } = host();
  const result = await app.inject({
    method: 'POST',
    url: '/api/agent',
    payload: { content: 'hello' },
  });
  expect(result.statusCode).toBe(400);
  expect(result.json().code).toBe('SPACE_ACCESS_AMBIGUOUS');
});

it.each([false, true])(
  'requires the Space of a named conversation, for administrators too (owner=%s)',
  async (owner) => {
    const { app } = host();
    const headers = owner ? { 'x-owner': 'yes' } : {};
    for (const request of [
      { method: 'GET' as const, url: '/api/agent/history/t1' },
      {
        method: 'POST' as const,
        url: '/api/acp/threads/t1/permission',
        payload: {},
      },
    ]) {
      const result = await app.inject({ ...request, headers });
      expect(result.statusCode).toBe(400);
      expect(result.json().code).toBe('SPACE_ACCESS_AMBIGUOUS');
    }
    expect(
      (
        await app.inject({
          url: '/api/agent/history/t1?canvasId=mine',
          headers,
        })
      ).statusCode,
    ).toBe(200);
  },
);
