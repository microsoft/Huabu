// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  decodeSpaceRow,
  SPACE_COLUMNS,
  stringifyJson,
  validateCanvasFile,
} from '../sql/codecs.js';

import type { PgExecutor } from './database.js';
import type { CanvasFile } from '../../../canvas/persistence-types.js';
import type { PersistedSpace } from '../sql/codecs.js';

/**
 * Read one ordinary Space, scoped to the Workspace that owns it.
 *
 * The Workspace predicate is not an optimization. `canvas_id` is unique across
 * the whole database, so without it a handle resolved in one Workspace would
 * answer for a Space in another — which is exactly the confusion the Disk
 * adapters prevent by binding to a workspace path. Historical `is_world = 1`
 * rows are excluded so retired World canvases behave as non-existent Spaces.
 */
export async function readSpaceRow(
  database: PgExecutor,
  workspaceId: string,
  canvasId: string,
): Promise<PersistedSpace | null> {
  const row = await database.get(
    `SELECT ${SPACE_COLUMNS}
       FROM spaces
       WHERE workspace_id = ? AND canvas_id = ? AND is_world = 0`,
    workspaceId,
    canvasId,
  );
  return row === undefined ? null : decodeSpaceRow(row);
}

/** Whether the named ordinary Space exists in this Workspace. */
export async function spaceRowExists(
  database: PgExecutor,
  workspaceId: string,
  canvasId: string,
): Promise<boolean> {
  return (
    (
      await database.get(
        `SELECT 1 AS present
         FROM spaces
         WHERE workspace_id = ? AND canvas_id = ? AND is_world = 0`,
        workspaceId,
        canvasId,
      )
    )?.['present'] === 1
  );
}

/** Collision keys already taken in one Workspace, for name allocation. */
export async function occupiedCollisionKeys(
  database: PgExecutor,
  workspaceId: string,
): Promise<string[]> {
  return (
    await database.all(
      'SELECT collision_key FROM spaces WHERE workspace_id = ?',
      workspaceId,
    )
  )
    .map((row) => row['collision_key'])
    .filter((value): value is string => typeof value === 'string');
}

export async function insertSpaceRow(
  database: PgExecutor,
  workspaceId: string,
  record: CanvasFile,
  collisionKey: string,
): Promise<void> {
  validateCanvasFile(record, record.canvasId);
  await database.run(
    `INSERT INTO spaces (
        canvas_id, workspace_id, title, collision_key, version, state_json,
        created_at, updated_at, is_world
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    record.canvasId,
    workspaceId,
    record.title,
    collisionKey,
    record.version,
    stringifyJson(record.state, `Space ${record.canvasId} state`),
    record.createdAt,
    record.updatedAt,
  );
}

export async function updateSpaceRow(
  database: PgExecutor,
  workspaceId: string,
  record: CanvasFile,
  expectedVersion: number,
): Promise<number> {
  validateCanvasFile(record, record.canvasId);
  const result = await database.run(
    `UPDATE spaces
       SET version = ?, state_json = ?, updated_at = ?
       WHERE workspace_id = ? AND canvas_id = ? AND version = ? AND is_world = 0`,
    record.version,
    stringifyJson(record.state, `Space ${record.canvasId} state`),
    record.updatedAt,
    workspaceId,
    record.canvasId,
    expectedVersion,
  );
  return Number(result.changes);
}
