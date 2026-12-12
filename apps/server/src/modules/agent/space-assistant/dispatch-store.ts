// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The Space Assistant's durable dispatch queue.
 *
 * One record holds every dispatch that has not settled, plus the recent ones
 * so a page that reconnects, or a client that retries, finds its answer.
 * Every change is one read-modify-write of the record, so the Server and a
 * restart agree on where each dispatch stands. A dispatch is keyed by the
 * request id the page chose: adding the same id again changes nothing, which
 * is what makes a retried request safe.
 */

import { z } from 'zod';

import {
  SPACE_DISPATCH_DEGRADED_REASONS,
  spaceDispatchBodySchema,
} from '@huabu/shared';

import { getLogger } from '../../../utils/logger.js';
import { getServerRecords } from '../../storage/index.js';

import type { SpaceDispatchBody } from '@huabu/shared';

const log = getLogger('space-dispatch-store');

const KEY = { owner: null, name: 'space-dispatches' } as const;

/** Settled dispatches kept for reconnecting pages and retried requests. */
const KEEP_SETTLED = 200;
const KEEP_SETTLED_MS = 24 * 60 * 60_000;

/**
 * Where a dispatch stands:
 * - `queued`: accepted, the router has not decided.
 * - `decided`: the decision is recorded and delivery is owed.
 * - `done` / `failed`: settled.
 */
export type DispatchStage = 'queued' | 'decided' | 'done' | 'failed';

const dispatchRecordSchema = z.strictObject({
  requestId: z.string(),
  canvasId: z.string(),
  /** The Workspace the dispatch runs in; background work re-enters it. */
  workspaceId: z.string(),
  /** Who sent it (`personalOwnerKey`), `null` for the deployment's own; it runs only as them. */
  owner: z.string().nullable(),
  body: spaceDispatchBodySchema,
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
  decision: z
    .strictObject({
      action: z.enum(['new_worker', 'to_worker']),
      /** Set for `to_worker`: the thread the message goes to. */
      workerThreadId: z.string().nullable(),
      title: z.string(),
      /** Ids reserved for a new worker, so a repeated delivery finds the same node. */
      nodeId: z.string().nullable(),
      threadId: z.string().nullable(),
    })
    .optional(),
  degraded: z.enum(SPACE_DISPATCH_DEGRADED_REASONS).optional(),
  outcome: z
    .strictObject({
      kind: z.enum(['new_worker', 'to_worker']),
      nodeId: z.string(),
      threadId: z.string(),
      title: z.string(),
      delivery: z
        .enum(['steered', 'next_turn', 'new_turn', 'woken'])
        .optional(),
    })
    .optional(),
  error: z.string().optional(),
});
export type DispatchRecord = z.infer<typeof dispatchRecordSchema>;

interface Document {
  version: 1;
  dispatches: Record<string, DispatchRecord>;
}

const documentSchema = z.object({
  version: z.literal(1),
  dispatches: z.record(z.string(), z.unknown()),
});

/** Read the stored queue; a record that no longer fits its schema is dropped, not the queue. */
function parse(current: unknown): Document {
  const empty: Document = { version: 1, dispatches: {} };
  if (current === null || current === undefined) return empty;
  const parsed = documentSchema.safeParse(current);
  if (!parsed.success) {
    log.error({ issues: parsed.error.issues }, 'Dispatch queue is unreadable');
    return empty;
  }
  for (const [id, value] of Object.entries(parsed.data.dispatches)) {
    const record = dispatchRecordSchema.safeParse(value);
    if (record.success) empty.dispatches[id] = record.data;
    else log.error({ id, issues: record.error.issues }, 'Dropped a dispatch');
  }
  return empty;
}

function prune(document: Document, now: number): void {
  const settled = Object.values(document.dispatches)
    .filter((r) => r.stage === 'done' || r.stage === 'failed')
    .sort((a, b) => b.updatedAt - a.updatedAt);
  settled.forEach((record, index) => {
    if (index >= KEEP_SETTLED || now - record.updatedAt > KEEP_SETTLED_MS)
      delete document.dispatches[record.requestId];
  });
}

async function change<T>(edit: (document: Document) => T): Promise<T> {
  let result!: T;
  await getServerRecords().update(KEY, (current) => {
    const document = parse(current);
    result = edit(document);
    return document;
  });
  return result;
}

export const dispatchStore = {
  /**
   * Accept a dispatch. When the request id is already known the stored one is
   * returned and nothing is written, so a retry never starts a second one.
   */
  add(
    body: SpaceDispatchBody,
    context: {
      workspaceId: string;
      owner: string | null;
      routerProfileId: string | null;
    },
    now = Date.now(),
  ): Promise<{ record: DispatchRecord; created: boolean }> {
    return change((document) => {
      const existing = document.dispatches[body.requestId];
      if (existing) return { record: existing, created: false };
      const record: DispatchRecord = {
        requestId: body.requestId,
        canvasId: body.canvasId,
        workspaceId: context.workspaceId,
        owner: context.owner,
        body,
        routerProfileId: context.routerProfileId,
        stage: 'queued',
        createdAt: now,
        updatedAt: now,
        attempts: 0,
      };
      document.dispatches[body.requestId] = record;
      prune(document, now);
      return { record, created: true };
    });
  },

  /** Apply a change to one dispatch and return it; `undefined` when it is gone. */
  update(
    requestId: string,
    patch: Partial<
      Omit<
        DispatchRecord,
        'requestId' | 'canvasId' | 'workspaceId' | 'owner' | 'body'
      >
    >,
    now = Date.now(),
  ): Promise<DispatchRecord | undefined> {
    return change((document) => {
      const record = document.dispatches[requestId];
      if (!record) return undefined;
      Object.assign(record, patch, { updatedAt: now });
      // A settled dispatch keeps its words, not the screenshots and files it carried.
      if (record.stage === 'done' || record.stage === 'failed')
        record.body = {
          ...record.body,
          turn: { content: record.body.turn.content },
        };
      return record;
    });
  },

  async get(requestId: string): Promise<DispatchRecord | undefined> {
    const current = await getServerRecords().get(KEY);
    return parse(current).dispatches[requestId];
  },

  /** Dispatches that still owe a decision or a delivery, oldest first. */
  async open(): Promise<DispatchRecord[]> {
    const current = await getServerRecords().get(KEY);
    return Object.values(parse(current).dispatches)
      .filter((r) => r.stage === 'queued' || r.stage === 'decided')
      .sort((a, b) => a.createdAt - b.createdAt);
  },
};
