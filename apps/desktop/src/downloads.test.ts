// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { EventEmitter } from 'node:events';
import {
  existsSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, link, lstat, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  manageDownloads,
  numberedName,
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
    link: vi.fn(actual.link),
    lstat: vi.fn(actual.lstat),
    copyFile: vi.fn(actual.copyFile),
  };
});

const failure = (code: string) =>
  Object.assign(new Error(`${code}: simulated`), { code });

/**
 * The next save crosses volumes. A file the user agreed to replace is renamed
 * over; any other is given its name by a hard link.
 */
function nextSaveCrossesVolumes(by: 'rename' | 'link'): void {
  vi.mocked(by === 'rename' ? rename : link).mockRejectedValueOnce(
    failure('EXDEV'),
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
  vi.mocked(link).mockClear();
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

describe('numberedName', () => {
  it.each([
    ['report.pdf', 1, 'report (1).pdf'],
    ['report.pdf', 12, 'report (12).pdf'],
    ['archive.tar.gz', 2, 'archive.tar (2).gz'],
    ['README', 1, 'README (1)'],
    ['.bashrc', 1, '.bashrc (1)'],
  ])('numbers %j as a browser does', (name, n, expected) => {
    expect(numberedName(name, n)).toBe(expected);
  });

  it.each([
    ['a long ASCII name', `${'a'.repeat(251)}.mp4`, '.mp4'],
    ['a long CJK name', `${'视'.repeat(83)}.mp4`, '.mp4'],
    ['a long name with no extension', 'a'.repeat(255), ''],
    ['a name that is all "extension"', `a.${'b'.repeat(253)}`, ''],
  ])('fits the file system limit for %s', (_label, name, ext) => {
    const numbered = numberedName(name, 100);

    expect(Buffer.byteLength(numbered)).toBeLessThanOrEqual(255);
    expect(numbered.endsWith(` (100)${ext}`)).toBe(true);
    expect(Buffer.from(numbered).toString()).toBe(numbered);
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
    // Removing the part is the last step and can trail the final name.
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual(['chosen.mp4']));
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

  describe('a name taken while the download ran', () => {
    /** Two downloads under way at once, each with its own Save dialog. */
    function startTwo() {
      const first = start('a.pdf');
      const pickFirst = chosen;
      const second = start('b.pdf');
      const pickSecond = chosen;
      writeFileSync(first.savePath, 'first file');
      writeFileSync(second.savePath, 'second file');
      return { first, pickFirst, second, pickSecond };
    }

    /** Every file in `folder` by its content: what was saved, whatever the names. */
    function contents(folder: string): string[] {
      return readdirSync(folder)
        .map((name) => readFileSync(path.join(folder, name), 'utf8'))
        .sort();
    }

    it('saves the later of two downloads given one name beside the earlier, numbered', async () => {
      const final = path.join(dir, 'report.pdf');
      const { first, pickFirst, second, pickSecond } = startTwo();
      // Neither file exists yet, so neither dialog asked about the other.
      pickFirst(final);
      pickSecond(final);
      await settle();
      // The download to finish first has the name.
      second.finish('completed');
      first.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('second file');
      expect(readFileSync(path.join(dir, 'report (1).pdf'), 'utf8')).toBe(
        'first file',
      );
      expect(readdirSync(dir).sort()).toEqual(['report (1).pdf', 'report.pdf']);
      expect(finished).toEqual([final, path.join(dir, 'report (1).pdf')]);
    });

    it('names the file it saved, numbered, in the notification', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const final = path.join(dir, 'report.pdf');
      const { first, pickFirst, second, pickSecond } = startTwo();
      pickFirst(final);
      pickSecond(final);
      await settle();
      vi.setSystemTime(Date.now() + 10_000);
      first.finish('completed');
      second.finish('completed');
      await settle();

      expect(notices).toEqual([
        { title: 'report.pdf', body: 'Download complete', reveal: final },
        {
          title: 'report (1).pdf',
          body: 'Download complete',
          reveal: path.join(dir, 'report (1).pdf'),
        },
      ]);
    });

    it('skips a numbered name that is taken too', async () => {
      const final = path.join(dir, 'report.pdf');
      writeFileSync(path.join(dir, 'report (1).pdf'), 'someone else');
      const { first, pickFirst, second, pickSecond } = startTwo();
      pickFirst(final);
      pickSecond(final);
      await settle();
      first.finish('completed');
      second.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('first file');
      expect(readFileSync(path.join(dir, 'report (1).pdf'), 'utf8')).toBe(
        'someone else',
      );
      expect(readFileSync(path.join(dir, 'report (2).pdf'), 'utf8')).toBe(
        'second file',
      );
    });

    it('keeps a file another program put there after the place was chosen', async () => {
      const final = path.join(dir, 'report.pdf');
      const item = start('a.pdf');
      writeFileSync(item.savePath, 'the download');
      chosen(final);
      await settle();
      writeFileSync(final, 'another program');
      item.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('another program');
      expect(readFileSync(path.join(dir, 'report (1).pdf'), 'utf8')).toBe(
        'the download',
      );
    });

    it('replaces the file the user agreed to replace', async () => {
      const final = path.join(dir, 'report.pdf');
      writeFileSync(final, 'the earlier file');
      const item = start('a.pdf');
      writeFileSync(item.savePath, 'the download');
      // The dialog asked about the file that is there, and the user agreed.
      chosen(final);
      await settle();
      item.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('the download');
      expect(readdirSync(dir)).toEqual(['report.pdf']);
    });

    it('does not take agreeing to replace one file as agreeing to replace the next', async () => {
      const final = path.join(dir, 'report.pdf');
      writeFileSync(final, 'the earlier file');
      const { first, pickFirst, second, pickSecond } = startTwo();
      // Both dialogs asked about the earlier file only.
      pickFirst(final);
      pickSecond(final);
      await settle();
      first.finish('completed');
      second.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('first file');
      expect(readFileSync(path.join(dir, 'report (1).pdf'), 'utf8')).toBe(
        'second file',
      );
    });

    it('sees one place behind two folder names', async () => {
      const real = path.join(dir, 'real');
      const alias = path.join(dir, 'alias');
      mkdirSync(real);
      symlinkSync(real, alias, 'dir');
      const { first, pickFirst, second, pickSecond } = startTwo();
      pickFirst(path.join(real, 'report.pdf'));
      pickSecond(path.join(alias, 'report.pdf'));
      await settle();
      first.finish('completed');
      second.finish('completed');
      await settle();

      expect(readdirSync(real).sort()).toEqual([
        'report (1).pdf',
        'report.pdf',
      ]);
      expect(contents(real)).toEqual(['first file', 'second file']);
    });

    it('leaves letter case to the file system, losing neither file', async () => {
      const folder = path.join(dir, 'case');
      mkdirSync(folder);
      const { first, pickFirst, second, pickSecond } = startTwo();
      pickFirst(path.join(folder, 'report.pdf'));
      pickSecond(path.join(folder, 'REPORT.pdf'));
      await settle();
      first.finish('completed');
      second.finish('completed');
      await settle();

      // One name on macOS and Windows, two on Linux: two files either way.
      expect(contents(folder)).toEqual(['first file', 'second file']);
      expect(readdirSync(folder)).toContain('report.pdf');
    });

    it('numbers a name already as long as the file system allows', async () => {
      const name = `${'a'.repeat(251)}.pdf`;
      const final = path.join(dir, name);
      const { first, pickFirst, second, pickSecond } = startTwo();
      pickFirst(final);
      pickSecond(final);
      await settle();
      first.finish('completed');
      second.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('first file');
      expect(
        readFileSync(path.join(dir, `${'a'.repeat(247)} (1).pdf`), 'utf8'),
      ).toBe('second file');
      expect(notices).toEqual([]);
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
      await settle();
      nextSaveCrossesVolumes('link');
      // A copy slow enough to look at the folder while it runs.
      let finishCopy = () => {};
      vi.mocked(copyFile).mockImplementationOnce(async (from, to) => {
        writeFileSync(String(to), 'all o');
        await new Promise<void>((resolve) => {
          finishCopy = resolve;
        });
        writeFileSync(String(to), readFileSync(String(from)));
      });
      item.finish('completed');
      await settle();

      const [, staged] = vi.mocked(copyFile).mock.lastCall ?? [];
      expect(path.dirname(String(staged))).toBe(dir);
      expect(path.basename(String(staged))).toMatch(
        /^chosen\.mp4\.[0-9a-f]{8}\.part$/,
      );
      expect(staged).not.toBe(item.savePath);
      // Nothing under the final name yet, not even an empty file.
      expect(existsSync(final)).toBe(false);
      expect(finished).toEqual([]);

      finishCopy();
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('all of it');
      expect(readdirSync(dir)).toEqual(['chosen.mp4']);
      expect(finished).toEqual([final]);
    });

    it('numbers the copy when the name was taken meanwhile, leaving no part', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(item.savePath, 'the download');
      chosen(final);
      await settle();
      writeFileSync(final, 'another program');
      nextSaveCrossesVolumes('link');
      item.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('another program');
      expect(readFileSync(path.join(dir, 'chosen (1).mp4'), 'utf8')).toBe(
        'the download',
      );
      expect(readdirSync(dir).sort()).toEqual(['chosen (1).mp4', 'chosen.mp4']);
    });

    it('removes a copy that failed and keeps the part', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(item.savePath, 'all of it');
      chosen(final);
      await settle();
      nextSaveCrossesVolumes('link');
      vi.mocked(copyFile).mockImplementationOnce(async (_from, to) => {
        writeFileSync(String(to), 'all o');
        throw new Error('no space left on device');
      });
      item.finish('completed');
      await settle();

      expect(readdirSync(dir)).toEqual([path.basename(item.savePath)]);
      expect(notices).toEqual([
        {
          title: 'clip.mp4',
          body: `Could not save the file. It is at ${item.savePath}`,
          reveal: item.savePath,
        },
      ]);
    });

    it('leaves a file already there untouched when the copy fails', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(final, 'the earlier file');
      writeFileSync(item.savePath, 'all of it');
      chosen(final);
      await settle();
      nextSaveCrossesVolumes('rename');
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

  describe('a file system without hard links', () => {
    it('still keeps both of two downloads given one name', async () => {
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
      // One link for the first save; two for the second, which finds the
      // name taken and tries the numbered one.
      vi.mocked(link)
        .mockRejectedValueOnce(failure('ENOTSUP'))
        .mockRejectedValueOnce(failure('EPERM'))
        .mockRejectedValueOnce(failure('ENOTSUP'));
      first.finish('completed');
      second.finish('completed');
      await settle();

      expect(vi.mocked(link)).toHaveBeenCalledTimes(3);
      expect(readFileSync(final, 'utf8')).toBe('first file');
      expect(readFileSync(path.join(dir, 'report (1).pdf'), 'utf8')).toBe(
        'second file',
      );
      expect(readdirSync(dir).sort()).toEqual(['report (1).pdf', 'report.pdf']);
    });

    it('never shows an empty file under the name, even for an instant', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(item.savePath, 'all of it');
      chosen(final);
      await settle();
      vi.mocked(link).mockRejectedValueOnce(failure('ENOTSUP'));
      let seenAtRename: boolean | undefined;
      vi.mocked(rename).mockImplementationOnce(async (from, to) => {
        seenAtRename = existsSync(String(to));
        renameSync(String(from), String(to));
      });
      item.finish('completed');
      await settle();

      expect(seenAtRename).toBe(false);
      expect(readFileSync(final, 'utf8')).toBe('all of it');
      expect(readdirSync(dir)).toEqual(['chosen.mp4']);
    });

    it('keeps the part when it cannot tell whether the name is taken', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(item.savePath, 'all of it');
      chosen(final);
      await settle();
      vi.mocked(link).mockRejectedValueOnce(failure('ENOTSUP'));
      vi.mocked(lstat).mockRejectedValueOnce(failure('EACCES'));
      const renames = vi.mocked(rename).mock.calls.length;
      item.finish('completed');
      await settle();

      // Nothing was renamed onto a name that may hold a file.
      expect(vi.mocked(rename).mock.calls).toHaveLength(renames);
      expect(readdirSync(dir)).toEqual([path.basename(item.savePath)]);
      expect(notices).toEqual([
        {
          title: 'clip.mp4',
          body: `Could not save the file. It is at ${item.savePath}`,
          reveal: item.savePath,
        },
      ]);
    });

    it('leaves nothing but the part when the save fails', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(item.savePath, 'all of it');
      chosen(final);
      await settle();
      vi.mocked(link).mockRejectedValueOnce(failure('ENOTSUP'));
      vi.mocked(rename).mockRejectedValueOnce(failure('EACCES'));
      item.finish('completed');
      await settle();

      expect(readdirSync(dir)).toEqual([path.basename(item.savePath)]);
      expect(notices).toHaveLength(1);
    });

    it('does not delete a file another program put under the name when the save fails', async () => {
      const item = start('clip.mp4');
      const final = path.join(dir, 'chosen.mp4');
      writeFileSync(item.savePath, 'all of it');
      chosen(final);
      await settle();
      vi.mocked(link).mockRejectedValueOnce(failure('ENOTSUP'));
      vi.mocked(rename).mockImplementationOnce(async () => {
        writeFileSync(final, 'another program');
        throw failure('EACCES');
      });
      item.finish('completed');
      await settle();

      expect(readFileSync(final, 'utf8')).toBe('another program');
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
