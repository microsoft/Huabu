// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * What the Workspace's own `setting/` folder says that keeps an artifact in
 * use: the user memory (`user.md`) and the skills a person or the memory
 * agent wrote (`skills/<id>/…`, every file).
 *
 * Only a Workspace that is a folder has one (`hasWorkspaceSettingDirectory`).
 * A missing file is no file; one that exists and cannot be read ends the
 * pass, since what it holds is then unknown. A link ends the pass: what it points at is read by the skill but cannot be judged here.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { resolveDirectChildPath } from '../../../utils/fs.js';
import {
  hasWorkspaceSettingDirectory,
  settingDir,
} from '../../workspace/paths.js';

import type { MentionScanner } from './mentions.js';

/** Past this a skill's file is not something to read whole. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** Read a file as text; `null` when it is not there. */
async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Feed `scanner` the user memory and every user skill of the Workspace.
 */
export async function feedWorkspaceSettings(
  scanner: MentionScanner,
  signal?: AbortSignal,
): Promise<void> {
  if (!hasWorkspaceSettingDirectory()) return;
  const root = path.resolve(settingDir());
  const memory = await readIfPresent(resolveDirectChildPath(root, 'user.md'));
  if (memory !== null) scanner.feedText(memory);

  // A skill carries companion documents beside SKILL.md (references/…).
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      // A skill may link to a companion document that is read through the
      // link; where it points cannot be judged here, so the pass stops.
      if (entry.isSymbolicLink())
        throw new Error(`Skill folder holds a link: ${entry.name}`);
      const child = resolveDirectChildPath(directory, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) {
        if ((await stat(child)).size > MAX_FILE_BYTES)
          throw new Error(`Skill file is too large to read: ${entry.name}`);
        const body = await readIfPresent(child);
        if (body !== null) scanner.feedText(body);
      }
    }
  };
  await walk(resolveDirectChildPath(root, 'skills'));
}
