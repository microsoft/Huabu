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
import path from 'node:path';

import { compactionFileStamp } from '@agenetes/agenetes';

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
  if (
    inside(home, directory) ||
    inside(resolveDirectChildPath(directory, 'HuabuArchives'), home)
  )
    throw new Error('Archive directory must be outside the Workspace');
}

/** A typed path is resolved on the Server, never on the browser's machine. */
export function createArchiveDirectory(selected: string, workspace: string) {
  const root = path.parse(selected).root;
  if (
    !path.isAbsolute(selected) ||
    (process.platform === 'win32' && !/^[a-z]:[\\/]$/i.test(root)) ||
    /[\0\r\n]/.test(selected)
  )
    throw new Error('Expected a local absolute archive path');
  const parts = selected
    .slice(root.length)
    .split(process.platform === 'win32' ? /[\\/]/ : '/')
    .filter(Boolean);
  if (
    !parts.length ||
    parts.some((part) => part === '.' || part === '..' || /[\\:]/.test(part))
  )
    throw new Error('Invalid archive path');
  const directory = path.resolve(selected);
  checkArchiveLocation(directory, workspace);
  let parent = path.resolve(root);
  for (const part of parts) {
    const child = resolveDirectChildPath(parent, part);
    if (!lstatSync(child, { throwIfNoEntry: false })) {
      mkdirSync(child, { mode: 0o700 });
      syncDirectory(parent);
    }
    directoryId(child);
    parent = child;
  }
  return authorizeArchive(parent, workspace);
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
    const child = resolveDirectChildPath(dir, segment);
    if (!lstatSync(child, { throwIfNoEntry: false }))
      mkdirSync(child, { mode: 0o700 });
    directoryId(child);
    syncDirectory(dir);
    dir = child;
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
