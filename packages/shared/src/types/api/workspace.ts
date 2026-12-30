// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Workspace API wire types & schemas.
 *
 * The workspace endpoints describe the server's storage mode and let the
 * client (in free mode) point the server at an absolute path. Per
 * docs/architecture/api-design.md: schemas are the single source of truth, types
 * derived via `z.infer`.
 *
 * Errors use the shared {@link ApiErrorBody} envelope with HTTP status
 * codes (4xx / 5xx) — there is no in-body `ok` discriminator on the
 * error path. The only place a `{ ok }` shape appears is `PickFolderResult`,
 * which uses it for *business* outcomes ("cancelled" / "no-picker") that
 * are returned with HTTP 200.
 */

import { z } from 'zod';

import { workspaceRoleSchema } from './identity.js';

const maintenancePolicy = z
  .strictObject({
    conversations: z.boolean(),
    attachments: z.boolean(),
    conversationDays: z.number().int().min(0).max(3650),
    attachmentDays: z.number().int().min(1).max(3650),
    retentionDays: z.number().int().min(1).max(3650).nullable(),
  })
  .refine((value) => value.conversations || value.attachments);
const maintenanceTally = z.object({ count: z.number(), bytes: z.number() });
const maintenanceResult = z.object({
  completed: z.number(),
  skipped: z.number(),
  failed: z.number(),
  bytes: z.number(),
});
export const historyResultSchema = maintenanceResult.extend({
  at: z.number(),
  mode: z.enum(['archive', 'delete']),
  preview: z.boolean().optional(),
  conversations: maintenanceResult.optional(),
  attachments: maintenanceResult.optional(),
  restored: maintenanceTally.optional(),
  expired: maintenanceTally.optional(),
  failureReason: z
    .enum(['archiveLink', 'archiveDirectory', 'interrupted'])
    .optional(),
});
export type HistoryResult = z.infer<typeof historyResultSchema>;
const historyTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const historySettingsSchema = z.object({
  policy: maintenancePolicy.optional(),
  attachmentsAvailable: z.boolean().optional(),
  stage: z.enum(['conversations', 'attachments', 'expiry']).optional(),
  legacySweep: z.enum(['off', 'on', 'report']).optional(),
  revision: z.string(),
  enabled: z.boolean(),
  time: historyTime,
  mode: z.enum(['archive', 'delete']),
  directory: z.string().nullable(),
  last: historyResultSchema.nullable(),
  running: z.boolean(),
  zone: z.string(),
});
export type HistorySettings = z.infer<typeof historySettingsSchema>;
export const historyActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('scan'), revision: z.string() }),
  z
    .strictObject({
      action: z.literal('configure'),
      revision: z.string(),
      policy: maintenancePolicy,
      confirmed: z.literal(true).optional(),
    })
    .refine(
      (action) => action.policy.retentionDays === null || action.confirmed,
    ),
  z.strictObject({ action: z.literal('run'), revision: z.string() }),
  z.strictObject({ action: z.literal('archive'), revision: z.string() }),
  z.strictObject({
    action: z.literal('delete'),
    confirmed: z.literal(true),
    attachments: z.literal(true).optional(),
    revision: z.string(),
  }),
  z.strictObject({
    action: z.literal('schedule'),
    enabled: z.boolean(),
    time: historyTime,
    revision: z.string(),
  }),
]);
export type HistoryAction = z.infer<typeof historyActionSchema>;

export const workspaceModeSchema = z.enum(['free', 'managed']);
export type WorkspaceMode = z.infer<typeof workspaceModeSchema>;

export const workspaceCapabilitiesSchema = z.object({
  /** Whether the user is allowed to change workspace at runtime. */
  canChangeWorkspace: z.boolean(),
  /** Whether the server can show a native folder picker. */
  nativePicker: z.boolean(),
  /** The owner can maintain Disk history even when the Workspace is locked. */
  conversationMaintenance: z.boolean().optional(),
  /**
   * Whether Workspaces are switched and created by name rather than by
   * folder: each signed-in person has their own (Bubble mode). Absent from
   * older servers.
   */
  namedWorkspaces: z.boolean().optional(),
  /**
   * With `namedWorkspaces`: whether the caller may also open a folder on the
   * Server as a Workspace, by path. Only where Workspaces are Disk folders.
   */
  folderWorkspaces: z.boolean().optional(),
  /**
   * Whether the caller may create and import Spaces at the top of the current
   * Workspace. Absent means yes: a local caller, or an older server.
   */
  canCreateSpaces: z.boolean().optional(),
});
export type WorkspaceCapabilities = z.infer<typeof workspaceCapabilitiesSchema>;

export const workspaceInfoSchema = z.object({
  mode: workspaceModeSchema,
  configured: z.boolean(),
  /** Stable Workspace identity, or null before configuration. */
  workspaceId: z.string().uuid().nullable(),
  /** The active Workspace's Disk folder; null where Workspaces have none. */
  path: z.string().nullable(),
  /** Persisted display label (defaults to the active path basename), or null. */
  name: z.string().nullable(),
  /**
   * A folder on the Server the first-run guide may offer as the Home folder:
   * `Huabu` in the Server user's home directory, or `Huabu 2`, `Huabu 3`, …
   * when that name is taken by something that is not a Home folder. Sent only
   * while no Workspace is configured and the caller chooses one by path;
   * `null` when the Server has no writable home directory to suggest. Absent
   * from older servers.
   */
  suggestedPath: z.string().nullable().optional(),
  capabilities: workspaceCapabilitiesSchema,
});
export type WorkspaceInfo = z.infer<typeof workspaceInfoSchema>;

/** One Workspace exposed by the plural management API. */
export const workspaceDescriptorSchema = z.object({
  workspaceId: z.string().uuid(),
  name: z.string().min(1),
  /** Disk folder, where Workspaces have one; hidden for managed deployments. */
  path: z.string().nullable(),
  active: z.boolean(),
  /**
   * Whether the caller may rename or unregister this Workspace: a Bubble
   * person with manage access to it, or a local caller on the Server's own
   * machine outside managed mode. Sent by the list, get and rename routes;
   * absent elsewhere and from older servers, where it should be read as no.
   */
  canManage: z.boolean().optional(),
  /**
   * The caller's role in this Workspace, read from the access they actually
   * have there: `owner` may also manage it, `editor` may add and change
   * Spaces, `viewer` may only read them. An administrator may manage every
   * Workspace, so is `owner` of each. `null` means no role in the Workspace
   * itself: the caller enters it only for Spaces shared with them one by one.
   *
   * Sent by the list and get routes in Bubble mode, where each person's access
   * is decided per Workspace. Absent for a local caller, who has no roles
   * (local SQLite and Disk storage), and from older servers; clients show no
   * role then.
   */
  role: workspaceRoleSchema.nullable().optional(),
  /**
   * True when this is another person's Workspace that the caller reaches only
   * as the deployment's administrator: someone else holds a role in it, and
   * the caller holds no role there and no Space shared with them in it. The
   * Server's default Workspace stays unmarked even when shared. A marked
   * Workspace's `role` is still `owner`, since an administrator may manage
   * it. The quick switch hides marked Workspaces unless one is current.
   *
   * Sent by the list and get routes in Bubble mode. Absent for a local caller
   * and from older servers; read it as false then.
   */
  adminAccessOnly: z.boolean().optional(),
  /**
   * How many Spaces the caller may open in this Workspace: every Space,
   * nested ones included, that `GET /api/canvas` would list there.
   *
   * Sent by the list and get routes where Workspaces are SQL rows (local
   * SQLite or Postgres structured storage). Absent where Workspaces are Disk
   * folders, since counting would open every folder; when that Workspace could
   * not be read just now; and from older servers. Clients show no count then.
   */
  spaceCount: z.number().int().nonnegative().optional(),
});
export type WorkspaceDescriptor = z.infer<typeof workspaceDescriptorSchema>;

/**
 * Body for `POST /api/workspaces`.
 *
 * `path` adopts a Disk folder, for a local caller or any Bubble user; storage
 * without Workspace folders refuses it. `name` alone creates a Workspace for
 * any Bubble user when `capabilities.namedWorkspaces` is true, or for a local
 * SQL backend.
 * The server validates the required form using the caller and storage profile.
 */
export const workspaceCreateSchema = z.object({
  path: z.string().min(1, 'Workspace path is required').optional(),
  name: z.string().trim().min(1, 'Workspace name is required').optional(),
});
export type WorkspaceCreateRequest = z.infer<typeof workspaceCreateSchema>;

/** Body for `PATCH /api/workspaces/:workspaceId`. */
export const workspaceRenameSchema = z.object({
  name: z.string().trim().min(1, 'Workspace name is required'),
});
export type WorkspaceRenameRequest = z.infer<typeof workspaceRenameSchema>;

/**
 * Result of `POST /api/workspace/pick-folder`.
 *
 * Returns a discriminated result rather than an HTTP error for the two
 * "expected non-success" business outcomes:
 *   - `{ ok: false, reason: 'cancelled' }` — user dismissed the dialog
 *   - `{ ok: false, reason: 'no-picker' }` — server is headless; the
 *     caller should fall back to a text-input UI.
 *
 * Genuine failures (managed mode, non-localhost, etc.) come back as
 * normal HTTP 4xx with an {@link ApiErrorBody}.
 */
export type PickFolderResult =
  | { ok: true; path: string }
  | { ok: false; reason: 'cancelled' | 'no-picker' };

/**
 * `ApiErrorBody.code` values of a failed `PUT /api/workspace` that say why
 * the folder could not be opened, so the client can explain it in its own
 * words. Failures without one of these carry only the Server's message.
 */
export const WORKSPACE_PATH_ERROR_CODES = [
  /** The Server may not create, read or write the folder. */
  'WORKSPACE_PATH_NOT_WRITABLE',
  /** The path, or one of its parents, is a file rather than a folder. */
  'WORKSPACE_PATH_NOT_A_FOLDER',
  /** A parent of the path does not exist, such as a drive that is not attached. */
  'WORKSPACE_PATH_UNAVAILABLE',
  /** The path is not an absolute path on the Server. */
  'WORKSPACE_PATH_NOT_ABSOLUTE',
] as const;
export type WorkspacePathErrorCode =
  (typeof WORKSPACE_PATH_ERROR_CODES)[number];

/** Body for `PUT /api/workspace`. */
export const workspacePathSchema = z.object({
  path: z.string().min(1, 'Workspace path is required'),
});
export type WorkspacePathRequest = z.infer<typeof workspacePathSchema>;

/** Body for `POST /api/workspace/validate-path`. */
export const validatePathSchema = z.object({
  path: z.string().min(1, 'Path is required'),
});
export type ValidatePathRequest = z.infer<typeof validatePathSchema>;

/** Response for `POST /api/workspace/validate-path`. */
export interface ValidatePathResponse {
  path: string;
  exists: boolean;
}
