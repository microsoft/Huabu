// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** Route coverage for repository-backed storage consumers and lifecycle. */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import multipart from '@fastify/multipart';
import { ZipArchive } from 'archiver';
import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yauzl from 'yauzl';

import { editsPerCommand, encodeBasis, parseBasis } from '@huabu/shared';
import { extractCanvasChanges } from '@huabu/shared/canvas-engine';

vi.mock('../storage/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof StorageModule>();
  return {
    ...actual,
    getStructuredStore: vi.fn(() => actual.getStructuredStore()),
  };
});

// Mocked at the module the Disk repository imports, not at the facade: these
// cases force a Space-directory rename to fail, which is Disk behavior, and a
// facade mock would not intercept the adapter's own import.
vi.mock(
  '../storage/backends/disk/space-dir-handles.js',
  async (importOriginal) => {
    const actual = await importOriginal<typeof SpaceDirHandlesModule>();
    return {
      ...actual,
      withSpaceDirHandlesReleased: vi.fn(actual.withSpaceDirHandlesReleased),
    };
  },
);

import { ExecuteBasisError, executeOnServer } from './canvas-executor.js';
import { subscribeCanvasUpdates } from './canvas-sync.js';
import canvasRoutes from './canvas.route.js';
import { withCanvasMutex } from './write-coordinator.js';
import { registerLocalTestIdentity } from '../../test-support/local-identity.js';
import { dispatchStore } from '../agent/space-assistant/dispatch-store.js';
import { diskSpaceDispatchesPath } from '../storage/backends/disk/data-dir.js';
import { withSpaceDirHandlesReleased } from '../storage/backends/disk/space-dir-handles.js';
import { stageDiskSpaceImport } from '../storage/backends/disk/space-import.js';
import { createCanvas, deleteCanvas } from '../storage/compatibility/canvas.js';
import {
  space,
  composeStorage,
  getCanvasStore,
  getStorage,
  getStructuredStore,
  resetStorageCache,
  setStorageForTesting,
  unavailableCapabilityMessage,
} from '../storage/index.js';
import { changesPath } from '../storage/paths.js';
import { getWorkspaceHandle } from '../workspace.js';
import {
  setWorkspacePath,
  WorkspaceOperationInProgressError,
} from '../workspace.js';

import type * as SpaceDirHandlesModule from '../storage/backends/disk/space-dir-handles.js';
import type * as StorageModule from '../storage/index.js';
import type { CanvasSyncEvent, RecentAction } from '@huabu/shared';
import type { CanvasNode } from '@huabu/shared/canvas-engine';

let tmp: string;

async function buildApp() {
  const app = fastify();
  registerLocalTestIdentity(app);
  await app.register(multipart);
  await app.register(canvasRoutes, { prefix: '/canvas' });
  await app.ready();
  return app;
}

const grounding = {
  kind: 'visible-canvas' as const,
  dataUrl: `data:image/png;base64,${Buffer.from('png').toString('base64')}`,
  viewport: {
    x: 0,
    y: 0,
    zoom: 1,
    width: 800,
    height: 600,
    devicePixelRatio: 1,
  },
  crop: { x: 0, y: 0, width: 100, height: 100 },
  selectedNodeIds: ['n1'],
  strokeSubsets: [{ nodeId: 'n1', strokeIds: ['s1'] }],
};

function multipartBody(
  filename: string,
  contentType: string,
  body: Buffer,
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = '----huabu-canvas-route-test';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, body, tail]),
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
  };
}

function action(nodeId: string): RecentAction {
  return {
    action: 'node_selected',
    node: { id: nodeId, type: 'note', label: nodeId },
  };
}

function change(nodeId: string) {
  const [record] = extractCanvasChanges([
    {
      type: 'INSERT_NODE' as const,
      node: {
        id: nodeId,
        type: 'note' as const,
        position: { x: 0, y: 0 },
        data: { label: nodeId, content: `body-${nodeId}` },
      },
    },
  ]);
  return record;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Seed `count` events at ts 1..count. */
function seedEvents(canvasId: string, count: number): void {
  getCanvasStore(canvasId).appendEvents(
    Array.from({ length: count }, (_, i) => ({
      payload: action(`n${i + 1}`),
      ts: i + 1,
    })),
  );
}

beforeEach(() => {
  vi.mocked(getStructuredStore).mockClear();
  vi.mocked(withSpaceDirHandlesReleased).mockImplementation(
    async (_canvasId, operation) => operation(),
  );
  tmp = mkdtempSync(join(tmpdir(), 'huabu-canvas-events-'));
  setWorkspacePath(tmp);
  resetStorageCache();
});

afterEach(() => {
  resetStorageCache();
  rmSync(tmp, { recursive: true, force: true });
});

describe('POST /api/canvas lifecycle', () => {
  it('queries only requested Space cards and validates bounded input', async () => {
    const app = await buildApp();
    try {
      await createCanvas('card-target', 'Target');
      const response = await app.inject({
        method: 'POST',
        url: '/canvas/cards/query',
        payload: { canvasIds: ['card-target', 'missing'] },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().spaces).toMatchObject({
        'card-target': {
          status: 'ready',
          title: 'Target',
          activity: [],
        },
        missing: { status: 'missing' },
      });
      for (const canvasIds of [
        ['../escape'],
        Array(51).fill('card-target'),
        [],
      ]) {
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/canvas/cards/query',
              payload: { canvasIds },
            })
          ).statusCode,
        ).toBe(400);
      }
    } finally {
      await app.close();
    }
  });

  it('renames an inactive Space without replacing topology and rejects stale or duplicate names', async () => {
    const app = await buildApp();
    try {
      await createCanvas('card-target', 'Before');
      await createCanvas('other-target', 'Taken');
      const before = await space('card-target').read();
      const published: CanvasSyncEvent[] = [];
      const unsubscribe = subscribeCanvasUpdates('card-target', (event) =>
        published.push(event),
      );
      const renamed = await app.inject({
        method: 'PATCH',
        url: '/canvas/card-target/title',
        payload: { title: ' After ', expectedTitle: 'Before' },
      });
      unsubscribe();
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().title).toBe('After');
      const after = await space('card-target').read();
      expect(after?.version).toBe((before?.version ?? 0) + 1);
      expect(after?.state).toEqual(before?.state);
      // Open pages follow the version and learn the title from one update,
      // not from a snapshot that would make them load the Space again.
      expect(published).toEqual([
        {
          type: 'update',
          data: {
            fromVersion: before?.version,
            toVersion: after?.version,
            deltas: [],
            pendingEffects: {
              mutatedNodeIds: [],
              deletedNodeIds: [],
              contentEditedNodeIds: [],
              deferredFitFrameIds: [],
            },
            title: 'After',
          },
        },
      ]);
      const stale = await app.inject({
        method: 'PATCH',
        url: '/canvas/card-target/title',
        payload: { title: 'Stale', expectedTitle: 'Before' },
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe('SPACE_TITLE_CHANGED');
      const duplicate = await app.inject({
        method: 'PATCH',
        url: '/canvas/card-target/title',
        payload: { title: 'Taken', expectedTitle: 'After' },
      });
      expect(duplicate.statusCode).toBe(409);
      expect((await space('card-target').read())?.title).toBe('After');
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: '/canvas/card-target/title',
            payload: { title: ' ', expectedTitle: 'After' },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('allocates concurrent default titles without skipping a suffix', async () => {
    const app = await buildApp();
    try {
      const [first, second] = await Promise.all([
        app.inject({ method: 'POST', url: '/canvas', payload: {} }),
        app.inject({ method: 'POST', url: '/canvas', payload: {} }),
      ]);

      expect(first.statusCode).toBe(201);
      expect(second.statusCode).toBe(201);
      expect([first.json().title, second.json().title].sort()).toEqual([
        'Untitled',
        'Untitled (1)',
      ]);
    } finally {
      await app.close();
    }
  });

  describe('node deletion Workspace lease', () => {
    it.each([false, true])(
      'blocks activation while queued and deleting, then releases on completion (failure=%s)',
      async (fail) => {
        await createCanvas('c1', 'Canvas');
        getCanvasStore('c1').writeNode('n1', {
          nodeId: 'n1',
          type: 'note',
          label: 'Note',
          content: 'Keep until deletion',
        });
        const repository = getStructuredStore();
        const handle = repository.space('c1');
        const originalDelete = handle.nodes.delete.bind(handle.nodes);
        const queued = deferred();
        const enteredDelete = deferred();
        const releaseMutex = deferred();
        const releaseDelete = deferred();
        const held = withCanvasMutex('c1', () => releaseMutex.promise);
        const deleteSpy = vi
          .spyOn(handle.nodes, 'delete')
          .mockImplementation(async (id) => {
            enteredDelete.resolve();
            await releaseDelete.promise;
            if (fail) throw new Error('Deletion unavailable');
            return originalDelete(id);
          });
        const handleSpy = vi
          .spyOn(repository, 'space')
          .mockImplementationOnce(() => {
            queued.resolve();
            return handle;
          });
        const app = await buildApp();
        const request = app
          .inject({ method: 'DELETE', url: '/canvas/c1/nodes/n1' })
          .then((response) => response);
        try {
          await queued.promise;
          expect(() => setWorkspacePath(join(tmp, 'other'))).toThrow(
            WorkspaceOperationInProgressError,
          );
          releaseMutex.resolve();
          await enteredDelete.promise;
          expect(() => setWorkspacePath(join(tmp, 'other'))).toThrow(
            WorkspaceOperationInProgressError,
          );
          releaseDelete.resolve();
          const response = await request;
          expect(response.statusCode, response.body).toBe(fail ? 500 : 200);
          expect(await handle.nodes.read('n1')).toEqual(
            fail ? expect.anything() : null,
          );
          expect(() => setWorkspacePath(join(tmp, 'other'))).not.toThrow();
        } finally {
          releaseMutex.resolve();
          releaseDelete.resolve();
          await held;
          await request;
          deleteSpy.mockRestore();
          handleSpy.mockRestore();
          await app.close();
        }
      },
    );

    it('rejects malformed node identifiers before storage access', async () => {
      const app = await buildApp();
      vi.mocked(getStructuredStore).mockClear();
      try {
        const response = await app.inject({
          method: 'DELETE',
          url: '/canvas/c1/nodes/invalid%2Fnode',
        });
        expect(response.statusCode).toBe(400);
        expect(getStructuredStore).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  });
});

describe('PATCH /api/canvas/:canvasId/title storage outcomes', () => {
  const rename = (
    app: Awaited<ReturnType<typeof buildApp>>,
    canvasId: string,
    title: string,
    expectedTitle: string,
  ) =>
    app.inject({
      method: 'PATCH',
      url: `/canvas/${canvasId}/title`,
      payload: { title, expectedTitle },
    });

  it('answers a title collision with a 409 without applying the record write', async () => {
    createCanvas('c1', 'Original');
    createCanvas('c2', 'Taken/A');
    const app = await buildApp();
    try {
      // The two titles differ, but are filed under the same name.
      const response = await rename(app, 'c1', 'Taken:A', 'Original');

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'CANVAS_TITLE_CONFLICT' });
      expect(getCanvasStore('c1').read()).toMatchObject({
        title: 'Original',
        version: 0,
      });
    } finally {
      await app.close();
    }
  });

  it('persists a logical rename when both titles share one safe filename', async () => {
    createCanvas('c1', 'A/B');
    const app = await buildApp();
    try {
      const response = await rename(app, 'c1', 'A:B', 'A/B');

      expect(response.statusCode).toBe(200);
      expect(getCanvasStore('c1').read()).toMatchObject({
        title: 'A:B',
        version: 1,
      });
    } finally {
      await app.close();
    }
  });

  it('keeps filesystem rename failures behind a generic 500', async () => {
    createCanvas('c1', 'Original');
    vi.mocked(withSpaceDirHandlesReleased).mockImplementationOnce(
      (async () => ({
        ok: false,
        reason: 'fs-error',
        message: 'sensitive filesystem detail',
      })) as unknown as typeof withSpaceDirHandlesReleased,
    );
    const app = await buildApp();
    try {
      const response = await rename(app, 'c1', 'Cannot rename', 'Original');

      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({ code: 'SPACE_RENAME_FAILED' });
      expect(response.body).not.toContain('sensitive filesystem detail');
      expect(getCanvasStore('c1').read()).toMatchObject({
        title: 'Original',
        version: 0,
      });
    } finally {
      await app.close();
    }
  });

  it('does not recreate a Space deleted while its rename is in flight', async () => {
    createCanvas('c1', 'Original');
    const paused = deferred();
    const release = deferred();
    vi.mocked(withSpaceDirHandlesReleased).mockImplementationOnce(
      async (_canvasId, operation) => {
        const result = await operation();
        paused.resolve();
        await release.promise;
        return result;
      },
    );

    const app = await buildApp();
    try {
      const updating = rename(app, 'c1', 'Renamed before delete', 'Original');
      await paused.promise;
      await expect(deleteCanvas('c1')).resolves.toBe(true);
      release.resolve();

      const response = await updating;
      expect(response.statusCode).toBe(500);
      expect(getCanvasStore('c1').read()).toBeNull();
    } finally {
      release.resolve();
      await app.close();
    }
  });
});

describe('whole-Space save', () => {
  it('is not a route: a PUT of a Space is a 404 and writes nothing', async () => {
    createCanvas('c1', 'Original');
    const app = await buildApp();
    try {
      const before = getCanvasStore('c1').read();
      const response = await app.inject({
        method: 'PUT',
        url: '/canvas/c1',
        payload: { version: 0, state: { nodes: [], edges: [] } },
      });

      expect(response.statusCode).toBe(404);
      expect(getCanvasStore('c1').read()).toEqual(before);
    } finally {
      await app.close();
    }
  });
});

describe('POST /api/canvas/:canvasId/execute storage outcomes', () => {
  const execute = (
    app: Awaited<ReturnType<typeof buildApp>>,
    canvasId: string,
    commands: unknown[],
  ) =>
    app.inject({
      method: 'POST',
      url: `/canvas/${canvasId}/execute`,
      payload: {
        edits: editsPerCommand(commands),
      },
    });

  it('keeps node content out of the Space record', async () => {
    createCanvas('c1', 'Original');
    const app = await buildApp();
    try {
      const response = await execute(app, 'c1', [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'n1',
              nodeType: 'note',
              position: { x: 0, y: 0 },
              data: { label: 'Note', content: 'must stay out of space.json' },
            },
          ],
        },
      ]);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ fromVersion: 0, toVersion: 1 });
      const record = getCanvasStore('c1').read();
      expect(record?.version).toBe(1);
      const [node] = (record?.state.nodes ?? []) as CanvasNode[];
      expect(node).toMatchObject({ id: 'n1', type: 'note' });
      expect(node?.data).not.toHaveProperty('content');
      expect(node?.data).not.toHaveProperty('label');
      expect(getCanvasStore('c1').readNode('n1')).toMatchObject({
        label: 'Note',
        content: 'must stay out of space.json',
      });
    } finally {
      await app.close();
    }
  });

  it('does not create a Space that is absent', async () => {
    const app = await buildApp();
    try {
      const response = await execute(app, 'implicit', [
        {
          type: 'CREATE_NODES',
          nodes: [{ nodeType: 'note', position: { x: 0, y: 0 } }],
        },
      ]);

      expect(response.statusCode).toBe(404);
      expect(getCanvasStore('implicit').read()).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('keeps an externally reconciled title across a structure edit', async () => {
    createCanvas('c1', 'Original');
    const store = getCanvasStore('c1');
    expect(store.renameSelf('Finder rename')).toMatchObject({ ok: true });
    const app = await buildApp();
    try {
      const response = await execute(app, 'c1', [
        {
          type: 'CREATE_NODES',
          nodes: [{ nodeType: 'note', position: { x: 0, y: 0 } }],
        },
      ]);

      expect(response.statusCode).toBe(200);
      expect(getCanvasStore('c1').read()).toMatchObject({
        title: 'Finder rename',
        version: 1,
      });
    } finally {
      await app.close();
    }
  });

  it('refuses malformed persisted Sigil metadata without saving', async () => {
    createCanvas('c1', 'Original');
    const app = await buildApp();
    try {
      const seed = await execute(app, 'c1', [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'ink',
              nodeType: 'sketch',
              position: { x: 0, y: 0 },
              data: { strokes: [] },
            },
          ],
        },
      ]);
      expect(seed.statusCode).toBe(200);
      expect(seed.json().edits[0].results[0].applied).toBe(true);
      const before = await space('c1').read();
      const response = await execute(app, 'c1', [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            {
              nodeId: 'ink',
              patch: {
                strokes: [
                  {
                    id: 's0',
                    points: [
                      [0, 0],
                      [10, 10],
                    ],
                    color: 'black',
                    size: 2,
                    resourceBinding: { strokeIds: 42 },
                  },
                ],
              },
            },
          ],
        },
      ]);
      expect(response.statusCode).toBe(200);
      expect(response.json().edits[0].results[0].applied).toBe(false);
      expect(await space('c1').read()).toEqual(before);
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/canvas', () => {
  it('lists through the Space repository and sorts a copy by updatedAt', async () => {
    const source = [
      {
        canvasId: 'older',
        title: 'Older',
        nodeCount: 1,
        createdAt: 1,
        updatedAt: 10,
      },
      {
        canvasId: 'newer',
        title: 'Newer',
        nodeCount: 2,
        createdAt: 2,
        updatedAt: 20,
      },
    ];
    const list = vi.fn().mockResolvedValue(source);
    const spaces = vi.fn(() => ({
      list,
    }));
    vi.mocked(getStructuredStore).mockImplementationOnce(
      () => ({ spaces }) as unknown as ReturnType<typeof getStructuredStore>,
    );

    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/canvas' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ canvases: [source[1], source[0]] });
      expect(source.map((row) => row.canvasId)).toEqual(['older', 'newer']);
      expect(spaces).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});

describe('video cover GET hydration', () => {
  describe.each(['full canvas', 'single-node content'] as const)(
    '%s',
    (read) => {
      it.each([
        {
          name: 'restores the matching sidecar cover instead of structural metadata',
          metadata: {
            coverUrl: 'cover_current.jpg',
            coverSourceSrc: 'current.webm',
          },
          accepted: true,
        },
        {
          name: 'excludes a sidecar cover for a previous source and stale structural values',
          metadata: {
            coverUrl: 'cover_previous.jpg',
            coverSourceSrc: 'previous.webm',
          },
          accepted: false,
        },
        {
          name: 'excludes a sidecar cover without source provenance and stale structural values',
          metadata: { coverUrl: 'cover_unverified.jpg' },
          accepted: false,
        },
        {
          name: 'excludes structural covers when the sidecar has no cover',
          metadata: {},
          accepted: false,
        },
      ])('$name', async ({ metadata, accepted }) => {
        createCanvas('c1', 'Video hydration');
        const store = getCanvasStore('c1');
        const current = store.read();
        if (!current) throw new Error('Missing seeded video canvas');
        // Bypass the structural PUT stripper to represent legacy persisted data.
        store.write({
          ...current,
          state: {
            nodes: [
              {
                id: 'video',
                type: 'video',
                position: { x: 0, y: 0 },
                data: {
                  src: 'previous.webm',
                  coverUrl: 'cover_structural.jpg',
                  coverSourceSrc: 'previous.webm',
                },
              },
            ],
            edges: [],
          },
        });
        expect(
          store.writeNode('video', {
            nodeId: 'video',
            type: 'video',
            label: 'Current video',
            content: '',
            src: 'current.webm',
            ...metadata,
          }),
        ).toMatchObject({ ok: true });
        const structureBefore = store.read();
        const sidecarBefore = store.readNode('video');
        resetStorageCache();

        const app = await buildApp();
        try {
          const response = await app.inject({
            method: 'GET',
            url:
              read === 'full canvas'
                ? '/canvas/c1'
                : '/canvas/c1/nodes/video/content',
          });
          expect(response.statusCode).toBe(200);
          const body = response.json();
          const data = read === 'full canvas' ? body.state.nodes[0].data : body;
          expect(data).toMatchObject({
            src: 'current.webm',
            label: 'Current video',
          });
          // Hydration is a read projection, not a rewrite of legacy structure or metadata.
          expect(getCanvasStore('c1').read()).toEqual(structureBefore);
          expect(getCanvasStore('c1').readNode('video')).toEqual(sidecarBefore);
          if (accepted) {
            expect(data).toMatchObject(metadata);
          } else {
            expect(data).not.toHaveProperty('coverUrl');
            expect(data).not.toHaveProperty('coverSourceSrc');
          }
        } finally {
          await app.close();
        }
      });
    },
  );
});

describe('GET /api/canvas/:canvasId/events', () => {
  it('returns the events in chronological order', async () => {
    createCanvas('c1', 'Canvas One');
    seedEvents('c1', 3);

    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/canvas/c1/events' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        events: [
          { ts: 1, payload: action('n1') },
          { ts: 2, payload: action('n2') },
          { ts: 3, payload: action('n3') },
        ],
      });
      expect(getStructuredStore).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('returns an empty list for a Space with no events', async () => {
    createCanvas('c1', 'Canvas One');

    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/canvas/c1/events' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ events: [] });
    } finally {
      await app.close();
    }
  });

  it('tails to the most recent `limit` events', async () => {
    createCanvas('c1', 'Canvas One');
    seedEvents('c1', 5);

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/events?limit=2',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().events.map((e: { ts: number }) => e.ts)).toEqual([
        4, 5,
      ]);
    } finally {
      await app.close();
    }
  });

  it('drops events older than `since`, within the limit window', async () => {
    createCanvas('c1', 'Canvas One');
    seedEvents('c1', 5);

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/events?since=4',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().events.map((e: { ts: number }) => e.ts)).toEqual([
        4, 5,
      ]);
    } finally {
      await app.close();
    }
  });

  it('applies `since` to the tail the limit already selected', async () => {
    createCanvas('c1', 'Canvas One');
    seedEvents('c1', 5);

    const app = await buildApp();
    try {
      // `limit` tails first (4, 5), then `since` filters that window — so an
      // older `since` cannot reach back past the limit.
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/events?limit=2&since=1',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().events.map((e: { ts: number }) => e.ts)).toEqual([
        4, 5,
      ]);
    } finally {
      await app.close();
    }
  });

  it('404s for a Space that does not exist', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/missing/events',
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ message: 'Canvas not found' });
    } finally {
      await app.close();
    }
  });

  it('does not report a corrupt Space record as missing', async () => {
    createCanvas('c1', 'Canvas One');
    writeFileSync(join(tmp, 'Canvas One', 'space.json'), '{broken', 'utf8');

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/events',
      });

      expect(res.statusCode).toBe(500);
      expect(res.json()).not.toEqual({ message: 'Canvas not found' });
    } finally {
      await app.close();
    }
  });

  it('400s on an invalid query', async () => {
    createCanvas('c1', 'Canvas One');

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/events?limit=not-a-number',
      });

      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('POST /api/canvas/:canvasId/changes/query', () => {
  it('returns the pending records of the named threads that have any', async () => {
    const expected = [change('n1')];
    const readChanges = vi.fn((threadId: string) =>
      Promise.resolve(threadId === 'thread-1' ? expected : []),
    );
    const space = vi.fn(() => ({
      read: vi.fn().mockResolvedValue({ canvasId: 'c1' }),
      changes: { read: readChanges },
    }));
    vi.mocked(getStructuredStore).mockImplementationOnce(
      () => ({ space }) as unknown as ReturnType<typeof getStructuredStore>,
    );

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/canvas/c1/changes/query',
        payload: { threadIds: ['thread-1', 'thread-2', 'thread-1'] },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        threads: { 'thread-1': expected },
        seen: {},
      });
      expect(readChanges).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('rejects a malformed body and an unknown Space', async () => {
    createCanvas('c1', 'Canvas One');

    const app = await buildApp();
    try {
      const malformed = await app.inject({
        method: 'POST',
        url: '/canvas/c1/changes/query',
        payload: { threadIds: 'thread-1' },
      });
      expect(malformed.statusCode).toBe(400);
      const unknown = await app.inject({
        method: 'POST',
        url: '/canvas/missing/changes/query',
        payload: { threadIds: [] },
      });
      expect(unknown.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('/api/canvas/:canvasId/changes/seen', () => {
  it('records what was seen, tells the Space’s pages, and prunes on the next query', async () => {
    createCanvas('c1', 'Canvas One');
    const events: unknown[] = [];
    const unsubscribe = subscribeCanvasUpdates('c1', (event) => {
      events.push(event);
    });

    const app = await buildApp();
    try {
      const marked = await app.inject({
        method: 'POST',
        url: '/canvas/c1/changes/seen',
        payload: {
          seen: [{ threadId: 'thread-1', nodeId: 'n1', key: 'change@f1' }],
        },
      });
      expect(marked.statusCode).toBe(200);
      expect(marked.json()).toEqual({
        seen: { 'thread-1': { n1: 'change@f1' } },
      });
      expect(events).toEqual([
        { type: 'invalidate', data: { seenChanged: true } },
      ]);

      const read = await app.inject({
        method: 'GET',
        url: '/canvas/c1/changes/seen',
      });
      expect(read.json()).toEqual({
        seen: { 'thread-1': { n1: 'change@f1' } },
      });

      // The thread holds no review record, so the cell has nothing to say.
      const queried = await app.inject({
        method: 'POST',
        url: '/canvas/c1/changes/query',
        payload: { threadIds: ['thread-1'] },
      });
      expect(queried.json()).toEqual({ threads: {}, seen: {} });
      const after = await app.inject({
        method: 'GET',
        url: '/canvas/c1/changes/seen',
      });
      expect(after.json()).toEqual({ seen: {} });
    } finally {
      unsubscribe();
      await app.close();
    }
  });

  it('rejects a malformed body and an unknown Space', async () => {
    createCanvas('c1', 'Canvas One');

    const app = await buildApp();
    try {
      const malformed = await app.inject({
        method: 'POST',
        url: '/canvas/c1/changes/seen',
        payload: { seen: [] },
      });
      expect(malformed.statusCode).toBe(400);
      const unknown = await app.inject({
        method: 'POST',
        url: '/canvas/missing/changes/seen',
        payload: { seen: [{ threadId: 't', nodeId: 'n', key: 'k' }] },
      });
      expect(unknown.statusCode).toBe(404);
      const unread = await app.inject({
        method: 'GET',
        url: '/canvas/missing/changes/seen',
      });
      expect(unread.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('DELETE /api/canvas/:canvasId/threads/:threadId/changes/:changeId', () => {
  it('tells the Space’s pages that the thread’s review records changed', async () => {
    const deleteChange = vi.fn((_threadId: string, changeId: string) =>
      Promise.resolve(changeId === 'kept' ? change('n1') : null),
    );
    const space = vi.fn(() => ({
      read: vi.fn().mockResolvedValue({ canvasId: 'c1' }),
      changes: { delete: deleteChange },
    }));
    const store = () =>
      ({ space }) as unknown as ReturnType<typeof getStructuredStore>;
    // One for each of the two requests below.
    vi.mocked(getStructuredStore)
      .mockImplementationOnce(store)
      .mockImplementationOnce(store);
    const events: unknown[] = [];
    const unsubscribe = subscribeCanvasUpdates('c1', (event) => {
      events.push(event);
    });

    const app = await buildApp();
    try {
      const kept = await app.inject({
        method: 'DELETE',
        url: '/canvas/c1/threads/thread-1/changes/kept',
      });
      expect(kept.json()).toEqual({ removed: true });
      expect(events).toEqual([
        { type: 'invalidate', data: { reviewThreadId: 'thread-1' } },
      ]);
      // Nothing was removed, so there is nothing to tell.
      const missing = await app.inject({
        method: 'DELETE',
        url: '/canvas/c1/threads/thread-1/changes/gone',
      });
      expect(missing.json()).toEqual({ removed: false });
      expect(events).toHaveLength(1);
    } finally {
      unsubscribe();
      await app.close();
    }
  });
});

describe('GET /api/canvas/:canvasId/threads/:threadId/changes', () => {
  it('reads change records through one structured Space handle', async () => {
    const expected = [change('n1')];
    const readRecord = vi.fn().mockResolvedValue({ canvasId: 'c1' });
    const readChanges = vi.fn().mockResolvedValue(expected);
    const space = vi.fn(() => ({
      read: readRecord,
      changes: { read: readChanges },
    }));
    vi.mocked(getStructuredStore).mockImplementationOnce(
      () => ({ space }) as unknown as ReturnType<typeof getStructuredStore>,
    );

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/threads/thread-1/changes',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ changes: expected });
      expect(getStructuredStore).toHaveBeenCalledTimes(1);
      expect(space).toHaveBeenCalledTimes(1);
      expect(space).toHaveBeenCalledWith('c1');
      expect(readRecord).toHaveBeenCalledTimes(1);
      expect(readChanges).toHaveBeenCalledWith('thread-1');
    } finally {
      await app.close();
    }
  });

  it('returns an empty list when the thread has no changes', async () => {
    createCanvas('c1', 'Canvas One');

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/threads/thread-1/changes',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ changes: [] });
    } finally {
      await app.close();
    }
  });

  it('404s for a Space that does not exist', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/missing/threads/thread-1/changes',
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ message: 'Canvas not found' });
    } finally {
      await app.close();
    }
  });

  it('does not report a corrupt Space record as missing', async () => {
    createCanvas('c1', 'Canvas One');
    writeFileSync(join(tmp, 'Canvas One', 'space.json'), '{broken', 'utf8');

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/threads/thread-1/changes',
      });

      expect(res.statusCode).toBe(500);
      expect(res.json()).not.toEqual({ message: 'Canvas not found' });
    } finally {
      await app.close();
    }
  });

  it('rejects a corrupt change-record array', async () => {
    createCanvas('c1', 'Canvas One');
    await getStructuredStore()
      .space('c1')
      .changes.append('thread-1', [change('n1')]);
    writeFileSync(changesPath('c1', 'thread-1'), '{}', 'utf8');

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/canvas/c1/threads/thread-1/changes',
      });

      expect(res.statusCode).toBe(500);
    } finally {
      await app.close();
    }
  });
});

/**
 * Serve the real Disk stores under a profile that claims to keep Spaces in
 * tables, so `diskTree` is absent while every record still reads back.
 *
 * The alternative — waiting for a second adapter — would leave the declared
 * refusals unexercised on the only profile that exists.
 */
function useTablesProfile(): () => void {
  const real = getStorage();
  return setStorageForTesting(
    composeStorage(
      { ...real.profile, structured: { kind: 'sqlite' } },
      real.structured,
      real.blobs,
    ),
  );
}

describe('Disk-only capability refusals', () => {
  it.each(['headers only', 'partial file'] as const)(
    'rejects an unsupported import with %s without waiting for the upload to finish',
    async (uploadState) => {
      const restore = useTablesProfile();
      const app = await buildApp();
      let upload: ClientRequest | undefined;
      try {
        const address = await app.listen({ port: 0, host: '127.0.0.1' });
        const body = await new Promise<string>((resolve, reject) => {
          upload = httpRequest(
            `${address}/canvas/import`,
            {
              method: 'POST',
              headers: {
                'content-type':
                  'multipart/form-data; boundary=unfinished-upload',
                'transfer-encoding': 'chunked',
              },
            },
            (response) => {
              let body = '';
              response.setEncoding('utf8');
              response.on('data', (chunk: string) => {
                body += chunk;
              });
              response.on('error', reject);
              response.on('end', () => {
                if (response.statusCode !== 400) {
                  reject(new Error(`Unexpected status ${response.statusCode}`));
                } else resolve(body);
              });
            },
          );
          upload.on('error', reject);
          upload.setTimeout(2_000, () => {
            upload?.destroy(
              new Error('Import waited for unsupported upload data'),
            );
          });
          // Leave the request open: neither a client that has not sent a file
          // nor one stalled partway through a file should delay this refusal.
          upload.flushHeaders();
          if (uploadState === 'partial file') {
            upload.write(
              '--unfinished-upload\r\n' +
                'Content-Disposition: form-data; name="file"; filename="space.zip"\r\n' +
                'Content-Type: application/zip\r\n\r\n',
            );
            upload.write(Buffer.alloc(64 * 1024));
          }
        });
        expect(JSON.parse(body)).toEqual({
          code: 'STORAGE_CAPABILITY_UNAVAILABLE',
          message: unavailableCapabilityMessage('space-bundle-import'),
        });
      } finally {
        upload?.destroy();
        await app.close();
        restore();
      }
    },
  );

  it('preflights Disk export without sending an archive, then still downloads it', async () => {
    createCanvas('c1', 'Disk Space');
    const app = await buildApp();
    try {
      const checked = await app.inject({
        method: 'GET',
        url: '/canvas/c1/export?check=true',
      });
      expect(checked.statusCode).toBe(204);
      expect(checked.body).toBe('');
      expect(checked.headers['content-disposition']).toBeUndefined();
      const download = await app.inject({
        method: 'GET',
        url: '/canvas/c1/export',
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers['content-type']).toBe('application/zip');
      expect(download.rawPayload.subarray(0, 2).toString()).toBe('PK');
      const missing = await app.inject({
        method: 'GET',
        url: '/canvas/missing/export?check=true',
      });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it.each(['', '?includeHistory=false'])(
    'excludes dispatch screenshots even with damaged or missing records on export%s',
    async (query) => {
      const canvasId = 'canvas-export';
      createCanvas(canvasId, 'Export');
      const context = {
        workspaceId: getWorkspaceHandle()?.workspaceId ?? '',
        owner: null,
        routerProfileId: null,
      };
      const add = (requestId: string) =>
        dispatchStore.add(
          {
            requestId,
            canvasId,
            turn: { content: 'look', groundingVisual: grounding },
            placement: { x: 0, y: 0 },
            sourceNodeIds: [],
            agentBinding: { kind: 'internal' },
          },
          context,
        );
      await add('normal');
      await add('damaged');
      const db = new DatabaseSync(diskSpaceDispatchesPath());
      try {
        const changed = db
          .prepare(
            `UPDATE huabu_space_dispatches SET record = json_set(record, '$.stage', 'unknown') WHERE workspace_id = ? AND canvas_id = ? AND request_id = 'damaged'`,
          )
          .run(context.workspaceId, canvasId);
        expect(changed.changes).toBe(1);
        db.exec(
          `CREATE TRIGGER interrupt_dispatch BEFORE INSERT ON huabu_space_dispatches BEGIN SELECT RAISE(ABORT, 'interrupted insert'); END`,
        );
        await expect(add('interrupted')).rejects.toThrow('interrupted insert');
      } finally {
        db.exec('DROP TRIGGER IF EXISTS interrupt_dispatch');
        db.close();
      }
      const uploads = space(canvasId).uploads;
      expect(await uploads.list()).toHaveLength(3);
      const keep = [
        'attachment.png',
        'dispatch-mine.png',
        `dispatch-${'g'.repeat(64)}.png`,
      ];
      for (const name of keep) await uploads.put(name, Buffer.from(name));
      const app = await buildApp();
      try {
        const exported = await app.inject({
          method: 'GET',
          url: `/canvas/${canvasId}/export${query}`,
        });
        expect(exported.statusCode).toBe(200);
        const files = await new Promise<string[]>((resolve, reject) => {
          yauzl.fromBuffer(exported.rawPayload, (error, zip) => {
            if (error || !zip) return reject(error ?? new Error('Invalid ZIP'));
            const entries: string[] = [];
            zip.on('entry', (entry) => entries.push(entry.fileName));
            zip.on('error', reject);
            zip.on('end', () => resolve(entries));
          });
        });
        expect(
          files
            .filter(
              (name) => name.startsWith('.upload/') && !name.endsWith('/'),
            )
            .sort(),
        ).toEqual(keep.map((name) => `.upload/${name}`).sort());
      } finally {
        await app.close();
      }
    },
  );

  it('refuses an unsupported export during preflight using the same policy as download', async () => {
    createCanvas('c1', 'Tables Space');
    const restore = useTablesProfile();
    const app = await buildApp();
    try {
      const checked = await app.inject({
        method: 'GET',
        url: '/canvas/c1/export?check=true',
      });
      expect(checked.statusCode).toBe(400);
      expect(checked.json()).toEqual({
        code: 'STORAGE_CAPABILITY_UNAVAILABLE',
        message: unavailableCapabilityMessage('space-bundle-export'),
      });
      const body = multipartBody(
        'space.zip',
        'application/zip',
        Buffer.from('zip'),
      );
      const imported = await app.inject({
        method: 'POST',
        url: '/canvas/import',
        ...body,
      });
      expect(imported.statusCode).toBe(400);
      expect(imported.json()).toEqual({
        code: 'STORAGE_CAPABILITY_UNAVAILABLE',
        message: unavailableCapabilityMessage('space-bundle-import'),
      });
    } finally {
      await app.close();
      restore();
    }
  });

  it('refuses in the same words the profile declared at startup', async () => {
    createCanvas('c1', 'Tables Space');
    const restore = useTablesProfile();
    const app = await buildApp();
    try {
      const exported = await app.inject({
        method: 'GET',
        url: '/canvas/c1/export',
      });
      expect(exported.statusCode).toBe(400);
      expect((exported.json() as { message: string }).message).toBe(
        unavailableCapabilityMessage('space-bundle-export'),
      );

      const revealed = await app.inject({
        method: 'POST',
        url: '/canvas/c1/reveal-nodes',
      });
      expect(revealed.statusCode).toBe(400);
      expect((revealed.json() as { message: string }).message).toBe(
        unavailableCapabilityMessage('reveal-space-folder'),
      );
    } finally {
      await app.close();
      restore();
    }
  });

  it('still reports a missing folder as missing on Disk', async () => {
    // The refusal above must not swallow the other failure: on Disk the
    // capability is present, so a Space whose directory is gone is data
    // trouble, not a profile limitation.
    createCanvas('c2', 'Vanished Space');
    const tree = space('c2').diskTree;
    if (!tree) throw new Error('Expected the Disk backend in this test');
    rmSync(tree.directory(), { recursive: true, force: true });

    const app = await buildApp();
    try {
      const exported = await app.inject({
        method: 'GET',
        url: '/canvas/c2/export',
      });
      expect(exported.statusCode).toBe(404);
      expect((exported.json() as { message: string }).message).toMatch(
        /not found/i,
      );
    } finally {
      await app.close();
    }
  });
});

describe('Space export/import persistence', () => {
  it('strips legacy topology before publishing while preserving children, content, and artifacts', async () => {
    createCanvas('c1', 'Legacy Import');
    const store = getCanvasStore('c1');
    const current = store.read()!;
    const sourceState = {
      viewport: { x: 12, y: 34, zoom: 0.5 },
      nodes: [
        {
          id: 'portal',
          type: 'canvasRef',
          position: { x: 100, y: 200 },
          data: {},
        },
        {
          id: 'pin',
          type: 'frameRef',
          parentId: 'portal',
          position: { x: 10, y: 20 },
          data: {},
        },
        { id: 'ref', type: 'nodeRef', position: { x: 0, y: 0 }, data: {} },
        {
          id: 'frame',
          type: 'frame',
          parentId: 'pin',
          extent: 'parent',
          position: { x: 3, y: 4 },
          data: {},
        },
        {
          id: 'note',
          type: 'note',
          parentId: 'frame',
          position: { x: 5, y: 6 },
          data: { label: 'Note', src: '/api/canvas/c1/artifact/asset.bin' },
        },
        {
          id: 'preview',
          type: 'spacePreview',
          position: { x: 700, y: 0 },
          data: { targetCanvasId: 'c1' },
        },
      ],
      edges: [
        { id: 'portal-edge', source: 'portal', target: 'note' },
        { id: 'pin-edge', source: 'note', target: 'pin' },
        { id: 'ref-edge', source: 'ref', target: 'note' },
        { id: 'ordinary-edge', source: 'frame', target: 'note' },
        { id: 'dangling-edge', source: 'missing', target: 'note' },
      ],
    };
    store.write({ ...current, version: 1, state: sourceState });
    store.writeNode('note', {
      nodeId: 'note',
      type: 'note',
      label: 'Note',
      content: 'Keep the source content',
    });
    store.writeNode('portal', {
      nodeId: 'portal',
      type: 'canvasRef',
      label: 'Historical portal',
      content: 'Keep the historical sidecar',
    });
    const blob = Buffer.from([0, 1, 2, 255]);
    await space('c1').artifacts.put('asset.bin', blob);
    // Set aside by the artifact sweep: nothing uses it, so no copy needs it.
    await space('c1').held.put('set-aside.bin', blob);
    // The screenshot a Space Assistant message on its way carried: a copy has no use for it.
    // A file of the person's named alike is theirs, and goes.
    await dispatchStore.add(
      {
        requestId: 'r1',
        canvasId: 'c1',
        turn: { content: 'x', groundingVisual: grounding },
        placement: { x: 0, y: 0 },
        sourceNodeIds: [],
        agentBinding: { kind: 'internal' },
      },
      {
        workspaceId: getWorkspaceHandle()?.workspaceId ?? '',
        owner: null,
        routerProfileId: null,
      },
    );
    await space('c1').uploads.put('dispatch-mine.png', blob);
    const sourceBefore = store.read();
    const app = await buildApp();
    try {
      const exported = await app.inject({
        method: 'GET',
        url: '/canvas/c1/export',
      });
      expect(exported.statusCode).toBe(200);
      const upload = multipartBody(
        'legacy.huabu.zip',
        'application/zip',
        exported.rawPayload,
      );
      const imported = await app.inject({
        method: 'POST',
        url: '/canvas/import',
        ...upload,
      });
      expect(imported.statusCode).toBe(200);
      const importedId = imported.json<{ canvasId: string }>().canvasId;
      resetStorageCache();

      // Inspect the unfiltered repository record: composed reads alone would
      // hide a regression that still persisted the imported legacy nodes.
      const record = await getStructuredStore().space(importedId).read();
      const [frame, note, preview] = record?.state.nodes as CanvasNode[];
      const importedIds = [frame.id, note.id, preview.id];
      expect(new Set(importedIds).size).toBe(3);
      for (const id of importedIds) {
        expect(id).toMatch(/^node-/);
        expect(sourceState.nodes.some((node) => node.id === id)).toBe(false);
      }
      expect(record).toMatchObject({
        canvasId: importedId,
        version: 1,
        state: {
          viewport: sourceState.viewport,
          nodes: [
            {
              id: frame.id,
              type: 'frame',
              position: { x: 113, y: 224 },
              data: {},
            },
            {
              ...sourceState.nodes[4],
              id: note.id,
              parentId: frame.id,
              data: {
                label: 'Note',
                src: `/api/canvas/${importedId}/artifact/asset.bin`,
              },
            },
            {
              ...sourceState.nodes[5],
              id: preview.id,
              data: { targetCanvasId: importedId },
            },
          ],
          edges: [
            {
              id: expect.stringMatching(/^edge-/),
              source: frame.id,
              target: note.id,
            },
            {
              id: expect.stringMatching(/^edge-/),
              source: 'missing',
              target: note.id,
            },
          ],
        },
      });
      expect(frame).not.toHaveProperty('parentId');
      expect(frame).not.toHaveProperty('extent');
      const reopened = getCanvasStore(importedId);
      expect(reopened.readNode(note.id)?.content).toBe(
        'Keep the source content',
      );
      expect(await space(importedId).held.list()).toEqual([]);
      expect(
        (await space(importedId).uploads.list()).map((b) => b.name),
      ).toEqual(['dispatch-mine.png']);
      const sidecars = await space(importedId).nodes.list();
      expect(sidecars.has('note')).toBe(false);
      expect(sidecars.has('portal')).toBe(false);
      const historical = [...sidecars.values()].find(
        (entry) => entry.record.type === 'canvasRef',
      )?.record;
      expect(historical).toMatchObject({
        nodeId: expect.stringMatching(/^node-/),
        content: 'Keep the historical sidecar',
      });
      expect(historical?.nodeId).not.toBe('portal');
      expect(await space(importedId).artifacts.read('asset.bin')).toEqual(blob);
      expect(getCanvasStore('c1').read()).toEqual(sourceBefore);
      expect(await space('c1').artifacts.read('asset.bin')).toEqual(blob);
    } finally {
      await app.close();
    }
  });

  it.each(['canvas/../../outside', '../outside', 'canvas\\..\\outside'])(
    'rejects unsafe import staging identities: %s',
    (id) => {
      expect(() => stageDiskSpaceImport(id)).toThrow();
    },
  );

  it('omits prompt logs, discards imported execution state, and preserves passive extensions', async () => {
    createCanvas('c1', 'Private Export');
    const promptStore = await space('c1').extension('huabu.prompt.log');
    const memoryStore = await space('c1').extension('huabu.memory');
    const executionStore = await space('c1').extension('huabu.agentexecution');
    if (
      promptStore?.kind !== 'disk' ||
      memoryStore?.kind !== 'disk' ||
      executionStore?.kind !== 'disk'
    ) {
      throw new Error('Expected Disk stores');
    }
    writeFileSync(
      join(promptStore.directory, 'thread.prompt.log'),
      'private system and user prompt',
      'utf8',
    );
    writeFileSync(
      join(memoryStore.directory, 'state.json'),
      JSON.stringify({ counter: 17 }),
      'utf8',
    );
    writeFileSync(
      join(executionStore.directory, 'state.sqlite'),
      'Source execution state',
      'utf8',
    );

    const app = await buildApp();
    try {
      const exported = await app.inject({
        method: 'GET',
        url: '/canvas/c1/export?includeHistory=false',
      });
      expect(exported.statusCode).toBe(200);

      const upload = multipartBody(
        'private-export.huabu.zip',
        'application/zip',
        exported.rawPayload,
      );
      expect(exported.rawPayload.includes('.ext/huabu.agentexecution/')).toBe(
        false,
      );
      const imported = await app.inject({
        method: 'POST',
        url: '/canvas/import',
        payload: upload.payload,
        headers: upload.headers,
      });
      expect(imported.statusCode).toBe(200);
      expect(
        await space(imported.json().canvasId).extension(
          'huabu.agentexecution',
          true,
        ),
      ).toBeNull();
      expect(
        readFileSync(join(executionStore.directory, 'state.sqlite'), 'utf8'),
      ).toBe('Source execution state');
      const importedId = (imported.json() as { canvasId: string }).canvasId;

      const importedPrompt =
        await space(importedId).extension('huabu.prompt.log');
      const importedMemory = await space(importedId).extension('huabu.memory');
      if (importedPrompt?.kind !== 'disk' || importedMemory?.kind !== 'disk') {
        throw new Error('Expected imported Disk stores');
      }
      expect(
        existsSync(join(importedPrompt.directory, 'thread.prompt.log')),
      ).toBe(false);
      expect(
        readFileSync(join(importedMemory.directory, 'state.json'), 'utf8'),
      ).toContain('17');
    } finally {
      await app.close();
    }
  });

  it('round-trips topology, sidecars, history, and blobs after a cache reopen', async () => {
    createCanvas('c1', 'Round Trip');
    const store = getCanvasStore('c1');
    const current = store.read()!;
    store.write({
      ...current,
      version: 1,
      state: {
        nodes: [
          {
            id: 'n1',
            type: 'note',
            position: { x: 0, y: 0 },
            data: {
              label: 'Note',
              src: '/api/canvas/c1/artifact/asset.bin',
            },
          },
          {
            id: 'export-agent',
            type: 'question',
            position: { x: 100, y: 0 },
            data: { threadId: 'thread-export' },
          },
        ],
        edges: [],
      },
      updatedAt: current.updatedAt + 1,
    });
    expect(
      store.writeNode('n1', {
        nodeId: 'n1',
        type: 'note',
        label: 'Note',
        content: 'persisted body',
      }),
    ).toMatchObject({ ok: true });
    const seededSpace = getStructuredStore().space('c1');
    await seededSpace.events.append([{ payload: action('n1'), ts: 1 }]);
    getCanvasStore('c1').appendDeltaLogEntry({
      version: 1,
      ts: 2,
      commands: [],
      deltas: [],
      originator: { source: 'agent' },
    });
    const [change] = extractCanvasChanges([
      {
        type: 'INSERT_NODE',
        node: {
          id: 'review-node',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Review', content: 'Persist this change' },
        },
      },
    ]);
    const storedChanges = await seededSpace.changes.append('thread-export', [
      change,
    ]);
    const blob = Buffer.from([0, 1, 2, 3, 255]);
    await space('c1').artifacts.put('asset.bin', blob);

    const app = await buildApp();
    try {
      const exported = await app.inject({
        method: 'GET',
        url: '/canvas/c1/export',
      });
      expect(exported.statusCode).toBe(200);
      expect(exported.headers['content-type']).toContain('application/zip');

      const upload = multipartBody(
        'round-trip.huabu.zip',
        'application/zip',
        exported.rawPayload,
      );
      const imported = await app.inject({
        method: 'POST',
        url: '/canvas/import',
        payload: upload.payload,
        headers: upload.headers,
      });
      expect(imported.statusCode).toBe(200);
      const importedId = (imported.json() as { canvasId: string }).canvasId;
      expect(importedId).not.toBe('c1');

      // Discard every live adapter/index so the assertions exercise the
      // imported bytes through a genuinely fresh handle.
      resetStorageCache();
      const reopened = getCanvasStore(importedId);
      const record = reopened.read();
      expect(record).toMatchObject({
        canvasId: importedId,
        title: 'Round Trip (2)',
        version: 1,
      });
      expect(JSON.stringify(record?.state)).toContain(
        `/api/canvas/${importedId}/artifact/asset.bin`,
      );
      const [note, agent] = record?.state.nodes as CanvasNode[];
      expect(note.id).toMatch(/^node-/);
      expect(note.id).not.toBe('n1');
      expect(reopened.readNode('n1')).toBeNull();
      expect(reopened.readNode(note.id)?.content).toBe('persisted body');
      const importedSpace = getStructuredStore().space(importedId);
      expect(await importedSpace.events.read()).toMatchObject([
        { payload: { node: { id: note.id, label: 'n1' } }, ts: 1 },
      ]);
      expect(
        (await importedSpace.events.read()).map((event) => event.ts),
      ).toEqual([1]);
      expect(
        getCanvasStore(importedId)
          .readDeltaLogSince(0)
          .map((entry) => entry.version),
      ).toEqual([1]);
      expect(agent.data.threadId).not.toBe('thread-export');
      expect(
        await importedSpace.changes.read(String(agent.data.threadId)),
      ).toEqual(storedChanges);
      expect(await space(importedId).artifacts.read('asset.bin')).toEqual(blob);
    } finally {
      await app.close();
    }
  });
});

describe('Space export/import and reliable-save state', () => {
  const OPERATION = '0b6f3c52-7d1e-4c7a-9f3b-2a6f0e9d4c11';
  const KEY = { principalId: 'user:alice', operationId: OPERATION };

  /** A Space with a stamp baseline and one stored response. */
  async function seedSavedSpace(): Promise<{ basis: string; saveDir: string }> {
    createCanvas('c1', 'Saved');
    const handle = space('c1');
    const stamps = await handle.save.stamps();
    const record = await handle.read();
    if (!stamps || !record) throw new Error('Test Space is missing');
    const written = await handle.write({
      expectedVersion: record.version,
      nextRecord: {
        ...record,
        version: record.version + 1,
        state: {
          ...record.state,
          nodes: [
            { id: 'n1', type: 'note', position: { x: 0, y: 0 }, data: {} },
          ],
        },
      },
      nodeMutations: [
        {
          kind: 'put',
          nodeId: 'n1',
          record: { nodeId: 'n1', type: 'note', label: 'n1', content: 'body' },
          authoritativeInsert: true,
        },
      ],
      result: { key: KEY, digest: 'a'.repeat(64), response: { stored: true } },
    });
    expect(written).toEqual({ ok: true });
    const saveDir = join(handle.diskTree!.directory(), '.history', 'save');
    expect(existsSync(join(saveDir, 'head.json'))).toBe(true);
    expect(readdirSync(join(saveDir, 'results'))).toHaveLength(1);
    return {
      basis: encodeBasis(stamps.lineage, record.version + 1),
      saveDir,
    };
  }

  async function importBundle(
    app: Awaited<ReturnType<typeof buildApp>>,
    bundle: Buffer,
  ): Promise<string> {
    const upload = multipartBody('saved.huabu.zip', 'application/zip', bundle);
    const imported = await app.inject({
      method: 'POST',
      url: '/canvas/import',
      payload: upload.payload,
      headers: upload.headers,
    });
    expect(imported.statusCode).toBe(200);
    return (imported.json() as { canvasId: string }).canvasId;
  }

  /** The imported Space is a new Space: nothing of the source's saves. */
  async function expectFreshSaveState(
    importedId: string,
    sourceBasis: string,
  ): Promise<void> {
    resetStorageCache();
    const imported = space(importedId);
    expect(
      existsSync(join(imported.diskTree!.directory(), '.history', 'save')),
    ).toBe(false);
    await expect(imported.save.lookup(KEY)).resolves.toBeNull();
    // Its baseline is its own, so a read version of the source is refused.
    const stamps = await imported.save.stamps();
    expect(stamps?.lineage).not.toBe(parseBasis(sourceBasis)?.lineage);
    await expect(
      executeOnServer({
        canvasId: importedId,
        commands: [],
        originator: { source: 'ui' },
        basis: sourceBasis,
      }),
    ).rejects.toBeInstanceOf(ExecuteBasisError);
  }

  it.each(['', '?includeHistory=false'])(
    'leaves stamps and stored responses out of an export (%s)',
    async (query) => {
      const { basis } = await seedSavedSpace();
      const app = await buildApp();
      try {
        const exported = await app.inject({
          method: 'GET',
          url: `/canvas/c1/export${query}`,
        });
        expect(exported.statusCode).toBe(200);
        // Stored names are plain bytes in a ZIP, compressed or not.
        expect(exported.rawPayload.includes('.history/save')).toBe(false);

        await expectFreshSaveState(
          await importBundle(app, exported.rawPayload),
          basis,
        );
        // The source keeps what it had.
        await expect(space('c1').save.lookup(KEY)).resolves.toMatchObject({
          response: { stored: true },
        });
      } finally {
        await app.close();
      }
    },
  );

  it('drops save and execution state carried by a bundle that was not made by this export', async () => {
    const { basis, saveDir } = await seedSavedSpace();
    // An intent as a crashed writer would leave it, to be sure it is not
    // carried over and "finished" in the copy.
    writeFileSync(
      join(saveDir, 'pending.json'),
      JSON.stringify({ v: 1, toVersion: 1, result: {}, delta: null }),
    );
    const archive = new ZipArchive();
    const chunks: Buffer[] = [];
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    const finished = new Promise<void>((resolve, reject) => {
      archive.on('end', resolve);
      archive.on('error', reject);
    });
    archive.append(JSON.stringify({ version: '2', title: 'Saved' }), {
      name: 'manifest.json',
    });
    archive.append('Source queue and enabled schedules', {
      name: '.ext/huabu.agentexecution/state.sqlite',
    });
    archive.glob('**/*', { cwd: space('c1').diskTree!.directory(), dot: true });
    await archive.finalize();
    await finished;
    const bundle = Buffer.concat(chunks);
    expect(bundle.includes('.history/save/head.json')).toBe(true);
    rmSync(join(saveDir, 'pending.json'));

    const app = await buildApp();
    try {
      const importedId = await importBundle(app, bundle);
      await expectFreshSaveState(importedId, basis);
      expect(
        await space(importedId).extension('huabu.agentexecution', true),
      ).toBeNull();
    } finally {
      await app.close();
    }
  });
});
