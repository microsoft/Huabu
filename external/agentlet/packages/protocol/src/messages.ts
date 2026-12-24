import type { DEVICE_HELLO_SCHEME } from './device-enrollment.js';
import type { AcpMessage, JsonRpcError } from './json-rpc.js';
import type {
  AcpHarnessLaunch,
  HarnessCapabilities,
  HarnessLaunchPlan,
  HarnessSessionPreferences,
} from './harness.js';

// ─── Agentlet Profile ────────────────────────────────────────────────────────

/** Agentlet adapter profile (sent in agentlet/hello) */
export interface AgentletProfile {
  /** Agentlet adapter identity */
  bridge: {
    name: string;
    version: string;
  };

  /** Machine info (informational) */
  machine?: {
    hostname: string;
    platform: string;
    arch: string;
  };

  /** Agentlet capabilities */
  capabilities: {
    autoRestart: boolean;
    bufferLimit: number;
    maxAgents?: number;
    harnessDiscovery?: { version: 1 | 2 };
    harnessLaunch?: { version: 1 | 2 };
    sessionPreferences?: boolean;
  };
}

// ─── Session Profile & Spec ──────────────────────────────────────────────────

/** All session metadata bundled into a single profile object */
export interface SessionProfile {
  /** Parent agentlet identifier — links this session to its agentlet control channel */
  agentletId: string;

  /** Copy of the agentlet's profile for server-side context */
  agentletProfile?: AgentletProfile;

  /** Host-side correlation ID (e.g., canvas node ID, chat tab ID). Absent for CLI self-spawn. */
  appId?: string;

  /** Agentlet adapter identity */
  bridge: {
    name: string;
    version: string;
  };

  /** Spawned agent process info */
  agent: {
    command: string;
    pid: number;
    cwd: string;
  };

  /** ACP session capabilities (present after session bootstrap) */
  session?: {
    supportsLoad: boolean;
    supportsResume: boolean;
    initializeResult: unknown;
    /**
     * The full ACP `session/new` response when this profile came from a
     * freshly-created session (absent on resume/load). Opaque to agentlet;
     * may carry inline `models` / `modes` / `configOptions` that the host
     * uses to seed its UI without waiting for the first prompt.
     */
    newSessionResult?: unknown;
  };

  /** Machine info (informational) */
  machine?: {
    hostname: string;
    platform: string;
    arch: string;
  };

  /** Agentlet capabilities */
  capabilities: {
    autoRestart: boolean;
    bufferLimit: number;
    maxAgents?: number;
  };
}

/** Specification for spawning a new agent */
export interface SessionSpec {
  /** Trusted shell command to spawn the agent (must support ACP stdio). */
  command?: string;
  /** Structured alternative to command; requires harnessLaunch v1. */
  launch?: AcpHarnessLaunch;
  /** Legacy persisted evidence. Version 2 daemons validate then ignore it. */
  launchPlan?: HarnessLaunchPlan;
  /** Ephemeral per-session model / thought-level preferences for spawn. */
  sessionPreferences?: HarnessSessionPreferences;
  /** Working directory for the agent subprocess */
  cwd?: string;
  /** Extra environment variables for the agent */
  env?: Record<string, string>;
  /** Whether to auto-restart the agent on crash */
  autoRestart?: boolean;
  /** Seconds of inactivity before suspending. 0 or omitted = no timeout. */
  idleTimeoutSecs?: number;
  /**
   * Sent as `_meta` of the ACP `session/new`, `session/resume` and `session/load`
   * request. Opaque to the agentlet: the agent decides what it means.
   */
  sessionNewMeta?: Record<string, unknown>;
}

// ─── agentlet/hello (Request/Response) ────────────────────────────────────────

/** Proof for one challenged socket. Both the signed tunnel credential and the
 * P-256 signature (64 P1363 bytes, unpadded base64url) are mandatory. */
export interface AgentletHelloAuth {
  scheme: typeof DEVICE_HELLO_SCHEME;
  accessToken: string;
  signature: string;
}

/** Parameters sent by the agentlet in the agentlet/hello request */
export interface AgentletHelloParams {
  /** Present only on a server-challenged auth=v2 connection. */
  auth?: AgentletHelloAuth;
  /** Self-chosen agentlet identifier (should match query param `id`) */
  agentletId: string;
  /** Full agentlet adapter profile */
  agentletProfile: AgentletProfile;
}

/** Success result returned by the server after agentlet/hello */
export interface AgentletHelloResult {
  /** Server-confirmed agentlet identifier */
  agentletId: string;
  status: 'registered';
}

// ─── agent/hello (Request/Response) ──────────────────────────────────────────

/** Parameters sent by the agentlet in the agent/hello request */
export interface AgentHelloParams {
  /** Present only on a server-challenged auth=v2 connection. */
  auth?: AgentletHelloAuth;
  /** ACP session identifier — primary routing key */
  sessionId: string;
  /** All session metadata */
  sessionProfile: SessionProfile;
}

/** Success result returned by the server after agent/hello */
export interface AgentHelloResult {
  sessionId: string;
  status: 'connected';
}

/** Error returned by the server when agent/hello fails */
export type AgentHelloError = JsonRpcError;

// ─── Agent → Server Notifications ────────────────────────────────────────────

/** agent/exited — agent process exited */
export interface AgentExitedParams {
  code: number | null;
  signal: string | null;
  willRestart: boolean;
}

/** agent/restarted — agent restarted after crash */
export interface AgentRestartedParams {
  pid: number;
  attempt: number;
}

/** agent/goodbye — agentlet shutting down */
export interface AgentGoodbyeParams {
  reason:
    | 'user_interrupt'
    | 'server_requested'
    | 'max_restarts_exceeded'
    | (string & {});
}

/** agent/overflow — buffer limit reached */
export interface AgentOverflowParams {
  dropped: number;
}

/** agent/suspended — idle session suspended */
export interface AgentSuspendedParams {
  sessionId: string;
  reason: 'idle_timeout' | (string & {});
}

// ─── Server → Agent Notifications ────────────────────────────────────────────

/** server/replay — replay buffered messages after reconnect */
export interface ServerReplayParams {
  messages: AcpMessage[];
}

/** server/ping — keepalive */
export interface ServerPingParams {}

/** agent/pong — keepalive response */
export interface AgentPongParams {}

/** server/shutdown — request agentlet shutdown */
export interface ServerShutdownParams {
  reason:
    | 'token_revoked'
    | 'server_shutting_down'
    | 'idle_timeout'
    | (string & {});
}

// ─── Server → Agentlet Control (spawn/stop/list) ─────────────────────────────

/** server/spawn — spawn agent on agentlet */
export interface SpawnParams {
  /** Host-side correlation ID */
  appId: string;
  /** Workload lifecycle used only for aggregate capacity diagnostics. */
  workloadType?: 'Job' | 'Deployment';
  /** If present, resume an existing session */
  sessionId?: string;
  /**
   * Host-owned long-lived session (for example a router) that does not count
   * toward `maxAgents`, and is not refused when the limit is reached.
   */
  reserved?: boolean;
  /** How to spawn the agent */
  sessionSpec: SessionSpec;
}

/** Successful spawn result */
export interface SpawnResult {
  sessionId: string;
  pid: number;
  /** Subset of `sessionPreferences` applied directly via harness CLI flags. */
  appliedSessionPreferences?: HarnessSessionPreferences;
  launchPlan?: HarnessLaunchPlan;
}

/** Structured daemon error data for a failed session resume/load. */
export interface SessionResumeUnavailableErrorData {
  code: 'session_resume_unavailable';
}

/** Structured daemon error data for capacity exhaustion. */
export interface CapacityExhaustedErrorData {
  code: 'capacity_exhausted';
  limit: number;
  active: {
    total: number;
    jobs: number;
    deployments: number;
    unknown: number;
    stopping: number;
  };
}

/** Structured daemon error data when a process could not be reclaimed. */
export interface AgentStopFailedErrorData {
  code: 'agent_stop_failed';
  stillRunning: true;
}

/** server/stop — stop agent session */
export interface StopParams {
  sessionId: string;
}

/** Successful stop result */
export interface StopResult {
  stopped: true;
  disposition: 'stopped' | 'already_absent';
}

/** server/list — list agent sessions */
export interface ListParams {}

/** List result */
export interface ListResult {
  agents: Array<{
    sessionId: string;
    appId?: string;
    command: string;
    pid: number;
    cwd: string;
    workloadType?: 'Job' | 'Deployment';
    status: 'running' | 'starting' | 'stopping';
  }>;
}

// ─── Server → Agentlet Resource Distribution ──────────────────────────────────

/**
 * server/sendResource — push a file to the daemon for local storage.
 * The `destination` supports `${ENV_VAR}` interpolation against the
 * daemon's explicit bootstrap map (e.g., `${AGENTLET_REACHBACK_DIR}/tool.mjs`
 * when that key was configured by the host).
 */
export interface SendResourceParams {
  /** Destination path with ${ENV_VAR} interpolation */
  destination: string;
  /** File content (text) */
  content: string;
}

// ─── Generic harness discovery ───────────────────────────────────────────────

export interface HarnessCatalogueEntry {
  id: string;
  displayName: string;
  installHint: string;
  capabilities: HarnessCapabilities;
}

export interface HarnessDiscoveryEntry extends HarnessCatalogueEntry {
  status: 'ready' | 'adapter-missing' | 'not-found';
  version?: string;
  workingDirPath?: string;
  diagnostics?: Array<{ code: string; message: string }>;
}

export interface HarnessDiscoveryParams {
  prepareWorkspaces?: boolean;
}

export interface HarnessDiscoveryResult {
  harnesses: HarnessDiscoveryEntry[];
}

// ─── Lifecycle Events (surfaced to host app) ──────────────────────────────────

/** Union of all lifecycle events the server surfaces to the host app */
export type LifecycleEvent =
  | {
      type: 'agent/exited';
      code: number | null;
      signal: string | null;
      willRestart: boolean;
    }
  | { type: 'agent/restarted'; pid: number; attempt: number }
  | { type: 'agent/overflow'; dropped: number }
  | { type: 'agent/goodbye'; reason: string }
  | { type: 'agent/suspended'; sessionId: string; reason: string }
  | { type: 'agent/disconnected'; reason: string };
