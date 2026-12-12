// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { workspaceIdentityOnDisk } from './storage/index.js';
import { resolveDirectChildPath } from '../utils/fs.js';

/** The folder name offered in the Server user's home directory. */
const SUGGESTED_FOLDER_NAME = 'Huabu';
/** `Huabu`, then `Huabu 2` … up to this number, before giving up. */
const MAX_SUGGESTED_SUFFIX = 20;

/**
 * Whether the first-run guide may offer `candidate` as the Home folder: it
 * does not exist yet (activation creates it), it is already a Home folder, or
 * it is an empty folder. Anything else there belongs to the person and is
 * left alone. Nothing is created or written.
 */
function canSuggest(candidate: string): boolean {
  let stats;
  try {
    stats = statSync(candidate);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (!stats.isDirectory()) return false;
  try {
    if (workspaceIdentityOnDisk(candidate)) return true;
    return readdirSync(candidate).length === 0;
  } catch {
    // Unreadable, or a manifest that does not parse: not ours to offer.
    return false;
  }
}

/**
 * The folder the first-run guide prefills as the Home folder: `Huabu` in the
 * Server user's home directory, or the first of `Huabu 2`, `Huabu 3`, … that
 * {@link canSuggest} allows. `null` when the Server user has no writable home
 * directory (a service account, say) or every name is taken.
 */
export function suggestWorkspacePath(home: string = homedir()): string | null {
  if (!home || !path.isAbsolute(home)) return null;
  try {
    accessSync(home, constants.W_OK);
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
    if (canSuggest(candidate)) return candidate;
  }
  return null;
}
