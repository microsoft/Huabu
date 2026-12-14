// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Backend-independent contract for {@link BlobStore}.
 *
 * Every claimed implementation runs this same suite — the validation
 * criterion in docs/proposals/multi-backend-storage.md §15. Assertions go
 * through the port so the suite transfers verbatim to a future Azure
 * adapter. The one exception is the materialize case, which reads
 * `lease.path` directly: a lease that can't be opened by path has no reason
 * to exist, and proving that requires stepping outside the port.
 *
 * The suite deliberately covers the points where two adapters could disagree
 * — lease lifetime and replacement atomicity — because a suite that only
 * asserts where they already agree would pass for implementations with
 * opposite semantics.
 *
 * Not named `*.test.ts` on purpose — it defines a suite, it isn't one.
 */

import { chmod, readFile, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import {
  BlobLeaseError,
  BlobNameError,
  SPACE_GUIDE_SKILL_NAME,
} from '../blob.js';

import type { BlobScope, BlobStore } from '../blob.js';

export interface BlobContractHarness {
  store: BlobStore;
  /** The Space every case addresses. */
  canvasId: string;
  /** Release any resources the harness allocated. */
  cleanup?: () => Promise<void> | void;
}

async function drain(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Assert presence and narrow, so absence fails the test by name. */
function present<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`Expected ${what} to be present`);
  return value;
}

export function describeBlobStoreContract(
  name: string,
  createHarness: () => Promise<BlobContractHarness> | BlobContractHarness,
): void {
  describe(`BlobStore contract: ${name}`, () => {
    let harness: BlobContractHarness | null = null;

    async function scope(): Promise<BlobScope> {
      harness = await createHarness();
      await harness.store.init();
      return harness.store.space(harness.canvasId).artifacts;
    }

    afterEach(async () => {
      await harness?.cleanup?.();
      harness = null;
    });

    /**
     * A member-bounded area is a real scope, not a filtered view of a
     * directory. Disk maps `guide` onto the Space root — shared with
     * `space.json` and every node directory — so a scope that answered for
     * the folder would list storage's own records and take the Space with it
     * on `deleteAll()`. These pin the boundary that makes the mapping safe.
     */
    it('answers only for the names a bounded scope owns', async () => {
      const h = await createHarness();
      harness = h;
      await h.store.init();
      const guide = h.store.space(h.canvasId).guide;

      await guide.put(SPACE_GUIDE_SKILL_NAME, Buffer.from('# guide'));
      expect(await guide.read(SPACE_GUIDE_SKILL_NAME)).toEqual(
        Buffer.from('# guide'),
      );
      expect((await guide.list()).map((info) => info.name)).toEqual([
        SPACE_GUIDE_SKILL_NAME,
      ]);

      // A name outside the scope is refused before it reaches the backend,
      // rather than resolving to whatever sits next to the members.
      await expect(guide.read('space.json')).rejects.toThrow();
      await expect(guide.head('space.json')).rejects.toThrow();
      await expect(
        guide.put('space.json', Buffer.from('{}')),
      ).rejects.toThrow();
    });

    it('deletes only its members when a scope is bounded by name', async () => {
      const h = await createHarness();
      harness = h;
      await h.store.init();
      const { artifacts, guide } = h.store.space(h.canvasId);
      await artifacts.put('kept.bin', Buffer.from('artifact'));
      await guide.put(SPACE_GUIDE_SKILL_NAME, Buffer.from('# guide'));

      await guide.deleteAll();

      expect(await guide.read(SPACE_GUIDE_SKILL_NAME)).toBeNull();
      // The neighbours are not this scope's to remove — on Disk they are the
      // Space itself.
      expect(await artifacts.read('kept.bin')).toEqual(Buffer.from('artifact'));
    });

    it('deletes one blob by name and leaves the rest', async () => {
      const blobs = await scope();
      await blobs.put('gone.bin', Buffer.from('gone'));
      await blobs.put('kept.bin', Buffer.from('kept'));

      expect(await blobs.delete('gone.bin')).toBe(true);

      expect(await blobs.head('gone.bin')).toBeNull();
      expect((await blobs.list()).map((info) => info.name)).toEqual([
        'kept.bin',
      ]);
      // Absence is an answer, not an error: a second delete finds nothing.
      expect(await blobs.delete('gone.bin')).toBe(false);
      expect(await blobs.delete('never-there.bin')).toBe(false);
    });

    it('deletes a blob only while it is unchanged since it was looked at', async () => {
      const blobs = await scope();
      const looked = await blobs.put('moved.bin', Buffer.from('one'));
      // Some backends keep time to the second.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await blobs.put('moved.bin', Buffer.from('two'));

      expect(await blobs.deleteIfUnchanged('moved.bin', looked.updatedAt)).toBe(
        false,
      );
      expect(await blobs.read('moved.bin')).toEqual(Buffer.from('two'));

      const current = await blobs.head('moved.bin');
      expect(
        await blobs.deleteIfUnchanged('moved.bin', current?.updatedAt ?? -1),
      ).toBe(true);
      expect(await blobs.head('moved.bin')).toBeNull();
      // Absent is an answer too.
      expect(await blobs.deleteIfUnchanged('moved.bin', looked.updatedAt)).toBe(
        false,
      );
    });

    it('refuses to delete a name a bounded scope does not own', async () => {
      const h = await createHarness();
      harness = h;
      await h.store.init();
      const guide = h.store.space(h.canvasId).guide;

      await expect(guide.delete('space.json')).rejects.toThrow();
    });

    it('keeps the held area apart from the artifacts', async () => {
      const h = await createHarness();
      harness = h;
      await h.store.init();
      const { artifacts, held } = h.store.space(h.canvasId);
      await artifacts.put('same.bin', Buffer.from('live'));
      await held.put('same.bin', Buffer.from('set aside'));
      await held.put('only-held.bin', Buffer.from('x'));

      // One name can sit in both: each area answers for its own bytes.
      expect(await artifacts.read('same.bin')).toEqual(Buffer.from('live'));
      expect(await held.read('same.bin')).toEqual(Buffer.from('set aside'));
      expect((await artifacts.list()).map((info) => info.name)).toEqual([
        'same.bin',
      ]);
      expect(
        (await held.list())
          .map((info) => info.name)
          .sort((a, b) => a.localeCompare(b)),
      ).toEqual(['only-held.bin', 'same.bin']);

      expect(await held.delete('same.bin')).toBe(true);
      await held.deleteAll();

      expect(await held.list()).toEqual([]);
      expect(await artifacts.read('same.bin')).toEqual(Buffer.from('live'));
    });

    it('reports its backend kind and health', async () => {
      const s = await createHarness();
      harness = s;
      await s.store.init();
      const health = await s.store.health();
      expect(health.ok).toBe(true);
      expect(health.kind).toBe(s.store.kind);
    });

    it('round-trips a Buffer body', async () => {
      const blobs = await scope();
      const body = Buffer.from('hello blob');

      const info = await blobs.put('a.txt', body);
      expect(info.name).toBe('a.txt');
      expect(info.size).toBe(body.byteLength);

      expect(await blobs.read('a.txt')).toEqual(body);
    });

    it('round-trips a stream body', async () => {
      const blobs = await scope();
      const body = Buffer.from('streamed bytes');

      const info = await blobs.put('b.bin', Readable.from([body]));
      expect(info.size).toBe(body.byteLength);
      expect(await blobs.read('b.bin')).toEqual(body);
    });

    it('overwrites an existing blob in place', async () => {
      const blobs = await scope();
      await blobs.put('c.txt', Buffer.from('first version'));
      await blobs.put('c.txt', Buffer.from('second'));

      expect(await blobs.read('c.txt')).toEqual(Buffer.from('second'));
      const info = await blobs.head('c.txt');
      expect(info?.size).toBe('second'.length);
    });

    it('never exposes a half-written blob while replacing one', async () => {
      const blobs = await scope();
      const before = Buffer.from('the original bytes');
      await blobs.put('atomic.bin', before);

      // Hold the body open after its first chunk so the replacement is
      // provably mid-flight when we read.
      let emitRest = (): void => {};
      const gate = new Promise<void>((resolve) => {
        emitRest = resolve;
      });
      async function* slowBody(): AsyncGenerator<Buffer> {
        yield Buffer.from('replacement ');
        await gate;
        yield Buffer.from('bytes, longer than before');
      }

      const writing = blobs.put('atomic.bin', Readable.from(slowBody()));
      // Let the first chunk reach the backend.
      await new Promise((resolve) => setTimeout(resolve, 25));

      // A reader mid-replacement sees the whole previous blob, never a
      // prefix of the new one.
      expect(await blobs.read('atomic.bin')).toEqual(before);
      // ...and the in-flight write is not visible as a blob of its own.
      expect((await blobs.list()).map((b) => b.name)).toEqual(['atomic.bin']);

      emitRest();
      await writing;

      expect(await blobs.read('atomic.bin')).toEqual(
        Buffer.from('replacement bytes, longer than before'),
      );
      expect((await blobs.list()).map((b) => b.name)).toEqual(['atomic.bin']);
    });

    it('leaves the previous blob intact when a write fails', async () => {
      const blobs = await scope();
      const before = Buffer.from('survivor');
      await blobs.put('failing.bin', before);

      async function* brokenBody(): AsyncGenerator<Buffer> {
        yield Buffer.from('partial');
        throw new Error('body exploded');
      }

      await expect(
        blobs.put('failing.bin', Readable.from(brokenBody())),
      ).rejects.toThrow(/body exploded/);

      expect(await blobs.read('failing.bin')).toEqual(before);
      expect((await blobs.list()).map((b) => b.name)).toEqual(['failing.bin']);
    });

    it('resolves concurrent writers to one key without mixing bytes', async () => {
      const blobs = await scope();
      // Different lengths and fill bytes, so any interleaving of the two
      // writes is visible in the result rather than hidden by equal sizes.
      const a = Buffer.alloc(8192, 'a');
      const b = Buffer.alloc(3072, 'b');

      await Promise.all([blobs.put('race.bin', a), blobs.put('race.bin', b)]);

      const settled = await blobs.read('race.bin');
      expect(settled).not.toBeNull();
      // One writer wins outright; the loser leaves no trace in the bytes.
      const won = settled?.equals(a) === true || settled?.equals(b) === true;
      expect(won).toBe(true);
      expect((await blobs.list()).map((x) => x.name)).toEqual(['race.bin']);
    });

    it('reports absence as null rather than throwing', async () => {
      const blobs = await scope();
      expect(await blobs.head('missing.txt')).toBeNull();
      expect(await blobs.read('missing.txt')).toBeNull();
      expect(await blobs.open('missing.txt')).toBeNull();
      expect(await blobs.materialize('missing.txt')).toBeNull();
    });

    it('opens a full stream', async () => {
      const blobs = await scope();
      const body = Buffer.from('0123456789');
      await blobs.put('d.bin', body);

      const opened = present(await blobs.open('d.bin'), 'open("d.bin")');
      expect(opened.info.size).toBe(10);
      expect(await drain(opened.body)).toEqual(body);
    });

    it('opens an inclusive byte range while reporting full size', async () => {
      const blobs = await scope();
      await blobs.put('e.bin', Buffer.from('0123456789'));

      const opened = present(
        await blobs.open('e.bin', { start: 2, end: 5 }),
        'ranged open',
      );
      // `info.size` is the size of the blob, not of the slice.
      expect(opened.info.size).toBe(10);
      expect((await drain(opened.body)).toString()).toBe('2345');
    });

    it('bounds a range read that runs past the end', async () => {
      const blobs = await scope();
      await blobs.put('f.bin', Buffer.from('abc'));

      const opened = present(
        await blobs.open('f.bin', { start: 0, end: 65535 }),
        'over-long ranged open',
      );
      expect((await drain(opened.body)).toString()).toBe('abc');
    });

    it('lists the scope, and lists empty before any write', async () => {
      const blobs = await scope();
      expect(await blobs.list()).toEqual([]);

      await blobs.put('g1.txt', Buffer.from('one'));
      await blobs.put('g2.txt', Buffer.from('twotwo'));

      const listed = await blobs.list();
      expect(listed.map((b) => b.name).sort()).toEqual(['g1.txt', 'g2.txt']);
      expect(listed.find((b) => b.name === 'g2.txt')?.size).toBe(6);
    });

    it('checks only requested names in one batch', async () => {
      const blobs = await scope();
      await blobs.put('present.txt', Buffer.from('yes'));
      await blobs.put('unrelated.txt', Buffer.from('not requested'));

      expect(await blobs.hasMany([])).toEqual(new Set());
      expect(
        await blobs.hasMany([
          'present.txt',
          'missing.txt',
          'nested/present.txt',
          'present.txt',
        ]),
      ).toEqual(new Set(['present.txt']));
    });

    it('materializes a readable path and tolerates release', async () => {
      const blobs = await scope();
      const body = Buffer.from('materialize me');
      await blobs.put('h.txt', body);

      const lease = present(
        await blobs.materialize('h.txt'),
        'materialize("h.txt")',
      );
      expect(typeof lease.path).toBe('string');
      expect(lease.path.length).toBeGreaterThan(0);
      // `materialize` exists specifically for path-only consumers. Reading
      // the blob through the port would not prove that the lease path works.
      expect(await readFile(lease.path)).toEqual(body);
      await expect(lease.release()).resolves.toBeUndefined();
    });

    it('refuses to hand out a released lease path', async () => {
      const blobs = await scope();
      await blobs.put('leased.txt', Buffer.from('leased bytes'));

      const lease = present(
        await blobs.materialize('leased.txt'),
        'materialize("leased.txt")',
      );
      const retainedPath = lease.path;
      try {
        await chmod(retainedPath, 0o600);
        await writeFile(retainedPath, 'path-only consumer mutation');
        expect(await blobs.read('leased.txt')).toEqual(
          Buffer.from('leased bytes'),
        );
      } finally {
        await lease.release();
      }
      await expect(readFile(retainedPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(() => lease.path).toThrow(BlobLeaseError);
      // Releasing twice is a no-op, so `finally` blocks stay simple.
      await expect(lease.release()).resolves.toBeUndefined();
      // The blob itself is untouched by the lease ending.
      expect(await blobs.read('leased.txt')).toEqual(
        Buffer.from('leased bytes'),
      );
    });

    it('deleteAll empties the scope and is idempotent', async () => {
      const blobs = await scope();
      await blobs.put('i1.txt', Buffer.from('x'));
      await blobs.put('i2.txt', Buffer.from('y'));

      await blobs.deleteAll();
      expect(await blobs.list()).toEqual([]);
      expect(await blobs.head('i1.txt')).toBeNull();

      await expect(blobs.deleteAll()).resolves.toBeUndefined();
    });

    it('accepts writes again after deleteAll', async () => {
      const blobs = await scope();
      await blobs.put('j.txt', Buffer.from('before'));
      await blobs.deleteAll();

      await blobs.put('j.txt', Buffer.from('after'));
      expect(await blobs.read('j.txt')).toEqual(Buffer.from('after'));
    });

    it('normalizes a name down to its last segment', async () => {
      const blobs = await scope();
      await blobs.put('k.txt', Buffer.from('normalized'));

      // Matches the long-standing `path.basename()` contract, so callers
      // that pass a `src`-shaped value keep resolving.
      expect(await blobs.read('nested/dir/k.txt')).toEqual(
        Buffer.from('normalized'),
      );
      expect((await blobs.head('nested/k.txt'))?.name).toBe('k.txt');
    });

    it('rejects names that do not denote a file', async () => {
      const blobs = await scope();
      for (const bad of ['', '.', '..', 'dir/..']) {
        await expect(blobs.read(bad)).rejects.toBeInstanceOf(BlobNameError);
      }
    });

    it('isolates Spaces and areas from one another', async () => {
      const s = await createHarness();
      harness = s;
      await s.store.init();

      const a = s.store.space(s.canvasId).artifacts;
      const b = s.store.space('other-canvas-id').artifacts;

      await a.put('shared-name.txt', Buffer.from('from a'));
      expect(await b.head('shared-name.txt')).toBeNull();

      await b.put('shared-name.txt', Buffer.from('from b'));
      expect(await a.read('shared-name.txt')).toEqual(Buffer.from('from a'));

      await b.deleteAll();
      expect(await a.read('shared-name.txt')).toEqual(Buffer.from('from a'));
    });
  });
}
