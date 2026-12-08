// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const EULA_VERSION = '2026-12';

export async function requireEulaAcceptance(options: {
  isPackaged: boolean;
  userData: string;
  requestAcceptance: () => Promise<boolean>;
}): Promise<boolean> {
  if (!options.isPackaged) return true;
  const recordPath = join(options.userData, 'eula-acceptance.json');
  let saved: string | undefined;
  try {
    saved = await readFile(recordPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (saved !== undefined) {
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
      return true;
    console.warn(
      '[desktop] Missing or outdated EULA acceptance; consent is required.',
    );
  }
  if (!(await options.requestAcceptance())) return false;
  const record = {
    eulaVersion: EULA_VERSION,
    acceptedAt: new Date().toISOString(),
  };
  await mkdir(options.userData, { recursive: true });
  const temporaryPath = `${recordPath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await rename(temporaryPath, recordPath);
  return true;
}
