// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Stand-ins for the storage a dispatch store sits on, for tests of what is
 * above it (the service and the delivery): the Spaces' ledgers are kept in
 * memory, so everything resolves in microtasks and fake timers still work,
 * and scratch blobs are a map. The real ledgers are tested on real storage in
 * `dispatch-ledger.test.ts`. `resetDispatchStorage()` starts every test from
 * nothing.
 */

import type { LedgerRow, SpaceLedger } from './dispatch-ledger.js';

const ledgers = new Map<string, Map<string, LedgerRow>>();
const uploads = new Map<string, Map<string, Buffer>>();

export function resetDispatchStorage(): void {
  ledgers.clear();
  uploads.clear();
}

function memoryLedger(rows: Map<string, LedgerRow>): SpaceLedger {
  return {
    insert: async (row) => {
      const existing = rows.get(row.requestId);
      if (existing) return { row: existing, created: false };
      rows.set(row.requestId, row);
      return { row, created: true };
    },
    read: async (requestId) => rows.get(requestId),
    modify: async (requestId, edit) => {
      const current = rows.get(requestId);
      if (!current) return undefined;
      const next = edit(current);
      if (next) rows.set(requestId, next);
      return next ?? current;
    },
    list: async () =>
      [...rows.values()].sort((a, b) => a.createdAt - b.createdAt),
    remove: async (requestIds) => {
      for (const id of requestIds) rows.delete(id);
    },
  };
}

/** What `vi.mock('./dispatch-ledger.js', …)` returns. */
export const dispatchLedgerModule = {
  ledgerOf: async (handle: { canvasId: string }, write: boolean) => {
    const found = ledgers.get(handle.canvasId);
    if (found) return memoryLedger(found);
    if (!write) return undefined;
    const created = new Map<string, LedgerRow>();
    ledgers.set(handle.canvasId, created);
    return memoryLedger(created);
  },
  listWorkspaceRows: async (
    _handles: unknown,
    workspaceId: string,
    options: { openOnly: boolean },
  ) =>
    [...ledgers.values()].flatMap((rows) =>
      [...rows.values()].filter(
        (row) =>
          row.workspaceId === workspaceId && (!options.openOnly || row.open),
      ),
    ),
};

function spaceOf(canvasId: string) {
  const blobs = uploads.get(canvasId) ?? new Map<string, Buffer>();
  uploads.set(canvasId, blobs);
  return {
    canvasId,
    extension: async () => null,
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
  space: spaceOf,
  getStructuredStore: () => ({
    spaces: () => ({ listIds: async () => [...ledgers.keys()] }),
  }),
};

/** The names of the scratch blobs a Space holds. */
export const uploadNames = (canvasId: string): string[] => [
  ...(uploads.get(canvasId)?.keys() ?? []),
];
