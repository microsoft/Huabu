// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Where the Space Assistant's dispatches are kept: one row (or file) each,
 * in the Space they were sent in.
 *
 * Built on the Space extension substrate (`SpaceHandle.extension`), which is
 * what that member is for: a place that belongs to one Space and is destroyed
 * with it. Each backend gets the store its own shape wants, as the other
 * owners of an extension do:
 *
 * - Disk: one JSON file per dispatch in the namespace's directory. A change
 *   rewrites that file alone, atomically.
 * - SQLite and Postgres: one row per dispatch in a table that references the
 *   Space's extension row with `ON DELETE CASCADE`, indexed by
 *   `(workspace_id, stage)` so what still owes work is one indexed query.
 *
 * The ledger knows nothing about what a dispatch says. A row is the stored
 * JSON plus the few columns a query needs. Keeping the record's shape, the
 * big fields and the retention out of here is what lets three backends stay
 * this small.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';

import { atomicWriteText, resolveDirectChildPath } from '../../../utils/fs.js';
import { createKeyedMutex } from '../../../utils/keyed-mutex.js';
import { getLogger } from '../../../utils/logger.js';

import type { SpaceHandle } from '../../storage/ports/structured.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Pool } from 'pg';

const log = getLogger('space-dispatch-ledger');

export const DISPATCH_NAMESPACE = 'huabu.spacedispatch';

/** What a query needs of a dispatch, beside the stored JSON. */
export interface LedgerRow {
  readonly requestId: string;
  readonly canvasId: string;
  readonly workspaceId: string;
  /** A dispatch that still owes a decision or a delivery. */
  readonly open: boolean;
  readonly createdAt: number;
  readonly json: string;
}

/** One Space's place for dispatches. `null` from `of` when the Space is gone. */
export interface SpaceLedger {
  /** Add a row unless the request id is already there; says which happened. */
  insert(row: LedgerRow): Promise<{ row: LedgerRow; created: boolean }>;
  read(requestId: string): Promise<LedgerRow | undefined>;
  /**
   * Change one row in place, atomically. `edit` sees the stored row and
   * returns its replacement; returning `undefined` leaves it as it was.
   * Resolves to the row now stored, or `undefined` when there is none.
   */
  modify(
    requestId: string,
    edit: (row: LedgerRow) => LedgerRow | undefined,
  ): Promise<LedgerRow | undefined>;
  /** Every row of the Space, oldest first. */
  list(): Promise<LedgerRow[]>;
  remove(requestIds: readonly string[]): Promise<void>;
}

// ─── Disk ────────────────────────────────────────────────────────────────────

const serializeFile = createKeyedMutex();

/** The file of a request id. Ids are arbitrary strings, so the name is their digest. */
function fileOf(directory: string, requestId: string): string {
  const digest = createHash('sha256').update(requestId).digest('hex');
  return resolveDirectChildPath(directory, `${digest}.json`);
}

async function readFileRow(file: string): Promise<LedgerRow | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stored = JSON.parse(text) as LedgerRow;
    if (
      typeof stored.requestId !== 'string' ||
      typeof stored.canvasId !== 'string' ||
      typeof stored.workspaceId !== 'string' ||
      typeof stored.open !== 'boolean' ||
      typeof stored.createdAt !== 'number' ||
      typeof stored.json !== 'string'
    )
      throw new Error('Not a dispatch file');
    return stored;
  } catch (error) {
    // A file that cannot be read is not delivered; it must not stop the others.
    log.error({ err: error, file }, 'Dropped an unreadable dispatch file');
    return undefined;
  }
}

function diskLedger(directory: string): SpaceLedger {
  const write = (row: LedgerRow): void =>
    atomicWriteText(fileOf(directory, row.requestId), JSON.stringify(row));
  return {
    insert: (row) =>
      serializeFile(fileOf(directory, row.requestId), async () => {
        const existing = await readFileRow(fileOf(directory, row.requestId));
        if (existing) return { row: existing, created: false };
        write(row);
        return { row, created: true };
      }),
    read: (requestId) => readFileRow(fileOf(directory, requestId)),
    modify: (requestId, edit) =>
      serializeFile(fileOf(directory, requestId), async () => {
        const current = await readFileRow(fileOf(directory, requestId));
        if (!current) return undefined;
        const next = edit(current);
        if (!next) return current;
        write(next);
        return next;
      }),
    list: async () => {
      let names: string[];
      try {
        names = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const rows: LedgerRow[] = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const row = await readFileRow(resolveDirectChildPath(directory, name));
        if (row) rows.push(row);
      }
      return rows.sort((a, b) => a.createdAt - b.createdAt);
    },
    remove: async (requestIds) => {
      for (const requestId of requestIds)
        await serializeFile(fileOf(directory, requestId), () =>
          rm(fileOf(directory, requestId), { force: true }),
        );
    },
  };
}

// ─── SQL ─────────────────────────────────────────────────────────────────────

const TABLE = 'huabu_space_dispatches';
const schema = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    extension_id INTEGER NOT NULL
      REFERENCES space_extensions(extension_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    canvas_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    is_open INTEGER NOT NULL,
    created_at DOUBLE PRECISION NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (extension_id, request_id)
  )`;
const openIndex = `
  CREATE INDEX IF NOT EXISTS ${TABLE}_open
    ON ${TABLE} (workspace_id, is_open, created_at)`;

interface SqlRow {
  request_id: string;
  canvas_id: string;
  workspace_id: string;
  is_open: number;
  created_at: number;
  record: string;
}

const fromSql = (row: SqlRow): LedgerRow => ({
  requestId: row.request_id,
  canvasId: row.canvas_id,
  workspaceId: row.workspace_id,
  open: Number(row.is_open) === 1,
  createdAt: Number(row.created_at),
  json: row.record,
});

const COLUMNS =
  'request_id, canvas_id, workspace_id, is_open, created_at, record';
const sqliteReady = new WeakSet<DatabaseSync>();
const postgresReady = new WeakSet<Pool>();
const postgresSetup = new WeakMap<Pool, Promise<void>>();

function prepareSqlite(database: DatabaseSync): void {
  if (sqliteReady.has(database)) return;
  database.exec(schema);
  database.exec(openIndex);
  sqliteReady.add(database);
}

async function preparePostgres(database: Pool): Promise<void> {
  if (postgresReady.has(database)) return;
  let pending = postgresSetup.get(database);
  if (!pending) {
    pending = (async () => {
      await database.query(schema);
      await database.query(openIndex);
      postgresReady.add(database);
    })().finally(() => postgresSetup.delete(database));
    postgresSetup.set(database, pending);
  }
  await pending;
}

function sqliteLedger(
  database: DatabaseSync,
  extensionId: number,
): SpaceLedger {
  const select = (requestId: string) =>
    database
      .prepare(
        `SELECT ${COLUMNS} FROM ${TABLE} WHERE extension_id = ? AND request_id = ?`,
      )
      .get(extensionId, requestId) as SqlRow | undefined;
  const replace = (row: LedgerRow) =>
    database
      .prepare(
        `UPDATE ${TABLE} SET is_open = ?, record = ?
         WHERE extension_id = ? AND request_id = ?`,
      )
      .run(row.open ? 1 : 0, row.json, extensionId, row.requestId);
  // DatabaseSync is synchronous: nothing else runs between a read and its write.
  return {
    insert: async (row) => {
      const existing = select(row.requestId);
      if (existing) return { row: fromSql(existing), created: false };
      database
        .prepare(
          `INSERT INTO ${TABLE} (extension_id, ${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          extensionId,
          row.requestId,
          row.canvasId,
          row.workspaceId,
          row.open ? 1 : 0,
          row.createdAt,
          row.json,
        );
      return { row, created: true };
    },
    read: async (requestId) => {
      const found = select(requestId);
      return found ? fromSql(found) : undefined;
    },
    modify: async (requestId, edit) => {
      const found = select(requestId);
      if (!found) return undefined;
      const current = fromSql(found);
      const next = edit(current);
      if (!next) return current;
      replace(next);
      return next;
    },
    list: async () =>
      (
        database
          .prepare(
            `SELECT ${COLUMNS} FROM ${TABLE} WHERE extension_id = ? ORDER BY created_at`,
          )
          .all(extensionId) as unknown as SqlRow[]
      ).map(fromSql),
    remove: async (requestIds) => {
      for (const requestId of requestIds)
        database
          .prepare(
            `DELETE FROM ${TABLE} WHERE extension_id = ? AND request_id = ?`,
          )
          .run(extensionId, requestId);
    },
  };
}

function postgresLedger(database: Pool, extensionId: number): SpaceLedger {
  const read = async (requestId: string) =>
    (
      await database.query<SqlRow>(
        `SELECT ${COLUMNS} FROM ${TABLE} WHERE extension_id = $1 AND request_id = $2`,
        [extensionId, requestId],
      )
    ).rows[0];
  return {
    insert: async (row) => {
      const inserted = await database.query(
        `INSERT INTO ${TABLE} (extension_id, ${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (extension_id, request_id) DO NOTHING`,
        [
          extensionId,
          row.requestId,
          row.canvasId,
          row.workspaceId,
          row.open ? 1 : 0,
          row.createdAt,
          row.json,
        ],
      );
      if (inserted.rowCount === 1) return { row, created: true };
      const existing = await read(row.requestId);
      if (!existing) throw new Error('A dispatch vanished while being added');
      return { row: fromSql(existing), created: false };
    },
    read: async (requestId) => {
      const found = await read(requestId);
      return found ? fromSql(found) : undefined;
    },
    modify: async (requestId, edit) => {
      const client = await database.connect();
      try {
        await client.query('BEGIN');
        // The row is held until the change is written, so two changes to one
        // dispatch never both start from the same stored state.
        const found = (
          await client.query<SqlRow>(
            `SELECT ${COLUMNS} FROM ${TABLE}
             WHERE extension_id = $1 AND request_id = $2 FOR UPDATE`,
            [extensionId, requestId],
          )
        ).rows[0];
        if (!found) {
          await client.query('ROLLBACK');
          return undefined;
        }
        const current = fromSql(found);
        const next = edit(current);
        if (next)
          await client.query(
            `UPDATE ${TABLE} SET is_open = $1, record = $2
             WHERE extension_id = $3 AND request_id = $4`,
            [next.open ? 1 : 0, next.json, extensionId, requestId],
          );
        await client.query('COMMIT');
        return next ?? current;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    list: async () =>
      (
        await database.query<SqlRow>(
          `SELECT ${COLUMNS} FROM ${TABLE} WHERE extension_id = $1 ORDER BY created_at`,
          [extensionId],
        )
      ).rows.map(fromSql),
    remove: async (requestIds) => {
      if (requestIds.length === 0) return;
      await database.query(
        `DELETE FROM ${TABLE} WHERE extension_id = $1 AND request_id = ANY($2::text[])`,
        [extensionId, [...requestIds]],
      );
    },
  };
}

// ─── Reaching a Space's ledger ───────────────────────────────────────────────

/**
 * The ledger of one Space. With `write` false nothing is created: a Space
 * that never had a dispatch has no ledger, and `undefined` says so.
 * `undefined` too for a Space that does not exist.
 */
export async function ledgerOf(
  handle: Pick<SpaceHandle, 'extension'>,
  write: boolean,
): Promise<SpaceLedger | undefined> {
  const substrate = await handle.extension(DISPATCH_NAMESPACE, !write);
  if (!substrate) return undefined;
  if (substrate.kind === 'disk') {
    if (!write && !existsSync(substrate.directory)) return undefined;
    return diskLedger(substrate.directory);
  }
  if (substrate.kind === 'sqlite') {
    if (write) prepareSqlite(substrate.database);
    else if (!sqliteHasTable(substrate.database)) return undefined;
    return sqliteLedger(substrate.database, substrate.extensionId);
  }
  if (write) await preparePostgres(substrate.database);
  else if (!(await postgresHasTable(substrate.database))) return undefined;
  return postgresLedger(substrate.database, substrate.extensionId);
}

function sqliteHasTable(database: DatabaseSync): boolean {
  return (
    sqliteReady.has(database) ||
    database
      .prepare('SELECT 1 FROM sqlite_schema WHERE name = ?')
      .get(TABLE) !== undefined
  );
}

async function postgresHasTable(database: Pool): Promise<boolean> {
  if (postgresReady.has(database)) return true;
  const check = await database.query<{ relation: string | null }>(
    'SELECT to_regclass($1) AS relation',
    [TABLE],
  );
  if (!check.rows[0]?.relation) return false;
  postgresReady.add(database);
  return true;
}

/**
 * The rows of one Workspace that match, from all its Spaces.
 *
 * A SQL backend answers with one indexed query, however many Spaces there
 * are; any Space's substrate reaches the connection, so the first one that
 * has a ledger is used. Disk has no table to ask: it looks in each Space's
 * own directory, which costs a directory check per Space that never had a
 * dispatch.
 */
export async function listWorkspaceRows(
  handles: readonly Pick<SpaceHandle, 'extension' | 'canvasId'>[],
  workspaceId: string,
  options: { readonly openOnly: boolean },
): Promise<LedgerRow[]> {
  const found: LedgerRow[] = [];
  const keep = (row: LedgerRow) => !options.openOnly || row.open;
  for (const handle of handles) {
    const substrate = await handle.extension(DISPATCH_NAMESPACE, true);
    if (!substrate) continue;
    if (substrate.kind === 'disk') {
      const ledger = await ledgerOf(handle, false);
      for (const row of (await ledger?.list()) ?? [])
        if (row.workspaceId === workspaceId && keep(row)) found.push(row);
      continue;
    }
    // One query for the whole Workspace: every ledger is in this connection.
    if (substrate.kind === 'sqlite') {
      if (!sqliteHasTable(substrate.database)) return found;
      const rows = substrate.database
        .prepare(
          `SELECT ${COLUMNS} FROM ${TABLE} WHERE workspace_id = ?
           ${options.openOnly ? 'AND is_open = 1' : ''} ORDER BY created_at`,
        )
        .all(workspaceId) as unknown as SqlRow[];
      return rows.map((row) => fromSql(row));
    }
    if (!(await postgresHasTable(substrate.database))) return found;
    const result = await substrate.database.query<SqlRow>(
      `SELECT ${COLUMNS} FROM ${TABLE} WHERE workspace_id = $1
       ${options.openOnly ? 'AND is_open = 1' : ''} ORDER BY created_at`,
      [workspaceId],
    );
    return result.rows.map(fromSql);
  }
  return found;
}
