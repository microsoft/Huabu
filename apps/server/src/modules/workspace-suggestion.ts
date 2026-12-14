// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { constants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { resolveDirectChildPath } from '../utils/fs.js';
import { WORKSPACE_MANIFEST_FILENAME } from './storage/index.js';

/** The folder name offered in the Server user's home directory. */
const SUGGESTED_FOLDER_NAME = 'Huabu';
/** `Huabu`, then `Huabu 2` … up to this number, before giving up. */
const MAX_SUGGESTED_SUFFIX = 20;
/**
 * How long the suggestion may take. A home directory on a network or cloud
 * drive that does not answer must not hold up `GET /api/workspace`, which the
 * first-run guide waits on; it then offers no folder.
 */
const SUGGESTION_DEADLINE_MS = 1_500;

/**
 * Whether the first-run guide may offer `candidate` as the Home folder: it
 * does not exist yet (activation creates it), it is already a Home folder, or
 * it is an empty folder. Anything else there belongs to the person and is
 * left alone. Nothing is created, written or parsed.
 */
async function canSuggest(candidate: string): Promise<boolean> {
  let stats;
  try {
    stats = await stat(candidate);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (!stats.isDirectory()) return false;
  try {
    const manifest = await stat(
      resolveDirectChildPath(candidate, WORKSPACE_MANIFEST_FILENAME),
    );
    if (manifest.isFile()) return true;
  } catch {
    // No manifest: an empty folder may still be offered.
  }
  try {
    return (await readdir(candidate)).length === 0;
  } catch {
    // Unreadable: not ours to offer.
    return false;
  }
}

async function firstAvailable(home: string): Promise<string | null> {
  try {
    await access(home, constants.W_OK);
  } catch {
    return null;
  }
  for (let suffix = 1; suffix <= MAX_SUGGESTED_SUFFIX; suffix += 1) {
    const candidate = resolveDirectChildPath(
      home,
      suffix === 1
        ? SUGGESTED_FOLDER_NAME
        : `${SUGGESTED_FOLDER_NAME} ${suffix}`,
    );
    if (await canSuggest(candidate)) return candidate;
  }
  return null;
}

/** The probe still running, shared by every request that asks meanwhile. */
let probing: { home: string; result: Promise<string | null> } | null = null;

/**
 * The folder the first-run guide prefills as the Home folder: `Huabu` in the
 * Server user's home directory, or the first of `Huabu 2`, `Huabu 3`, … that
 * {@link canSuggest} allows. `null` when the Server user has no writable home
 * directory (a service account, say), every name is taken, the probe fails,
 * or the directory does not answer within `deadlineMs`.
 *
 * Every probe is asynchronous, so a slow drive never blocks the Server, and
 * at most one runs at a time: a drive that does not answer holds one probe's
 * filesystem calls, not one per request.
 */
export async function suggestWorkspacePath(
  home: string = homedir(),
  deadlineMs: number = SUGGESTION_DEADLINE_MS,
): Promise<string | null> {
  if (!home || !path.isAbsolute(home)) return null;
  if (probing?.home !== home) {
    const started = {
      home,
      // A failed probe is no suggestion, never a failed request.
      result: firstAvailable(home)
        .catch(() => null)
        .finally(() => {
          if (probing === started) probing = null;
        }),
    };
    probing = started;
  }
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deadlineMs);
    timer.unref();
  });
  try {
    return await Promise.race([probing.result, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
