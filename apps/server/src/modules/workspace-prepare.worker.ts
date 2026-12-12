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

/**
 * The system error code of a failure, or of the failure it wraps: a step that
 * rewords a filesystem error keeps the original as its `cause`.
 */
function systemErrorCode(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const code = (current as NodeJS.ErrnoException).code;
    if (typeof code === 'string') return code;
    current = (current as Error).cause;
  }
  return undefined;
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
        errno: systemErrorCode(error),
      },
      1,
    );
  }
}
