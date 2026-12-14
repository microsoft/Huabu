// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { WorkspacePathErrorCode } from '@huabu/shared';

/**
 * A folder could not be opened as the Workspace for a reason the person can
 * act on. The route sends `code` so the client can say it in its own words;
 * `message` keeps the system's wording for logs and older clients.
 */
export class WorkspacePathError extends Error {
  readonly code: WorkspacePathErrorCode;

  constructor(code: WorkspacePathErrorCode, message: string) {
    super(message);
    this.name = 'WorkspacePathError';
    this.code = code;
  }
}

const CODE_BY_ERRNO: Record<string, WorkspacePathErrorCode> = {
  EACCES: 'WORKSPACE_PATH_NOT_WRITABLE',
  EPERM: 'WORKSPACE_PATH_NOT_WRITABLE',
  EROFS: 'WORKSPACE_PATH_NOT_WRITABLE',
  ENOTDIR: 'WORKSPACE_PATH_NOT_A_FOLDER',
  EEXIST: 'WORKSPACE_PATH_NOT_A_FOLDER',
  ENOENT: 'WORKSPACE_PATH_UNAVAILABLE',
};

/**
 * The preparation failure as a {@link WorkspacePathError} when its system
 * error code (`errno`, such as `EACCES`) names a cause the person can act on,
 * otherwise a plain `Error` with the same message.
 */
export function workspacePreparationError(
  message: string,
  errno?: string,
): Error {
  const code = errno ? CODE_BY_ERRNO[errno] : undefined;
  return code ? new WorkspacePathError(code, message) : new Error(message);
}
