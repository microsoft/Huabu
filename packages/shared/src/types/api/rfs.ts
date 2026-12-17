// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Remote File System (RFS) API — wire types.
 *
 * The RFS is the curl-native surface external agents use to reach back into a
 * canvas. It replaces the v1 node-CRUD reachback tool with a discoverable HTTP
 * surface under `/api/rfs/:canvasId`:
 *
 * - `GET  download/<id>` — fetch a node (`<nodeId>`) or stored artifact
 *   (`<artifactKey>`) by ID across all storage backends. Node metadata
 *   (including label and incident edges) rides along in ASCII-safe
 *   `X-Huabu-*` response headers (see {@link RFS_HEADERS}).
 * - `POST upload/<filename>` — store an artifact directly in the Space's
 *   artifact store and return `{ id, size }` (see {@link RfsUploadResponse}).
 * - `POST query` with `type: "SNAPSHOT_NODES"` — render image, sketch, or frame
 *   nodes into downloadable PNG artifacts without invoking the
 *   canvas-internal agent.
 * - `POST agent` — create one visible Agent Node and optionally start it.
 * - `POST agent/:threadId/prompt` — submit a turn to an existing Agent.
 * - `GET  skill` — pull the header-selected HTTP/CLI usage guide with live
 *   Space Skill Frames.
 *
 * Auth for every endpoint is a per-request `Authorization: Bearer $AGENTLET_TOKEN`
 * header. Errors use the canonical {@link ApiErrorBody}; on `4xx`/`5xx` the
 * `message` embeds a runnable `GET .../skill` recovery command.
 *
 * Conventions: schemas are the single source of truth; request bodies are
 * validated server-side via `safeParse`; the web bundle must import these as
 * `import type` only (keep it zod-free).
 */

import { z } from 'zod';

import { inkIntentReportSchema } from './agent.js';
import { recentCanvasConversationParamsSchema } from './canvas.js';
import { titleScopeIdSchema } from './conversation-title.js';
import { CANVAS_NODE_TYPES } from '../canvas/node.js';

export const RFS_SKILL_CLIENT_HEADER = 'X-Huabu-Skill-Client';
export const rfsSkillClientSchema = z.enum(['http', 'rfs-cli']);
export type RfsSkillClient = z.infer<typeof rfsSkillClientSchema>;

export const rfsSkillParamsSchema = z.object({
  canvasId: z.string().min(1).max(256),
  skillId: z.string().min(1).max(128),
});
export type RfsSkillParams = z.infer<typeof rfsSkillParamsSchema>;

export const rfsInkIntentParamsSchema = z.object({
  canvasId: z.string().min(1).max(256),
  threadId: z.string().min(1).max(256),
});
export type RfsInkIntentParams = z.infer<typeof rfsInkIntentParamsSchema>;

export const rfsInkIntentRequestSchema = z
  .object({
    invocationToken: z.string().uuid(),
    report: inkIntentReportSchema,
  })
  .strict();
export type RfsInkIntentRequest = z.infer<typeof rfsInkIntentRequestSchema>;

export const rfsInkIntentResponseSchema = z.object({
  report: inkIntentReportSchema,
  renamed: z.boolean(),
});
export type RfsInkIntentResponse = z.infer<typeof rfsInkIntentResponseSchema>;

// ==================== Metadata allow-list ====================

/**
 * The metadata subset exposed to external agents on a node download.
 *
 * Every field is carried in an ASCII-safe `X-Huabu-*` response header (see
 * {@link RFS_HEADERS}). `id`, `type`, `src` are ASCII in practice;
 * `label` may contain arbitrary Unicode, so it is **percent-encoded** (UTF-8,
 * like `encodeURIComponent`) before going on the wire and must be URL-decoded
 * by the caller.
 *
 * This is intentionally a small allow-list, not the full `BaseNodeData`: server
 * hints (`contentMissing`, `duplicateFiles`, …), layout, and styling are
 * canvas-internal concerns the agent should not depend on.
 */
export const rfsNodeMetaSchema = z.object({
  /** Stable node id. */
  id: z.string(),
  /** Node kind — one of {@link CANVAS_NODE_TYPES}. */
  type: z.enum(CANVAS_NODE_TYPES),
  /** Display label (Unicode; percent-encoded in the header). */
  label: z.string().optional(),
  /**
   * Artifact/URL reference for media nodes (image/pdf/video/…). The storage
   * key or URL as persisted in `data.src`. ASCII in practice; header-safe.
   */
  src: z.string().optional(),
  /**
   * Revision token over the node's authored content (`content` / `src`); the
   * same value carried as the download's `ETag`. Lets an agent skip re-reading
   * an unchanged node (compare to the `rev` it last saw) and conditional-GET
   * with `If-None-Match`. Absent only for a node with no authored body.
   */
  rev: z.string().optional(),
});

export type RfsNodeMeta = z.infer<typeof rfsNodeMetaSchema>;

/**
 * Incident edges of a node, grouped by direction, serialised as a JSON string
 * in the `X-Huabu-Node-Edges` header. Node ids are ASCII, so the compact JSON
 * (`{"parents":[…],"children":[…]}`) is header-safe. `parents` are the sources
 * of edges pointing **at** this node; `children` are the targets of edges this
 * node points **to**.
 */
export interface RfsNodeEdges {
  /** Ids of nodes with an edge whose target is this node. */
  parents: string[];
  /** Ids of nodes with an edge whose source is this node. */
  children: string[];
}

// ==================== Response headers ====================

/**
 * Canonical `X-Huabu-*` response header names carrying the node metadata on a
 * raw byte download. Centralised so server and any client helper agree on the
 * exact casing.
 *
 * `nodeLabel` is **percent-encoded** UTF-8 (URL-decode it); `edges` is a JSON
 * string (see {@link RfsNodeEdges}). The rest are plain ASCII strings.
 */
export const RFS_HEADERS = {
  /** `X-Huabu-Node-Id` — the node id. */
  nodeId: 'X-Huabu-Node-Id',
  /** `X-Huabu-Node-Type` — one of {@link CANVAS_NODE_TYPES}. */
  nodeType: 'X-Huabu-Node-Type',
  /** `X-Huabu-Node-Label` — display label, percent-encoded UTF-8. */
  nodeLabel: 'X-Huabu-Node-Label',
  /** `X-Huabu-Src` — artifact/URL ref for media nodes, when present. */
  src: 'X-Huabu-Src',
  /** `X-Huabu-Node-Edges` — `{"parents":[…],"children":[…]}` JSON string. */
  edges: 'X-Huabu-Node-Edges',
  /**
   * `X-Huabu-Basis` — the Space's read version. On a node download it is the
   * version the metadata was read at; on an execute request it quotes one back.
   */
  basis: 'X-Huabu-Basis',
  /** `X-Huabu-Operation-Id` — the request id of an execute request. */
  operationId: 'X-Huabu-Operation-Id',
} as const;

// ==================== Upload ====================

export const rfsUploadParamsSchema =
  recentCanvasConversationParamsSchema.extend({
    '*': z.string().min(1).max(4096),
  });
export type RfsUploadParams = z.infer<typeof rfsUploadParamsSchema>;

/** Success body for `POST /api/rfs/:canvasId/upload/<filename>`. */
export const rfsUploadResponseSchema = z
  .object({
    /** Stored artifact key (for example `artifact-8f2a.png`). */
    id: z.string().min(1),
    size: z.number().int().nonnegative(),
  })
  .strict();
export type RfsUploadResponse = z.infer<typeof rfsUploadResponseSchema>;

// ==================== ask-agent ====================

/** Lower clamp for RFS Agent SSE heartbeat configuration. */
export const RFS_HEARTBEAT_MIN_SEC = 5;
/** Upper clamp for RFS Agent SSE heartbeat configuration. */
export const RFS_HEARTBEAT_MAX_SEC = 30;
/** Default heartbeat cadence when the caller omits `heartbeatSec`. */
export const RFS_HEARTBEAT_DEFAULT_SEC = 15;

export const HUABU_AGENT_PROFILE_ID = 'huabu';

/** Canonical request headers for RFS Agent creation and prompting. */
export const RFS_AGENT_HEADERS = {
  start: 'X-Huabu-Agent-Start',
  eventMode: 'X-Huabu-Event-Mode',
  heartbeatSec: 'X-Huabu-Heartbeat-Sec',
} as const;

export const rfsAgentEventModeSchema = z.enum(['final', 'all']);
export type RfsAgentEventMode = z.infer<typeof rfsAgentEventModeSchema>;

/**
 * The conversation an RFS caller serves, as it names itself in
 * `X-Huabu-Host-Thread-Id` (its injected `HUABU_THREAD_ID`). It correlates a
 * request with that conversation; it is not a credential.
 */
const hostThreadIdHeaderSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .optional();

/**
 * Validated streaming headers shared by Agent creation and prompting.
 *
 * Fastify normalizes incoming header names to lowercase. Unknown standard
 * headers are retained by `.passthrough()` and ignored by the route.
 */
export const rfsAgentHeadersSchema = z
  .object({
    'x-huabu-event-mode': rfsAgentEventModeSchema.optional(),
    /** The calling Agent's own conversation: the sender of a prompt. */
    'x-huabu-host-thread-id': hostThreadIdHeaderSchema,
    /**
     * Whether the caller keeps this response open to read the answer
     * (`true`) or leaves once the turn is accepted (`false`). The event mode
     * only selects which events are sent, so it cannot say this; a caller
     * that leaves the header out is taken to wait exactly when it asked for
     * `final` events.
     */
    'x-huabu-awaits-answer': z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    'x-huabu-heartbeat-sec': z.coerce
      .number()
      .int()
      .min(RFS_HEARTBEAT_MIN_SEC)
      .max(RFS_HEARTBEAT_MAX_SEC)
      .optional(),
  })
  .passthrough();

export type RfsAgentHeaders = z.infer<typeof rfsAgentHeadersSchema>;

export const rfsAgentPromptHeadersSchema = rfsAgentHeadersSchema.extend({
  'x-huabu-agent-queue-only': z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

export const rfsAgentCreateHeadersSchema = rfsAgentHeadersSchema.extend({
  'x-huabu-agent-start': z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});
export type RfsAgentCreateHeaders = z.infer<typeof rfsAgentCreateHeadersSchema>;

/**
 * Validated headers for `GET /api/rfs/:canvasId/agent/profiles`. A caller that
 * names its own conversation gets its own Profile marked in the answer.
 */
export const rfsAgentProfilesHeadersSchema = z
  .object({ 'x-huabu-host-thread-id': hostThreadIdHeaderSchema })
  .passthrough();
export type RfsAgentProfilesHeaders = z.infer<
  typeof rfsAgentProfilesHeadersSchema
>;

export const rfsAgentProfilesQuerySchema = z
  .object({
    discover: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
  })
  .passthrough();
export type RfsAgentProfilesQuery = z.infer<typeof rfsAgentProfilesQuerySchema>;

/** Canonical request headers for `POST /api/rfs/:canvasId/execute`. */
export const RFS_EXECUTE_HEADERS = {
  /**
   * The **host** conversation this write belongs to (the ACP thread the
   * external agent serves, injected as `HUABU_THREAD_ID`). When present,
   * the executor attributes the batch's change-review records to this
   * thread so they surface in that conversation's change card. Distinct
   *     from the target thread in `POST /agent/:threadId/prompt`.
   */
  hostThreadId: 'X-Huabu-Host-Thread-Id',
} as const;

/**
 * Validated control headers for `POST /api/rfs/:canvasId/execute`.
 *
 * Fastify normalizes incoming header names to lowercase. Unknown standard
 * headers are retained by `.passthrough()` and ignored by the route.
 */
export const rfsExecuteHeadersSchema = z
  .object({
    'x-huabu-host-thread-id': hostThreadIdHeaderSchema,
    /** Same meaning as the body's `operationId`; the two must agree. */
    'x-huabu-operation-id': z.uuid().optional(),
    /** Same meaning as the body's `basis`; the two must agree. */
    'x-huabu-basis': z.string().min(1).max(128).optional(),
  })
  .passthrough();

export type RfsExecuteHeaders = z.infer<typeof rfsExecuteHeadersSchema>;

/** JSON body for one turn submitted to an existing Agent. */
export const rfsAgentPromptRequestSchema = z.object({
  prompt: z.string().min(1),
  eventMode: rfsAgentEventModeSchema.optional(),
  /**
   * Heartbeat cadence in seconds, clamped to
   * [{@link RFS_HEARTBEAT_MIN_SEC}, {@link RFS_HEARTBEAT_MAX_SEC}]. Comment
   * heartbeats are emitted on this timer to keep the connection alive during
   * long agent turns. Defaults to {@link RFS_HEARTBEAT_DEFAULT_SEC}.
   */
  heartbeatSec: z
    .number()
    .int()
    .min(RFS_HEARTBEAT_MIN_SEC)
    .max(RFS_HEARTBEAT_MAX_SEC)
    .optional(),
});
export type RfsAgentPromptRequest = z.infer<typeof rfsAgentPromptRequestSchema>;

/** Full JSON body for `POST /api/rfs/:canvasId/agent`. */
export const rfsAgentCreateRequestSchema = z.object({
  profileId: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1).optional(),
  position: z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
    })
    .optional(),
  parentThreadId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[a-zA-Z0-9_-]+$/)
    .optional(),
  workingDirPath: z.string().optional(),
  additionalInitialPreamble: z.string().optional(),
  model: z.string().optional(),
  thoughtLevel: z.string().optional(),
});
export type RfsAgentCreateRequest = z.infer<typeof rfsAgentCreateRequestSchema>;

export const rfsAgentParentConnectionSchema = z.enum([
  'not_requested',
  'connected',
  'not_found',
  'failed',
]);
export type RfsAgentParentConnection = z.infer<
  typeof rfsAgentParentConnectionSchema
>;

export const rfsAgentCreationWarningSchema = z.object({
  code: z.enum(['parent_not_found', 'parent_connection_failed']),
  message: z.string().min(1),
});

/** Response metadata emitted whenever an Agent Node is created. */
export const rfsAgentCreateResponseSchema = z.object({
  nodeId: z.string().min(1),
  threadId: z.string().min(1),
  profileId: z.string().min(1),
  model: z.string().min(1).optional(),
  thoughtLevel: z.string().min(1).optional(),
  parentConnection: rfsAgentParentConnectionSchema,
  warnings: z.array(rfsAgentCreationWarningSchema),
});
export type RfsAgentCreateResponse = z.infer<
  typeof rfsAgentCreateResponseSchema
>;

export const rfsAgentSelectorOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1).optional(),
});
export type RfsAgentSelectorOption = z.infer<
  typeof rfsAgentSelectorOptionSchema
>;

/**
 * One available Agent Profile exposed to an RFS caller. It says where the
 * Profile runs and what it is for, so a caller can choose a peer by more than
 * its name; it never carries the launch command.
 */
export const rfsAvailableAgentProfileSchema = z.object({
  id: z.string().min(1),
  alias: z.string().min(1),
  default: z.boolean().optional(),
  /** The Profile the calling Agent itself runs as. */
  self: z.boolean().optional(),
  /** Display name of the device the Profile runs on. */
  device: z.string().min(1).optional(),
  /** Directory on that device the Profile starts in. */
  workingDirPath: z.string().min(1).optional(),
  /** What the Profile's owner says it is for. */
  description: z.string().min(1).optional(),
  /** Known model choices for this Profile when cached or discovered. */
  models: z.array(rfsAgentSelectorOptionSchema).optional(),
  /** Default model id used when Agent creation omits `model`. */
  defaultModel: z.string().min(1).optional(),
  /** Known reasoning-effort / thought-level choices when cached or discovered. */
  thoughtLevels: z.array(rfsAgentSelectorOptionSchema).optional(),
  /** Default thought-level id used when Agent creation omits `thoughtLevel`. */
  defaultThoughtLevel: z.string().min(1).optional(),
});
export type RfsAvailableAgentProfile = z.infer<
  typeof rfsAvailableAgentProfileSchema
>;

export const rfsAgentProfilesResponseSchema = z.object({
  profiles: z.array(rfsAvailableAgentProfileSchema),
});
export type RfsAgentProfilesResponse = z.infer<
  typeof rfsAgentProfilesResponseSchema
>;

/** Route params for `GET/PUT /api/rfs/:canvasId/agent/:threadId/title`. */
export const rfsAgentTitleParamsSchema = z.object({
  canvasId: titleScopeIdSchema,
  threadId: titleScopeIdSchema,
});
export type RfsAgentTitleParams = z.infer<typeof rfsAgentTitleParamsSchema>;

/** Response for `GET /api/rfs/:canvasId/agent/:threadId/title`. */
export const rfsGetAgentTitleResponseSchema = z.object({
  title: z.string().nullable(),
});
export type RfsGetAgentTitleResponse = z.infer<
  typeof rfsGetAgentTitleResponseSchema
>;

/** Request body for `PUT /api/rfs/:canvasId/agent/:threadId/title`. */
export const rfsSetAgentTitleRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
  })
  .strict();
export type RfsSetAgentTitleRequest = z.infer<
  typeof rfsSetAgentTitleRequestSchema
>;

/** Business outcome for `PUT /api/rfs/:canvasId/agent/:threadId/title`. */
export const rfsSetAgentTitleReasonSchema = z.enum([
  'user_title_protected',
  'unchanged',
]);
export type RfsSetAgentTitleReason = z.infer<
  typeof rfsSetAgentTitleReasonSchema
>;

/** Response for `PUT /api/rfs/:canvasId/agent/:threadId/title`. */
export const rfsSetAgentTitleResponseSchema = z.object({
  title: z.string().nullable(),
  updated: z.boolean(),
  reason: rfsSetAgentTitleReasonSchema.optional(),
});
export type RfsSetAgentTitleResponse = z.infer<
  typeof rfsSetAgentTitleResponseSchema
>;
