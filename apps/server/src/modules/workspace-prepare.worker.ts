// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** Child-process entry point for isolated workspace preparation. */

import { prepareWorkspaceOnDisk } from './workspace-prepare.js';

type PreparationResult =
  | { ok: true }
  | { ok: false; message: string; errno?: string };

function finish(result: PreparationResult, exitCode: number): void {
  if (!process.send) {
    process.exit(exitCode);
    return;
  }
  process.send(result, () => {
    process.disconnect();
    process.exit(exitCode);
  });
}

const workspacePath = process.argv[2];

if (!workspacePath) {
  finish({ ok: false, message: 'Workspace path argument is required' }, 1);
} else {
  try {
    prepareWorkspaceOnDisk(workspacePath, {
      inUse: process.argv[3] === 'in-use',
    });
    finish({ ok: true }, 0);
  } catch (error) {
    finish(
      {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        // The system error code (`EACCES`, `ENOTDIR`, …), which the Server
        // turns into a reason the person can act on.
        errno:
          typeof (error as NodeJS.ErrnoException | null)?.code === 'string'
            ? (error as NodeJS.ErrnoException).code
            : undefined,
      },
      1,
    );
  }
}
