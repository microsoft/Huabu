// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createId } from '@huabu/shared';

import { sweepWorkspace, type SweepOptions } from './sweep.js';
import {
  conversationStamps,
  feedConversationMentions,
} from '../../agent/conversation/artifact-mentions.js';
import {
  findStaleConversations,
  removeStaleConversation,
} from '../../agent/conversation/stale-conversations.js';
import * as coordinator from '../../canvas/write-coordinator.js';
import * as archive from '../../storage/backends/disk/archive-store.js';
import {
  archiveFolder,
  directoryId,
} from '../../storage/backends/disk/archive-store.js';
import { canvasRoot } from '../../storage/backends/disk/layout.js';
import {
  createSpace,
  space,
  SPACE_MEMORY_BLOB_NAME,
} from '../../storage/index.js';
import {
  mountTestWorkspace,
  type MountedTestStorage,
} from '../../storage/testing.js';

import type * as NodeFs from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';

/** What the file system is made to refuse, switched per test. */
const fault = vi.hoisted(() => ({
  crossDevice: false,
  diskFull: false,
  corruptCopy: false,
  renameAttachment: vi.fn<() => void>(),
  syncDirectory: vi.fn<() => void>(),
  read: vi.fn<(file: string) => void>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  return {
    ...actual,
    // A rename between two folders is a rename between file systems.
    rename: async (from: string, to: string) => {
      if (from.endsWith('.png')) fault.renameAttachment();
      if (fault.crossDevice && path.dirname(from) !== path.dirname(to))
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      return actual.rename(from, to);
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    fsyncSync(fd: number) {
      if (actual.fstatSync(fd).isDirectory()) fault.syncDirectory();
      actual.fsyncSync(fd);
    },
    createReadStream: ((file, options) => {
      fault.read(String(file));
      if (fault.corruptCopy && String(file).includes('.blobtmp-'))
        actual.appendFileSync(file, 'corruption');
      return actual.createReadStream(file, options);
    }) as typeof actual.createReadStream,
    // A write into `held` runs out of room half way.
    createWriteStream: ((file: string, ...rest: unknown[]) => {
      if (!fault.diskFull || !String(file).includes('.held'))
        return (actual.createWriteStream as (...a: unknown[]) => Writable)(
          file,
          ...rest,
        );
      const stream = (
        actual.createWriteStream as (...a: unknown[]) => Writable
      )(file, ...rest);
      return new Writable({
        write(chunk, _encoding, done) {
          stream.write(chunk.subarray(0, 1), () =>
            done(
              Object.assign(new Error('ENOSPC: no space left on device'), {
                code: 'ENOSPC',
              }),
            ),
          );
        },
        final(done) {
          stream.end(done);
        },
        destroy(error, done) {
          stream.destroy();
          done(error);
        },
      });
    }) as typeof actual.createWriteStream,
  };
});

const CONVERSATIONS = {
  mentions: feedConversationMentions,
  stamps: conversationStamps,
  stale: findStaleConversations,
  remove: removeStaleConversation,
};
const DAY = 24 * 60 * 60 * 1000;
const png = (label: string) =>
  `artifact-${label}-0000-4000-8000-000000000000.png`;
const FIRST = png('first000');
const SECOND = png('second00');

describe('artifact sweep on a disk with no room to copy', () => {
  let mounted: MountedTestStorage;
  let canvasId: string;

  const sweep = (days: number) =>
    sweepWorkspace(CONVERSATIONS, {
      mode: 'on',
      unusedAgeMs: 14 * DAY,
      holdMs: 3 * DAY,
      now: () => Date.now() + days * DAY,
    });
  const names = async (area: 'artifacts' | 'held') =>
    (await space(canvasId)[area].list()).map((blob) => blob.name).sort();
  const heldDir = () => path.join(canvasRoot(canvasId), '.held');

  beforeEach(async () => {
    fault.crossDevice = false;
    fault.diskFull = false;
    fault.corruptCopy = false;
    mounted = await mountTestWorkspace(
      { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
      'artifact-sweep-full-',
    );
    canvasId = createId('canvas');
    const created = await createSpace(canvasId, 'Full');
    if (!created.ok) throw new Error('Space creation failed');
    for (const name of [FIRST, SECOND])
      await space(canvasId).artifacts.put(name, Buffer.from(name));
  });

  afterEach(async () => {
    fault.read.mockReset();
    fault.renameAttachment.mockReset();
    fault.syncDirectory.mockReset();
    vi.restoreAllMocks();
    await mounted?.close();
  });

  describe('Disk attachment maintenance', () => {
    let home: string;
    let directory: string;
    const target = () => ({
      directory,
      directoryId: existsSync(directory) ? directoryId(directory) : '',
      workspace: 'test-workspace',
    });
    const folder = () =>
      archiveFolder({ ...target(), canvasId }, 'attachments', false);
    const maintain = (
      mode: SweepOptions['mode'],
      permanent = false,
      holdMs = Infinity,
    ) =>
      sweepWorkspace(CONVERSATIONS, {
        mode,
        maintenance: { target: target(), permanent },
        unusedAgeMs: 14 * DAY,
        holdMs,
        now: () => Date.now() + 15 * DAY,
      });

    beforeEach(() => {
      home = realpathSync(mkdtempSync(`${mounted.workspacePath}-home-`));
      vi.spyOn(archive, 'archiveHome').mockReturnValue(home);
      mkdirSync(path.join(home, '.huabu'));
      directory = path.join(home, '.huabu', 'archive');
    });
    afterEach(() => {
      rmSync(home, { recursive: true, force: true });
    });

    it('previews without creating directories and permanently deletes only unreferenced live files', async () => {
      const preview = await maintain('report');
      expect(preview.setAside.count).toBe(2);
      expect(existsSync(directory)).toBe(false);
      expect(await names('artifacts')).toHaveLength(2);

      const source = {
        ...CONVERSATIONS,
        stale: vi.fn(CONVERSATIONS.stale),
        mentions: vi.fn<typeof CONVERSATIONS.mentions>(async (id, scanner) => {
          if (id === canvasId) scanner.feedText(FIRST);
          return new Map();
        }),
      };
      const report = await sweepWorkspace(source, {
        mode: 'on',
        maintenance: { target: target(), permanent: true },
        holdMs: Infinity,
        unusedAgeMs: 0,
      });
      expect(source.stale).not.toHaveBeenCalled();
      expect(report.deleted.count).toBe(1);
      expect(report.setAside.count).toBe(0);
      expect(await names('artifacts')).toEqual([FIRST]);
      expect(existsSync(directory)).toBe(false);
    });

    it.each(['rename', 'copy', 'retry'])(
      'retains live bytes if the account redirects its archive during %s',
      async (phase) => {
        fault.crossDevice = phase === 'copy';
        const link = directory;
        directory = path.join(home, 'original');
        const other = path.join(home, 'other');
        mkdirSync(directory);
        mkdirSync(other);
        symlinkSync(directory, link, 'junction');
        const redirect = () => {
          unlinkSync(link);
          symlinkSync(other, link, 'junction');
        };
        if (phase === 'retry') {
          fault.renameAttachment.mockImplementationOnce(() => {
            redirect();
            throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
          });
        } else {
          const acquire = coordinator.withCanvasMutexes;
          vi.spyOn(coordinator, 'withCanvasMutexes').mockImplementationOnce(
            (ids, task) => {
              if (fault.crossDevice)
                expect(readFileSync(path.join(folder(), FIRST), 'utf8')).toBe(
                  FIRST,
                );
              redirect();
              return acquire(ids, task);
            },
          );
        }
        await expect(maintain('on')).rejects.toThrow(archive.ArchiveLinkError);
        expect(realpathSync(link)).toBe(other);
        expect(await names('artifacts')).toEqual([FIRST, SECOND].sort());
      },
    );

    it.skipIf(process.platform === 'win32')(
      'keeps live bytes if the published directory cannot be synced',
      async () => {
        mkdirSync(directory);
        fault.crossDevice = true;
        const dir = archiveFolder(
          { ...target(), canvasId },
          'attachments',
          true,
        );
        fault.syncDirectory.mockImplementation(() => {
          if (readdirSync(dir).some((file) => file.endsWith('.png')))
            throw new Error('directory sync failed');
        });
        await expect(maintain('on')).rejects.toThrow('directory sync failed');
        expect(await names('artifacts')).toEqual([FIRST, SECOND].sort());
      },
    );

    it('keeps live bytes when verification of the copy on another volume fails', async () => {
      mkdirSync(directory);
      fault.crossDevice = true;
      fault.corruptCopy = true;
      await expect(maintain('on')).rejects.toThrow('copy verification failed');
      expect(await names('artifacts')).toEqual([FIRST, SECOND].sort());
      expect(readdirSync(folder())).toEqual([]);
    });

    it.each(['', '24h'])(
      'restores but never expires holds with legacy receipts (%s)',
      async (value) => {
        mkdirSync(directory);
        await maintain('on');
        for (const file of readdirSync(folder())) {
          if (file.startsWith('.huabu-'))
            writeFileSync(path.join(folder(), file), value);
        }
        await space(canvasId).memory.put(
          SPACE_MEMORY_BLOB_NAME,
          Buffer.from(FIRST),
        );
        const report = await maintain('on', false, 0);
        expect(report.restored.count).toBe(1);
        expect(report.deleted.count).toBe(0);
        expect(readFileSync(path.join(folder(), SECOND), 'utf8')).toBe(SECOND);
      },
    );

    it('keeps an in-place rewrite with identical size and modification time', async () => {
      mkdirSync(directory);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Math.ceil(Date.now() / 1000) * 1000);
        await maintain('on');
        const file = path.join(folder(), FIRST);
        const before = statSync(file, { bigint: true });
        const changed = 'x'.repeat(FIRST.length);
        writeFileSync(file, changed);
        utimesSync(file, before.mtime, before.mtime);
        expect(statSync(file, { bigint: true })).toMatchObject({
          mtimeNs: before.mtimeNs,
          size: before.size,
          ino: before.ino,
        });
        expect((await maintain('on', false, 0)).deleted.count).toBe(1);
        expect(readFileSync(file, 'utf8')).toBe(changed);
      } finally {
        vi.useRealTimers();
      }
    });

    it('hashes only selected attachments before locking and rechecks their stamps at commit', async () => {
      mkdirSync(directory);
      const acquire = coordinator.withCanvasMutexes;
      const lock = vi.spyOn(coordinator, 'withCanvasMutexes');
      const reads: string[] = [];
      fault.read.mockImplementation((file) => {
        if (file.endsWith('.png')) {
          expect(lock).not.toHaveBeenCalled();
          reads.push(path.basename(file));
        }
      });
      await maintain('on');
      expect(reads.sort()).toEqual([FIRST, SECOND].sort());
      reads.length = 0;
      lock.mockClear();
      await maintain('on');
      expect(reads).toEqual([]);
      const file = path.join(folder(), FIRST);
      const before = statSync(file);
      const changed = 'x'.repeat(FIRST.length);
      lock.mockImplementationOnce((ids, task) => {
        writeFileSync(file, changed);
        utimesSync(file, before.mtime, before.mtime);
        return acquire(ids, task);
      });
      expect((await maintain('on', false, 0)).deleted.count).toBe(1);
      expect(reads.sort()).toEqual([FIRST, SECOND].sort());
      expect(readFileSync(file, 'utf8')).toBe(changed);
    });

    it('keeps a live attachment rewritten after a cross-volume copy with its mtime restored', async () => {
      mkdirSync(directory);
      fault.crossDevice = true;
      const file = path.join(canvasRoot(canvasId), '.artifacts', FIRST);
      utimesSync(file, 1, 1);
      const changed = 'x'.repeat(FIRST.length);
      const acquire = coordinator.withCanvasMutexes;
      vi.spyOn(coordinator, 'withCanvasMutexes').mockImplementationOnce(
        (ids, task) => {
          expect(readFileSync(path.join(folder(), FIRST), 'utf8')).toBe(FIRST);
          writeFileSync(file, changed);
          utimesSync(file, 1, 1);
          return acquire(ids, task);
        },
      );
      expect((await maintain('on')).setAside.count).toBe(1);
      expect(readFileSync(file, 'utf8')).toBe(changed);
      expect(existsSync(path.join(folder(), FIRST))).toBe(false);
      expect(readFileSync(path.join(folder(), SECOND), 'utf8')).toBe(SECOND);
    });

    it('does not expire a replacement with the same generated filename', async () => {
      mkdirSync(directory);
      await maintain('on');
      const file = path.join(folder(), FIRST);
      writeFileSync(file, 'new owner');
      expect((await maintain('on', false, 0)).deleted.count).toBe(1);
      expect(readFileSync(file, 'utf8')).toBe('new owner');
    });

    it.each([false, true])(
      'archives and restores while preserving legacy holds (EXDEV: %s)',
      async (crossDevice) => {
        mkdirSync(directory);
        const legacy = png('legacy');
        const other = png('other');
        const blobs = space(canvasId);
        await blobs.held.put(legacy, Buffer.from(legacy));
        await blobs.held.put(other, Buffer.from(other));
        const inode = statSync(
          path.join(canvasRoot(canvasId), '.artifacts', FIRST),
        ).ino;
        fault.crossDevice = crossDevice;
        expect((await maintain('on')).setAside.count).toBe(2);
        const archived = path.join(folder(), FIRST);
        expect(readFileSync(archived, 'utf8')).toBe(FIRST);
        if (!crossDevice) expect(statSync(archived).ino).toBe(inode);
        expect((await maintain('on')).deleted.count).toBe(0);
        expect((await maintain('on', true, 0)).deleted.count).toBe(0);
        await blobs.memory.put(
          SPACE_MEMORY_BLOB_NAME,
          Buffer.from(`${FIRST} ${legacy}`),
        );
        const unrelated = path.join(folder(), png('unrelated'));
        writeFileSync(unrelated, 'mine');
        const report = await maintain('on', false, 0);
        expect(report.restored.count).toBe(2);
        expect(report.deleted.count).toBe(1);
        expect(await blobs.artifacts.read(FIRST)).toEqual(Buffer.from(FIRST));
        expect(await blobs.artifacts.read(legacy)).toEqual(Buffer.from(legacy));
        expect(await names('held')).toEqual([other]);
        expect(readFileSync(unrelated, 'utf8')).toBe('mine');
        expect(existsSync(archived)).toBe(false);
      },
    );
  });

  it('moves a file by renaming it, with no copy made', async () => {
    fault.diskFull = true;

    const report = await sweep(15);

    expect(report.setAside.count).toBe(2);
    expect(await names('artifacts')).toEqual([]);
    expect(await space(canvasId).held.read(FIRST)).toEqual(Buffer.from(FIRST));
  });

  it('starts the hold when a file is moved, not at its old age', async () => {
    const old = new Date(Date.now() - 20 * DAY);
    for (const name of [FIRST, SECOND])
      utimesSync(path.join(canvasRoot(canvasId), '.artifacts', name), old, old);

    expect((await sweep(0)).setAside.count).toBe(2);

    // Twenty days old, yet the hold has only just begun.
    expect((await sweep(2)).deleted.count).toBe(0);
    expect(await names('held')).toEqual([FIRST, SECOND].sort());
    expect((await sweep(4)).deleted.count).toBe(2);
  });

  it('puts a file back by renaming it', async () => {
    await sweep(15);
    fault.diskFull = true;
    // Name it again from a node.
    const current = await space(canvasId).read();
    if (!current) throw new Error('Space is missing');
    await space(canvasId).write({
      expectedVersion: current.version,
      nextRecord: {
        ...current,
        version: current.version + 1,
        state: {
          nodes: [
            {
              id: 'node-image',
              type: 'image',
              position: { x: 0, y: 0 },
              data: {},
            },
          ],
          edges: [],
        },
      },
      nodeMutations: [
        {
          kind: 'put',
          nodeId: 'node-image',
          record: {
            nodeId: 'node-image',
            type: 'image',
            label: 'node-image',
            content: '',
            src: FIRST,
          },
        },
      ],
    } as never);

    const report = await sweep(16);

    expect(report.restored.count).toBe(1);
    expect(await names('artifacts')).toContain(FIRST);
    expect(await names('held')).not.toContain(FIRST);
  });

  it('handles a copy left in held by a stopped pass while the original is still there', async () => {
    // What an aborted run leaves: a complete copy in held, the original in artifacts.
    const old = new Date(Date.now() - 20 * DAY);
    for (const name of [FIRST, SECOND]) {
      await space(canvasId).held.put(name, Buffer.from(name));
      for (const dir of ['.held', '.artifacts'])
        utimesSync(path.join(canvasRoot(canvasId), dir, name), old, old);
    }

    // The old copies have waited out the hold and are deleted; the originals
    // are then set aside, not lost, and start a hold of their own.
    const report = await sweep(0);

    expect(report.deleted.count).toBe(2);
    expect(report.setAside.count).toBe(2);
    expect(await names('artifacts')).toEqual([]);
    expect(await space(canvasId).held.read(FIRST)).toEqual(Buffer.from(FIRST));
    expect((await sweep(2)).deleted.count).toBe(0);
  });

  it('keeps the original when a held copy sits beside a young original', async () => {
    await space(canvasId).held.put(FIRST, Buffer.from('stale copy'));

    // Original is old enough: renaming over the young copy replaces it.
    await sweep(15);

    expect(await space(canvasId).held.read(FIRST)).toEqual(Buffer.from(FIRST));
    expect(await names('artifacts')).toEqual([]);
  });

  it('copies when the two folders are on different file systems', async () => {
    fault.crossDevice = true;

    const report = await sweep(15);

    expect(report.setAside.count).toBe(2);
    expect(await names('artifacts')).toEqual([]);
    expect(await space(canvasId).held.read(SECOND)).toEqual(
      Buffer.from(SECOND),
    );
  });

  it('leaves nothing half written when the copy runs out of room', async () => {
    fault.crossDevice = true;
    fault.diskFull = true;

    const report = await sweep(15);

    // The pass ends in order, not with an error: nothing was moved.
    expect(report.setAside.count).toBe(0);
    expect(await names('artifacts')).toEqual([FIRST, SECOND].sort());
    expect(await space(canvasId).artifacts.read(FIRST)).toEqual(
      Buffer.from(FIRST),
    );
    expect(readdirSync(heldDir())).toEqual([]);

    // Once there is room the next pass does the work.
    fault.diskFull = false;
    expect((await sweep(15)).setAside.count).toBe(2);
  });
});
