// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * ACP (External-agent) API wire types.
 *
 * Huabu connects to external agent CLIs (Copilot / Claude / Gemini /
 * custom) via agentlet's **daemon mode**. The server forks an in-process
 * agentlet daemon at boot; users configure long-lived **agent profiles**
 * (cli + cwd + flags) and the daemon spawns agent processes on demand.
 *
 * There is one daemon per Huabu instance and the user never has to
 * pair it manually — it is invisible infrastructure surfaced only when
 * something has gone wrong (see `AcpAgentletStatus.lastError`).
 *
 * Per docs/architecture/api-design.md, zod schemas defined here are server-side
 * truth; the web bundle imports the inferred TS types only
 * (`import type { ... } from '@huabu/shared'`) to keep zod out of
 * the production browser bundle.
 */

import {
  agentletStatusSchema,
  reportedTokenUsageSchema,
} from '@agenetes/protocol';
import { z } from 'zod';

import {
  ZAcpModelInfo,
  ZAcpSessionConfigOption,
  ZAcpSessionMode,
} from './acp-tool.js';
import { agentDefaultsSchema } from './agent-defaults.js';
import {
  agentProfileSchema,
  agentInitialPreferencesSchema,
  agentWorkingDirectorySchema,
} from './agent-profile.js';

import type { AgentProfileView } from './agent-profile.js';
import type {
  AcpCost,
  AcpModelInfo,
  AcpSessionConfigOption,
  AcpSessionMode,
} from '../agent/acp-tool.js';
import type { AgentletStatus } from '@agenetes/protocol';

// ─── Global external-agent runtime config ─────────────────────────────

export const externalAgentIdleTimeoutSecsSchema = z.union([
  z.literal(0),
  z.number().int().min(60).max(86_400).multipleOf(60),
]);

export const externalAgentRuntimeConfigSchema = z.object({
  idleTimeoutSecs: externalAgentIdleTimeoutSecsSchema,
  maxAgents: z
    .number()
    .int()
    .positive()
    .refine(Number.isSafeInteger, 'Maximum agents must be a safe integer')
    .default(10),
});

export type ExternalAgentRuntimeConfig = z.infer<
  typeof externalAgentRuntimeConfigSchema
>;

// ─── Agent profiles (user-configured spawn recipes) ────────────────────
//
// A profile is a stable, user-edited record describing how to spawn one
// external agent process: which CLI to run, in which working directory,
// with which env / flags. Profiles are the surface the user picks from
// in the chat panel; the actual agentlet process is spawned by the
// daemon on demand and may be torn down between turns.

/** Legacy command Profile, retained only for read-only migration. */
export type AcpAgentProfile = z.infer<typeof acpAgentProfileSchema>;

// ─── Agentlet status (one agentlet per Huabu) ──────────────────────
//
// The server forks an idle agentlet as a child process at boot and
// supervises it with exponential-backoff restart. Status is exposed
// only so the UI can render a single troubleshooting affordance when
// the supervisor gives up; on the happy path the user never sees it.

/**
 * Status of the single agentlet known to this Huabu instance.
 *
 * Canonically defined as `AgentletStatus` in `@agenetes/protocol`
 * (the L2 control-plane wire contract); re-exported here under the
 * historical Huabu name so existing L1 / browser consumers are
 * unaffected. Browser-safe (the definition is zod-only in protocol).
 */
export type AcpAgentletStatus = AgentletStatus;

/** @deprecated Use {@link AcpAgentletStatus} instead. */
export type AcpDaemonStatus = AcpAgentletStatus;

// ─── Profile + agentlet HTTP wire ─────────────────────────────────────

/** Response body for `GET /api/acp/profiles`. */
export type AcpProfilesListResponse = z.infer<
  typeof acpProfilesListResponseSchema
>;

/** Response body for `POST` / `PATCH` /api/acp/profiles[/:id]. */
export type AcpProfileMutationResponse = AgentProfileView;

/** Response body for `GET /api/acp/agentlet`. */
export type AcpAgentletStatusResponse = AcpAgentletStatus;

/** @deprecated Use {@link AcpAgentletStatusResponse} instead. */
export type AcpDaemonStatusResponse = AcpAgentletStatusResponse;

/**
 * Response body for `POST /api/acp/agentlet/restart`.
 *
 * Empty request body. The reply is the post-restart snapshot — which
 * may still be `online: false` if the restart is asynchronous; the UI
 * should re-poll `/api/acp/agentlet` shortly after.
 */
export type AcpAgentletRestartResponse = AcpAgentletStatus;

/** @deprecated Use {@link AcpAgentletRestartResponse} instead. */
export type AcpDaemonRestartResponse = AcpAgentletRestartResponse;

// ─── Local agent CLI detection ────────────────────────────────────────
//
// The server proxies the daemon's detection result from the local machine.
// Picking a supported installed agent submits a structured harness launch.
//
// This endpoint is owner-only and never probes the Huabu Server's PATH.

/** Daemon-owned detection result for one external agent CLI. */
export const acpAgentCliInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  status: z.enum(['ready', 'adapter-missing', 'not-found']),
  version: z.string().optional(),
  installHint: z.string(),
  workingDirPath: z.string().optional(),
  capabilities: z.object({
    autoApprove: z.boolean(),
    customLaunchCommand: z.boolean(),
  }),
  diagnostics: z
    .array(z.object({ code: z.string(), message: z.string() }))
    .optional(),
});
export type AcpAgentCliInfo = z.infer<typeof acpAgentCliInfoSchema>;

export const acpAgentCliQuerySchema = z
  .object({
    profileId: z.string().min(1).optional(),
    agentletId: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (value) =>
      Number(value.profileId !== undefined) +
        Number(value.agentletId !== undefined) ===
      1,
    { message: 'Exactly one Profile or Agentlet target is required' },
  );
export type AcpAgentCliQuery = z.infer<typeof acpAgentCliQuerySchema>;

/** Response body for `GET /api/acp/agent-cli`, including unavailable entries. */
export const acpAgentCliListResponseSchema = z.object({
  agents: z.array(acpAgentCliInfoSchema),
});
export type AcpAgentCliListResponse = z.infer<
  typeof acpAgentCliListResponseSchema
>;

// ─── Thread → agent binding ────────────────────────────────────────────
//
// Each chat thread is permanently bound to a single agent for its entire
// lifetime. The binding is a stable reference to either the built-in
// agent OR a user-configured external profile.

/**
 * Internal binding — chat thread talks to Huabu's built-in agent.
 * Default for every newly-created thread.
 */
export interface AgentBindingInternal {
  kind: 'internal';
}

/**
 * External binding — chat thread is bound to a user-configured ACP
 * profile. The server resolves `profileId` to a live agentlet agent
 * (spawning one via the daemon if needed) at request time; the actual
 * `agentletAgentId` is intentionally NOT part of the binding because
 * it changes across spawns.
 *
 * `alias` is a bind-time display fallback. Surfaces should prefer the current
 * Profile alias while the Profile still exists, then use this snapshot after
 * the Profile is deleted or otherwise unavailable.
 */
export interface AgentBindingExternal {
  kind: 'external';
  /** Bind-time display fallback used when the Profile is unavailable. */
  alias: string;
  /** The user-configured profile this thread is bound to. */
  profileId: string;
}

export type AgentBinding = AgentBindingInternal | AgentBindingExternal;

// ─── Slash commands (per ACP `available_commands_update`) ──────────────
//
// External agents may push a `session/update` notification with
// `sessionUpdate: 'available_commands_update'` carrying the full
// list of slash commands they currently expose. Per ACP v1:
//   - The list REPLACES (not merges with) any prior state for the
//     session.
//   - Push timing is uncontrolled; typically arrives shortly after
//     `session/new` resolves, but the spec offers no guarantee.
//   - There is no client→agent RPC to fetch commands; we cache the
//     latest push and serve it from the server.
//
// Slash commands themselves are NOT a separate RPC — the agent
// recognises `/<name> <args>` inline inside a normal `session/prompt`
// text body. Hence Huabu forwards the typed slash text verbatim
// (the preprocessor short-circuits to avoid LLM rewriting).

/**
 * One agent-defined slash command, mirroring ACP's `AvailableCommand`.
 */
export interface AvailableCommand {
  /** Identifier the user types after the leading `/` (e.g. `compact`). */
  name: string;
  /** Short one-line description shown in the typeahead. */
  description: string;
  /**
   * Optional input metadata. ACP currently defines only the
   * unstructured `{ hint: string }` form (free-text argument).
   * `null` is allowed because some agents emit it explicitly.
   */
  input?: { hint: string } | null;
}

/**
 * Response body for `GET /api/acp/threads/:threadId/cached-meta`.
 *
 * Read-only, **never spawns** an agent. Returns whatever snapshot the
 * server has on disk, the Profile capability observation, or the freshest
 * live state. It also carries the cached slash-command catalogue.
 *
 * Cache miss (no persisted record and no live entry) returns an empty
 * snapshot with `updatedAt === 0`. The UI uses this to seed the
 * selector dropdowns and slash menu without spawning an agentlet.
 */
export type AcpThreadCachedMetaResponse = z.infer<
  typeof acpThreadCachedMetaResponseSchema
>;

// ─── Session-meta snapshot & set-RPCs ──────────────────────────────────
//
// ACP exposes four kinds of mutable session metadata, surfaced to the
// UI as dropdown selectors:
//
//   • Available modes (`current_mode_update`) — Copilot uses this for
//     its "interactive / yolo / plan" mode picker.
//   • Available models (no dedicated update notification; only seeded
//     from the `session/new` / `session/load` response).
//   • Config options (`config_option_update`) — free-form key/value
//     knobs grouped by `category` (`mode` / `model` / `thought_level`
//     / `string`).
//   • Session info (`session_info_update`) and usage (`usage_update`)
//     — read-only display values.
//
// The set-RPCs (`session/setSessionMode`, `session/setSessionModel`,
// `session/setSessionConfigOption`) round-trip through the bridge to
// the agent. We surface them as small POST endpoints so the web bundle
// can stay schema-free.

/**
 * Server-cached snapshot of every session-meta field the agent has
 * pushed. Empty arrays / nulls when the agent has not provided a
 * value yet.
 */
export type AcpSessionMetaSnapshot = z.infer<
  typeof acpSessionMetaSnapshotSchema
>;

/**
 * Request body for `POST /api/acp/threads/:threadId/mode`.
 * Switches the session's currently-active mode.
 */
// ─── Permission decisions ──────────────────────────────────────────────
//
// Reply channel for a `permission_request` SSE event (see
// `AgentPermissionRequestEventData`). SSE is one-way server→client, so
// the user's approve/deny choice comes back over this POST. The server
// matches it to the suspended `session/request_permission` promise by
// `requestId` and resolves it (or treats a missing/duplicate id as a
// no-op when the request already timed out / was answered).

/**
 * Request body for `POST /api/acp/threads/:threadId/permission`.
 *
 * Exactly one of `optionId` (user picked an option) or `cancelled`
 * (user dismissed) is meaningful; if neither is set the server treats
 * it as a cancel.
 */
export interface AcpPermissionDecisionRequest {
  /** The `requestId` from the originating `permission_request` event. */
  requestId: string;
  /** ACP `optionId` the user selected. Omit to cancel. */
  optionId?: string;
  /** Explicit cancel (user dismissed the prompt). */
  cancelled?: boolean;
}

/** Response body for `POST /api/acp/threads/:threadId/permission`. */
export interface AcpPermissionDecisionResponse {
  /**
   * `true` when a suspended request matched `requestId` and was
   * resolved by this call; `false` when none matched (already answered,
   * timed out, or the session ended) — the client can safely ignore.
   */
  resolved: boolean;
}

// ─── Zod schemas (server-side only) ────────────────────────────────────
//
// Defined here per docs/architecture/api-design.md so every public HTTP boundary
// gets field-level validation via `safeParse`. The web bundle imports
// the TS types only.

/** Schema mirror of {@link AvailableCommand}. */
export const availableCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  input: z.object({ hint: z.string() }).nullable().optional(),
}) satisfies z.ZodType<AvailableCommand>;

/**
 * Schema mirror of `AcpCost` — kept inline here (rather than re-exported
 * from `acp-tool.ts`) because the SDK names the cost-block schema
 * differently from the type and we want the api file to own the wire
 * shape for the snapshot.
 */
const acpCostSchema = z.object({
  amount: z.number(),
  currency: z.string(),
}) satisfies z.ZodType<AcpCost>;

/** Server-cached Agent observations; timestamps belong to their own surface. */
export const acpSessionMetaSnapshotSchema = z.object({
  availableModes: z.array(
    ZAcpSessionMode as unknown as z.ZodType<AcpSessionMode>,
  ),
  currentModeId: z.string().min(1).nullable(),
  availableModels: z.array(ZAcpModelInfo as unknown as z.ZodType<AcpModelInfo>),
  currentModelId: z.string().min(1).nullable(),
  configOptions: z.array(
    ZAcpSessionConfigOption as unknown as z.ZodType<AcpSessionConfigOption>,
  ),
  /** Explicit per-thread choices take precedence over Agent-reported current values. */
  selections: z.record(z.string(), z.union([z.string(), z.boolean()])),
  sessionInfo: z
    .object({
      title: z.string().nullable(),
      updatedAt: z.string().nullable(),
    })
    .nullable(),
  usage: z
    .object({
      used: z.number(),
      size: z.number(),
      cost: acpCostSchema.nullable(),
      receivedAt: z.number().int().nonnegative().optional(),
    })
    .nullable(),
  tokenUsage: reportedTokenUsageSchema.nullish(),
  updatedAt: z.number().int().nonnegative(),
});

export const acpThreadCachedMetaQuerySchema = z.object({
  canvasId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
});
export type AcpThreadCachedMetaQuery = z.infer<
  typeof acpThreadCachedMetaQuerySchema
>;

/** Schema mirror of {@link AcpThreadCachedMetaResponse}. */
export const acpThreadCachedMetaResponseSchema = z.object({
  source: z.enum(['thread', 'profile', 'none']),
  availableCommands: z.array(availableCommandSchema),
  commandsUpdatedAt: z.number().int().nonnegative(),
  sessionMeta: acpSessionMetaSnapshotSchema,
  /** Frozen execution identity, independent of live metadata availability. */
  execution: z
    .object({
      binding: z.object({
        kind: z.literal('external'),
        alias: z.string().min(1),
        profileId: z.string().min(1),
      }),
      workingDirPath: z.string().optional(),
      agentletId: z.string().optional(),
      /** Null denotes inheritance; absent on legacy execution snapshots. */
      workingDirectoryOverride: z.string().nullable().optional(),
    })
    .optional(),
});

export const acpProfileCapabilitiesResponseSchema = z.object({
  source: z.enum(['profile', 'none']),
  availableCommands: z.array(availableCommandSchema),
  commandsUpdatedAt: z.number().int().nonnegative(),
  sessionMeta: acpSessionMetaSnapshotSchema,
});
export type AcpProfileCapabilitiesResponse = z.infer<
  typeof acpProfileCapabilitiesResponseSchema
>;

/** Owning Space; required for permission answers in Bubble mode. */
export const acpPermissionDecisionQuerySchema = z.object({
  canvasId: z.string().min(1).optional(),
});
export type AcpPermissionDecisionQuery = z.infer<
  typeof acpPermissionDecisionQuerySchema
>;

/** Schema mirror of {@link AcpPermissionDecisionRequest}. */
export const acpPermissionDecisionSchema = z.object({
  requestId: z.string().min(1),
  optionId: z.string().min(1).optional(),
  cancelled: z.literal(true).optional(),
}) satisfies z.ZodType<AcpPermissionDecisionRequest>;

/** Schema mirror of {@link AcpPermissionDecisionResponse}. */
export const acpPermissionDecisionResponseSchema = z.object({
  resolved: z.boolean(),
}) satisfies z.ZodType<AcpPermissionDecisionResponse>;

// ─── Steering ──────────────────────────────────────────────────────────

/** A user message to deliver into the turn running on the thread. */
export const acpSteerRequestSchema = z.object({
  text: z.string().trim().min(1).max(100_000),
});
export type AcpSteerRequest = z.infer<typeof acpSteerRequestSchema>;

/**
 * `injected`: the agent took the message into the running turn. Anything else
 * means nothing was sent and the caller falls back to interrupting the turn:
 * `unsupported` (the agent cannot take input mid-turn) or `not_running`.
 */
export const acpSteerResponseSchema = z.object({
  outcome: z.enum(['injected', 'unsupported', 'not_running']),
});
export type AcpSteerResponse = z.infer<typeof acpSteerResponseSchema>;

// ─── Session-meta set-RPCs (zod) ───────────────────────────────────────

const externalAgentInteractionTargetSchema = z.object({
  binding: z.object({
    kind: z.literal('external'),
    alias: z.string().min(1),
    profileId: z.string().min(1),
  }),
  canvasId: z.string().min(1).optional(),
  cwd: agentWorkingDirectorySchema.optional(),
  /** Honoured only by the request that first realizes the conversation. */
  initialPreferences: agentInitialPreferencesSchema.optional(),
});
export type ExternalAgentInteractionTarget = z.infer<
  typeof externalAgentInteractionTargetSchema
>;

export const setAcpSessionModeRequestSchema =
  externalAgentInteractionTargetSchema.extend({
    modeId: z.string().min(1),
  });
export type SetAcpSessionModeRequest = z.infer<
  typeof setAcpSessionModeRequestSchema
>;

export const setAcpSessionModeResponseSchema = z.object({
  ok: z.literal(true),
  modeId: z.string().min(1),
});
export type SetAcpSessionModeResponse = z.infer<
  typeof setAcpSessionModeResponseSchema
>;

export const setAcpSessionModelRequestSchema =
  externalAgentInteractionTargetSchema.extend({
    modelId: z.string().min(1),
  });
export type SetAcpSessionModelRequest = z.infer<
  typeof setAcpSessionModelRequestSchema
>;

export const setAcpSessionModelResponseSchema = z.object({
  ok: z.literal(true),
  modelId: z.string().min(1),
});
export type SetAcpSessionModelResponse = z.infer<
  typeof setAcpSessionModelResponseSchema
>;

export const setAcpSessionConfigOptionRequestSchema = z.object({
  ...externalAgentInteractionTargetSchema.shape,
  configOptionId: z.string().min(1),
  value: z.union([z.string(), z.boolean()]),
});
export type SetAcpSessionConfigOptionRequest = z.infer<
  typeof setAcpSessionConfigOptionRequestSchema
>;

export const setAcpSessionConfigOptionResponseSchema = z.object({
  ok: z.literal(true),
  configOptionId: z.string().min(1),
  value: z.union([z.string(), z.boolean()]),
});
export type SetAcpSessionConfigOptionResponse = z.infer<
  typeof setAcpSessionConfigOptionResponseSchema
>;

// ─── Agent-profile / daemon schemas ────────────────────────────────────

/** Legacy command Profile schema for read-only migration. */
export const acpAgentProfileSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  cliId: z.string().min(1),
  command: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  autoRestart: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

/** Schema mirror of {@link AcpAgentletStatus}; re-exported from `@agenetes/protocol`. */
export const acpAgentletStatusSchema = agentletStatusSchema;

/** @deprecated Use {@link acpAgentletStatusSchema} instead. */
export const acpDaemonStatusSchema = acpAgentletStatusSchema;

export const connectionTokenSourceSchema = z.enum([
  'environment',
  'generated',
  'managed',
]);
export type ConnectionTokenSource = z.infer<typeof connectionTokenSourceSchema>;

export const connectionShellSchema = z.enum(['posix', 'powershell']);
export type ConnectionShell = z.infer<typeof connectionShellSchema>;
export const connectionCopyFormatSchema = z.enum(['command', 'env-file']);
export type ConnectionCopyFormat = z.infer<typeof connectionCopyFormatSchema>;
/**
 * What the copied command carries:
 * - `token`: the reusable shared or per-person connection credential.
 * - `enrollment`: a one-time code that enrolls the device with a key it
 *   generates and keeps. Requires device enrollment on the Server and the
 *   `command` format; with `agentletId` the code enrolls only that device.
 */
export const connectionCredentialKindSchema = z.enum(['token', 'enrollment']);
export type ConnectionCredentialKind = z.infer<
  typeof connectionCredentialKindSchema
>;
export const agentletConnectionCommandRequestSchema = z
  .object({
    origin: z.url().max(2048),
    shell: connectionShellSchema,
    format: connectionCopyFormatSchema,
    /** Device ID to reconnect or re-enroll; the command keeps that identity. */
    agentletId: z.string().min(1).optional(),
    /** Defaults to `token`. */
    credential: connectionCredentialKindSchema.optional(),
  })
  .strict();
export type AgentletConnectionCommandRequest = z.infer<
  typeof agentletConnectionCommandRequestSchema
>;

export const agentletConnectionCommandWarningSchema = z.enum([
  'loopback',
  'insecure',
]);
export type AgentletConnectionCommandWarning = z.infer<
  typeof agentletConnectionCommandWarningSchema
>;

export const agentletConnectionCommandResponseSchema = z.object({
  content: z.string().min(1),
  /** Where the credential comes from; `managed` for an enrollment code. */
  source: connectionTokenSourceSchema,
  warnings: z.array(agentletConnectionCommandWarningSchema),
  /** UTC ISO 8601 expiry of the one-time code; only for `enrollment`. */
  expiresAt: z.iso.datetime().optional(),
});
export type AgentletConnectionCommandResponse = z.infer<
  typeof agentletConnectionCommandResponseSchema
>;

export const agentletConnectionCredentialsRequestSchema = z.object({}).strict();
export const agentletConnectionCredentialsSchema = z
  .object({
    token: z.string().min(1),
    maxAgents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type AgentletConnectionCredentials = z.infer<
  typeof agentletConnectionCredentialsSchema
>;

export const agentletDeviceNameSchema = z.string().trim().min(1).max(120);
export const agentletDeviceParamsSchema = z.object({
  agentletId: z.string().min(1).max(256),
});
export const renameAgentletDeviceBodySchema = z
  .object({ displayName: agentletDeviceNameSchema })
  .strict();
export type RenameAgentletDeviceBody = z.infer<
  typeof renameAgentletDeviceBodySchema
>;

/** Schema mirror of {@link AcpProfilesListResponse}. */
export const connectedAgentletDeviceSchema = z.object({
  agentletId: z.string().min(1),
  displayName: z.string().min(1),
  hostname: z.string().min(1).optional(),
  platform: z.string().min(1).optional(),
  arch: z.string().min(1).optional(),
  version: z.string().min(1),
  connectedAt: z.iso.datetime(),
  profileCount: z.number().int().nonnegative(),
});
export type ConnectedAgentletDevice = z.infer<
  typeof connectedAgentletDeviceSchema
>;

export const agentletDeviceSchema = connectedAgentletDeviceSchema
  .omit({ connectedAt: true, profileCount: true })
  .extend({ version: z.string().min(1).optional() });
export type AgentletDevice = z.infer<typeof agentletDeviceSchema>;

export const acpProfilesListResponseSchema = z.object({
  profiles: z.array(agentProfileSchema),
  selectableProfileIds: z.array(z.string().min(1)),
  connectedDevices: z.array(connectedAgentletDeviceSchema),
  /** Display metadata only; presence never implies a live connection. */
  knownDevices: z.array(agentletDeviceSchema).optional(),
  /**
   * Persisted Agentlet device identity on the Server's own filesystem, whether
   * or not that device is connected; `null` when absent, unreadable or not
   * applicable (Bubble), and absent on older servers. Consumers check the
   * connected device list before offering its folder picker.
   */
  folderPickerAgentletId: z.string().min(1).nullable().optional(),
  /**
   * Health of the Server's own supervised Agentlet worker, or `null` when this
   * Server runs none for the caller. Bubble users connect only their own
   * devices, so there is no shared worker whose health they could act on.
   */
  agentlet: acpAgentletStatusSchema.nullable(),
  agentDefaults: agentDefaultsSchema.optional(),
});

// {@link AcpProfileMutationResponse}, {@link AcpAgentletStatusResponse} and
// {@link AcpAgentletRestartResponse} are type aliases; reuse
// `agentProfileSchema` / `acpAgentletStatusSchema` directly
// at the route boundary.
