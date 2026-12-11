// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export default async function afterPack(context) {
  const expected = await readFile(
    new URL('../packaging/EULA.txt', import.meta.url),
    'utf8',
  );
  const resources =
    context.electronPlatformName === 'darwin'
      ? join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`,
          'Contents',
          'Resources',
        )
      : join(context.appOutDir, 'resources');
  const bundled = await readFile(join(resources, 'EULA.txt'), 'utf8');
  if (!expected.trim() || bundled !== expected) {
    throw new Error(
      'The packaged EULA.txt must match the canonical license before signing.',
    );
  }
  if (
    context.electronPlatformName === 'win32' &&
    (await readFile(join(context.appOutDir, 'EULA.txt'), 'utf8')) !== expected
  ) {
    throw new Error(
      'The Windows installation directory is missing the canonical EULA.txt.',
    );
  }
}
