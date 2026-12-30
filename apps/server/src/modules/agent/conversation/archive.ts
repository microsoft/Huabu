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
import { homedir } from 'node:os';
import path from 'node:path';

import { compactionFileStamp } from '@agenetes/agenetes';

import { assertPrivatePath } from '../../../security/private-config.js';
import { resolveDirectChildPath } from '../../../utils/fs.js';

export interface ArchiveTarget {
  directory: string;
  directoryId: string;
  workspace: string;
  canvasId: string;
}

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

function privateChild(parent: string, name: string) {
  const child = resolveDirectChildPath(parent, name);
  const existing = lstatSync(child, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new ArchiveLinkError();
  if (!existing) {
    mkdirSync(child, { mode: 0o700 });
  }
  assertPrivatePath(child, true);
  directoryId(child);
  syncDirectory(parent);
  return child;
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
) {
  const directory = archivePath(home);
  if (directory !== expected) throw new ArchiveLinkError();
  checkArchiveLocation(directory, workspace);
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

function syncDirectory(dir: string) {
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
) {
  const { directory, workspace, canvasId } = target;
  const sourceStamp = compactionFileStamp(file);
  if (directoryId(directory) !== target.directoryId)
    throw new Error('Archive volume changed');
  let dir = directory;
  for (const segment of ['HuabuArchives', workspace, canvasId, threadId]) {
    if (!/^[A-Za-z0-9_-]+$/.test(segment))
      throw new Error('Invalid archive identifier');
    dir = privateChild(dir, segment);
  }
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
    if (
      digest(dest, pace) !== hash ||
      compactionFileStamp(dest) !== stamp ||
      directoryId(directory) !== target.directoryId
    )
      throw new Error('Archive verification failed');
    return { dest, stamp };
  } finally {
    if (!published) unlinkSync(tmp);
  }
}
