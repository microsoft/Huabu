// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  collectMarkdownImageSources,
  resolveNoteImageArtifact,
} from '@huabu/shared';

import { readableSpaces } from '../security/space-access.js';
import {
  isImageArtifactKey,
  lookupImageSizes,
  space,
} from '../storage/index.js';

import type { Space } from '../storage/index.js';
import type { NoteImageSizes } from '@huabu/shared';
import type { FastifyRequest } from 'fastify';

const MAX_KEYS = 512;
const MAX_FOREIGN_SPACES = 16;

/** Project only referenced, authorized metadata; never open or list blobs. */
export async function noteImageSizesFor(
  request: FastifyRequest,
  owner: Space,
  bodies: Iterable<string>,
): Promise<NoteImageSizes | undefined> {
  const keys = new Map<string, Set<string>>([[owner.canvasId, new Set()]]);
  let count = 0;
  for (const body of bodies) {
    for (const source of collectMarkdownImageSources(body)) {
      const ref = resolveNoteImageArtifact(source, owner.canvasId);
      if (!ref || !isImageArtifactKey(ref.key)) continue;
      let group = keys.get(ref.canvasId);
      if (!group) {
        if (keys.size > MAX_FOREIGN_SPACES) continue;
        group = new Set();
        keys.set(ref.canvasId, group);
      }
      if (!group.has(ref.key)) {
        group.add(ref.key);
        count++;
        if (count === MAX_KEYS) break;
      }
    }
    if (count === MAX_KEYS) break;
  }
  if (!count) return;

  const foreign = [...keys.keys()].filter((id) => id !== owner.canvasId);
  const permitted = await readableSpaces(
    request,
    foreign.map((canvasId) => ({ canvasId })),
  );
  const spaces = [owner.canvasId, ...permitted.map(({ canvasId }) => canvasId)];
  const entries = await Promise.all(
    spaces.map(async (canvasId) => {
      const names = keys.get(canvasId);
      if (!names?.size) return [];
      try {
        const sizes = await lookupImageSizes(
          canvasId === owner.canvasId ? owner : space(canvasId),
          [...names],
        );
        return sizes.size
          ? [[canvasId, Object.fromEntries(sizes)] as const]
          : [];
      } catch (error) {
        request.log.warn(
          { err: error, canvasId },
          'Could not load Note image dimensions',
        );
        return [];
      }
    }),
  );
  const found = entries.flat();
  return found.length ? Object.fromEntries(found) : undefined;
}
