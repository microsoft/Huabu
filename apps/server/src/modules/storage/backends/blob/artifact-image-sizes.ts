// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { imageSize } from 'image-size';

import { safeJoin } from '../../../../utils/fs.js';
import { createKeyedMutex } from '../../../../utils/keyed-mutex.js';
import { getLogger } from '../../../../utils/logger.js';
import { normalizeBlobName } from '../../ports/blob.js';

import type { BlobScope } from '../../ports/blob.js';
import type { SpaceHandle } from '../../ports/structured.js';
import type { ArtifactImageSize } from '@huabu/shared';
import type { Readable } from 'node:stream';
import type { Pool } from 'pg';

const log = getLogger('artifact-image-sizes');
const NAMESPACE = 'huabu.artifactimages';
const HEADER_BYTES = 256 * 1024;
const IMAGE_KEY = /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i;
const IMAGE_TYPES = new Set(['png', 'jpg', 'gif', 'webp', 'avif', 'bmp']);
const serializePublication = createKeyedMutex();

export function isImageArtifactKey(key: string): boolean {
  return IMAGE_KEY.test(key);
}

export function readImageSize(bytes: Buffer): ArtifactImageSize | null {
  try {
    const { type, width, height, orientation } = imageSize(
      bytes.subarray(0, HEADER_BYTES),
    );
    if (
      !type ||
      !IMAGE_TYPES.has(type) ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0
    )
      return null;
    return orientation !== undefined && orientation >= 5 && orientation <= 8
      ? { width: height, height: width }
      : { width, height };
  } catch {
    // Unknown, malformed, or header larger than the inspection budget.
    return null;
  }
}

async function withCapturedPrefix<T>(
  body: Readable,
  consume: (stream: Readable) => Promise<T>,
): Promise<{ result: T; size: ArtifactImageSize | null }> {
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  let length = 0;
  const stream = new Transform({
    transform(bytes: Buffer, _encoding, callback) {
      if (length < header.length)
        length += bytes.copy(header, length, 0, header.length - length);
      callback(null, bytes);
    },
  });
  const [consumed, transferred] = await Promise.allSettled([
    Promise.resolve()
      .then(() => consume(stream))
      // Abort the upstream pipeline even when the consumer fails before reading.
      .finally(() => stream.destroy()),
    pipeline(body, stream),
  ]);
  if (consumed.status === 'rejected') throw consumed.reason;
  if (transferred.status === 'rejected') throw transferred.reason;
  return {
    result: consumed.value,
    size: readImageSize(header.subarray(0, length)),
  };
}

/**
 * Collect the header during publication, not by opening the stored blob again.
 * The composition root holds Space write admission throughout the operation.
 */
export async function publishImageArtifact(
  handle: SpaceHandle,
  blobs: BlobScope,
  name: string,
  body: Buffer | Readable,
  workspaceKey: string,
) {
  if (!isImageArtifactKey(name)) return blobs.put(name, body);
  const key = normalizeBlobName(name);
  // Keep metadata publication in blob publication order for reused keys.
  return serializePublication(
    JSON.stringify([workspaceKey, handle.canvasId, key]),
    async () => {
      const { result: info, size } = Buffer.isBuffer(body)
        ? { result: await blobs.put(name, body), size: readImageSize(body) }
        : await withCapturedPrefix(body, (stream) => blobs.put(name, stream));
      try {
        await storeImageSize(handle, info.name, size);
      } catch (error) {
        log.warn(
          { err: error, canvasId: handle.canvasId, key: info.name },
          'Artifact published without updated image size',
        );
      }
      return info;
    },
  );
}

const table = 'huabu_artifact_image_sizes';
const schema = (foreignKey: string) => `
  CREATE TABLE IF NOT EXISTS ${table} (
    extension_id INTEGER NOT NULL ${foreignKey},
    artifact_key TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    PRIMARY KEY (extension_id, artifact_key)
  )`;
const fk = 'REFERENCES space_extensions(extension_id) ON DELETE CASCADE';
const sqliteReady = new WeakSet<DatabaseSync>();
const postgresReady = new WeakSet<Pool>();
const postgresSetup = new WeakMap<Pool, Promise<void>>();

async function ensurePostgresTable(db: Pool): Promise<void> {
  if (postgresReady.has(db)) return;
  let pending = postgresSetup.get(db);
  if (!pending) {
    pending = db.query(schema(fk)).then(() => {
      postgresReady.add(db);
    });
    postgresSetup.set(db, pending);
  }
  try {
    await pending;
  } finally {
    postgresSetup.delete(db);
  }
}

async function withStore<T>(
  handle: SpaceHandle,
  write: boolean,
  sqlite: (db: DatabaseSync, id: number) => T,
  postgres: (db: Pool, id: number) => Promise<T>,
): Promise<T | undefined> {
  const substrate = await handle.extension(NAMESPACE, !write);
  if (!substrate) return;
  if (substrate.kind === 'postgres') {
    if (write) await ensurePostgresTable(substrate.database);
    return postgres(substrate.database, substrate.extensionId);
  }
  if (substrate.kind === 'sqlite') {
    if (!sqliteReady.has(substrate.database)) {
      if (write) substrate.database.exec(schema(fk));
      else if (
        !substrate.database
          .prepare('SELECT 1 FROM sqlite_schema WHERE name = ?')
          .get(table)
      )
        return;
      sqliteReady.add(substrate.database);
    }
    return sqlite(substrate.database, substrate.extensionId);
  }
  const filename = safeJoin(substrate.directory, 'sizes.sqlite');
  if (!write && !existsSync(filename)) return;
  const db = new DatabaseSync(filename, { readOnly: !write });
  try {
    if (write) db.exec(schema(''));
    return sqlite(db, 0);
  } finally {
    db.close();
  }
}

const upsert = (params: string) => `
  INSERT INTO ${table} (extension_id, artifact_key, width, height)
  VALUES (${params})
  ON CONFLICT (extension_id, artifact_key) DO UPDATE SET
    width = excluded.width, height = excluded.height`;

async function storeImageSize(
  handle: SpaceHandle,
  key: string,
  size: ArtifactImageSize | null,
): Promise<void> {
  const values = [key, size?.width ?? 0, size?.height ?? 0] as const;
  await withStore(
    handle,
    true,
    (db, id) => {
      db.prepare(upsert('?, ?, ?, ?')).run(id, ...values);
    },
    async (db, id) => {
      await db.query(upsert('$1, $2, $3, $4'), [id, ...values]);
    },
  );
}

export async function lookupImageSizes(
  handle: SpaceHandle,
  keys: readonly string[],
): Promise<ReadonlyMap<string, ArtifactImageSize>> {
  if (keys.length === 0) return new Map();
  const select = `SELECT artifact_key, width, height FROM ${table} WHERE extension_id =`;
  const rows = await withStore(
    handle,
    false,
    (db, id) => {
      return db
        .prepare(
          `${select} ? AND artifact_key IN (SELECT value FROM json_each(?))`,
        )
        .all(id, JSON.stringify(keys));
    },
    async (db, id) => {
      // Old installations have no index until the first image is written.
      if (!postgresReady.has(db)) {
        const check = await db.query<{ relation: string | null }>(
          'SELECT to_regclass($1) AS relation',
          [table],
        );
        if (!check.rows[0]?.relation) return [];
        postgresReady.add(db);
      }
      return (
        await db.query<Record<string, unknown>>(
          `${select} $1 AND artifact_key = ANY($2::text[])`,
          [id, keys],
        )
      ).rows;
    },
  );
  const sizes = new Map<string, ArtifactImageSize>();
  for (const row of rows ?? []) {
    const { artifact_key: key, width, height } = row;
    if (
      typeof key === 'string' &&
      typeof width === 'number' &&
      width > 0 &&
      typeof height === 'number' &&
      height > 0
    )
      sizes.set(key, { width, height });
  }
  return sizes;
}

/** Offline repair reads one bounded range and can safely overwrite a prior result. */
export async function backfillArtifactImageSizes(
  handle: SpaceHandle,
  blobs: BlobScope,
  names: readonly string[],
): Promise<{ indexed: number; skipped: number }> {
  const keys = [...new Set(names)];
  if (keys.length > 100)
    throw new Error('Backfill accepts at most 100 artifact keys per run');
  let indexed = 0;
  for (const key of keys) {
    if (!isImageArtifactKey(key) || /[/\\\0]/.test(key)) continue;
    const opened = await blobs.open(key, { start: 0, end: HEADER_BYTES - 1 });
    if (!opened) continue;
    const { size } = await withCapturedPrefix(opened.body, async (stream) => {
      for await (const _ of stream) {
        /* drain the bounded range */
      }
    });
    await storeImageSize(handle, key, size);
    if (size) indexed++;
  }
  return { indexed, skipped: keys.length - indexed };
}
