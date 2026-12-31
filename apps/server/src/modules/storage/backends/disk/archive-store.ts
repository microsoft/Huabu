// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  assertPrivatePath,
  assertPrivatePathAsync,
} from '../../../../security/private-config.js';
import { resolveDirectChildPath } from '../../../../utils/fs.js';

import type { ArchiveTarget } from '../../ports/archive.js';

export function directoryId(directory: string) {
  if (!path.isAbsolute(directory) || path.normalize(directory) !== directory)
    throw new Error('Expected a canonical directory');
  const parent = realpathSync(path.dirname(directory));
  const child = resolveDirectChildPath(parent, path.basename(directory));
  if (child !== directory) throw new Error('Directory parent changed');
  const stat = lstatSync(child, { bigint: true });
  if (!stat.isDirectory() || realpathSync(child) !== directory)
    throw new Error('Invalid archive directory');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function checkArchiveLocation(directory: string, workspace: string) {
  const home = realpathSync(workspace);
  const inside = (base: string, candidate: string) => {
    const relative = path.relative(base, candidate);
    return (
      !path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`)
    );
  };
  if (inside(home, directory) || inside(directory, home))
    throw new Error('Archive directory must be outside the Workspace');
}

export function archiveHome() {
  return homedir();
}

function archiveChild(parent: string, name: string, create: boolean) {
  if (!/^[A-Za-z0-9_-]+$/.test(name))
    throw new Error('Invalid archive identifier');
  const child = resolveDirectChildPath(parent, name);
  const existing = lstatSync(child, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new ArchiveLinkError();
  if (!existing) {
    if (!create) return null;
    mkdirSync(child, { mode: 0o700 });
    syncDirectory(parent);
  }
  return child;
}

function archiveSegments(
  target: ArchiveTarget,
  kind: 'attachments' | 'conversations',
  create: boolean,
) {
  const dir = target.directory;
  if (
    target.directoryId
      ? directoryId(dir) !== target.directoryId
      : create || lstatSync(dir, { throwIfNoEntry: false })
  )
    throw new ArchiveLinkError();
  return ['HuabuArchives', target.workspace, target.canvasId, kind];
}

export function verifyArchiveDirectories(parents: ReadonlyMap<string, string>) {
  for (const [parent, id] of parents)
    if (directoryId(parent) !== id) throw new ArchiveLinkError();
}

export function archiveFolder(
  target: ArchiveTarget,
  kind: 'attachments' | 'conversations',
  create: boolean,
  parents = new Map<string, string>(),
) {
  let dir = target.directory;
  for (const segment of archiveSegments(target, kind, create)) {
    const child = archiveChild(dir, segment, create);
    if (child) {
      parents.set(child, directoryId(child));
      assertPrivatePath(child, true);
      verifyArchiveDirectories(parents);
    }
    dir = child ?? resolveDirectChildPath(dir, segment);
  }
  return dir;
}

export async function archiveFolderAsync(
  target: ArchiveTarget,
  kind: 'attachments' | 'conversations',
  create: boolean,
) {
  let dir = target.directory;
  const parents = new Map<string, string>();
  const verify = () => {
    if (
      target.directoryId &&
      directoryId(target.directory) !== target.directoryId
    )
      throw new ArchiveLinkError();
    verifyArchiveDirectories(parents);
  };
  for (const segment of archiveSegments(target, kind, create)) {
    const child = archiveChild(dir, segment, create);
    if (child) {
      parents.set(child, directoryId(child));
      await assertPrivatePathAsync(child, true);
      verify();
    }
    dir = child ?? resolveDirectChildPath(dir, segment);
  }
  return { directory: dir, verify };
}

export class ArchiveLinkError extends Error {
  constructor() {
    super('Untrusted archive link');
  }
}

// Follow the account's directory layout without creating dangling link targets.
export function archivePath(home: string) {
  if (!path.isAbsolute(home)) return null;
  let directory = realpathSync(home);
  for (const name of ['.huabu', 'archive']) {
    const child = resolveDirectChildPath(directory, name);
    directory = lstatSync(child, { throwIfNoEntry: false })
      ? realpathSync(child)
      : child;
  }
  return directory;
}

export function prepareHomeArchive(
  home: string,
  workspace: string,
  expected: string,
  preview = false,
) {
  const directory = archivePath(home);
  if (directory !== expected) throw new ArchiveLinkError();
  checkArchiveLocation(directory, workspace);
  if (preview && !lstatSync(directory, { throwIfNoEntry: false }))
    return { directory, directoryId: '' };
  const parent = resolveDirectChildPath(realpathSync(home), '.huabu');
  if (!lstatSync(parent, { throwIfNoEntry: false })) {
    mkdirSync(parent, { mode: 0o700 });
    syncDirectory(path.dirname(parent));
  }
  if (!lstatSync(directory, { throwIfNoEntry: false })) {
    mkdirSync(directory, { mode: 0o700 });
    syncDirectory(path.dirname(directory));
  }
  if (archivePath(home) !== directory) throw new ArchiveLinkError();
  return authorizeArchive(directory, workspace);
}

export function authorizeArchive(selected: string, workspace: string) {
  const directory = realpathSync(selected);
  checkArchiveLocation(directory, workspace);
  return { directory, directoryId: directoryId(directory) };
}

export function syncDirectory(dir: string) {
  // Windows cannot open directories for fsync through node:fs.
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function digest(file: string, pace: () => void, output?: number) {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  const buffer = Buffer.alloc(256 * 1024);
  try {
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) break;
      const bytes = buffer.subarray(0, n);
      hash.update(bytes);
      if (output !== undefined) writeFileSync(output, bytes);
      pace();
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

/** Publish without replacement. A retry may reuse only byte-identical content. */
export function archiveEvents(
  target: ArchiveTarget,
  file: string,
  threadId: string,
  through: number,
  pace: () => void,
  compactionFileStamp: (file: string) => string,
) {
  const parents = new Map([[target.directory, target.directoryId]]);
  const sourceStamp = compactionFileStamp(file);
  const dir = archiveChild(
    archiveFolder(target, 'conversations', true, parents),
    threadId,
    true,
  );
  if (!dir) throw new ArchiveLinkError();
  parents.set(dir, directoryId(dir));
  assertPrivatePath(dir, true);
  verifyArchiveDirectories(parents);
  const tmp = resolveDirectChildPath(dir, `.${randomUUID()}.partial`);
  const fd = openSync(tmp, 'wx', 0o600);
  let published = false;
  try {
    let hash: string;
    try {
      hash = digest(file, pace, fd);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }

    if (compactionFileStamp(file) !== sourceStamp)
      throw new Error('Source changed during archive');
    verifyArchiveDirectories(parents);
    const dest = resolveDirectChildPath(dir, `${through}-${hash}.events.jsonl`);
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (!existing) linkSync(tmp, dest);
    else if (existing.isFile() && existing.nlink === 2) {
      // A crash between link and unlink can leave both names for one copy.
      for (const name of readdirSync(dir)) {
        if (!/^\.[0-9a-f-]{36}\.partial$/.test(name)) continue;
        const partial = resolveDirectChildPath(dir, name);
        const stat = lstatSync(partial);
        if (
          stat.isFile() &&
          stat.dev === existing.dev &&
          stat.ino === existing.ino
        ) {
          unlinkSync(partial);
          break;
        }
      }
    }
    unlinkSync(tmp);
    published = true;
    syncDirectory(dir);
    const stamp = compactionFileStamp(dest);
    assertPrivatePath(dest, false);
    if (digest(dest, pace) !== hash || compactionFileStamp(dest) !== stamp)
      throw new Error('Archive verification failed');
    verifyArchiveDirectories(parents);
    return { dest, stamp, parents };
  } finally {
    if (!published) {
      verifyArchiveDirectories(parents);
      unlinkSync(tmp);
    }
  }
}

// Only a successful retirement enrolls a copy in retention. A replacement
// at the same path or an unpublished retry has no matching receipt.
function receipt(dest: string, stamp: string) {
  const key = createHash('sha256')
    .update(dest)
    .update('\0')
    .update(stamp)
    .digest('hex');
  // Older .retired receipts never authorized the new 24-hour expiry.
  return resolveDirectChildPath(path.dirname(dest), `.${key}.24h.retired`);
}

export async function recordRetirement(
  copy: Pick<ReturnType<typeof archiveEvents>, 'dest' | 'stamp'>,
) {
  const marker = receipt(copy.dest, copy.stamp);
  try {
    writeFileSync(marker, '', {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST'))
      throw error;
    await assertPrivatePathAsync(marker, false);
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0) throw error;
  }
}

export async function expireConversations(
  target: ArchiveTarget,
  cutoff: number,
  preview: boolean,
  signal: AbortSignal,
  tally: { count: number; bytes: number },
  fileStamp: (file: string) => string,
  location: () => string | null,
) {
  const { directory: root, verify } = await archiveFolderAsync(
    target,
    'conversations',
    false,
  );
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    signal.throwIfAborted();
    if (!entry.isDirectory() || !/^[A-Za-z0-9_-]+$/.test(entry.name)) continue;
    const dir = archiveChild(root, entry.name, false);
    if (!dir) continue;
    const id = directoryId(dir);
    await assertPrivatePathAsync(dir, true);
    for (const name of await readdir(dir)) {
      if (!/^\d+-[a-f0-9]{64}\.events\.jsonl$/.test(name)) continue;
      const file = resolveDirectChildPath(dir, name);
      const stamp = fileStamp(file);
      const marker = receipt(file, stamp);
      const stat = lstatSync(marker, { throwIfNoEntry: false });
      if (
        !stat?.isFile() ||
        stat.nlink !== 1 ||
        stat.size !== 0 ||
        stat.mtimeMs > cutoff
      )
        continue;
      await assertPrivatePathAsync(marker, false);
      await assertPrivatePathAsync(file, false);
      const bytes = lstatSync(file).size;
      if (!preview) {
        verify();
        const current = lstatSync(marker);
        if (
          directoryId(dir) !== id ||
          !current.isFile() ||
          current.nlink !== 1 ||
          current.size !== 0 ||
          current.dev !== stat.dev ||
          current.ino !== stat.ino ||
          current.mtimeMs !== stat.mtimeMs ||
          fileStamp(file) !== stamp ||
          location() !== target.directory
        )
          throw new ArchiveLinkError();
        unlinkSync(file);
        unlinkSync(marker);
      }
      tally.count++;
      tally.bytes += bytes;
    }
  }
}
