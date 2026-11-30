// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  manageDownloads,
  partName,
  proposedFilename,
  retryDelayMs,
  type DownloadHost,
  type DownloadProgress,
} from './downloads';

import type { Session } from 'electron';
import type * as FsPromises from 'node:fs/promises';

// The real functions, wrapped so one call can fail like another volume does.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: vi.fn(actual.rename),
    copyFile: vi.fn(actual.copyFile),
  };
});

/** The next `rename` fails as one between two volumes does. */
function nextRenameCrossesVolumes(): void {
  vi.mocked(rename).mockRejectedValueOnce(
    Object.assign(new Error('cross-device link not permitted'), {
      code: 'EXDEV',
    }),
  );
}

/** The parts of a `DownloadItem` the manager uses, with controllable state. */
class FakeItem extends EventEmitter {
  savePath = '';
  received = 0;
  total = 1000;
  resumable = true;
  cancel = vi.fn(() => this.finish('cancelled'));
  resume = vi.fn();
  constructor(private readonly name: string) {
    super();
  }
  getFilename = () => this.name;
  setSavePath = (value: string) => {
    this.savePath = value;
  };
  getReceivedBytes = () => this.received;
  getTotalBytes = () => this.total;
  canResume = () => this.resumable;
  progress(received: number) {
    this.received = received;
    this.emit('updated', {}, 'progressing');
  }
  interrupt() {
    this.emit('updated', {}, 'interrupted');
  }
  finish(state: 'completed' | 'cancelled' | 'interrupted') {
    this.emit('done', {}, state);
  }
}

let dir: string;
let progress: DownloadProgress[];
let notices: Array<{ title: string; body: string; reveal?: string }>;
let finished: string[];
let chosen: (path: string | undefined) => void;
let offered: string[];
/** The one host of a test: every session's downloads report to it. */
let shell: DownloadHost;

function host(): DownloadHost {
  return {
    downloadsDir: () => dir,
    chooseDestination: (defaultPath) => {
      offered.push(defaultPath);
      return new Promise((resolve) => {
        chosen = resolve;
      });
    },
    setProgress: (value) => progress.push(value),
    notify: (notice) => notices.push(notice),
    finished: (filePath) => finished.push(filePath),
  };
}

/** Start a download the way Electron announces one. */
function start(
  name: string,
  options: { prevented?: boolean; session?: EventEmitter } = {},
) {
  const session = options.session ?? new EventEmitter();
  manageDownloads(session as unknown as Session, shell);
  const item = new FakeItem(name);
  session.emit(
    'will-download',
    { defaultPrevented: options.prevented ?? false },
    item,
  );
  return item;
}

/** Let the asynchronous end of a download run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'huabu-downloads-'));
  progress = [];
  notices = [];
  finished = [];
  offered = [];
  shell = host();
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('proposedFilename', () => {
  it.each([
    ['clip.mp4', 'clip.mp4'],
    ['../../etc/passwd', 'passwd'],
    ['C:\\Users\\me\\clip.mp4', 'clip.mp4'],
    ['', 'download'],
    ['..', 'download'],
  ])('reduces %j to %j', (raw, expected) => {
    expect(proposedFilename(raw)).toBe(expected);
  });
});

describe('partName', () => {
  it('keeps the name recognisable and adds a unique .part suffix', () => {
    expect(partName('clip.mp4')).toMatch(/^clip\.mp4\.[0-9a-f]{8}\.part$/);
    expect(partName('clip.mp4')).not.toBe(partName('clip.mp4'));
  });

  it.each([
    ['a long ASCII name', `${'a'.repeat(246)}.mp4`],
    ['a long CJK name', `${'视'.repeat(83)}.mp4`],
    ['a long name of surrogate pairs', '🎬'.repeat(63)],
  ])('fits the file system limit for %s', (_label, name) => {
    expect(Buffer.byteLength(name)).toBeGreaterThanOrEqual(250);
    const part = partName(name);

    expect(Buffer.byteLength(part)).toBeLessThanOrEqual(255);
    expect(part).toMatch(/\.[0-9a-f]{8}\.part$/);
    // Cut between characters, never inside one.
    expect(part).not.toContain('\uFFFD');
    expect(Buffer.from(part).toString()).toBe(part);
  });
});

describe('retryDelayMs', () => {
  it('doubles from one second up to thirty', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(retryDelayMs)).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });
});

describe('manageDownloads', () => {
  it('writes to a .part file beside the Save dialog and offers the proposed name', () => {
    const item = start('clip.mp4');

    expect(path.dirname(item.savePath)).toBe(dir);
    expect(path.basename(item.savePath)).toMatch(
      /^clip\.mp4\.[0-9a-f]{8}\.part$/,
    );
    expect(offered).toEqual([path.join(dir, 'clip.mp4')]);
  });

  it('leaves a download another handler refused alone', () => {
    const item = start('clip.mp4', { prevented: true });

    expect(item.savePath).toBe('');
    expect(offered).toEqual([]);
  });

  it('manages a session once, however often it is configured', () => {
    const session = new EventEmitter();
    manageDownloads(session as unknown as Session, host());
    manageDownloads(session as unknown as Session, host());

    expect(session.listenerCount('will-download')).toBe(1);
  });

  it('shows no file under the final name until the download is complete', async () => {
    const item = start('clip.mp4');
    const final = path.join(dir, 'chosen.mp4');
    writeFileSync(item.savePath, 'partial');
    chosen(final);
    await settle();

    expect(existsSync(final)).toBe(false);

    writeFileSync(item.savePath, 'all of it');
    item.finish('completed');
    await settle();

    expect(readFileSync(final, 'utf8')).toBe('all of it');
    expect(readdirSync(dir)).toEqual(['chosen.mp4']);
    expect(finished).toEqual([final]);
  });

  it('notifies of a download that took a while, and not of one that ended at once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const slow = start('slow.mp4');
    const slowFinal = path.join(dir, 'slow-chosen.mp4');
    writeFileSync(slow.savePath, 'bytes');
    chosen(slowFinal);
    await settle();
    vi.setSystemTime(Date.now() + 10_000);
    slow.finish('completed');
    await settle();

    expect(notices).toEqual([
      {
        title: 'slow-chosen.mp4',
        body: 'Download complete',
        reveal: slowFinal,
      },
    ]);

    notices.length = 0;
    const quick = start('quick.md');
    writeFileSync(quick.savePath, 'note');
    chosen(path.join(dir, 'quick-chosen.md'));
    await settle();
    vi.setSystemTime(Date.now() + 500);
    quick.finish('completed');
    await settle();

    expect(notices).toEqual([]);
    expect(finished).toContain(path.join(dir, 'quick-chosen.md'));
  });

  it('still moves a download that completed before the user chose a place', async () => {
    const item = start('clip.mp4');
    const final = path.join(dir, 'late.mp4');
    writeFileSync(item.savePath, 'bytes');
    item.finish('completed');
    await settle();

    expect(existsSync(final)).toBe(false);

    chosen(final);
    await settle();

    expect(readFileSync(final, 'utf8')).toBe('bytes');
    expect(readdirSync(dir)).toEqual(['late.mp4']);
  });

  it('cancels the download and removes its file when the user cancels the dialog', async () => {
    const item = start('clip.mp4');
    writeFileSync(item.savePath, 'partial');
    chosen(undefined);
    await settle();

    expect(item.cancel).toHaveBeenCalledOnce();
    expect(readdirSync(dir)).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('removes the partial file and reports a download that failed for good', async () => {
    const item = start('clip.mp4');
    writeFileSync(item.savePath, 'partial');
    chosen(path.join(dir, 'chosen.mp4'));
    item.finish('interrupted');
    await settle();

    expect(readdirSync(dir)).toEqual([]);
    expect(notices).toEqual([{ title: 'clip.mp4', body: 'Download failed' }]);
    expect(finished).toEqual([]);
  });

  it('keeps the partial file and says where it is when it cannot be moved', async () => {
    const item = start('clip.mp4');
    writeFileSync(item.savePath, 'all of it');
    chosen(path.join(dir, 'missing-folder', 'chosen.mp4'));
    item.finish('completed');
    await settle();

    expect(existsSync(item.savePath)).toBe(true);
    expect(notices).toEqual([
      {
        title: 'clip.mp4',
        body: `Could not save the file. It is at ${item.savePath}`,
        reveal: item.savePath,
      },
    ]);
    expect(finished).toEqual([]);
  });

  describe('two downloads given the same place', () => {
    it('asks again for the later one, so both files are kept', async () => {
      const final = path.join(dir, 'report.pdf');
      const other = path.join(dir, 'report-b.pdf');
      const first = start('a.pdf');
      const pickFirst = chosen;
      const second = start('b.pdf');
      const pickSecond = chosen;
      writeFileSync(first.savePath, 'first file');
      writeFileSync(second.savePath, 'second file');
      // Neither file exists yet, so neither dialog warned of the other.
      pickFirst(final);
      pickSecond(path.join(dir, 'REPORT.pdf'));
      await settle();

      // The second download's dialog opened once more, with its own name.
      expect(offered).toEqual([
        path.join(dir, 'a.pdf'),
        path.join(dir, 'b.pdf'),
        path.join(dir, 'b.pdf'),
      ]);

      chosen(other);
      await settle();
      second.finish('completed');
      first.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('first file');
      expect(readFileSync(other, 'utf8')).toBe('second file');
      expect(readdirSync(dir).sort()).toEqual(['report-b.pdf', 'report.pdf']);
      expect(finished).toEqual([other, final]);
    });

    it('cancels the later one when its second dialog is cancelled', async () => {
      const final = path.join(dir, 'report.pdf');
      const first = start('a.pdf');
      const pickFirst = chosen;
      const second = start('b.pdf');
      const pickSecond = chosen;
      writeFileSync(first.savePath, 'first file');
      writeFileSync(second.savePath, 'second file');
      pickFirst(final);
      pickSecond(final);
      await settle();
      chosen(undefined);
      await settle();
      first.finish('completed');
      await settle();

      expect(second.cancel).toHaveBeenCalledOnce();
      expect(readFileSync(final, 'utf8')).toBe('first file');
      expect(readdirSync(dir)).toEqual(['report.pdf']);
    });

    it('lets a later download take the place once the earlier one has ended', async () => {
      const final = path.join(dir, 'report.pdf');
      const first = start('a.pdf');
      writeFileSync(first.savePath, 'first file');
      chosen(final);
      first.finish('completed');
      await settle();

      // The dialog warned of the existing file and the user agreed.
      const second = start('b.pdf');
      writeFileSync(second.savePath, 'second file');
      chosen(final);
      second.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('second file');
      expect(readdirSync(dir)).toEqual(['report.pdf']);
    });
  });

  describe('saving to another volume', () => {
    it('copies beside the destination and shows the final name only when whole', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(item.savePath, 'all of it');
      chosen(final);
      nextRenameCrossesVolumes();
      item.finish('completed');
      await settle();

      const [, staged] = vi.mocked(copyFile).mock.lastCall ?? [];
      expect(path.dirname(String(staged))).toBe(dir);
      expect(path.basename(String(staged))).toMatch(
        /^chosen\.mp4\.[0-9a-f]{8}\.part$/,
      );
      expect(staged).not.toBe(item.savePath);
      expect(readFileSync(final, 'utf8')).toBe('all of it');
      expect(readdirSync(dir)).toEqual(['chosen.mp4']);
      expect(finished).toEqual([final]);
    });

    it('leaves a file already there untouched when the copy fails', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(final, 'the earlier file');
      writeFileSync(item.savePath, 'all of it');
      chosen(final);
      nextRenameCrossesVolumes();
      vi.mocked(copyFile).mockImplementationOnce(async (_from, to) => {
        // A disk that fills up part of the way through.
        writeFileSync(String(to), 'all o');
        throw new Error('no space left on device');
      });
      item.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('the earlier file');
      expect(readdirSync(dir).sort()).toEqual(
        ['chosen.mp4', path.basename(item.savePath)].sort(),
      );
      expect(notices).toEqual([
        {
          title: 'clip.mp4',
          body: `Could not save the file. It is at ${item.savePath}`,
          reveal: item.savePath,
        },
      ]);
      expect(finished).toEqual([]);
    });
  });

  describe('progress', () => {
    it('reports the fraction of the downloads of every Space together', async () => {
      // Each Space has its own session; both show in the one Dock icon.
      const first = start('a.mp4');
      first.total = 1000;
      first.progress(250);
      const second = start('b.mp4');
      second.total = 3000;
      second.progress(750);

      expect(progress.at(-1)).toEqual({ fraction: 0.25 });

      first.progress(1000);
      expect(progress.at(-1)).toEqual({ fraction: 0.4375 });

      // One Space finishing leaves the other's progress showing.
      first.finish('completed');
      expect(progress.at(-1)).toEqual({ fraction: 0.25 });

      second.finish('cancelled');
      await settle();

      expect(progress.at(-1)).toBeNull();
    });

    it('is indeterminate while a length is unknown', () => {
      const item = start('clip.mp4');
      item.total = 0;
      item.progress(500);

      expect(progress.at(-1)).toBe('indeterminate');
    });
  });

  describe('interruption', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('resumes with a growing delay while no bytes arrive, and starts over after progress', () => {
      const item = start('clip.mp4');
      item.progress(400);

      item.interrupt();
      expect(progress.at(-1)).toBe('indeterminate');
      vi.advanceTimersByTime(999);
      expect(item.resume).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(item.resume).toHaveBeenCalledTimes(1);

      // Still no new bytes: the delay doubles.
      item.interrupt();
      vi.advanceTimersByTime(1999);
      expect(item.resume).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(item.resume).toHaveBeenCalledTimes(2);

      // The connection came back for a while, so the next wait is short again.
      item.progress(600);
      item.interrupt();
      vi.advanceTimersByTime(1000);
      expect(item.resume).toHaveBeenCalledTimes(3);
    });

    it('shows the fraction again once the download progresses', () => {
      const item = start('clip.mp4');
      item.progress(400);
      item.interrupt();
      item.progress(500);

      expect(progress.at(-1)).toEqual({ fraction: 0.5 });
    });

    it('does not resume what cannot be resumed, nor after it ended', () => {
      const item = start('clip.mp4');
      item.resumable = false;
      item.interrupt();
      vi.advanceTimersByTime(60_000);
      expect(item.resume).not.toHaveBeenCalled();

      item.resumable = true;
      item.interrupt();
      item.finish('cancelled');
      vi.advanceTimersByTime(60_000);
      expect(item.resume).not.toHaveBeenCalled();
    });
  });
});
