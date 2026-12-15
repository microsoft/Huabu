// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The Space Assistant's durable dispatch queue.
 *
 * Every dispatch is stored on its own, in the Space it was sent in and for the
 * Workspace that Space is in (`dispatch-ledger.ts` holds the rows), and a change
 * rewrites that one dispatch alone. It is keyed by the request id the page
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
  spaceDispatchBodySchema,
  spaceDispatchDecisionSchema,
  spaceDispatchOutcomeSchema,
  visibleCanvasGroundingSchema,
} from '@huabu/shared';

import {
  listWorkspaceRows,
  ledgerOf,
  type LedgerRow,
} from './dispatch-ledger.js';
import { getLogger } from '../../../utils/logger.js';
import { getStructuredStore, space } from '../../storage/index.js';
import { getWorkspaceHandle } from '../../workspace.js';

import type { SpaceDispatchBody } from '@huabu/shared';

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

/** A dispatch is its Space and its request id. */
export interface DispatchKey {
  readonly canvasId: string;
  readonly requestId: string;
}

/**
 * The message as stored: the screenshot is not in it but in a blob, which
 * `grounding` names, beside what describes it.
 */
const storedBodySchema = spaceDispatchBodySchema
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
  /** The Agent Profile the routers run on, read from the person's settings when accepted. */
  routerProfileId: z.string().nullable(),
  stage: z.enum(['queued', 'decided', 'done', 'failed']),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Delivery attempts so far; a failing one is retried with a growing delay. */
  attempts: z.number().int().nonnegative(),
  /** Earliest time the next attempt may start. */
  notBefore: z.number().optional(),
  /** The target was busy with a turn that could not take the message, so it waited. */
  waited: z.boolean().optional(),
  /** How many times it waited; the wait between looks grows with it. */
  waits: z.number().int().nonnegative().optional(),
  /** A steer was about to be sent: if the Server stopped, it may have landed. */
  steerIntent: z.boolean().optional(),
  decision: spaceDispatchDecisionSchema.optional(),
  degraded: z.enum(SPACE_DISPATCH_DEGRADED_REASONS).optional(),
  outcome: spaceDispatchOutcomeSchema.optional(),
  error: z.string().optional(),
});
export type DispatchRecord = z.infer<typeof dispatchRecordSchema>;

const isOpen = (stage: DispatchStage): boolean =>
  stage === 'queued' || stage === 'decided';

const toRow = (record: DispatchRecord): LedgerRow => ({
  requestId: record.requestId,
  canvasId: record.canvasId,
  workspaceId: record.workspaceId,
  open: isOpen(record.stage),
  createdAt: record.createdAt,
  json: JSON.stringify(record),
});

/** A stored dispatch that no longer fits its schema is dropped, not the rest. */
function parse(row: LedgerRow): DispatchRecord | undefined {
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

const parseAll = (rows: readonly LedgerRow[]): DispatchRecord[] =>
  rows.flatMap((row) => {
    const record = parse(row);
    return record ? [record] : [];
  });

const workspaceId = (): string => getWorkspaceHandle()?.workspaceId ?? '';

/** The blob a dispatch's screenshot is in. Ids are arbitrary, so the name is their digest. */
const blobName = (requestId: string): string =>
  `dispatch-${createHash('sha256').update(requestId).digest('hex')}.png`;

const PNG_PREFIX = 'data:image/png;base64,';

async function removeBlobs(canvasId: string, names: readonly string[]) {
  for (const name of names) {
    try {
      await space(canvasId).uploads.delete(name);
    } catch (error) {
      // A blob left behind is scratch the Space's deletion sweeps.
      log.warn({ err: error, canvasId, name }, 'A dispatch screenshot stayed');
    }
  }
}

/** Forget this Space's settled dispatches beyond what is kept, with their screenshots. */
async function prune(canvasId: string, now: number): Promise<void> {
  const ledger = await ledgerOf(space(canvasId), false);
  if (!ledger) return;
  const settled = parseAll(await ledger.list())
    .filter((record) => !isOpen(record.stage))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const gone = settled.filter(
    (record, index) =>
      index >= KEEP_SETTLED || now - record.updatedAt > KEEP_SETTLED_MS,
  );
  if (gone.length === 0) return;
  await ledger.remove(gone.map((record) => record.requestId));
  await removeBlobs(
    canvasId,
    gone.flatMap((record) => (record.grounding ? [record.grounding.blob] : [])),
  );
}

/**
 * The Spaces of each Workspace known to hold dispatches, once the Workspace
 * has been looked through. The first read of a Workspace asks every Space; from
 * then on only these are asked, so the queue is not looked for in all of a
 * Workspace's Spaces each time it is polled. A Space is added here when a
 * dispatch is added to it; one that is gone only costs an answer of nothing.
 */
const spacesWithDispatches = new Map<string, Set<string>>();

async function workspaceRows(openOnly: boolean): Promise<LedgerRow[]> {
  const workspace = workspaceId();
  const known = spacesWithDispatches.get(workspace);
  const found = await listWorkspaceRows(
    [...(known ?? (await getStructuredStore().spaces().listIds()))].map((id) =>
      space(id),
    ),
    workspace,
    // The first look at a Workspace takes everything, to learn which Spaces hold any.
    { openOnly: known ? openOnly : false },
  );
  if (!known)
    spacesWithDispatches.set(workspace, new Set(found.map((r) => r.canvasId)));
  return (openOnly && !known ? found.filter((row) => row.open) : found).sort(
    (a, b) => a.createdAt - b.createdAt,
  );
}

export const dispatchStore = {
  /**
   * Accept a dispatch. When the request id is already known in its Space the
   * stored one is returned and nothing is written, so a retry never starts a
   * second one.
   */
  async add(
    body: SpaceDispatchBody,
    context: {
      workspaceId: string;
      owner: string | null;
      routerProfileId: string | null;
    },
    now = Date.now(),
  ): Promise<{ record: DispatchRecord; created: boolean }> {
    const ledger = await ledgerOf(space(body.canvasId), true);
    if (!ledger) throw new Error(`Space ${body.canvasId} does not exist`);
    const { groundingVisual, ...turn } = body.turn;
    const record: DispatchRecord = {
      requestId: body.requestId,
      canvasId: body.canvasId,
      workspaceId: context.workspaceId,
      owner: context.owner,
      body: { ...body, turn },
      routerProfileId: context.routerProfileId,
      stage: 'queued',
      createdAt: now,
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
    const stored = await ledger.insert(toRow(record));
    if (!stored.created) {
      // A retry of a request the Space already holds: its blob is the first one's.
      const existing = parse(stored.row);
      if (!existing) throw new Error('The stored dispatch cannot be read');
      return { record: existing, created: false };
    }
    spacesWithDispatches.get(context.workspaceId)?.add(body.canvasId);
    await prune(body.canvasId, now);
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
      >
    >,
    now = Date.now(),
  ): Promise<DispatchRecord | undefined> {
    const ledger = await ledgerOf(space(key.canvasId), false);
    if (!ledger) return undefined;
    let dropped: string | undefined;
    const row = await ledger.modify(key.requestId, (stored) => {
      const record = parse(stored);
      if (!record) return undefined;
      const next: DispatchRecord = { ...record, ...patch, updatedAt: now };
      if (next.stage === 'done') {
        next.body = { ...next.body, turn: { content: next.body.turn.content } };
        dropped = next.grounding?.blob;
        delete next.grounding;
      }
      return toRow(next);
    });
    const record = row && parse(row);
    if (!record) return undefined;
    if (dropped) await removeBlobs(key.canvasId, [dropped]);
    if (!isOpen(record.stage)) await prune(key.canvasId, now);
    return record;
  },

  async get(key: DispatchKey): Promise<DispatchRecord | undefined> {
    const ledger = await ledgerOf(space(key.canvasId), false);
    const row = await ledger?.read(key.requestId);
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

  /** The message as it was sent, with its screenshot back in it. */
  async fullBody(record: DispatchRecord): Promise<SpaceDispatchBody> {
    if (!record.grounding) return record.body as SpaceDispatchBody;
    const bytes = await space(record.canvasId).uploads.read(
      record.grounding.blob,
    );
    if (!bytes) throw new Error('The screenshot of a dispatch is missing');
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
