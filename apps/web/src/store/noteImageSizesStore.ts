// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import type { NoteImageSizes } from '@huabu/shared';

const useImageSizes = create<ReadonlyMap<string, NoteImageSizes>>(
  () => new Map(),
);

export function getNoteImageSizes(
  canvasId?: string,
): NoteImageSizes | undefined {
  return canvasId ? useImageSizes.getState().get(canvasId) : undefined;
}

export function useNoteImageSizes(
  canvasId?: string,
): NoteImageSizes | undefined {
  return useImageSizes((state) => (canvasId ? state.get(canvasId) : undefined));
}

export function clearNoteImageSizes(): void {
  useImageSizes.setState(new Map(), true);
}

/** Install hints from the same authorized response before exposing its body. */
export function receiveNoteImageSizes(
  canvasId: string,
  incoming: NoteImageSizes | undefined,
  replace: boolean,
): void {
  useImageSizes.setState((state) => {
    const previous = state.get(canvasId);
    if (!incoming && (!previous || !replace)) return state;
    const next = new Map(state);
    if (!incoming) {
      next.delete(canvasId);
    } else if (replace || !previous) {
      next.set(canvasId, incoming);
    } else {
      let updated: NoteImageSizes | undefined;
      for (const [source, sizes] of Object.entries(incoming)) {
        const old = previous[source];
        if (
          Object.entries(sizes).every(
            ([key, size]) =>
              old?.[key]?.width === size.width &&
              old?.[key]?.height === size.height,
          )
        )
          continue;
        updated = { ...(updated ?? previous), [source]: { ...old, ...sizes } };
      }
      if (!updated) return state;
      next.set(canvasId, updated);
    }
    return next;
  }, true);
}
