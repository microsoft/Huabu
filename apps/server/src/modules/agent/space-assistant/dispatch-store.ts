// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The Space Assistant's durable dispatch queue.
 *
 * Every dispatch is a row of its own, for the Space it was sent in and the
 * Workspace that Space is in (`storage/backends/sql/dispatch-ledger.ts` holds the table),
 * and a change rewrites that one row alone. It is keyed by the request id the page
 * chose within its Space: adding the same id again changes nothing, which is
 * what makes a retried request safe.
 *
 * The one big field of a message, the screenshot of what the person was
 * looking at, is a file in the Space's blob store; the record keeps a
 * reference. It goes when the dispatch is delivered, as does the rest of what
 * the message carried but its words.
 */

import { createHash } from 'node:crypto';

import { z } from 'zod';

import {
  SPACE_DISPATCH_DEGRADED_REASONS,
  spaceAssistantTurnSchema,
  spaceDispatchShapeSchema,
  spaceDispatchDecisionSchema,
  spaceDispatchOutcomeSchema,
  visibleCanvasGroundingSchema,
} from '@huabu/shared';

import { getLogger } from '../../../utils/logger.js';
import {
  createDispatchLedger,
  getStructuredStore,
  space,
  type DispatchKey,
  type DispatchRow,
} from '../../storage/index.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceHandle,
  WorkspaceActivationInProgressError,
} from '../../workspace.js';

import type { SpaceDispatchPayload } from '@huabu/shared';

const log = getLogger('space-dispatch-store');

/** Settled dispatches kept in each Space for a reconnecting page or a retried request. */
const KEEP_SETTLED = 20;
const KEEP_SETTLED_MS = 24 * 60 * 60_000;

/**
 * Where a dispatch stands:
 * - `queued`: accepted, the router has not decided.
 * - `decided`: the decision is recorded and delivery is owed.
 * - `done` / `failed`: settled.
 */
export type DispatchStage = 'queued' | 'decided' | 'done' | 'failed';

export type { DispatchKey };

/**
 * The message as stored: the screenshot is not in it but in a blob, which
 * `grounding` names, beside what describes it.
 */
const storedBodySchema = spaceDispatchShapeSchema
  .omit({ turn: true })
  .extend({ turn: spaceAssistantTurnSchema.omit({ groundingVisual: true }) });

const dispatchRecordSchema = z.strictObject({
  requestId: z.string(),
  canvasId: z.string(),
  /** The Workspace the dispatch runs in; background work re-enters it. */
  workspaceId: z.string(),
  /** Who sent it (`personalOwnerKey`), `null` for the deployment's own; it runs only as them. */
  owner: z.string().nullable(),
  body: storedBodySchema,
  /** The screenshot the message carried: the blob it is in, and what describes it. */
  grounding: z
    .strictObject({
      blob: z.string(),
      visual: visibleCanvasGroundingSchema.omit({ dataUrl: true }),
    })
    .optional(),
  /**
   * A screenshot blob this dispatch no longer uses and has still to delete:
   * noted before the delete and cleared after it, so one that could not be
   * deleted stays named (for the export and the sweep) and is tried again.
   */
  releasing: z.string().optional(),
  /** The Agent Profile the routers run on, read from the person's settings when accepted. */
  routerProfileId: z.string().nullable(),
  stage: z.enum(['queued', 'decided', 'done', 'failed']),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Delivery attempts so far; a failing one is retried with a growing delay. */
  attempts: z.number().int().nonnegative(),
  /** Earliest time the next attempt may start. */
  notBefore: z.number().optional(),
  /** Waiting behind another message, before or after Inbox admission. */
  waited: z.boolean().optional(),
  decision: spaceDispatchDecisionSchema.optional(),
  degraded: z.enum(SPACE_DISPATCH_DEGRADED_REASONS).optional(),
  /** On a decided record, admission is complete and only the receipt is outstanding. */
  outcome: spaceDispatchOutcomeSchema.optional(),
  error: z.string().optional(),
});
export type DispatchRecord = z.infer<typeof dispatchRecordSchema>;

const isOpen = (stage: DispatchStage): boolean =>
  stage === 'queued' || stage === 'decided';

const toRow = (record: DispatchRecord): DispatchRow => ({
  requestId: record.requestId,
  canvasId: record.canvasId,
  workspaceId: record.workspaceId,
  open: isOpen(record.stage),
  createdAt: record.createdAt,
  json: JSON.stringify(record),
});

/** A stored dispatch that no longer fits its schema is dropped, not the rest. */
function parse(row: DispatchRow): DispatchRecord | undefined {
  try {
    const record = dispatchRecordSchema.safeParse(JSON.parse(row.json));
    if (record.success) return record.data;
    log.error(
      { requestId: row.requestId, issues: record.error.issues },
      'Dropped a dispatch',
    );
  } catch (error) {
    log.error({ err: error, requestId: row.requestId }, 'Dropped a dispatch');
  }
  return undefined;
}

const parseAll = (rows: readonly DispatchRow[]): DispatchRecord[] =>
  rows.flatMap((row) => {
    const record = parse(row);
    return record ? [record] : [];
  });

/** The ledger on the structured store in use. */
const ledger = () => createDispatchLedger(getStructuredStore());

const workspaceId = (): string => getWorkspaceHandle()?.workspaceId ?? '';

/** The blob a dispatch's screenshot is in. Ids are arbitrary, so the name is their digest. */
const blobName = (requestId: string): string =>
  `dispatch-${createHash('sha256').update(requestId).digest('hex')}.png`;

const PNG_PREFIX = 'data:image/png;base64,';

export async function readDispatchScreenshot(record: DispatchRecord) {
  if (!record.grounding || record.grounding.blob !== blobName(record.requestId))
    throw new Error('Invalid dispatch screenshot reference');
  const bytes = await space(record.canvasId).uploads.read(
    record.grounding.blob,
  );
  if (!bytes) throw new Error('The screenshot of a dispatch is missing');
  return bytes;
}

/** The screenshot blobs a dispatch owns: the one it carries and one it has yet to delete. */
const blobsOf = (record: DispatchRecord): string[] => [
  ...(record.grounding ? [record.grounding.blob] : []),
  ...(record.releasing ? [record.releasing] : []),
];

/** Delete blobs; resolves to the names that are gone. One that cannot be deleted stays, and is tried again later. */
async function deleteBlobs(
  canvasId: string,
  names: readonly string[],
): Promise<Set<string>> {
  const gone = new Set<string>();
  for (const name of names) {
    try {
      await space(canvasId).uploads.delete(name);
      gone.add(name);
    } catch (error) {
      log.warn({ err: error, canvasId, name }, 'A dispatch screenshot stayed');
    }
  }
  return gone;
}

/** The blob of a delivered dispatch is deleted: only now is it no longer named. */
async function clearRelease(key: DispatchKey, blob: string): Promise<void> {
  await ledger().modify(key, (stored) => {
    const record = parse(stored);
    if (!record || record.releasing !== blob) return undefined;
    const { releasing: _released, ...rest } = record;
    return toRow(rest);
  });
}

/**
 * Forget this Space's settled dispatches beyond what is kept, with their
 * screenshots, and delete the screenshots delivered dispatches still hold
 * back. A row goes only once its blobs are gone, so a screenshot that could
 * not be deleted is still named and is tried again the next time.
 */
async function prune(
  workspace: string,
  canvasId: string,
  now: number,
): Promise<void> {
  const settled = parseAll(await ledger().listSpace(workspace, canvasId))
    .filter((record) => !isOpen(record.stage))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const forget = (record: DispatchRecord, index: number) =>
    index >= KEEP_SETTLED || now - record.updatedAt > KEEP_SETTLED_MS;
  for (const record of settled.filter((r, i) => !forget(r, i) && r.releasing)) {
    if ((await deleteBlobs(canvasId, [record.releasing ?? ''])).size)
      await clearRelease(record, record.releasing ?? '');
  }
  const removable: string[] = [];
  for (const record of settled.filter(forget)) {
    const names = blobsOf(record);
    const deleted = await deleteBlobs(canvasId, names);
    if (names.every((name) => deleted.has(name)))
      removable.push(record.requestId);
  }
  await ledger().remove(workspace, canvasId, removable);
}

/** How long a Space found to exist is not looked for again. */
const EXISTENCE_TTL_MS = 10 * 60_000;
/** How often a Workspace's settled rows are looked through for ones to forget. */
const PRUNE_EVERY_MS = 10 * 60_000;
const verified = new Map<string, number>();
const prunedAt = new Map<string, number>();

/** Whether a Space is there. A Space that cannot be read at all is taken to be, so one damaged folder never takes the queue with it. */
async function spaceExists(canvasId: string): Promise<boolean> {
  try {
    return (await getStructuredStore().space(canvasId).read()) !== null;
  } catch (error) {
    log.warn({ err: error, canvasId }, 'Could not tell if a Space is there');
    return true;
  }
}

/**
 * The rows of the open Workspace. A row is tied to its Space by nothing but its
 * key, so one whose Space has been deleted is removed when it turns up: it can
 * neither be delivered nor read. Each Space with rows is asked after once in a
 * while, not the Workspace's whole list of Spaces, which on Disk means reading
 * every Space's record. The Workspace's settled rows are also looked through
 * now and then, so a Space that never gets another dispatch still forgets its
 * old ones.
 */
async function workspaceRows(openOnly: boolean): Promise<DispatchRow[]> {
  // The Workspace stays the one these rows are of until the looking is done: a
  // switch must not send the existence checks, removals and screenshot
  // cleanup to another Workspace, whose Spaces are not these.
  const lease = acquireWorkspaceOperationLease();
  try {
    return await workspaceRowsHeld(openOnly);
  } finally {
    lease.release();
  }
}

async function workspaceRowsHeld(openOnly: boolean): Promise<DispatchRow[]> {
  const workspace = workspaceId();
  const now = Date.now();
  // Even with nothing open: the last dispatch settling must not leave its failed
  // message and screenshot for good.
  const last = prunedAt.get(workspace) ?? -Infinity;
  if (now - last >= PRUNE_EVERY_MS) {
    prunedAt.set(workspace, now);
    await pruneWorkspace(workspace, now);
  }
  const rows = await ledger().listWorkspace(workspace, { openOnly });
  if (rows.length === 0) return rows;
  const gone = new Set<string>();
  for (const canvasId of new Set(rows.map((row) => row.canvasId))) {
    const id = JSON.stringify([workspace, canvasId]);
    if (now - (verified.get(id) ?? -Infinity) < EXISTENCE_TTL_MS) continue;
    if (await spaceExists(canvasId)) verified.set(id, now);
    else gone.add(canvasId);
  }
  for (const canvasId of gone)
    await ledger().remove(
      workspace,
      canvasId,
      rows.filter((r) => r.canvasId === canvasId).map((r) => r.requestId),
    );
  return gone.size ? rows.filter((r) => !gone.has(r.canvasId)) : rows;
}

/** Forget what every Space of the Workspace should have forgotten, and the unreadable rows a day old. */
async function pruneWorkspace(workspace: string, now: number): Promise<void> {
  const rows = await ledger().listWorkspace(workspace, { openOnly: false });
  for (const row of rows)
    if (!parse(row) && now - row.createdAt > KEEP_SETTLED_MS)
      await ledger().remove(workspace, row.canvasId, [row.requestId]);
  for (const canvasId of new Set(rows.map((row) => row.canvasId)))
    await prune(workspace, canvasId, now);
}

/** When the last dispatch of this process was admitted, so the next one is strictly later. */
let lastAdmitted = 0;

export const dispatchStore = {
  /**
   * Accept a dispatch. When the request id is already known in its Space the
   * stored one is returned and nothing is written, so a retry never starts a
   * second one.
   */
  async add(
    body: SpaceDispatchPayload,
    context: {
      workspaceId: string;
      owner: string | null;
      routerProfileId: string | null;
    },
    at?: number,
  ): Promise<{ record: DispatchRecord; created: boolean }> {
    const now = at ?? Date.now();
    const key = {
      workspaceId: context.workspaceId,
      canvasId: body.canvasId,
      requestId: body.requestId,
    };
    // A request the Space already holds answers with what it holds, writing nothing.
    const held = await ledger().read(key);
    if (held) {
      const existing = parse(held);
      if (!existing) throw new Error('The stored dispatch cannot be read');
      return { record: existing, created: false };
    }
    const { groundingVisual, ...turn } = body.turn;
    // Admission order is `created_at` order, so two in one millisecond still differ.
    const admitted =
      at === undefined ? (lastAdmitted = Math.max(now, lastAdmitted + 1)) : now;
    const record: DispatchRecord = {
      requestId: body.requestId,
      canvasId: body.canvasId,
      workspaceId: context.workspaceId,
      owner: context.owner,
      body: { ...body, turn },
      routerProfileId: context.routerProfileId,
      stage: 'queued',
      createdAt: admitted,
      updatedAt: now,
      attempts: 0,
    };
    let name: string | undefined;
    if (groundingVisual) {
      // The bytes first: a record that names a blob is only ever stored once it is there.
      const { dataUrl, ...visual } = groundingVisual;
      name = blobName(body.requestId);
      await space(body.canvasId).uploads.put(
        name,
        Buffer.from(dataUrl.slice(PNG_PREFIX.length), 'base64'),
      );
      record.grounding = { blob: name, visual };
    }
    const stored = await ledger().insert(toRow(record));
    if (!stored.created) {
      // A retry of a request the Space already holds: its blob is the first one's.
      const existing = parse(stored.row);
      if (!existing) throw new Error('The stored dispatch cannot be read');
      return { record: existing, created: false };
    }
    await prune(context.workspaceId, body.canvasId, now);
    return { record, created: true };
  },

  /**
   * Apply a change to one dispatch and return it; `undefined` when it is gone.
   * Delivered, it keeps its words and nothing else of what it carried; failed,
   * it keeps all of it until it is forgotten, as the only copy of a message
   * already sent.
   */
  async update(
    key: DispatchKey,
    patch: Partial<
      Omit<
        DispatchRecord,
        | 'requestId'
        | 'canvasId'
        | 'workspaceId'
        | 'owner'
        | 'body'
        | 'grounding'
        | 'releasing'
      >
    >,
    now = Date.now(),
  ): Promise<DispatchRecord | undefined> {
    const workspace = key.workspaceId;
    const row = await ledger().modify(key, (stored) => {
      const record = parse(stored);
      if (!record) return undefined;
      const next: DispatchRecord = { ...record, ...patch, updatedAt: now };
      if (next.stage === 'done') {
        next.body = {
          ...next.body,
          turn: { content: next.body.turn.content },
        };
        // Named for deletion before the blob is deleted, not after.
        next.releasing = next.grounding?.blob ?? next.releasing;
        delete next.grounding;
      }
      return toRow(next);
    });
    const record = row && parse(row);
    if (!record) return undefined;
    if (
      record.releasing &&
      (await deleteBlobs(key.canvasId, [record.releasing])).size
    )
      await clearRelease(key, record.releasing);
    // A router timeout can settle after a Workspace switch. The ledger is
    // keyed by Workspace, but blob cleanup must wait for that Workspace.
    if (!isOpen(record.stage) && workspace === workspaceId()) {
      let lease: ReturnType<typeof acquireWorkspaceOperationLease>;
      try {
        lease = acquireWorkspaceOperationLease();
      } catch (error) {
        if (error instanceof WorkspaceActivationInProgressError) return record;
        throw error;
      }
      try {
        await prune(workspace, key.canvasId, now);
      } finally {
        lease.release();
      }
    }
    return record;
  },

  async get(key: DispatchKey): Promise<DispatchRecord | undefined> {
    const row = await ledger().read(key);
    return row && parse(row);
  },

  /** The dispatches of the open Workspace that still owe a decision or a delivery, oldest first. */
  async open(): Promise<DispatchRecord[]> {
    return parseAll(await workspaceRows(true));
  },

  /**
   * Every dispatch of the open Workspace, settled ones included, as stored.
   * Not parsed: what a dispatch the queue no longer understands says is still
   * not for the artifact sweep to call unused.
   */
  async stored(): Promise<string[]> {
    return (await workspaceRows(false)).map((row) => row.json);
  },

  /** The blobs in a Space's scratch area that dispatches own: what an export of the Space must leave out. */
  async screenshotBlobs(canvasId: string): Promise<string[]> {
    const rows = await ledger().listSpace(workspaceId(), canvasId);
    return parseAll(rows).flatMap(blobsOf);
  },

  /** The message as it was sent, with its screenshot back in it. */
  async fullBody(record: DispatchRecord): Promise<SpaceDispatchPayload> {
    if (!record.grounding) return record.body;
    const bytes = await readDispatchScreenshot(record);
    return {
      ...record.body,
      turn: {
        ...record.body.turn,
        groundingVisual: {
          ...record.grounding.visual,
          dataUrl: `${PNG_PREFIX}${bytes.toString('base64')}`,
        },
      },
    };
  },
};
