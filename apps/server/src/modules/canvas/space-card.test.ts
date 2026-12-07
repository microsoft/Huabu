// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  registerSpaceCardRoutes,
  summarizeSpaceAgents,
} from './space-card.route.js';
import { agentThreadService } from '../agent/agent-thread.service.js';
import { setRequestIdentity } from '../identity/request.js';
import {
  getStructuredStore,
  resetStorageCache,
  space,
} from '../storage/index.js';
import { setWorkspacePath } from '../workspace.js';

import type { ResourceAccess } from '../identity/service.js';
import type { FastifyInstance } from 'fastify';

const node = (threadId: string, status?: string, viewed = false) => ({
  id: `node-${threadId}`,
  type: 'question',
  data: { threadId, status, viewed },
});

describe('Space card activity', () => {
  it('lists each represented conversation once, with approvals overriding running', () => {
    expect(
      summarizeSpaceAgents(
        [
          node('working', 'running'),
          node('working', 'running'),
          node('approval', 'running'),
          node('error', 'error'),
          node('unread', 'done'),
          node('viewed', 'done', true),
          node('viewed-error', 'error', true),
          node('idle'),
          { type: 'spacePreview', data: { targetCanvasId: 'child' } },
          {
            type: 'note',
            data: { threadId: 'not-an-agent', status: 'running' },
          },
        ],
        (id) => ['working', 'approval'].includes(id),
        (id) => id === 'approval',
      ).map(({ threadId, status }) => ({ threadId, status })),
    ).toEqual([
      { threadId: 'working', status: 'running' },
      { threadId: 'approval', status: 'approval' },
      { threadId: 'error', status: 'error' },
      { threadId: 'unread', status: 'unread' },
      { threadId: 'viewed', status: 'idle' },
      { threadId: 'viewed-error', status: 'idle' },
      { threadId: 'idle', status: 'idle' },
    ]);
  });

  it('does not present stale persisted running state as a live invocation', () => {
    expect(
      summarizeSpaceAgents(
        [node('stale', 'running')],
        () => false,
        () => true,
      ),
    ).toEqual([
      {
        nodeId: 'node-stale',
        threadId: 'stale',
        title: null,
        status: 'unknown',
      },
    ]);
  });

  it('preserves separate sessions using the same Agent and exposes only presentation fields', () => {
    const agentBinding = {
      kind: 'external',
      profileId: 'reviewer',
      alias: 'Reviewer',
    };
    const agentIcon = { shape: 'flower', color: 'green' };
    const agents = summarizeSpaceAgents(
      ['one', 'two'].map((id) => ({
        ...node(id),
        parentId: 'frame',
        data: {
          ...node(id).data,
          agentBinding,
          agentIcon,
          agentMode: 'ask',
          agentLaunchOverrides: { cwd: '/private/path' },
          content: 'Private prompt',
        },
      })),
      () => false,
      () => false,
    );
    expect(agents).toEqual(
      ['one', 'two'].map((id) => ({
        nodeId: `node-${id}`,
        threadId: id,
        title: null,
        status: 'idle',
        agentBinding,
        agentIcon,
        agentMode: 'ask',
      })),
    );
  });

  describe('GET /canvas/active-agents', () => {
    let tmp: string;
    let app: FastifyInstance;
    let writableSpaces = new Set<string>();
    let restricted = false;

    beforeEach(async () => {
      tmp = mkdtempSync(join(tmpdir(), 'huabu-active-agents-'));
      setWorkspacePath(tmp);
      resetStorageCache();
      await getStructuredStore().spaces().ensureWorld();
      restricted = false;
      writableSpaces = new Set();

      app = Fastify();
      app.addHook('onRequest', async (request) => {
        const customAccess: ResourceAccess = {
          can: async (level, resource) => {
            if (resource.type !== 'space') return true;
            if (level === 'read') return true;
            return writableSpaces.has(resource.id);
          },
          claim: async () => {},
          workspaces: async () => 'all' as const,
        };
        setRequestIdentity(request, {
          principal: {
            principalId: 'user:alice',
            kind: 'user',
          },
          member: true,
          owner: !restricted,
          access: customAccess,
        });
      });
      await app.register(
        async (sub) => {
          registerSpaceCardRoutes(sub);
        },
        { prefix: '/canvas' },
      );
      await app.ready();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await app.close();
      resetStorageCache();
      rmSync(tmp, { recursive: true, force: true });
    });

    async function seedSpace(
      canvasId: string,
      title: string,
      nodes: Array<{
        id: string;
        label: string;
        threadId: string;
        status?: string;
        viewed?: boolean;
        lastActivityAt?: number;
      }>,
    ) {
      const created = await getStructuredStore()
        .spaces()
        .create({ canvasId, title });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const handle = space(canvasId);
      const written = await handle.write({
        expectedVersion: created.record.version,
        nextRecord: {
          ...created.record,
          version: created.record.version + 1,
          updatedAt: Date.now(),
          state: {
            nodes: nodes.map((n, index) => ({
              id: n.id,
              type: 'question',
              position: { x: index * 100, y: 0 },
              data: {
                label: n.label,
                threadId: n.threadId,
                status: n.status,
                viewed: n.viewed ?? false,
                lastActivityAt: n.lastActivityAt,
              },
            })),
            edges: [],
          },
        },
        nodeMutations: nodes.map((n) => ({
          kind: 'put' as const,
          nodeId: n.id,
          record: {
            nodeId: n.id,
            type: 'question',
            label: n.label,
            content: '',
          },
        })),
      });
      expect(written.ok).toBe(true);
    }

    it('returns active and unviewed Agents from other writable Spaces ordered by priority while excluding current, read-only, and stale runs', async () => {
      await seedSpace('space-current', 'Current Space', [
        {
          id: 'node-cur',
          label: 'Current Unread',
          threadId: 't-cur',
          status: 'done',
          viewed: false,
        },
      ]);
      await seedSpace('space-running', 'Infra Space', [
        {
          id: 'node-run',
          label: 'Deploy Runner',
          threadId: 't-run',
          status: 'running',
          viewed: true,
          lastActivityAt: 500,
        },
        {
          id: 'node-stale',
          label: 'Stale Run',
          threadId: 't-stale',
          status: 'running',
          viewed: false,
          lastActivityAt: 900,
        },
      ]);
      await seedSpace('space-review', 'Research Space', [
        {
          id: 'node-err',
          label: 'Failed Synthesis',
          threadId: 't-err',
          status: 'error',
          viewed: false,
          lastActivityAt: 300,
        },
        {
          id: 'node-done-viewed',
          label: 'Already Read',
          threadId: 't-read',
          status: 'done',
          viewed: true,
          lastActivityAt: 999,
        },
      ]);
      await seedSpace('space-readonly', 'Shared Read-Only', [
        {
          id: 'node-ro',
          label: 'Shared Unread',
          threadId: 't-ro',
          status: 'done',
          viewed: false,
          lastActivityAt: 999,
        },
      ]);

      vi.spyOn(agentThreadService, 'activeCanvasIds').mockReturnValue(
        new Set(['space-running']),
      );
      vi.spyOn(agentThreadService, 'isActive').mockImplementation(
        (threadId, cid) => threadId === 't-run' && cid === 'space-running',
      );

      restricted = true;
      writableSpaces = new Set([
        'space-current',
        'space-running',
        'space-review',
      ]);

      const res = await app.inject({
        method: 'GET',
        url: '/canvas/active-agents?excludeCanvasId=space-current',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.spaces).toEqual([
        expect.objectContaining({
          canvasId: 'space-review',
          title: 'Research Space',
          agents: [
            expect.objectContaining({
              nodeId: 'node-err',
              threadId: 't-err',
              title: 'Failed Synthesis',
              status: 'error',
              lastActivityAt: 300,
            }),
          ],
        }),
        expect.objectContaining({
          canvasId: 'space-running',
          title: 'Infra Space',
          agents: [
            expect.objectContaining({
              nodeId: 'node-run',
              threadId: 't-run',
              title: 'Deploy Runner',
              status: 'running',
              lastActivityAt: 500,
            }),
          ],
        }),
      ]);
    });

    it('includes recent idle Agents within 24h capped globally at 20 while keeping older idle history excluded', async () => {
      const now = Date.now();
      const recentAgents = Array.from({ length: 22 }, (_, i) => ({
        id: `node-idle-${i + 1}`,
        label: `Recent Idle ${i + 1}`,
        threadId: `t-idle-${i + 1}`,
        status: 'done',
        viewed: true,
        lastActivityAt: now - (i + 1) * 1_000,
      }));
      await seedSpace('space-recent', 'Recent History Space', [
        ...recentAgents,
        {
          id: 'node-idle-stale',
          label: 'Older Than 24h',
          threadId: 't-idle-stale',
          status: 'done',
          viewed: true,
          lastActivityAt: now - 25 * 60 * 60 * 1_000,
        },
        {
          id: 'node-unread-older',
          label: 'Unread Older Than 24h',
          threadId: 't-unread-older',
          status: 'done',
          viewed: false,
          lastActivityAt: now - 48 * 60 * 60 * 1_000,
        },
      ]);

      restricted = true;
      writableSpaces = new Set(['space-current', 'space-recent']);

      const res = await app.inject({
        method: 'GET',
        url: '/canvas/active-agents?excludeCanvasId=space-current',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.spaces).toHaveLength(1);
      const returnedIds = body.spaces[0].agents.map(
        (a: { nodeId: string }) => a.nodeId,
      );
      // Unread agent comes first despite older timestamp, followed by top 20 recent idle agents.
      expect(returnedIds[0]).toBe('node-unread-older');
      expect(returnedIds).toHaveLength(21);
      expect(returnedIds.slice(1)).toEqual(
        Array.from({ length: 20 }, (_, i) => `node-idle-${i + 1}`),
      );
      expect(returnedIds).not.toContain('node-idle-21');
      expect(returnedIds).not.toContain('node-idle-22');
      expect(returnedIds).not.toContain('node-idle-stale');
    });

    it('rejects malformed excludeCanvasId query parameters with 400', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/active-agents?excludeCanvasId=../bad',
      });
      expect(res.statusCode).toBe(400);
    });
  });
});
