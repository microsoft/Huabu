// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * What the Workspace's own `setting/` folder says that keeps an artifact in
 * use: the user memory (`user.md`) and the skills a person or the memory
 * agent wrote (`skills/<id>/SKILL.md`).
 *
 * Only a Workspace that is a folder has one (`hasWorkspaceSettingDirectory`).
 * A missing file is no file; one that exists and cannot be read ends the
 * pass, since what it holds is then unknown. Other files a skill carries are
 * not read: a skill cites its images from `SKILL.md`.
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { resolveDirectChildPath } from '../../../utils/fs.js';
import {
  hasWorkspaceSettingDirectory,
  settingDir,
} from '../../workspace/paths.js';

import type { MentionScanner } from './mentions.js';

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

  const skills = resolveDirectChildPath(root, 'skills');
  let ids: string[];
  try {
    ids = await readdir(skills);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const id of ids) {
    signal?.throwIfAborted();
    const body = await readIfPresent(
      resolveDirectChildPath(resolveDirectChildPath(skills, id), 'SKILL.md'),
    );
    if (body !== null) scanner.feedText(body);
  }
}
