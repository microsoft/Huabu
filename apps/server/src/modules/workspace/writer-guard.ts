// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { resolveDirectChildPath } from '../../utils/fs.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceDirectory,
} from '../workspace.js';

// A shared SQLite read lock registers a Disk server for its workspace lifetime.
// A second server can still serve chats, but neither can retire event files.
const memberships = new Map<
  string,
  { db: DatabaseSync; ino: number; dev: number; exclusive: boolean }
>();
const LOCK = '.conversation-writers.sqlite';
const UPGRADE = '.conversation-upgrade.sqlite';
const exportsInProgress = new Map<string, number>();

function registerReader(root: string, db: DatabaseSync) {
  try {
    db.exec('BEGIN; SELECT * FROM sqlite_schema');
  } catch (error) {
    memberships.delete(root);
    db.close();
    throw error;
  }
}

export function retainExportHistory(canvasId: string) {
  joinConversationWriters();
  const lease = acquireWorkspaceOperationLease();
  exportsInProgress.set(canvasId, (exportsInProgress.get(canvasId) ?? 0) + 1);
  return () => {
    lease.release();
    const remaining = (exportsInProgress.get(canvasId) ?? 1) - 1;
    if (remaining) exportsInProgress.set(canvasId, remaining);
    else exportsInProgress.delete(canvasId);
  };
}

export function leaveConversationWriters(root?: string) {
  if (root !== undefined) {
    memberships.get(root)?.db.close();
    memberships.delete(root);
    return;
  }
  for (const membership of memberships.values()) membership.db.close();
  memberships.clear();
}

export function joinConversationWriters(
  root = getWorkspaceDirectory(),
): object | undefined {
  if (!root) return;
  const current = memberships.get(root);
  if (current) return current;
  const membership = openGuard(root);
  memberships.set(root, membership);
  return membership;
}

export function reserveAttachmentSweep(root: string) {
  const release = acquireExclusive(root);
  if (!release) throw new Error('Attachment sweep requires a sole writer');
  return release;
}

function openGuard(root: string, lock: typeof LOCK | typeof UPGRADE = LOCK) {
  const file = resolveDirectChildPath(root, lock);
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1))
    throw new Error('Invalid conversation writer lock');
  const db = new DatabaseSync(file);
  try {
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete')
      throw new Error('Conversation guard requires rollback locking');
    db.exec(
      lock === UPGRADE
        ? 'BEGIN EXCLUSIVE'
        : 'BEGIN; SELECT * FROM sqlite_schema',
    );
    const stat = lstatSync(file);
    const { ino, dev } = stat;
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (existing && (existing.ino !== ino || existing.dev !== dev))
    )
      throw new Error('Conversation writer lock changed during registration');
    return { db, ino, dev, exclusive: false };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Never wait for a peer or hold this guard across an await. */
export function withSoleWriter(
  canvasId: string,
  commit: () => boolean,
): boolean {
  if (exportsInProgress.has(canvasId)) return false;
  const root = getWorkspaceDirectory();
  if (!root) return false;
  const release = acquireExclusive(root);
  if (!release) return false;
  try {
    return commit();
  } finally {
    release();
  }
}

// Upgrade the local membership itself so local chats keep their sequence cache.
function acquireExclusive(root: string) {
  if (root !== getWorkspaceDirectory()) return;
  joinConversationWriters();
  const membership = memberships.get(root);
  if (!membership || membership.exclusive) return;
  const { db, ino, dev } = membership;
  const stat = lstatSync(resolveDirectChildPath(root, LOCK));
  if (
    stat.ino !== ino ||
    stat.dev !== dev ||
    !stat.isFile() ||
    stat.nlink !== 1
  )
    return;
  // Serialize upgrades before dropping the reader. A losing peer must remain
  // visible to the winner until the winner has restored its own membership.
  let admission: DatabaseSync | undefined;
  try {
    admission = openGuard(root, UPGRADE).db;
    db.exec('ROLLBACK');
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      registerReader(root, db);
      throw error;
    }
  } catch (error) {
    admission?.close();
    if (error instanceof Error && 'errcode' in error && error.errcode === 5)
      return;
    throw error;
  }
  membership.exclusive = true;
  return () => {
    try {
      db.exec('ROLLBACK');
      membership.exclusive = false;
      registerReader(root, db);
    } finally {
      admission.close();
    }
  };
}
