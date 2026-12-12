// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import '../src/load-env.js';
import { parseArgs } from 'node:util';

import { recentCanvasConversationParamsSchema } from '@huabu/shared';

import {
  backfillArtifactImageSizes,
  closeStorage,
  getWorkspaceRepository,
  initStorage,
  materializesWorkspaces,
  openWorkspace,
  space,
} from '../src/modules/storage/index.js';
import { runInWorkspace } from '../src/modules/workspace/context.js';
import { initWorkspaceFromEnv } from '../src/modules/workspace.js';

const {
  positionals: [canvasId, ...names],
  values: { workspace: workspaceId },
} = parseArgs({
  allowPositionals: true,
  options: { workspace: { type: 'string' } },
});
const parsed = recentCanvasConversationParamsSchema.safeParse({ canvasId });
if (!parsed.success || names.length === 0 || names.length > 100) {
  throw new Error(
    'Usage: tsx scripts/backfill-artifact-image-sizes.ts [--workspace <workspace-id>] <space-id> <key> [<key> ...] (max 100)',
  );
}
const spaceId = parsed.data.canvasId;

async function backfill() {
  const owner = space(spaceId);
  if (!(await owner.read()))
    throw new Error(`Space not found: ${owner.canvasId}`);
  return backfillArtifactImageSizes(owner, owner.artifacts, names);
}

await initStorage();
try {
  if (workspaceId !== undefined) {
    const workspace = await getWorkspaceRepository().get(workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    console.log(await runInWorkspace(await openWorkspace(workspace), backfill));
  } else {
    if (materializesWorkspaces()) initWorkspaceFromEnv();
    console.log(await backfill());
  }
} finally {
  await closeStorage();
}
