// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * What the dispatch store must do on every storage profile. Run on Disk and
 * SQLite with the ordinary suite (`dispatch-store.test.ts`) and on every
 * profile `pnpm test:storage-backends` provisions (`dispatch-store.remote.test.ts`),
 * Postgres included, so one body answers for all the ledgers.
 */

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createId } from '@huabu/shared';

import { SpaceDispatchService } from './dispatch-service.js';
import { dispatchStore, type DispatchKey } from './dispatch-store.js';
import {
  activateWorkspace,
  createNamedWorkspace,
  createSpace,
  deleteSpace,
  getDispatchLedger,
  getStorage,
  getStructuredStore,
  space,
} from '../../storage/index.js';
import { describeProfile, mountTestWorkspace } from '../../storage/testing.js';
import { getWorkspaceHandle, setWorkspacePath } from '../../workspace.js';

import type { RouterOptions } from './router-session.js';
import type { StorageProfile } from '../../storage/profile.js';
import type { MountedTestStorage } from '../../storage/testing.js';
import type { SpaceDispatchPayload } from '@huabu/shared';

const PNG = `data:image/png;base64,${Buffer.from('not really a png').toString('base64')}`;

const grounding = {
  kind: 'visible-canvas' as const,
  dataUrl: PNG,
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

/** Make every deletion of a Space's scratch blobs fail, as a full disk or a lost connection would. Resolves to how to stop. */
function failingBlobDeletes(): () => void {
  const storage = getStorage();
  const real = storage.space.bind(storage);
  const spy = vi.spyOn(storage, 'space').mockImplementation((canvasId) => {
    const handle = real(canvasId);
    const uploads = new Proxy(handle.uploads, {
      get: (target, key) =>
        key === 'delete'
          ? async () => {
              throw new Error('the blob cannot be deleted');
            }
          : Reflect.get(target, key, target),
    });
    return new Proxy(handle, {
      get: (target, key) =>
        key === 'uploads' ? uploads : Reflect.get(target, key, target),
    });
  });
  return () => spy.mockRestore();
}

export function describeDispatchStoreContract(profile: StorageProfile): void {
  describe(`dispatch store (${describeProfile(profile)})`, () => {
    let mounted: MountedTestStorage;
    let canvasId: string;
    let otherCanvasId: string;
    const context = () => ({
      workspaceId: getWorkspaceHandle()?.workspaceId ?? '',
      owner: null,
      routerProfileId: null,
    });
    const body = (
      requestId: string,
      overrides: Partial<SpaceDispatchPayload> = {},
    ): SpaceDispatchPayload => ({
      requestId,
      canvasId,
      turn: {
        content: 'make a chart',
        canvasContext: {
          selectedNodes: [{ id: 'n1', type: 'image', src: 'picture.png' }],
        },
      },
      placement: { x: 0, y: 0 },
      sourceNodeIds: [],
      agentBinding: { kind: 'internal' },
      ...overrides,
    });
    const key = (requestId: string, id = canvasId): DispatchKey => ({
      workspaceId: context().workspaceId,
      canvasId: id,
      requestId,
    });

    beforeEach(async () => {
      mounted = await mountTestWorkspace(profile, 'dispatch-store-');
      canvasId = createId('canvas');
      otherCanvasId = createId('canvas');
      for (const id of [canvasId, otherCanvasId])
        if (!(await createSpace(id, id)).ok) throw new Error('No Space');
    });
    afterEach(async () => {
      await mounted?.close();
    });

    it('adds a dispatch once per request id', async () => {
      const first = await dispatchStore.add(body('r1'), context(), 100);
      expect(first.created).toBe(true);
      const again = await dispatchStore.add(
        body('r1', { turn: { content: 'something else' } }),
        context(),
        200,
      );
      expect(again.created).toBe(false);
      expect(again.record.body.turn.content).toBe('make a chart');
      expect((await dispatchStore.get(key('r1')))?.createdAt).toBe(100);
    });

    it('finds a dispatch added after it has already looked, in a Space that had none', async () => {
      expect(await dispatchStore.open()).toEqual([]);
      await dispatchStore.add(
        body('r1', { canvasId: otherCanvasId }),
        context(),
      );
      expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
        'r1',
      ]);
      await dispatchStore.add(body('r2'), context());
      expect(
        (await dispatchStore.open()).map((r) => r.requestId).sort(),
      ).toEqual(['r1', 'r2']);
    });

    it('keeps a request id to its Space', async () => {
      await dispatchStore.add(body('r1'), context());
      await dispatchStore.add(
        body('r1', { canvasId: otherCanvasId }),
        context(),
      );
      expect(await dispatchStore.get(key('r1'))).toBeDefined();
      expect(await dispatchStore.get(key('r1', otherCanvasId))).toBeDefined();
      expect(
        (await dispatchStore.open()).map((r) => r.canvasId).sort(),
      ).toEqual([canvasId, otherCanvasId].sort());
    });

    it('answers undefined for a dispatch it does not hold, in a Space with or without any', async () => {
      expect(await dispatchStore.get(key('nope'))).toBeUndefined();
      await dispatchStore.add(body('r1'), context());
      expect(await dispatchStore.get(key('nope'))).toBeUndefined();
      expect(
        await dispatchStore.update(key('nope'), { stage: 'done' }),
      ).toBeUndefined();
      expect(await dispatchStore.get(key('r1', otherCanvasId))).toBeUndefined();
    });

    it('lists what still owes work, oldest first, from every Space of the Workspace', async () => {
      await dispatchStore.add(
        body('late', { canvasId: otherCanvasId }),
        context(),
        300,
      );
      await dispatchStore.add(body('early'), context(), 100);
      await dispatchStore.add(body('settled'), context(), 200);
      await dispatchStore.update(key('settled'), { stage: 'done' }, 250);
      expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
        'early',
        'late',
      ]);
    });

    it('keeps admission order for dispatches admitted in the same millisecond', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(5_000);
      // Request ids that sort against admission order.
      for (const id of ['z', 'm', 'a'])
        await dispatchStore.add(body(id), context());
      vi.restoreAllMocks();
      expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
        'z',
        'm',
        'a',
      ]);
    });

    it('does not list a dispatch of another Workspace', async () => {
      await dispatchStore.add(body('mine'), context());
      await dispatchStore.add(body('theirs'), {
        ...context(),
        workspaceId: 'another-workspace',
      });
      expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
        'mine',
      ]);
      expect(await dispatchStore.stored()).toHaveLength(1);
      expect(
        await dispatchStore.get({
          ...key('mine'),
          workspaceId: 'another-workspace',
        }),
      ).toBeUndefined();
      expect(
        await dispatchStore.get({
          ...key('theirs'),
          workspaceId: 'another-workspace',
        }),
      ).toMatchObject({ workspaceId: 'another-workspace' });
    });

    it('settles a router timeout in the original Workspace without replay on return', async () => {
      const first = getWorkspaceHandle();
      if (!first) throw new Error('No Workspace');
      const original = key('switch');
      await dispatchStore.add(body('switch'), {
        ...context(),
        routerProfileId: 'test',
      });
      const decide = vi.fn(
        (_record: unknown, _workers: unknown, options: RouterOptions) => {
          options.onPhase?.('thinking');
          return new Promise<never>((_, reject) => {
            options.signal.addEventListener(
              'abort',
              () => reject(options.signal.reason),
              { once: true },
            );
          });
        },
      );
      const deliver = vi.fn();
      const update = vi.fn(dispatchStore.update);
      const open = vi.fn(dispatchStore.open);
      const service = new SpaceDispatchService({
        store: { ...dispatchStore, update, open },
        readWorkers: async () => ({ workers: [], nodes: [] }),
        canWrite: async () => true,
        decide,
        deliverNewWorker: deliver,
        deliverToWorker: deliver,
        now: Date.now,
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        service.kick();
        await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
        if (profile.structured.kind === 'disk')
          setWorkspacePath(join(mounted.workspacePath, 'second'));
        else await activateWorkspace(await createNamedWorkspace('Second'));
        const secondCanvasId = createId('canvas');
        expect((await createSpace(secondCanvasId, 'Second')).ok).toBe(true);
        const other = key('switch', secondCanvasId);
        const { record } = await dispatchStore.add(
          body('switch', { canvasId: secondCanvasId }),
          context(),
        );
        await vi.advanceTimersByTimeAsync(180_000);
        await vi.waitFor(() =>
          expect(update.mock.settledResults[0]).toMatchObject({
            type: 'fulfilled',
            value: { ...original, stage: 'failed' },
          }),
        );
        expect(await dispatchStore.get(other)).toEqual(record);
        expect(await service.get(original)).toBeUndefined();
        if (profile.structured.kind === 'disk')
          setWorkspacePath(mounted.workspacePath);
        else await activateWorkspace(first);
        expect(await dispatchStore.get(original)).toMatchObject({
          stage: 'failed',
          error: expect.stringMatching(/timed out/i),
        });
        open.mockClear();
        service.kick();
        await vi.waitFor(() =>
          expect(open.mock.settledResults[0]).toMatchObject({
            type: 'fulfilled',
            value: [],
          }),
        );
        expect(decide).toHaveBeenCalledOnce();
        expect(deliver).not.toHaveBeenCalled();
      } finally {
        service.stop();
        vi.useRealTimers();
      }
    });

    it('changes one dispatch and leaves the others as they were', async () => {
      await dispatchStore.add(body('a'), context(), 100);
      await dispatchStore.add(body('b'), context(), 200);
      const changed = await dispatchStore.update(
        key('a'),
        { stage: 'decided', attempts: 2 },
        300,
      );
      expect(changed).toMatchObject({
        stage: 'decided',
        attempts: 2,
        updatedAt: 300,
      });
      expect(await dispatchStore.get(key('b'))).toMatchObject({
        stage: 'queued',
        attempts: 0,
        updatedAt: 200,
      });
    });

    it('applies two changes made at once to one dispatch, not one over the other', async () => {
      await dispatchStore.add(body('a'), context());
      await Promise.all([
        dispatchStore.update(key('a'), { attempts: 3 }),
        dispatchStore.update(key('a'), { waited: true }),
        dispatchStore.update(key('a'), { notBefore: 99 }),
      ]);
      expect(await dispatchStore.get(key('a'))).toMatchObject({
        attempts: 3,
        waited: true,
        notBefore: 99,
      });
    });

    it('keeps the screenshot in a blob, not in the record, and puts it back for delivery', async () => {
      const { record } = await dispatchStore.add(
        body('r1', { turn: { content: 'look', groundingVisual: grounding } }),
        context(),
      );
      expect(record.grounding?.blob).toBeDefined();
      const stored = (await dispatchStore.stored()).join('');
      expect(stored).not.toContain('base64');
      expect(
        await space(canvasId).uploads.read(record.grounding?.blob ?? ''),
      ).toEqual(Buffer.from('not really a png'));
      const full = await dispatchStore.fullBody(record);
      expect(full.turn.groundingVisual?.dataUrl).toBe(PNG);
      expect(full.turn.groundingVisual?.selectedNodeIds).toEqual(['n1']);
    });

    it('lets go of what a delivered dispatch carried but its words, screenshot included', async () => {
      const { record } = await dispatchStore.add(
        body('r1', { turn: { content: 'look', groundingVisual: grounding } }),
        context(),
      );
      const done = await dispatchStore.update(key('r1'), { stage: 'done' });
      expect(done?.body.turn).toEqual({ content: 'look' });
      expect(done?.grounding).toBeUndefined();
      expect(
        await space(canvasId).uploads.head(record.grounding?.blob ?? ''),
      ).toBeNull();
    });

    it('keeps the screenshot of a delivered dispatch named until it is really deleted, then deletes it on a later look', async () => {
      const { record } = await dispatchStore.add(
        body('r1', { turn: { content: 'look', groundingVisual: grounding } }),
        context(),
      );
      const blob = record.grounding?.blob ?? '';
      const stop = failingBlobDeletes();
      try {
        const done = await dispatchStore.update(key('r1'), { stage: 'done' });
        // Not deleted, and still named: an export leaves it out, and it is not forgotten.
        expect(done?.releasing).toBe(blob);
        expect(await dispatchStore.screenshotBlobs(canvasId)).toEqual([blob]);
        expect(await space(canvasId).uploads.head(blob)).not.toBeNull();
      } finally {
        stop();
      }
      // The Server stopped before the delete went through, and comes back.
      await mounted.reopen();
      await dispatchStore.add(body('r2'), context());
      expect(await space(canvasId).uploads.head(blob)).toBeNull();
      expect(await dispatchStore.screenshotBlobs(canvasId)).toEqual([]);
      expect((await dispatchStore.get(key('r1')))?.releasing).toBeUndefined();
    });

    it('retries a screenshot that could not be deleted when the queue is looked through', async () => {
      const { record } = await dispatchStore.add(
        body('r1', { turn: { content: 'look', groundingVisual: grounding } }),
        context(),
      );
      const blob = record.grounding?.blob ?? '';
      const stop = failingBlobDeletes();
      try {
        await dispatchStore.update(key('r1'), { stage: 'done' });
      } finally {
        stop();
      }
      await dispatchStore.add(
        body('open', { canvasId: otherCanvasId }),
        context(),
      );
      // The first look at the Workspace in this process looks through its settled rows.
      await dispatchStore.open();
      expect(await space(canvasId).uploads.head(blob)).toBeNull();
    });

    it('keeps the row of an old failed dispatch while its screenshot cannot be deleted', async () => {
      const old = Date.now() - 3 * 24 * 60 * 60_000;
      const { record } = await dispatchStore.add(
        body('old', { turn: { content: 'x', groundingVisual: grounding } }),
        context(),
        old,
      );
      const blob = record.grounding?.blob ?? '';
      await dispatchStore.update(key('old'), { stage: 'failed' }, old);
      const stop = failingBlobDeletes();
      try {
        await dispatchStore.add(body('next'), context());
        // Too old to keep, but its screenshot is still there and still named.
        expect(await dispatchStore.get(key('old'))).toBeDefined();
        expect(await dispatchStore.screenshotBlobs(canvasId)).toContain(blob);
      } finally {
        stop();
      }
      await dispatchStore.add(body('after'), context());
      expect(await dispatchStore.get(key('old'))).toBeUndefined();
      expect(await space(canvasId).uploads.head(blob)).toBeNull();
    });

    it('keeps all of a failed dispatch, the only copy of a message already sent', async () => {
      await dispatchStore.add(
        body('r1', {
          turn: {
            content: 'look',
            groundingVisual: grounding,
            canvasContext: {
              selectedNodes: [{ id: 'n1', type: 'image', src: 'picture.png' }],
            },
          },
        }),
        context(),
      );
      const failed = await dispatchStore.update(key('r1'), { stage: 'failed' });
      expect(failed?.body.turn.canvasContext).toBeDefined();
      expect(failed?.grounding).toBeDefined();
      expect(await dispatchStore.fullBody(failed as never)).toMatchObject({
        turn: { groundingVisual: { dataUrl: PNG } },
      });
    });

    it('keeps what an open dispatch carries', async () => {
      await dispatchStore.add(body('r1'), context());
      const open = await dispatchStore.update(key('r1'), { stage: 'decided' });
      expect(open?.body.turn.canvasContext).toBeDefined();
    });

    it('forgets old settled dispatches of a Space with their screenshots, never an open one', async () => {
      const day = 24 * 60 * 60_000;
      await dispatchStore.add(
        body('old', { turn: { content: 'x', groundingVisual: grounding } }),
        context(),
        0,
      );
      await dispatchStore.update(key('old'), { stage: 'failed' }, 0);
      await dispatchStore.add(body('open'), context(), 0);
      for (let i = 0; i < 22; i++) {
        await dispatchStore.add(body(`s${i}`), context(), 1000 + i);
        await dispatchStore.update(key(`s${i}`), { stage: 'done' }, 1000 + i);
      }
      // A day on, adding another prunes.
      await dispatchStore.add(body('now'), context(), day + 5000);
      await dispatchStore.update(key('now'), { stage: 'done' }, day + 5000);

      const left = (await dispatchStore.stored()).length;
      expect(await dispatchStore.get(key('old'))).toBeUndefined();
      expect(await dispatchStore.get(key('open'))).toBeDefined();
      // The twenty newest settled and the open one.
      expect(left).toBeLessThanOrEqual(21);
      expect(await space(canvasId).uploads.list()).toEqual([]);
    });

    it('is not what another Space forgets', async () => {
      for (let i = 0; i < 25; i++) {
        await dispatchStore.add(body(`s${i}`), context(), 1000 + i);
        await dispatchStore.update(key(`s${i}`), { stage: 'done' }, 1000 + i);
      }
      await dispatchStore.add(
        body('kept', { canvasId: otherCanvasId }),
        context(),
        1,
      );
      await dispatchStore.update(
        key('kept', otherCanvasId),
        { stage: 'done' },
        1,
      );
      expect(await dispatchStore.get(key('kept', otherCanvasId))).toBeDefined();
    });

    it('is gone once its Space is, with its screenshot', async () => {
      await dispatchStore.add(
        body('r1', { turn: { content: 'x', groundingVisual: grounding } }),
        context(),
      );
      await dispatchStore.add(
        body('r2', { canvasId: otherCanvasId }),
        context(),
      );
      await deleteSpace(canvasId);
      expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
        'r2',
      ]);
      expect(await dispatchStore.stored()).toHaveLength(1);
    });

    it('drops the rows of a Space deleted before the queue is looked at, settled ones too', async () => {
      await dispatchStore.add(
        body('open', { canvasId: otherCanvasId }),
        context(),
        1,
      );
      await dispatchStore.add(
        body('done', { canvasId: otherCanvasId }),
        context(),
        2,
      );
      await dispatchStore.update(
        key('done', otherCanvasId),
        { stage: 'done' },
        3,
      );
      await dispatchStore.add(body('mine'), context(), 4);
      await deleteSpace(otherCanvasId);
      expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
        'mine',
      ]);
      expect(await dispatchStore.stored()).toHaveLength(1);
    });

    it("does not list the Workspace's Spaces to read its queue, so one damaged folder cannot stop it", async () => {
      await dispatchStore.add(body('r1'), context());
      const spaces = vi.spyOn(getStructuredStore(), 'spaces');
      try {
        expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
          'r1',
        ]);
        expect(spaces).not.toHaveBeenCalled();
      } finally {
        spaces.mockRestore();
      }
    });

    it('forgets a failed dispatch of a Space that gets no other, once it is old', async () => {
      const old = Date.now() - 3 * 24 * 60 * 60_000;
      await dispatchStore.add(
        body('old', { turn: { content: 'x', groundingVisual: grounding } }),
        context(),
        old,
      );
      await dispatchStore.update(key('old'), { stage: 'failed' }, old);
      await dispatchStore.add(
        body('mine', { canvasId: otherCanvasId }),
        context(),
      );
      // Looking at the queue is when the Workspace is looked through.
      await dispatchStore.open();
      expect(await dispatchStore.get(key('old'))).toBeUndefined();
      expect(await space(canvasId).uploads.list()).toEqual([]);
    });

    it('holds its Workspace still while it looks through the queue', async () => {
      await dispatchStore.add(body('r1'), context());
      // A switch cannot begin meanwhile; this is what keeps the Spaces it asks after this Workspace's.
      const leased = vi.spyOn(
        await import('../../workspace.js'),
        'acquireWorkspaceOperationLease',
      );
      await dispatchStore.open();
      expect(leased).toHaveBeenCalled();
      leased.mockRestore();
    });

    it('forgets an expired failed dispatch when the queue is looked at though nothing is open', async () => {
      const old = Date.now() - 3 * 24 * 60 * 60_000;
      const { record } = await dispatchStore.add(
        body('old', { turn: { content: 'x', groundingVisual: grounding } }),
        context(),
        old,
      );
      await dispatchStore.update(key('old'), { stage: 'failed' }, old);
      expect(await dispatchStore.open()).toEqual([]);
      expect(await dispatchStore.get(key('old'))).toBeUndefined();
      expect(
        await space(canvasId).uploads.head(record.grounding?.blob ?? ''),
      ).toBeNull();
    });

    it('names the screenshots its dispatches own, and only those', async () => {
      const { record } = await dispatchStore.add(
        body('r1', { turn: { content: 'x', groundingVisual: grounding } }),
        context(),
      );
      await space(canvasId).uploads.put(
        'dispatch-mine.png',
        Buffer.from('mine'),
      );
      expect(await dispatchStore.screenshotBlobs(canvasId)).toEqual([
        record.grounding?.blob,
      ]);
    });

    it('is still there after the Server restarts, and is found with one query for the Workspace', async () => {
      await dispatchStore.add(body('r1'), context(), 100);
      await dispatchStore.add(
        body('r2', { canvasId: otherCanvasId }),
        context(),
        200,
      );
      await dispatchStore.update(key('r1'), { stage: 'decided', attempts: 1 });
      await mounted.reopen();
      expect(await dispatchStore.open()).toMatchObject([
        { requestId: 'r1', stage: 'decided', attempts: 1 },
        { requestId: 'r2', stage: 'queued' },
      ]);
    });

    it('drops a stored dispatch it cannot read without losing the others, and still shows it to the sweep', async () => {
      await dispatchStore.add(body('r1'), context(), 100);
      await getDispatchLedger().insert({
        requestId: 'damaged',
        canvasId,
        workspaceId: context().workspaceId,
        open: true,
        createdAt: Date.now(),
        json: '{ not json',
      });
      expect((await dispatchStore.open()).map((r) => r.requestId)).toEqual([
        'r1',
      ]);
      expect(await dispatchStore.stored()).toContain('{ not json');
    });
  });
}
