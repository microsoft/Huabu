// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Disk implementation of the blob port.
 *
 * Maps each area of a Space to a directory under that Space's root, preserving
 * the layout the workspace format has always used: one file per blob, named by
 * the URL key, no manifest indirection.
 *
 * The root is a constructor argument, because this adapter does not know where
 * a Space is. `blobs=disk` names a *medium* — bytes are local files — and
 * composition names the place (`storage.ts::buildBlobStore`, which carries the
 * rule and the reason). Everything below the root is identical whichever place
 * that turns out to be.
 *
 * Each scope is bound to the workspace active when it is created. A fresh
 * scope follows a workspace switch; a retained scope rejects the next
 * operation instead of silently redirecting it into the new workspace.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, lstatSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  archiveFolderAsync,
  archiveHome,
  ArchiveLinkError,
  archivePath,
  syncDirectory,
} from './archive-store.js';
import {
  ARTIFACTS_DIR_NAME,
  HELD_DIR_NAME,
  MEMORY_DIR_NAME,
  UPLOAD_DIR_NAME,
} from './layout.js';
import {
  renameOverWithRetry,
  resolveDirectChildPath,
} from '../../../../utils/fs.js';
import { createKeyedMutex } from '../../../../utils/keyed-mutex.js';
import { getWorkspaceKey } from '../../../workspace.js';
import {
  BlobNameError,
  normalizeBlobName,
  SPACE_GUIDE_BLOB_NAMES,
} from '../../ports/blob.js';
import { materializeBlobCopy } from '../blob/materialization.js';

import type { CanvasDeletionTarget } from './canvas-dirs.js';
import type { ArchiveTarget } from '../../ports/archive.js';
import type {
  BlobInfo,
  BlobLease,
  BlobRange,
  BlobRead,
  BlobScope,
  BlobStore,
  MovableBlobArea,
  SpaceBlobs,
} from '../../ports/blob.js';
import type { StorageHealth } from '../../ports/common.js';
import type { Readable } from 'node:stream';

/**
 * Prefix for the sibling file a write lands in before it is renamed into
 * place. Dot-prefixed and unique per call, so a concurrent writer of the same
 * name never shares one, and a process killed mid-write leaves something
 * recognizably not-a-blob behind.
 */
const TEMP_PREFIX = '.blobtmp-';

/**
 * Serializes, per file, the step that publishes a write and the step that
 * removes a blob only if it is unchanged, so one cannot land between the
 * other's look and its removal.
 */
const serializePublish = createKeyedMutex<string>();

/** Scope directory entries that are in-flight writes, not blobs. */
function isTempEntry(entry: string): boolean {
  return entry.startsWith(TEMP_PREFIX);
}

/** The areas of a Space, as this adapter places them. */
type SpaceBlobArea = keyof SpaceBlobs;

/**
 * Where this Space keeps its bytes.
 *
 * Supplied, never defaulted. Which directory a Space's bytes belong in is a
 * fact about the whole deployment — it depends on whether the *structured*
 * backend gives that Space a directory of its own — and this adapter is not
 * the layer that knows. A default here would be that cross-axis decision made
 * silently, by whichever caller forgot to pass one.
 */
export type SpaceBlobRoot = (canvasId: string) => string;
type SpaceBlobDeletionTarget = (
  canvasId: string,
) => CanvasDeletionTarget | null;

/**
 * Where one area's bytes sit, and which names it owns there.
 *
 * `members: null` means the directory *is* the area — everything in it
 * belongs. A name list means the area is bounded by its members instead, for
 * a directory shared with files that are not blobs at all.
 */
interface ScopePlacement {
  readonly verify?: () => void;
  readonly directory: string;
  readonly members: readonly string[] | null;
}

function scopePlacement(area: SpaceBlobArea, root: string): ScopePlacement {
  switch (area) {
    case 'artifacts':
      return { directory: path.join(root, ARTIFACTS_DIR_NAME), members: null };
    case 'memory':
      return { directory: path.join(root, MEMORY_DIR_NAME), members: null };
    case 'uploads':
      return { directory: path.join(root, UPLOAD_DIR_NAME), members: null };
    case 'held':
      return { directory: path.join(root, HELD_DIR_NAME), members: null };
    case 'guide':
      // The Space root itself, which on Disk also holds `space.json` and every
      // node directory — so this area is the guide names, not the folder.
      return { directory: root, members: SPACE_GUIDE_BLOB_NAMES };
  }
}

/** Resolve one blob beneath an already-bound scope directory. */
function blobPath(dir: string, name: string): string {
  return resolveDirectChildPath(dir, normalizeBlobName(name));
}

/** Treat a missing file as absence rather than an error. */
function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function attachmentStamp(file: string, includeChangeTime = true) {
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n)
    throw new Error('Expected a regular attachment');
  const identity = `${info.dev}:${info.ino}:${info.birthtimeNs}:${info.mtimeNs}:${info.size}`;
  // A rename can change ctime, so only the short-lived verification includes it.
  return includeChangeTime ? `${identity}:${info.ctimeNs}` : identity;
}

// A generated-looking filename alone never gives us ownership of a file
// someone put in the archive. Bind a private sidecar to this particular write.
function marker(file: string, destination = file): string {
  const id = createHash('sha256')
    .update(path.basename(destination))
    .update(`\0${attachmentStamp(file, false)}`)
    .digest('hex');
  return resolveDirectChildPath(path.dirname(destination), `.huabu-${id}`);
}

async function attachmentDigest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function managed(file: string, digest?: string) {
  const receipt = marker(file);
  const entry = lstatSync(receipt, { throwIfNoEntry: false });
  if (!entry?.isFile() || entry.nlink !== 1) return null;
  if (entry.size === 0) return digest ? null : { restoreOnly: true };
  if (entry.size !== 3 && entry.size !== 68) return null;
  const value = await readFile(receipt, 'utf8');
  if (value === '24h') return digest ? null : { restoreOnly: true };
  if (
    !/^24h:[a-f0-9]{64}$/.test(value) ||
    (digest && value !== `24h:${digest}`)
  )
    return null;
  return {};
}

async function publishAttachment(
  from: string,
  to: string,
  archive: boolean,
  verify?: () => void,
  digest?: string,
) {
  const checkDestination = () => {
    verify?.();
    if (lstatSync(to, { throwIfNoEntry: false }))
      throw new Error('Attachment destination already exists');
  };
  const receipt = archive ? marker(from, to) : null;
  if (receipt) {
    checkDestination();
    if (!digest) throw new Error('Missing verified attachment digest');
    await writeFile(receipt, `24h:${digest}`, {
      flag: 'wx',
      mode: 0o600,
    });
  }
  try {
    await renameOverWithRetry(from, to, checkDestination);
  } catch (err) {
    verify?.();
    if (receipt) await unlink(receipt);
    throw err;
  }
}

/** Verify destination bytes on disk, not just the stream passed to write(). */
async function writeVerified(file: string, body: Readable | Buffer) {
  const source = createHash('sha256');
  const sink = createWriteStream(file, {
    flags: 'wx',
    mode: 0o600,
    flush: true,
  });
  await pipeline(
    Buffer.isBuffer(body) ? [body] : body,
    new Transform({
      transform(chunk, _encoding, done) {
        source.update(chunk);
        done(null, chunk);
      },
    }),
    sink,
  );
  const digest = await attachmentDigest(file);
  if (source.digest('hex') !== digest)
    throw new Error('Attachment copy verification failed');
  return digest;
}

class DiskBlobScope implements BlobScope {
  readonly #area: SpaceBlobArea;
  readonly #canvasId: string;
  readonly #root: SpaceBlobRoot;
  readonly #workspaceKey: string;
  #prepared?: Map<string, { stamp: string; digest?: string }>;

  constructor(
    area: SpaceBlobArea,
    canvasId: string,
    root: SpaceBlobRoot,
    private readonly deletionTarget?: SpaceBlobDeletionTarget,
    private readonly maintenance?: ArchiveTarget | 'legacy',
  ) {
    this.#area = area;
    this.#canvasId = canvasId;
    this.#root = root;
    // The Workspace as an identity rather than a location: a Workspace that is
    // a row has no path to compare, and the binding means the same thing
    // either way.
    this.#workspaceKey = getWorkspaceKey();
  }

  #assertActiveWorkspace(): void {
    if (getWorkspaceKey() !== this.#workspaceKey) {
      throw new Error(
        `DiskBlobScope(${this.#canvasId}) belongs to an inactive workspace. ` +
          `Resolve a fresh scope after workspace activation.`,
      );
    }
  }

  get #archived() {
    return this.#area === 'held' && typeof this.maintenance === 'object';
  }

  #verifyArchiveBinding() {
    if (
      typeof this.maintenance === 'object' &&
      archivePath(archiveHome()) !== this.maintenance.directory
    )
      throw new ArchiveLinkError();
  }

  async #placement(area = this.#area, create = false): Promise<ScopePlacement> {
    this.#assertActiveWorkspace();
    // Resolve once per operation, before its first await. Every later path in
    // that operation is derived from this absolute directory, so a workspace
    // switch cannot combine a temp in A with a destination in B.
    if (this.maintenance && this.maintenance !== 'legacy' && area === 'held') {
      const folder = await archiveFolderAsync(
        this.maintenance,
        'attachments',
        create,
      );
      return {
        directory: folder.directory,
        verify: () => {
          this.#verifyArchiveBinding();
          folder.verify();
        },
        members: null,
      };
    }
    const root = this.#root(this.#canvasId);
    const placement = scopePlacement(area, root);
    if (this.maintenance) {
      for (const dir of [root, placement.directory]) {
        const entry = lstatSync(dir, { throwIfNoEntry: false });
        if (entry && !entry.isDirectory())
          throw new Error('Invalid attachment directory');
      }
    }
    return placement;
  }

  /** Names this scope owns in `dir`, given what is actually there. */
  async #entries(placement: ScopePlacement): Promise<string[]> {
    if (placement.members) {
      // A member-bounded scope never reads the directory: everything else in
      // it belongs to someone else, and listing it would claim otherwise.
      const present = await Promise.all(
        placement.members.map(async (name) =>
          (await this.#headAt(placement.directory, name)) ? name : null,
        ),
      );
      return present.filter((name): name is string => name !== null);
    }
    try {
      return (await readdir(placement.directory)).filter(
        (entry) => !isTempEntry(entry),
      );
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
  }

  /** Refuse a name this scope does not own, before it reaches the filesystem. */
  #assertMember(placement: ScopePlacement, name: string): string {
    const safe = normalizeBlobName(name);
    if (placement.members && !placement.members.includes(safe)) {
      throw new BlobNameError(
        `"${safe}" is not a member of the ${this.#area} area. ` +
          `It holds: ${placement.members.join(', ')}.`,
      );
    }
    return safe;
  }

  async prepareTransfer(
    blob: BlobInfo,
    operation: 'copy-source' | 'verify' = 'verify',
  ): Promise<boolean> {
    if (!this.maintenance || this.maintenance === 'legacy') return true;
    const placement = await this.#placement();
    const file = blobPath(
      placement.directory,
      this.#assertMember(placement, blob.name),
    );
    try {
      const stamp = attachmentStamp(file);
      // A cross-volume copy already hashes the source stream in writeVerified.
      const digest =
        blob.restoreOnly || (!this.#archived && operation === 'copy-source')
          ? undefined
          : await attachmentDigest(file);
      placement.verify?.();
      if (this.#archived) {
        const retention = await managed(file, digest);
        if (!retention || !!retention.restoreOnly !== !!blob.restoreOnly)
          return false;
      }
      if (attachmentStamp(file) !== stamp) return false;
      this.#prepared ??= new Map();
      this.#prepared.set(file, { stamp, digest });
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async #headAt(
    dir: string,
    name: string,
    inventory = false,
  ): Promise<BlobInfo | null> {
    const safe = normalizeBlobName(name);
    try {
      const file = blobPath(dir, safe);
      const stats = this.maintenance ? await lstat(file) : await stat(file);
      if (!stats.isFile()) return null;
      if (this.maintenance && stats.nlink !== 1) return null;
      const prepared = this.#prepared?.get(file);
      const retention = this.#archived
        ? await managed(file, prepared?.digest)
        : {};
      if (!retention) return null;
      if (prepared && prepared.stamp !== attachmentStamp(file)) return null;
      if (
        this.#archived &&
        !inventory &&
        !prepared &&
        !('restoreOnly' in retention)
      ) {
        const stamp = attachmentStamp(file);
        if (
          !(await managed(file, await attachmentDigest(file))) ||
          stamp !== attachmentStamp(file)
        )
          return null;
      }
      return {
        ...retention,
        name: safe,
        size: stats.size,
        updatedAt: stats.mtimeMs,
      };
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  /**
   * Write to a unique sibling, then rename into place.
   *
   * Matches the atomic-write invariant the rest of the storage module holds
   * (`utils/fs.ts`): a reader either sees the previous blob or the new one,
   * never a
   * prefix of the new one. That matters because names are reused —
   * content-derived snapshot filenames are regenerated — and because a failed
   * write must not leave a truncated blob at a live key, which the port has
   * no per-key delete to clean up.
   */
  async put(name: string, body: Readable | Buffer): Promise<BlobInfo> {
    const placement = await this.#placement(this.#area, true);
    const safe = this.#assertMember(placement, name);
    const dir = placement.directory;
    await mkdir(dir, { recursive: true });

    const full = blobPath(dir, safe);
    const temp = path.join(dir, `${TEMP_PREFIX}${randomUUID()}`);

    try {
      let digest: string | undefined;
      if (this.maintenance) {
        digest = await writeVerified(temp, body);
      } else if (Buffer.isBuffer(body)) {
        await writeFile(temp, body);
      } else {
        await pipeline(body, createWriteStream(temp));
      }
      // Stat before the rename: `rename` preserves size and mtime, and this
      // describes the bytes we wrote rather than whatever a concurrent
      // writer may have put at `full` by the time we look.
      const stats = await stat(temp);
      await serializePublish(full, () =>
        this.maintenance
          ? publishAttachment(
              temp,
              full,
              this.#archived,
              placement.verify,
              digest,
            )
          : renameOverWithRetry(temp, full),
      );
      if (this.maintenance) {
        placement.verify?.();
        syncDirectory(dir);
      }
      return {
        name: safe,
        size: stats.size,
        updatedAt: stats.mtimeMs,
      };
    } catch (err) {
      placement.verify?.();
      await rm(temp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async head(name: string): Promise<BlobInfo | null> {
    const placement = await this.#placement();
    return this.#headAt(
      placement.directory,
      this.#assertMember(placement, name),
    );
  }

  async open(name: string, range?: BlobRange): Promise<BlobRead | null> {
    const placement = await this.#placement();
    const dir = placement.directory;
    // Text reference scans also open files during the locked second look.
    // Restores pin the verified stamp before opening the source.
    const info = await this.#headAt(
      dir,
      this.#assertMember(placement, name),
      true,
    );
    if (!info) return null;
    // `info.size` stays the full blob size; the range only bounds the body.
    const body = createReadStream(blobPath(dir, info.name), {
      start: range?.start,
      end: range?.end,
    });
    return { info, body };
  }

  async read(name: string): Promise<Buffer | null> {
    const placement = await this.#placement();
    const safe = this.#assertMember(placement, name);
    if (this.maintenance && !(await this.#headAt(placement.directory, safe)))
      return null;
    try {
      return await readFile(blobPath(placement.directory, safe));
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  async hasMany(names: readonly string[]): Promise<ReadonlySet<string>> {
    const placement = await this.#placement();
    const requested = new Set(names.map(normalizeBlobName));
    if (requested.size === 0) return new Set();

    const entries = (await this.#entries(placement)).filter((entry) =>
      requested.has(entry),
    );
    const infos = await Promise.all(
      entries.map((entry) => this.#headAt(placement.directory, entry)),
    );
    return new Set(infos.flatMap((info) => (info === null ? [] : [info.name])));
  }

  async list(): Promise<BlobInfo[]> {
    const placement = await this.#placement();
    const entries = await this.#entries(placement);
    const infos = await Promise.all(
      entries.map((entry) => this.#headAt(placement.directory, entry, true)),
    );
    return infos.filter((info): info is BlobInfo => info !== null);
  }

  async materialize(name: string): Promise<BlobLease | null> {
    return materializeBlobCopy(await this.open(name));
  }

  async delete(name: string): Promise<boolean> {
    if (this.maintenance)
      throw new Error('Attachment deletion must be conditional');
    const placement = await this.#placement();
    const safe = this.#assertMember(placement, name);
    try {
      await unlink(blobPath(placement.directory, safe));
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  async deleteIfUnchanged(name: string, updatedAt: number): Promise<boolean> {
    const placement = await this.#placement();
    const safe = this.#assertMember(placement, name);
    const full = blobPath(placement.directory, safe);
    return serializePublish(full, async () => {
      const current = await this.#headAt(placement.directory, safe);
      if (!current || current.updatedAt !== updatedAt) return false;
      try {
        const receipt = this.#archived ? marker(full) : null;
        if (this.#area === 'artifacts') this.#verifyArchiveBinding();
        placement.verify?.();
        await unlink(full);
        placement.verify?.();
        if (receipt) await unlink(receipt);
        return true;
      } catch (err) {
        if (isMissing(err)) return false;
        throw err;
      }
    });
  }

  /**
   * Try an empty file rather than compare device numbers: two folders of one
   * device can still refuse a rename (bind mounts), and an empty file needs
   * no free space but an entry.
   */
  async canMoveTo(to: MovableBlobArea): Promise<boolean> {
    const [from, destination] = await Promise.all([
      this.#placement(this.#area, true),
      this.#placement(to, true),
    ]);
    const toDir = destination.directory;
    const name = `${TEMP_PREFIX}${randomUUID()}`;
    const probe = path.join(from.directory, name);
    const landed = path.join(toDir, name);
    try {
      await mkdir(from.directory, { recursive: true });
      await mkdir(toDir, { recursive: true });
      await writeFile(probe, '');
      from.verify?.();
      destination.verify?.();
      await renameOverWithRetry(probe, landed);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'EXDEV') return false;
      // No entry free for the probe says nothing about renaming a file that
      // exists, which needs none: let the move itself find out.
      if (code === 'ENOSPC') return true;
      throw err;
    } finally {
      from.verify?.();
      await rm(probe, { force: true }).catch(() => {});
      destination.verify?.();
      await rm(landed, { force: true }).catch(() => {});
    }
  }

  async moveIfUnchanged(
    name: string,
    updatedAt: number,
    to: MovableBlobArea,
  ): Promise<boolean> {
    const [placement, destination] = await Promise.all([
      this.#placement(),
      this.#placement(to, true),
    ]);
    const safe = this.#assertMember(placement, name);
    const toDir = destination.directory;
    const full = blobPath(placement.directory, safe);
    const landed = blobPath(toDir, safe);
    await mkdir(toDir, { recursive: true });
    return serializePublish(full, async () => {
      const current = await this.#headAt(placement.directory, safe);
      if (!current || current.updatedAt !== updatedAt) return false;
      try {
        // A rename keeps the time of the last write, but a move counts as one:
        // the hold in `held` runs from now, not from the age that got the
        // file set aside. Done first, so a failure leaves the file in place
        // and merely younger.
        if (!this.maintenance || to === 'held') {
          destination.verify?.();
          const now = new Date();
          await utimes(full, now, now);
        }
        if (this.maintenance) {
          const receipt = this.#archived ? marker(full) : null;
          await serializePublish(landed, () =>
            publishAttachment(
              full,
              landed,
              to === 'held',
              placement.verify ?? destination.verify,
              this.#prepared?.get(full)?.digest,
            ),
          );
          placement.verify?.();
          if (receipt) await unlink(receipt);
        } else await renameOverWithRetry(full, landed);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'EXDEV') return false;
        throw err;
      }
    });
  }

  async deleteAll(): Promise<void> {
    if (this.maintenance)
      throw new Error('Attachment archive is outside Space deletion');
    this.#assertActiveWorkspace();
    let root: string;
    if (this.deletionTarget) {
      const target = this.deletionTarget(this.#canvasId);
      if (!target) return;
      if (target.kind === 'orphan' && this.#area !== 'artifacts') return;
      root = target.root;
    } else {
      root = this.#root(this.#canvasId);
    }
    const placement = scopePlacement(this.#area, root);
    const directory = lstatSync(placement.directory, { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) {
      throw new Error(
        `Refusing deletion through a non-directory blob scope: ${placement.directory}`,
      );
    }
    if (!placement.members) {
      await rm(placement.directory, { recursive: true, force: true });
      return;
    }
    // Removing the directory would take the Space with it. Only the members
    // are this area's to delete.
    await Promise.all(
      placement.members.map((name) =>
        rm(blobPath(placement.directory, name), { force: true }),
      ),
    );
  }
}

export class DiskBlobStore implements BlobStore {
  readonly kind = 'disk' as const;

  readonly #root: SpaceBlobRoot;

  constructor(
    root: SpaceBlobRoot,
    private readonly deletionTarget?: SpaceBlobDeletionTarget,
  ) {
    this.#root = root;
  }

  async init(): Promise<void> {
    // Area directories are created on first write; nothing to prepare.
  }

  async health(): Promise<StorageHealth> {
    return { ok: true, kind: this.kind };
  }

  async close(): Promise<void> {}

  attachmentScopes(target: ArchiveTarget) {
    const pair = (mode: ArchiveTarget | 'legacy') => {
      const scope = (area: MovableBlobArea): BlobScope =>
        new DiskBlobScope(area, target.canvasId, this.#root, undefined, mode);
      return { artifacts: scope('artifacts'), held: scope('held') };
    };
    return { ...pair(target), legacy: pair('legacy') };
  }

  space(canvasId: string): SpaceBlobs {
    const scope = (area: SpaceBlobArea): BlobScope =>
      new DiskBlobScope(area, canvasId, this.#root, this.deletionTarget);
    return {
      artifacts: scope('artifacts'),
      guide: scope('guide'),
      memory: scope('memory'),
      uploads: scope('uploads'),
      held: scope('held'),
    };
  }
}
