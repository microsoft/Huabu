// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import type { DownloadItem, Session } from 'electron';

/**
 * A download that tells the user how far it has got, and leaves no file that
 * looks finished before it is.
 *
 * Electron saves a download straight into the file the user names, under its
 * final name, and shows nothing about its progress. A large video then sits in
 * the folder looking complete and playing until the connection ends — nothing
 * says it is unfinished. Here the bytes go to a `<name>.<id>.part` file in the
 * downloads folder, the Save dialog opens beside it as usual, and only a
 * download that completed is moved to the chosen name. The Dock or taskbar
 * shows the progress, and a notification reports a long download's end.
 *
 * The save path must be set while Electron's `will-download` event is still
 * being delivered; a path set after the user has chosen is ignored, so the file
 * cannot be written at the chosen place from the start.
 */

/**
 * What the Dock or taskbar shows for all downloads in progress together:
 * their fraction done, `indeterminate` while a length is unknown or every
 * download waits to reconnect, and `null` once none is left.
 */
export type DownloadProgress = { fraction: number } | 'indeterminate' | null;

/** The parts of the desktop shell a download reports to. */
export interface DownloadHost {
  downloadsDir(): string;
  /** The path the user picked in the Save dialog; undefined when they cancel. */
  chooseDestination(defaultPath: string): Promise<string | undefined>;
  setProgress(progress: DownloadProgress): void;
  /** `reveal` is a file to show in the system file manager on click. */
  notify(notice: { title: string; body: string; reveal?: string }): void;
  /** A file finished downloading (macOS bounces the Downloads stack). */
  finished(filePath: string): void;
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/**
 * A download that ends this soon after the user chose its place needs no
 * notification: they are still looking at the app.
 */
const QUICK_DOWNLOAD_MS = 3_000;

/** Delay before the nth consecutive reconnection attempt (1-based). */
export function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
}

/** The file name a download proposes, reduced to a name with no directory. */
export function proposedFilename(raw: string): string {
  const name = path.basename(raw.replace(/\\/g, '/')).trim();
  return name && name !== '.' && name !== '..' ? name : 'download';
}

/** The longest file name most file systems take, in bytes. */
const MAX_NAME_BYTES = 255;

/**
 * A `.part` name for bytes on their way to `name`: recognisable beside it,
 * unique, and short enough for the file system however long `name` is.
 */
export function partName(name: string): string {
  const suffix = `.${randomBytes(4).toString('hex')}.part`;
  const room = MAX_NAME_BYTES - Buffer.byteLength(suffix);
  let kept = '';
  let bytes = 0;
  for (const character of name) {
    bytes += Buffer.byteLength(character);
    if (bytes > room) break;
    kept += character;
  }
  return `${kept}${suffix}`;
}

/**
 * Move a finished file to its place. On another volume it is copied beside the
 * destination under a `.part` name first, so the chosen name only ever holds a
 * whole file and a failed copy leaves a file already there untouched.
 */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  const staged = path.join(path.dirname(to), partName(path.basename(to)));
  try {
    await copyFile(from, staged);
    await rename(staged, to);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
  await rm(from, { force: true });
}

/**
 * The places downloads in progress will be saved to. The Save dialog warns of
 * a file that exists, but two downloads still under way can be given the same
 * name with neither file there yet, and the later one would replace the
 * earlier. The later one is saved beside it as `name (1).ext`, as a browser
 * does.
 */
class Destinations {
  readonly #taken = new Set<string>();

  /** Names differing only in case are one file on macOS and Windows. */
  #key(filePath: string): string {
    return path.resolve(filePath).normalize('NFC').toLowerCase();
  }

  /** Reserve `chosen`, or the first free numbered name beside it. */
  reserve(chosen: string): string {
    const { dir, name, ext } = path.parse(chosen);
    let candidate = chosen;
    for (
      let n = 1;
      this.#taken.has(this.#key(candidate)) ||
      // The user agreed to replace `chosen` only, not a numbered neighbour.
      (candidate !== chosen && existsSync(candidate));
      n += 1
    )
      candidate = path.join(dir, `${name} (${n})${ext}`);
    this.#taken.add(this.#key(candidate));
    return candidate;
  }

  release(reserved: string): void {
    this.#taken.delete(this.#key(reserved));
  }
}

/** The downloads that have not ended, in every session reporting to one host. */
class Progress {
  readonly #active = new Set<DownloadItem>();
  readonly #waiting = new Set<DownloadItem>();

  constructor(private readonly host: DownloadHost) {}

  start(item: DownloadItem): void {
    this.#active.add(item);
    this.report();
  }

  end(item: DownloadItem): void {
    this.#active.delete(item);
    this.#waiting.delete(item);
    this.report();
  }

  setWaiting(item: DownloadItem, waiting: boolean): void {
    if (waiting) this.#waiting.add(item);
    else this.#waiting.delete(item);
    this.report();
  }

  report(): void {
    if (this.#active.size === 0) return this.host.setProgress(null);
    if (this.#waiting.size === this.#active.size)
      return this.host.setProgress('indeterminate');
    let received = 0;
    let total = 0;
    for (const item of this.#active) {
      const size = item.getTotalBytes();
      // A download of unknown length leaves the whole fraction unknown.
      if (size <= 0) return this.host.setProgress('indeterminate');
      received += item.getReceivedBytes();
      total += size;
    }
    this.host.setProgress({ fraction: Math.min(1, received / total) });
  }
}

/** What the downloads of every session reporting to one host share. */
interface Shared {
  progress: Progress;
  destinations: Destinations;
}

function handleDownload(
  item: DownloadItem,
  host: DownloadHost,
  { progress, destinations }: Shared,
): void {
  const filename = proposedFilename(item.getFilename());
  const downloads = host.downloadsDir();
  const part = path.join(downloads, partName(filename));
  item.setSavePath(part);
  progress.start(item);

  const destination = host
    .chooseDestination(path.join(downloads, filename))
    .then((chosen) => chosen && destinations.reserve(chosen))
    .catch((error: unknown) => {
      console.error('[desktop] The Save dialog failed:', error);
      return undefined;
    });
  let chosenAt = 0;
  void destination.then((chosen) => {
    chosenAt = Date.now();
    if (!chosen) item.cancel();
  });

  // An interrupted download the network can resume is resumed again and again
  // until it ends or the app quits; Chromium retries only a few times itself.
  let retry: NodeJS.Timeout | undefined;
  let failures = 0;
  let receivedAtFailure = -1;
  item.on('updated', (_event, state) => {
    if (state === 'progressing') {
      progress.setWaiting(item, false);
      progress.report();
      return;
    }
    if (!item.canResume() || retry) return;
    // A failure after new bytes arrived starts the back-off over.
    const received = item.getReceivedBytes();
    failures = received > receivedAtFailure ? 1 : failures + 1;
    receivedAtFailure = received;
    progress.setWaiting(item, true);
    retry = setTimeout(() => {
      retry = undefined;
      item.resume();
    }, retryDelayMs(failures));
  });

  item.once('done', (_event, state) => {
    clearTimeout(retry);
    progress.end(item);
    void (async () => {
      const chosen = await destination;
      try {
        await save(chosen);
      } finally {
        if (chosen) destinations.release(chosen);
      }
    })();

    async function save(chosen: string | undefined): Promise<void> {
      if (state !== 'completed' || !chosen) {
        await rm(part, { force: true });
        // The user's own cancellation needs no report.
        if (state === 'interrupted' && chosen)
          host.notify({ title: filename, body: 'Download failed' });
        return;
      }
      try {
        await moveFile(part, chosen);
      } catch (error) {
        console.error('[desktop] Could not save a download:', error);
        host.notify({
          title: filename,
          body: `Could not save the file. It is at ${part}`,
          reveal: part,
        });
        return;
      }
      if (Date.now() - chosenAt >= QUICK_DOWNLOAD_MS)
        host.notify({
          title: path.basename(chosen),
          body: 'Download complete',
          reveal: chosen,
        });
      host.finished(chosen);
    }
  });
}

/** A session's downloads outlive its Tab; each reopening finds them managed. */
const managed = new WeakSet<Session>();

/**
 * Each Space has a session of its own, and they all show in one Dock or
 * taskbar icon, so the downloads of every session are counted together.
 */
const sharedByHost = new WeakMap<DownloadHost, Shared>();

export function manageDownloads(webSession: Session, host: DownloadHost): void {
  if (managed.has(webSession)) return;
  managed.add(webSession);
  let shared = sharedByHost.get(host);
  if (!shared) {
    shared = {
      progress: new Progress(host),
      destinations: new Destinations(),
    };
    sharedByHost.set(host, shared);
  }
  const ofHost = shared;
  webSession.on('will-download', (event, item) => {
    // A download another handler refused is not saved.
    if (event.defaultPrevented) return;
    handleDownload(item, host, ofHost);
  });
}
