// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomBytes } from 'node:crypto';
import { copyFile, link, lstat, rename, rm, stat } from 'node:fs/promises';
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
 *
 * A finished file never replaces one the user did not agree to replace. The
 * Save dialog asks about a file that is there when the place is chosen, but
 * not about one that appears while the download runs, such as another download
 * given the same name. Then the file is saved beside it as `name (1).ext`, as
 * a browser does. Whether a name is taken is asked of the file system at the
 * moment of saving, which knows about links and letter case; names are not
 * compared here.
 *
 * Under its final name a file is always whole. Saving to another volume
 * copies it beside the destination under a `.part` name first. Where hard
 * links cannot be made (FAT, some network shares) the name is checked just
 * before the rename, which leaves an instant in which a file made by another
 * program would be replaced; no empty file is ever left under the name.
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
/** A longer "extension" is part of the name, not a file type worth keeping. */
const MAX_EXTENSION_BYTES = 32;
/** How many numbered names are tried before saving gives up. */
const MAX_NUMBERED_NAMES = 999;

/** The start of `text` that fits `room` bytes, cut between characters. */
function fit(text: string, room: number): string {
  let kept = '';
  let bytes = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > room) break;
    kept += character;
  }
  return kept;
}

/**
 * A `.part` name for bytes on their way to `name`: recognisable beside it,
 * unique, and short enough for the file system however long `name` is.
 */
export function partName(name: string): string {
  const suffix = `.${randomBytes(4).toString('hex')}.part`;
  return `${fit(name, MAX_NAME_BYTES - Buffer.byteLength(suffix))}${suffix}`;
}

/**
 * `name (n).ext`: the name a browser gives a download whose own is taken. The
 * part before the extension is cut so the whole still fits the file system.
 */
export function numberedName(name: string, n: number): string {
  const parsed = path.parse(name);
  const ext =
    Buffer.byteLength(parsed.ext) <= MAX_EXTENSION_BYTES ? parsed.ext : '';
  const suffix = ` (${n})${ext}`;
  const stem = ext ? parsed.name : name;
  return `${fit(stem, MAX_NAME_BYTES - Buffer.byteLength(suffix))}${suffix}`;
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
  await discard(from);
}

/** Remove a file no longer needed; the download is saved whether or not it goes. */
async function discard(filePath: string): Promise<void> {
  await rm(filePath, { force: true }).catch((error: unknown) => {
    console.error('[desktop] Could not remove a downloaded part:', error);
  });
}

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException).code;

/** What tells one file at a path from another put there later. */
interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

async function identify(filePath: string): Promise<FileIdentity | null> {
  try {
    const { dev, ino, size, mtimeMs } = await stat(filePath);
    return { dev, ino, size, mtimeMs };
  } catch {
    return null;
  }
}

function sameFile(a: FileIdentity | null, b: FileIdentity | null): boolean {
  return (
    !!a &&
    !!b &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  );
}

/**
 * Give the whole file `from` the name `to`, unless a file is there: false
 * then. The file system decides in one step, so two savers can never both be
 * told a name is free. `from` must be on the volume of `to`; from another
 * volume this fails with `EXDEV`.
 */
async function publish(from: string, to: string): Promise<boolean> {
  try {
    // A hard link appears whole or not at all, and never over another file.
    await link(from, to);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    if (errorCode(error) === 'EXDEV') throw error;
    return publishWithoutLinks(from, to);
  }
  await discard(from);
  return true;
}

/**
 * Whether anything, even a link to nothing, is at `filePath`. Only "no such
 * file" says it is free: any other failure leaves that unknown, and is thrown
 * so nothing is saved over a file that may be there.
 */
async function occupied(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

/**
 * {@link publish} where hard links cannot be made: the name is checked, then
 * the whole file renamed onto it, both on one volume. Nothing is reserved
 * under the name, so no empty file is exposed or left behind by a crash.
 */
async function publishWithoutLinks(from: string, to: string): Promise<boolean> {
  if (await occupied(to)) return false;
  await rename(from, to);
  return true;
}

/** Where the user chose to save, and the file they agreed to replace there. */
interface Destination {
  path: string;
  /** The file at `path` when it was chosen: the Save dialog asked about it. */
  agreedToReplace: FileIdentity | null;
}

/**
 * Save a finished download at its destination and return where it went: the
 * chosen path, or a numbered name beside it when a file the user did not
 * agree to replace is there.
 */
async function saveAt(part: string, destination: Destination): Promise<string> {
  const chosen = destination.path;
  if (sameFile(destination.agreedToReplace, await identify(chosen))) {
    await moveFile(part, chosen);
    return chosen;
  }
  const dir = path.dirname(chosen);
  const name = path.basename(chosen);
  // The whole file on the destination's volume: the part itself, or a copy.
  let whole = part;
  try {
    for (let n = 0; n <= MAX_NUMBERED_NAMES; n += 1) {
      const candidate =
        n === 0 ? chosen : path.join(dir, numberedName(name, n));
      let published: boolean;
      try {
        published = await publish(whole, candidate);
      } catch (error) {
        if (errorCode(error) !== 'EXDEV' || whole !== part) throw error;
        // Another volume: no name is given until the copy beside it is whole.
        whole = path.join(dir, partName(name));
        await copyFile(part, whole);
        published = await publish(whole, candidate);
      }
      if (!published) continue;
      if (whole !== part) await discard(part);
      return candidate;
    }
    throw new Error(`No free name beside ${chosen}`);
  } catch (error) {
    if (whole !== part) await rm(whole, { force: true });
    throw error;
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
  /**
   * The last save. Saves run one after another, so a download that agreed to
   * replace a file sees one another download has just put in its place.
   */
  saving: Promise<unknown>;
}

function handleDownload(
  item: DownloadItem,
  host: DownloadHost,
  shared: Shared,
): void {
  const { progress } = shared;
  const filename = proposedFilename(item.getFilename());
  const downloads = host.downloadsDir();
  const part = path.join(downloads, partName(filename));
  item.setSavePath(part);
  progress.start(item);

  const destination: Promise<Destination | undefined> = host
    .chooseDestination(path.join(downloads, filename))
    .then(async (chosen) =>
      chosen
        ? { path: chosen, agreedToReplace: await identify(chosen) }
        : undefined,
    )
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
      if (state !== 'completed' || !chosen) {
        await rm(part, { force: true });
        // The user's own cancellation needs no report.
        if (state === 'interrupted' && chosen)
          host.notify({ title: filename, body: 'Download failed' });
        return;
      }
      const save = shared.saving.then(() => saveAt(part, chosen));
      shared.saving = save.catch(() => {});
      let saved: string;
      try {
        saved = await save;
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
          title: path.basename(saved),
          body: 'Download complete',
          reveal: saved,
        });
      host.finished(saved);
    })();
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
    shared = { progress: new Progress(host), saving: Promise.resolve() };
    sharedByHost.set(host, shared);
  }
  const ofHost = shared;
  webSession.on('will-download', (event, item) => {
    // A download another handler refused is not saved.
    if (event.defaultPrevented) return;
    handleDownload(item, host, ofHost);
  });
}
