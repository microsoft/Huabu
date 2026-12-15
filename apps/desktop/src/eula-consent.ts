// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const EULA_VERSION = '2026-12';

/**
 * Where consent stands at startup:
 * - `accepted`: the current agreement was accepted, or this is a source run,
 *   which has no gate.
 * - `missing`: nothing was ever accepted here (a new install).
 * - `outdated`: something was, but not this agreement; a record that cannot
 *   be understood counts as that too.
 */
export type EulaAcceptance = 'accepted' | 'missing' | 'outdated';

const recordPath = (userData: string): string =>
  join(userData, 'eula-acceptance.json');

/**
 * Read the acceptance record. A record that cannot be read at all (anything
 * but its absence) throws: startup stops rather than guess.
 */
export async function readEulaAcceptance(options: {
  isPackaged: boolean;
  userData: string;
}): Promise<EulaAcceptance> {
  if (!options.isPackaged) return 'accepted';
  let saved: string;
  try {
    saved = await readFile(recordPath(options.userData), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return 'missing';
  }
  let record: unknown;
  try {
    record = JSON.parse(saved);
  } catch (error) {
    console.warn(
      '[desktop] Invalid EULA acceptance record; consent is required again:',
      error,
    );
  }
  if (
    record &&
    typeof record === 'object' &&
    'eulaVersion' in record &&
    record.eulaVersion === EULA_VERSION &&
    'acceptedAt' in record &&
    typeof record.acceptedAt === 'string' &&
    Number.isFinite(Date.parse(record.acceptedAt))
  )
    return 'accepted';
  console.warn(
    '[desktop] Missing or outdated EULA acceptance; consent is required.',
  );
  return 'outdated';
}

/**
 * Record that the current agreement was accepted now. Only the main process
 * chooses the version and the time; the record replaces the old one whole.
 */
export async function recordEulaAcceptance(userData: string): Promise<void> {
  const record = {
    eulaVersion: EULA_VERSION,
    acceptedAt: new Date().toISOString(),
  };
  await mkdir(userData, { recursive: true });
  const path = recordPath(userData);
  const temporaryPath = `${path}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await rename(temporaryPath, path);
}
