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
  readlinkSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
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

export function archiveTempRoot() {
  if (process.platform !== 'win32') return '/tmp';
  const temp = process.env.TEMP;
  return temp && /^[a-z]:[\\/]/i.test(temp) ? path.resolve(temp) : null;
}

export function archivePath(root: string) {
  return resolveDirectChildPath(
    resolveDirectChildPath(root, 'huabu'),
    'archive',
  );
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

// realpath alone hides intermediate links and their owners. Only the Unix
// huabu parent may be redirected, never archive or anything below it.
function resolveArchiveParent(temp: string) {
  const entry = resolveDirectChildPath(temp, 'huabu');
  if (
    process.platform === 'win32' ||
    !lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()
  )
    return privateChild(temp, 'huabu');

  let parent = temp;
  let pending = ['huabu'];
  let links = 0;
  while (pending.length) {
    const name = pending.shift();
    if (!name) throw new ArchiveLinkError();
    const child = resolveDirectChildPath(parent, name);
    const stat = lstatSync(child, { throwIfNoEntry: false });
    if (!stat) throw new ArchiveLinkError();
    if (stat.isSymbolicLink()) {
      if (stat.uid !== 0 || ++links > 16) throw new ArchiveLinkError();
      const target = readlinkSync(child);
      if (!path.isAbsolute(target) || path.resolve(target) !== target)
        throw new ArchiveLinkError();
      pending = [...target.slice(1).split('/'), ...pending];
      parent = '/';
      continue;
    }
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
      ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && stat.mode & 0o1000))
    )
      throw new ArchiveLinkError();
    parent = child;
  }
  assertPrivatePath(parent, true);
  if (directoryId(parent) !== directoryId(realpathSync(entry)))
    throw new ArchiveLinkError();
  return parent;
}

export function prepareTemporaryArchive(root: string, workspace: string) {
  const canonical = realpathSync(root);
  // macOS exposes the root-owned /private/tmp through /tmp.
  if (
    canonical !== root &&
    !(
      process.platform === 'darwin' &&
      root === '/tmp' &&
      canonical === '/private/tmp'
    )
  )
    throw new Error('Unexpected temporary directory alias');
  if (process.platform === 'win32') {
    assertPrivatePath(canonical, true);
  } else {
    const stat = lstatSync(canonical);
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
      ((stat.mode & 0o022) !== 0 && !(stat.mode & 0o1000))
    )
      throw new Error('Untrusted temporary directory');
  }
  checkArchiveLocation(archivePath(canonical), workspace);
  const parent = resolveArchiveParent(canonical);
  checkArchiveLocation(resolveDirectChildPath(parent, 'archive'), workspace);
  const directory = privateChild(parent, 'archive');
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
