// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * What the Workspace's own `setting/` folder says that keeps an artifact in
 * use: the user memory and the skills a person or the memory agent wrote.
 *
 * Only a Workspace that is a folder has one (`hasWorkspaceSettingDirectory`).
 * The text files in it are read whole; a file that is not text cannot cite
 * anything by name, and a folder or file that cannot be read ends the pass,
 * since what it holds is then unknown.
 */

import { readdir, readFile, stat } from 'node:fs/promises';

import { safeJoin } from '../../../utils/fs.js';
import {
  hasWorkspaceSettingDirectory,
  settingDir,
} from '../../workspace/paths.js';

import type { MentionScanner } from './mentions.js';

/** Past this a file is not a document someone wrote by hand. */
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

/**
 * Feed `scanner` the text files under the Workspace's `setting/` folder.
 *
 * A missing folder is no folder: a Workspace nobody has written settings to.
 * Links are not followed.
 */
export async function feedWorkspaceSettings(
  scanner: MentionScanner,
  isText: (name: string) => boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (!hasWorkspaceSettingDirectory()) return;
  const root = settingDir();
  // Every path is resolved under the root before it is used.
  const walk = async (relative: string): Promise<void> => {
    const directory = safeJoin(root, relative);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      const child = safeJoin(directory, entry.name);
      if (entry.isDirectory()) await walk(path.relative(root, child));
      else if (entry.isFile() && isText(entry.name)) {
        if ((await stat(child)).size > MAX_TEXT_BYTES)
          throw new Error(`Setting file is too large to read: ${entry.name}`);
        scanner.feedText(await readFile(child, 'utf8'));
      }
    }
  };
  await walk('');
}
