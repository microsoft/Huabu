// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * A stand-in for `storage/index.js` for tests of what is above the dispatch
 * store (the service and the delivery): the dispatch table is a map and the
 * scratch blobs are maps too, so everything resolves in microtasks and fake
 * timers still work. The real table is tested on real storage in
 * `dispatch-store.contract.ts`. `resetDispatchStorage()` starts every test
 * from nothing.
 */

import type { DispatchRow } from '../../storage/index.js';

interface DispatchKey {
  workspaceId: string;
  canvasId: string;
  requestId: string;
}

const rows = new Map<string, DispatchRow>();
const uploads = new Map<string, Map<string, Buffer>>();
const spaces = new Set<string>();

export function resetDispatchStorage(): void {
  rows.clear();
  uploads.clear();
  spaces.clear();
}

const id = (key: DispatchKey) =>
  JSON.stringify([key.workspaceId, key.canvasId, key.requestId]);

const byAge = (a: DispatchRow, b: DispatchRow) => a.createdAt - b.createdAt;

const ledger = {
  insert: async (row: DispatchRow) => {
    spaces.add(row.canvasId);
    const existing = rows.get(id(row));
    if (existing) return { row: existing, created: false };
    rows.set(id(row), row);
    return { row, created: true };
  },
  read: async (key: DispatchKey) => rows.get(id(key)),
  modify: async (
    key: DispatchKey,
    edit: (row: DispatchRow) => DispatchRow | undefined,
  ) => {
    const current = rows.get(id(key));
    if (!current) return undefined;
    const next = edit(current);
    if (next) rows.set(id(key), next);
    return next ?? current;
  },
  listSpace: async (workspaceId: string, canvasId: string) =>
    [...rows.values()]
      .filter((r) => r.workspaceId === workspaceId && r.canvasId === canvasId)
      .sort(byAge),
  listWorkspace: async (workspaceId: string, options: { openOnly: boolean }) =>
    [...rows.values()]
      .filter(
        (r) => r.workspaceId === workspaceId && (!options.openOnly || r.open),
      )
      .sort(byAge),
  remove: async (
    workspaceId: string,
    canvasId: string,
    requestIds: readonly string[],
  ) => {
    for (const requestId of requestIds)
      rows.delete(id({ workspaceId, canvasId, requestId }));
  },
};

function spaceOf(canvasId: string) {
  spaces.add(canvasId);
  const blobs = uploads.get(canvasId) ?? new Map<string, Buffer>();
  uploads.set(canvasId, blobs);
  return {
    canvasId,
    uploads: {
      put: async (name: string, body: Buffer) => {
        blobs.set(name, body);
        return { name };
      },
      read: async (name: string) => blobs.get(name) ?? null,
      delete: async (name: string) => blobs.delete(name),
    },
  };
}

/** What a test's `vi.mock('…/storage/index.js', …)` returns. */
export const dispatchStorageModule = {
  getDispatchLedger: () => ledger,
  space: spaceOf,
  getStructuredStore: () => ({
    space: (canvasId: string) => ({
      read: async () => (spaces.has(canvasId) ? { canvasId } : null),
    }),
  }),
};

/** The names of the scratch blobs a Space holds. */
export const uploadNames = (canvasId: string): string[] => [
  ...(uploads.get(canvasId)?.keys() ?? []),
];
