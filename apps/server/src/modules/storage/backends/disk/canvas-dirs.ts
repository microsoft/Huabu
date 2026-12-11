// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Workspace-level canvas directory index.
 * Maps `canvasId` → on-disk directory name. Falls back to the id itself
 * when an entry is missing (legacy layout where dirName === canvasId).
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  renameSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

import { SPACE_JSON_FILENAME, WORLD_CANVAS_DIR_NAME } from './layout.js';
import { NameIndex, type NameIndexResult } from './name-index.js';
import { readValidCanvasFile } from './space-record-validation.js';
import {
  readJsonStrict,
  resolveDirectChildPath,
  sanitizeId,
} from '../../../../utils/fs.js';
import {
  dedupeName,
  normalizeForCompare,
  toSafeFilename,
} from '../../../../utils/naming.js';
import { spaceHierarchyShapeError } from '../../../canvas/persistence-validation.js';
import { getWorkspacePath } from '../../../workspace.js';

export interface CanvasDirEntry {
  id: string;
  filename: string;
  title: string | null;
  /**
   * Summary fields captured during {@link
   * scanWorkspace} so the list endpoint can build its response without a
   * second read of every canvas file. Undefined for entries registered
   * via {@link registerCanvasDir} before the next workspace re-scan.
   */
  nodeCount?: number;
  createdAt?: number;
  updatedAt?: number;
  parentSpaceId?: string | null;
  parentEntryNodeId?: string | null;
}

/** One Workspace folder's index. Several are live at once in Bubble mode. */
interface DirIndexState {
  readonly index: NameIndex<CanvasDirEntry>;
  worldEntry: CanvasDirEntry | null;
  scanned: boolean;
}

const states = new Map<string, DirIndexState>();

/** The index of the Workspace this call runs in. */
function dirState(): DirIndexState {
  const workspacePath = path.resolve(getWorkspacePath());
  let state = states.get(workspacePath);
  if (!state) {
    state = {
      index: new NameIndex<CanvasDirEntry>(),
      worldEntry: null,
      scanned: false,
    };
    states.set(workspacePath, state);
  }
  return state;
}

function readCanvasDirEntry(
  fullPath: string,
  filename: string,
  requireTopology = false,
): CanvasDirEntry | null {
  const recordPath = path.join(fullPath, SPACE_JSON_FILENAME);
  const parsed = readJsonStrict<unknown>(recordPath);
  if (parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError(
      `Invalid Space record in ${recordPath}: must be an object`,
    );
  }
  const json = parsed as {
    canvasId?: unknown;
    title?: unknown;
    state?: { nodes?: unknown[]; edges?: unknown[] };
    createdAt?: unknown;
    updatedAt?: unknown;
    parentSpaceId?: string | null;
    parentEntryNodeId?: string | null;
  };
  const hierarchyError = spaceHierarchyShapeError(json);
  if (hierarchyError)
    throw new SyntaxError(
      `Invalid Space record in ${recordPath}: ${hierarchyError}`,
    );
  if (typeof json.canvasId !== 'string' || json.canvasId.length === 0) {
    throw new SyntaxError(
      `Invalid Space record in ${recordPath}: canvasId must be a non-empty string`,
    );
  }
  if (
    requireTopology &&
    (!Array.isArray(json.state?.nodes) || !Array.isArray(json.state?.edges))
  ) {
    return null;
  }
  if (requireTopology) sanitizeId(json.canvasId, 'world canvasId');
  return {
    id: json.canvasId,
    ...(json.parentSpaceId
      ? {
          parentSpaceId: json.parentSpaceId,
          parentEntryNodeId: json.parentEntryNodeId,
        }
      : {}),
    filename,
    title:
      typeof json.title === 'string' || json.title === null ? json.title : null,
    nodeCount: Array.isArray(json.state?.nodes) ? json.state.nodes.length : 0,
    createdAt: typeof json.createdAt === 'number' ? json.createdAt : 0,
    updatedAt: typeof json.updatedAt === 'number' ? json.updatedAt : 0,
  };
}

function scanWorkspace(): void {
  const state = dirState();
  state.index.reset([]);
  state.worldEntry = null;
  const ws = getWorkspacePath();
  if (!existsSync(ws)) {
    state.scanned = true;
    return;
  }

  const worldRoot = path.join(ws, WORLD_CANVAS_DIR_NAME);
  if (existsSync(worldRoot)) {
    try {
      if (!statSync(worldRoot).isDirectory()) {
        throw new Error('path is not a directory');
      }
    } catch (error) {
      throw new Error(
        `Invalid World canvas directory: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    state.worldEntry = readCanvasDirEntry(
      worldRoot,
      WORLD_CANVAS_DIR_NAME,
      true,
    );
    if (!state.worldEntry) {
      throw new Error(
        `World canvas is missing or malformed: ${path.join(
          worldRoot,
          SPACE_JSON_FILENAME,
        )}`,
      );
    }
  }

  /** Stable id → the directory that already claimed it, for duplicate detection. */
  const duplicateOf = new Map<string, string>();
  for (const entry of readdirSync(ws)) {
    if (entry.startsWith('.')) continue;
    const full = path.join(ws, entry);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    const canvasEntry = readCanvasDirEntry(full, entry);
    if (!canvasEntry) continue;
    // Two directories claiming one stable id used to resolve last-wins, so a
    // Finder-side duplication of a Space silently became an arbitrary copy —
    // and every later read, write, and delete addressed whichever the scan
    // happened to see last. Raise instead: a loud failure of every catalogue
    // read is recoverable by hand, an arbitrary winner is not.
    const duplicate = duplicateOf.get(canvasEntry.id);
    if (duplicate !== undefined) {
      throw new Error(
        `Space ${canvasEntry.id} has duplicate directories: ` +
          `"${duplicate}" and "${entry}". Remove or re-identify one of them.`,
      );
    }
    duplicateOf.set(canvasEntry.id, entry);
    state.index.add(canvasEntry);
  }
  const worldEntry = state.worldEntry;
  if (worldEntry && state.index.has(worldEntry.id)) {
    throw new Error(
      `World canvasId duplicates an ordinary Space: ${worldEntry.id}`,
    );
  }
  state.scanned = true;
}

function ensureScanned(): void {
  if (!dirState().scanned) scanWorkspace();
}

/**
 * Force a re-scan on next access (call after migrations / imports): of the
 * Workspace this call runs in, or of the named folder. Other Workspaces in use
 * at the same time keep their index.
 */
export function refreshCanvasDirIndex(workspacePath?: string): void {
  const folder = workspacePath ?? currentFolder();
  if (folder === null) resetCanvasDirIndexes();
  else states.delete(path.resolve(folder));
}

/** The folder of the Workspace this call runs in; `null` before there is one. */
function currentFolder(): string | null {
  try {
    return getWorkspacePath();
  } catch {
    return null;
  }
}

/** Force every Workspace folder to re-scan on next access. */
export function resetCanvasDirIndexes(): void {
  states.clear();
}

export function canvasDirName(canvasId: string): string {
  ensureScanned();
  if (dirState().worldEntry?.id === canvasId) return WORLD_CANVAS_DIR_NAME;
  return dirState().index.get(canvasId)?.filename ?? canvasId;
}

export type CanvasDeletionTarget =
  | { kind: 'world' }
  | { kind: 'owned' | 'orphan'; root: string };

/** The index locates a candidate; only the current on-disk record proves ownership. */
export function resolveCanvasDeletionTarget(
  canvasId: string,
): CanvasDeletionTarget | null {
  const id = sanitizeId(canvasId, 'canvasId');
  ensureScanned();
  const { index, worldEntry } = dirState();
  if (worldEntry?.id === id) return { kind: 'world' };
  const owned = index.get(id);
  const filename = owned?.filename ?? id;
  const name = normalizeForCompare(filename);
  if (
    filename === 'setting' ||
    name === WORLD_CANVAS_DIR_NAME ||
    (!owned && (name === 'setting' || index.findByName(filename)))
  ) {
    return null;
  }

  const workspacePath = getWorkspacePath();
  const root = resolveDirectChildPath(workspacePath, filename);
  const directory = lstatSync(root, { throwIfNoEntry: false });
  if (!directory) return null;
  if (!directory.isDirectory())
    throw new Error(
      `Refusing deletion through a non-directory Space root: ${root}`,
    );

  if (name === 'setting') {
    const settings = statSync(
      resolveDirectChildPath(workspacePath, 'setting'),
      {
        throwIfNoEntry: false,
      },
    );
    if (settings?.dev === directory.dev && settings.ino === directory.ino)
      return null;
  }

  const recordPath = resolveDirectChildPath(root, SPACE_JSON_FILENAME);
  const record = lstatSync(recordPath, { throwIfNoEntry: false });
  if (!owned) return record ? null : { kind: 'orphan', root };
  if (!record) return null;
  if (!record.isFile())
    throw new Error(
      `Refusing deletion without a regular Space record: ${recordPath}`,
    );
  return readValidCanvasFile(recordPath, id) ? { kind: 'owned', root } : null;
}

/** Ordinary user-visible Spaces only. */
export function listCanvasDirEntries(): CanvasDirEntry[] {
  ensureScanned();
  return dirState().index.list();
}

/** Every executable Canvas scope, including the hidden World. */
export function listAllCanvasDirEntries(): CanvasDirEntry[] {
  ensureScanned();
  const { index, worldEntry } = dirState();
  return worldEntry ? [...index.list(), worldEntry] : index.list();
}

export function getWorldCanvasId(): string | null {
  ensureScanned();
  return dirState().worldEntry?.id ?? null;
}

export function requireWorldCanvasId(): string {
  const canvasId = getWorldCanvasId();
  if (!canvasId) {
    throw new Error('Configured workspace has no World canvas');
  }
  return canvasId;
}

export function isWorldCanvasId(canvasId: string): boolean {
  ensureScanned();
  return dirState().worldEntry?.id === canvasId;
}

/**
 * Suggest a directory name for a new canvas: sanitised title with a
 * numeric suffix on collision.
 */
export function suggestCanvasDir(
  title: string | null,
  fallback: string,
): string {
  ensureScanned();
  const base = toSafeFilename(title, fallback);
  return dedupeName(base, [
    ...dirState()
      .index.list()
      .map((entry) => entry.filename),
    WORLD_CANVAS_DIR_NAME,
  ]);
}

export function registerCanvasDir(
  canvasId: string,
  dirName: string,
  title: string | null,
): NameIndexResult<CanvasDirEntry> {
  ensureScanned();
  return dirState().index.add({ id: canvasId, filename: dirName, title });
}

export function patchCanvasDirTitle(
  canvasId: string,
  title: string | null,
): void {
  ensureScanned();
  dirState().index.patch(canvasId, { title });
}

export function unregisterCanvasDir(canvasId: string): void {
  ensureScanned();
  dirState().index.remove(canvasId);
}

/** Result of a strict on-disk rename. */
export type CanvasDirRenameResult =
  | { ok: true; dirName: string }
  | { ok: false; reason: 'conflict'; conflictWith: string }
  | { ok: false; reason: 'not-found' }
  | { ok: false; reason: 'fs-error'; message: string };

function renameWorkspaceChild(
  workspacePath: string,
  fromName: string,
  toName: string,
): Extract<CanvasDirRenameResult, { ok: false; reason: 'fs-error' }> | null {
  let from: string;
  let to: string;
  try {
    from = resolveDirectChildPath(workspacePath, fromName);
    to = resolveDirectChildPath(workspacePath, toName);
  } catch {
    return {
      ok: false,
      reason: 'fs-error',
      message: 'Space directory rename must remain within the Workspace root',
    };
  }
  try {
    renameSync(from, to);
    return null;
  } catch (err) {
    return {
      ok: false,
      reason: 'fs-error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Rename a canvas directory both on disk and in the index. Same-slot
 * renames (case-only) update the stored casing without touching the
 * filesystem. Hard collisions return `{ ok: false, reason: 'conflict' }`.
 */
export function renameCanvasDirOnDisk(
  canvasId: string,
  newDirName: string,
): CanvasDirRenameResult {
  ensureScanned();
  const { index, worldEntry } = dirState();
  const entry = index.get(canvasId);
  if (!entry) return { ok: false, reason: 'not-found' };

  if (
    worldEntry &&
    normalizeForCompare(worldEntry.filename) === normalizeForCompare(newDirName)
  ) {
    return {
      ok: false,
      reason: 'conflict',
      conflictWith: worldEntry.filename,
    };
  }

  if (normalizeForCompare(entry.filename) === normalizeForCompare(newDirName)) {
    if (entry.filename !== newDirName) {
      // Case-only rename. Without a real `renameSync` the on-disk
      // basename keeps its old casing, so the next `scanWorkspace()`
      // (e.g. via `listCanvases()`) re-reads the original casing and
      // silently reverts the user's change. On case-insensitive
      // filesystems (APFS / NTFS) `renameSync` updates the casing in
      // place; on case-sensitive ones it's a regular rename.
      const ws = getWorkspacePath();
      const renameError = renameWorkspaceChild(ws, entry.filename, newDirName);
      if (renameError) return renameError;
      index.rename(canvasId, newDirName);
    }
    return { ok: true, dirName: newDirName };
  }

  const conflict = index.findByName(newDirName);
  if (conflict && conflict.id !== canvasId) {
    return { ok: false, reason: 'conflict', conflictWith: conflict.filename };
  }

  const ws = getWorkspacePath();
  const renameError = renameWorkspaceChild(ws, entry.filename, newDirName);
  if (renameError) return renameError;

  index.rename(canvasId, newDirName);
  return { ok: true, dirName: newDirName };
}
