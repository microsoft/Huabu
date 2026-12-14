// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { getWorkspaceHandle } from '../workspace.js';

/** Presence of one Space never reaches a same-named Space of another Workspace. */
export function presenceSpaceKey(canvasId: string): string {
  return `${getWorkspaceHandle()?.workspaceId ?? ''}\u0000${canvasId}`;
}
