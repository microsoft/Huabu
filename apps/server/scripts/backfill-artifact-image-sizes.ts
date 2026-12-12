// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import '../src/load-env.js';
import { recentCanvasConversationParamsSchema } from '@huabu/shared';

import {
  backfillArtifactImageSizes,
  closeStorage,
  initStorage,
  materializesWorkspaces,
  space,
} from '../src/modules/storage/index.js';
import { initWorkspaceFromEnv } from '../src/modules/workspace.js';

const [canvasId, ...names] = process.argv.slice(2);
const parsed = recentCanvasConversationParamsSchema.safeParse({ canvasId });
if (!parsed.success || names.length === 0 || names.length > 100) {
  throw new Error(
    'Usage: tsx scripts/backfill-artifact-image-sizes.ts <space-id> <key> [<key> ...] (max 100)',
  );
}

await initStorage();
try {
  if (materializesWorkspaces()) initWorkspaceFromEnv();
  const owner = space(parsed.data.canvasId);
  if (!(await owner.read()))
    throw new Error(`Space not found: ${owner.canvasId}`);
  console.log(await backfillArtifactImageSizes(owner, owner.artifacts, names));
} finally {
  await closeStorage();
}
