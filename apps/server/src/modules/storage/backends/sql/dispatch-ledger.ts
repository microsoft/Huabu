// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Where the Space Assistant's dispatches are kept: one database row each.
 *
 * The queue changes often, and one dispatch changes alone, so it is a table
 * with a row per dispatch rather than a document: a change reads and writes
 * that row only, and what still owes work is one indexed query. Every
 * structured backend gets the same table and the same SQL:
 *
 * - SQLite and PostgreSQL: the table sits in the backend's own database, which
 *   an owner reaches through the Space extension substrate, as the other
 *   owners of an extension do.
 * - Disk: a dedicated SQLite file in the Server's data directory
 *   (`storage/disk/space-dispatches.sqlite`, named in `backends/disk/data-dir.ts`),
 *   opened for the length of one operation. A Disk Workspace is a folder a
 *   person may copy or move, and a queue of messages on their way does not
 *   travel with it.
 *
 * The key is `(workspace_id, canvas_id, request_id)`: the Workspace, the
 * Space and the id the page chose within it. The ledger knows nothing about
 * what a dispatch says; a row is the stored JSON plus the few columns a query
 * needs, so the record's shape, its large fields and its retention are the
 * owner's.
 *
 * No foreign key ties a row to its Space: Disk has no database to hold one.
 * The owner removes the rows of a Space that is gone (`listSpace`, `remove`).
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { diskSpaceDispatchesPath } from '../disk/data-dir.js';

import type { StructuredStore } from '../../ports/structured.js';
import type { Pool } from 'pg';

/** A dispatch as a row: the key, what queries need, and the stored JSON. */
export interface DispatchRow {
  readonly workspaceId: string;
  readonly canvasId: string;
  readonly requestId: string;
  /** A dispatch that still owes a decision or a delivery. */
  readonly open: boolean;
  readonly createdAt: number;
  readonly json: string;
}

export interface DispatchKey {
  readonly workspaceId: string;
  readonly canvasId: string;
  readonly requestId: string;
}

export const DISPATCH_EXTENSION = 'huabu.spacedispatch';

const TABLE = 'huabu_space_dispatches';
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${TABLE} (
    workspace_id TEXT NOT NULL,
    canvas_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    is_open INTEGER NOT NULL,
    created_at DOUBLE PRECISION NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (workspace_id, canvas_id, request_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ${TABLE}_open
    ON ${TABLE} (workspace_id, is_open, created_at)`,
] as const;
const COLUMNS =
  'workspace_id, canvas_id, request_id, is_open, created_at, record';

interface SqlRow {
  workspace_id: string;
  canvas_id: string;
  request_id: string;
  is_open: number;
  created_at: number;
  record: string;
}

const fromSql = (row: SqlRow): DispatchRow => ({
  workspaceId: row.workspace_id,
  canvasId: row.canvas_id,
  requestId: row.request_id,
  open: Number(row.is_open) === 1,
  createdAt: Number(row.created_at),
  json: row.record,
});

/** The one thing the two engines differ in: how a statement runs. `?` marks a parameter. */
interface Engine {
  all(sql: string, params: readonly unknown[]): Promise<SqlRow[]>;
  /** Resolves to the number of rows the statement changed. */
  run(sql: string, params: readonly unknown[]): Promise<number>;
}

// ─── SQLite (the backend's own database, or the Disk file) ───────────────────

function sqliteEngine(database: DatabaseSync): Engine {
  return {
    all: async (sql, params) =>
      database.prepare(sql).all(...(params as never[])) as unknown as SqlRow[],
    run: async (sql, params) =>
      Number(database.prepare(sql).run(...(params as never[])).changes),
  };
}

// ─── PostgreSQL ──────────────────────────────────────────────────────────────

const numbered = (sql: string): string => {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
};

function postgresEngine(pool: Pool): Engine {
  return {
    all: async (sql, params) =>
      (await pool.query<SqlRow>(numbered(sql), [...params])).rows,
    run: async (sql, params) =>
      (await pool.query(numbered(sql), [...params])).rowCount ?? 0,
  };
}

// ─── Reaching an engine ──────────────────────────────────────────────────────

const preparedSqlite = new WeakSet<DatabaseSync>();
const preparedPostgres = new WeakSet<Pool>();
const postgresSetup = new WeakMap<Pool, Promise<void>>();

function prepareSqlite(database: DatabaseSync): void {
  if (preparedSqlite.has(database)) return;
  for (const statement of SCHEMA) database.exec(statement);
  preparedSqlite.add(database);
}

async function preparePostgres(pool: Pool): Promise<void> {
  if (preparedPostgres.has(pool)) return;
  let pending = postgresSetup.get(pool);
  if (!pending) {
    pending = (async () => {
      for (const statement of SCHEMA) await pool.query(statement);
      preparedPostgres.add(pool);
    })().finally(() => postgresSetup.delete(pool));
    postgresSetup.set(pool, pending);
  }
  await pending;
}

/**
 * Run `work` against the table. A SQL backend's connection is reached through
 * a Space's extension substrate: `canvasId` names the Space, or any Space of
 * the Workspace will do when it is left out. Disk needs neither. Resolves to
 * `fallback` when there is no Space to reach a connection by.
 */
/** The Space a Workspace's connection was last reached through, so a read does not look for one. */
const anchors = new Map<string, string>();

/**
 * Run `work` against the table. A SQL backend's connection is reached through
 * a Space's extension substrate. Writes create the namespace of the Space they
 * are for; reads only use one that exists (`existingOnly`), so a read takes no
 * write lock: a Space's own rows are read through that Space, and a Workspace's
 * rows through any Space of it that has a namespace, found once and kept.
 * Disk needs none of this. Resolves to `fallback` when there is no Space to
 * reach a connection by.
 */
async function withEngine<T>(
  store: Pick<StructuredStore, 'kind' | 'space' | 'spaces'>,
  target: { canvasId: string; write: boolean } | { workspaceId: string },
  fallback: T,
  work: (engine: Engine) => Promise<T>,
): Promise<T> {
  if (store.kind === 'disk') {
    const file = diskSpaceDispatchesPath();
    mkdirSync(path.dirname(file), { recursive: true });
    // A connection of its own for every operation: nothing to close at shutdown.
    const database = new DatabaseSync(file);
    try {
      database.exec('PRAGMA busy_timeout = 5000');
      for (const statement of SCHEMA) database.exec(statement);
      return await work(sqliteEngine(database));
    } finally {
      database.close();
    }
  }
  const substrate =
    'canvasId' in target
      ? await store
          .space(target.canvasId)
          .extension(DISPATCH_EXTENSION, !target.write)
      : await workspaceSubstrate(store, target.workspaceId);
  if (!substrate) return fallback;
  if (substrate.kind === 'postgres') {
    await preparePostgres(substrate.database);
    return work(postgresEngine(substrate.database));
  }
  if (substrate.kind === 'sqlite') {
    prepareSqlite(substrate.database);
    return work(sqliteEngine(substrate.database));
  }
  return fallback;
}

async function workspaceSubstrate(
  store: Pick<StructuredStore, 'space' | 'spaces'>,
  workspaceId: string,
) {
  const known = anchors.get(workspaceId);
  if (known !== undefined) {
    const found = await store.space(known).extension(DISPATCH_EXTENSION, true);
    if (found) return found;
    anchors.delete(workspaceId);
  }
  // None known (a restart, or its Space is gone): the first Space that has a namespace will do.
  for (const canvasId of await store.spaces().listIds()) {
    const found = await store
      .space(canvasId)
      .extension(DISPATCH_EXTENSION, true);
    if (!found) continue;
    anchors.set(workspaceId, canvasId);
    return found;
  }
  return null;
}

// ─── The ledger ──────────────────────────────────────────────────────────────

const where = 'workspace_id = ? AND canvas_id = ? AND request_id = ?';
const keyParams = (key: DispatchKey) =>
  [key.workspaceId, key.canvasId, key.requestId] as const;

/** How many times a change that lost a race is tried again before it is given up. */
const MAX_TRIES = 20;

/** The ledger on the structured store in use. */
export function createDispatchLedger(
  store: Pick<StructuredStore, 'kind' | 'space' | 'spaces'>,
) {
  return {
    /** Add a row unless the key is already there; says which happened. */
    async insert(
      row: DispatchRow,
    ): Promise<{ row: DispatchRow; created: boolean }> {
      const result = await withEngine(
        store,
        { canvasId: row.canvasId, write: true },
        undefined,
        async (engine) => {
          const added = await engine.run(
            `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, canvas_id, request_id) DO NOTHING`,
            [
              row.workspaceId,
              row.canvasId,
              row.requestId,
              row.open ? 1 : 0,
              row.createdAt,
              row.json,
            ],
          );
          if (added === 1) return { row, created: true };
          const existing = (
            await engine.all(`SELECT ${COLUMNS} FROM ${TABLE} WHERE ${where}`, [
              ...keyParams(row),
            ])
          )[0];
          if (!existing)
            throw new Error('A dispatch vanished while being added');
          return { row: fromSql(existing), created: false };
        },
      );
      if (!result) throw new Error(`Space ${row.canvasId} does not exist`);
      // This Space has the namespace now: a read of the Workspace can go through it.
      anchors.set(row.workspaceId, row.canvasId);
      return result;
    },

    async read(key: DispatchKey): Promise<DispatchRow | undefined> {
      return withEngine(
        store,
        { canvasId: key.canvasId, write: false },
        undefined,
        async (engine) => {
          const found = (
            await engine.all(`SELECT ${COLUMNS} FROM ${TABLE} WHERE ${where}`, [
              ...keyParams(key),
            ])
          )[0];
          return found ? fromSql(found) : undefined;
        },
      );
    },

    /**
     * Change one row in place, atomically. `edit` sees the stored row and
     * returns its replacement; `undefined` leaves it as it was. Resolves to the
     * row now stored, or `undefined` when there is none.
     *
     * The write names the stored text it was made from and is applied only if
     * the row still holds it: a change made meanwhile is read again and `edit`
     * runs on it, so two changes to one dispatch are both kept. The same two
     * statements run on every engine, with no lock held between them.
     */
    async modify(
      key: DispatchKey,
      edit: (row: DispatchRow) => DispatchRow | undefined,
    ): Promise<DispatchRow | undefined> {
      return withEngine(
        store,
        { canvasId: key.canvasId, write: false },
        undefined,
        async (engine) => {
          for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
            const found = (
              await engine.all(
                `SELECT ${COLUMNS} FROM ${TABLE} WHERE ${where}`,
                [...keyParams(key)],
              )
            )[0];
            if (!found) return undefined;
            const current = fromSql(found);
            const next = edit(current);
            if (!next) return current;
            const changed = await engine.run(
              `UPDATE ${TABLE} SET is_open = ?, record = ? WHERE ${where} AND record = ?`,
              [next.open ? 1 : 0, next.json, ...keyParams(key), current.json],
            );
            if (changed === 1) return next;
          }
          throw new Error('A dispatch kept changing under an update');
        },
      );
    },

    /** Every row of one Space, oldest first. */
    async listSpace(
      workspaceId: string,
      canvasId: string,
    ): Promise<DispatchRow[]> {
      return withEngine(store, { canvasId, write: false }, [], async (engine) =>
        (
          await engine.all(
            `SELECT ${COLUMNS} FROM ${TABLE}
           WHERE workspace_id = ? AND canvas_id = ? ORDER BY created_at, request_id`,
            [workspaceId, canvasId],
          )
        ).map(fromSql),
      );
    },

    /** The rows of one Workspace, across its Spaces, oldest first. */
    async listWorkspace(
      workspaceId: string,
      options: { readonly openOnly: boolean },
    ): Promise<DispatchRow[]> {
      return withEngine(store, { workspaceId }, [], async (engine) =>
        (
          await engine.all(
            `SELECT ${COLUMNS} FROM ${TABLE} WHERE workspace_id = ?
           ${options.openOnly ? 'AND is_open = 1' : ''} ORDER BY created_at, request_id`,
            [workspaceId],
          )
        ).map(fromSql),
      );
    },

    async remove(
      workspaceId: string,
      canvasId: string,
      requestIds: readonly string[],
    ): Promise<void> {
      if (requestIds.length === 0) return;
      await withEngine(store, { workspaceId }, undefined, async (engine) => {
        for (const requestId of requestIds)
          await engine.run(`DELETE FROM ${TABLE} WHERE ${where}`, [
            workspaceId,
            canvasId,
            requestId,
          ]);
      });
    },
  };
}

export type DispatchLedger = ReturnType<typeof createDispatchLedger>;
