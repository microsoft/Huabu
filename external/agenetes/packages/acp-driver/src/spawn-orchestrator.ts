/**
 * Spawn orchestration between per-thread binding recipes and the
 * embedded agentlet.
 *
 * The host-facing model is a list of long-lived "agent profiles"
 * (cli + cwd + flags) which the UI uses as templates when creating
 * new threads. Once a thread is opened, it carries its OWN snapshot
 * of the recipe (see `AcpBindingRecipe` in `session-store.ts`) and
 * is fully decoupled from the originating profile.
 *
 * The agentlet-facing model is a pool of live agent sessions addressed
 * by `sessionId`. This module bridges the two:
 *
 *   `ensureAgentForThread(agentletId, threadId, recipe, ..., namespace?)`
 *     → returns `{agentletId, sessionId, pid}` for the explicitly targeted node
 *       that thread, spawning a new one on the agentlet if none is
 *       alive. Each thread gets its OWN CLI process; we do not share
 *       processes across threads.
 *
 *   `releaseThread(agentletId, threadId, namespace?)`
 *     → drop the cached mapping and best-effort ask the agentlet to
 *       stop the spawned agent. Used when a thread is deleted.
 *
 * Caching: the map lives in this process's memory and is keyed by
 * device + runtime namespace/thread identity, so neither another device nor
 * another namespace can alias a live process. Qualified appId is opaque host
 * correlation; the agentlet still owns processes by its returned sessionId.
 *
 * Session lifecycle: sessions are NOT eagerly destroyed. The agentlet
 * daemon auto-suspends idle sessions after `idleTimeoutSecs` and can
 * resume them when the user revisits the thread.
 *
 * Host-agnostic: the agent reachback env (Sediment's `HUABU_RFS_URL` /
 * `HUABU_THREAD_ID`) is assembled entirely by L1 and handed in on `env`;
 * this module passes it straight through to the agentlet spawn call and
 * neither reads a host port nor interprets any entry. The transport's
 * own `AGENTLET_SERVER` / `AGENTLET_TOKEN` are added by the agentlet
 * daemon, not here.
 */

import {
  AgentletRequestError,
  getAgentletGateway,
  resolveConnectedAgentletId,
} from '@agenetes/agentlet-host';
import { threadIdentityKey } from '@agenetes/runtime';

import { acpBindingRecipeSchema } from './binding-recipe.js';
import { AcpServiceError } from './errors.js';
import {
  acpSessionRegistry,
  acpTransportKey,
  captureAcpNamespace,
} from './session-registry.js';

import type { AcpBindingRecipe } from './binding-recipe.js';
import type { HarnessSessionPreferences } from '@agenetes/agentlet-host';
import type { Namespace, WorkloadType } from '@agenetes/protocol';

export function isSessionResumeUnavailableError(error: unknown): boolean {
  if (!(error instanceof AgentletRequestError)) return false;
  if (!error.data || typeof error.data !== 'object') return false;
  return (
    (error.data as { code?: unknown }).code === 'session_resume_unavailable'
  );
}

/**
 * True when `agentlet` reported a bootstrap failure that may be caused by an
 * unavailable or incompatible CLI session-preference flag (`--model` or
 * `--reasoning-effort`), rather than a missing binary, capacity limit, daemon
 * shutdown, or unrecoverable session resume error.
 */
export function isRetryableSessionPreferenceBootstrapError(
  error: unknown,
): boolean {
  if (!(error instanceof AgentletRequestError)) return false;
  if (isSessionResumeUnavailableError(error)) return false;
  if (error.data && typeof error.data === 'object') {
    const code = (error.data as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return false;
  }
  return (
    error.message.startsWith('Session bootstrap failed:') &&
    !/\(code 127\)/.test(error.message)
  );
}

function buildSessionPreferenceAttempts(
  sessionPreferences: HarnessSessionPreferences | undefined,
): Array<HarnessSessionPreferences | undefined> {
  if (
    !sessionPreferences ||
    (!sessionPreferences.model && !sessionPreferences.thoughtLevel)
  ) {
    return [undefined];
  }
  if (sessionPreferences.model && sessionPreferences.thoughtLevel) {
    return [sessionPreferences, { model: sessionPreferences.model }, undefined];
  }
  return [sessionPreferences, undefined];
}

/**
 * Cold-start grace window for the embedded agentlet's WS handshake.
 * Generous on purpose: in packaged Electron builds the very first
 * launch has to pay for ASAR unpack, on-access AV scans of the
 * freshly-extracted Node child binary, and the fork itself — all of
 * which can blow well past a few hundred ms on Windows / macOS
 * Gatekeeper systems. Subsequent launches are usually subsecond
 * because the OS has the files cached.
 *
 * Placement is independent from process supervision, so every target
 * receives the same connection grace period.
 */
const AGENTLET_READY_TIMEOUT_MS = 20_000;

interface CachedAgent {
  sessionId: string;
  pid: number;
  /** Which agentlet instance owns this agent. */
  agentletId: string;
  threadId: string;
  namespace?: Namespace;
  /** Subset of spawn-time session preferences applied via harness CLI flags. */
  appliedSessionPreferences?: HarnessSessionPreferences;
  /** A failed compensation must be retried before this slot can be reused. */
  cleanupRequired?: boolean;
}

const threadToAgent = new Map<string, CachedAgent>();
const releaseOperations = new Map<string, Promise<void>>();
const spawnOperations = new Map<
  string,
  {
    agentletId: string;
    threadId: string;
    namespace?: Namespace;
    token: symbol;
    promise: Promise<{
      agentletId: string;
      sessionId: string;
      pid: number;
      appliedSessionPreferences?: HarnessSessionPreferences;
    }>;
  }
>();

/** @deprecated Use threadId directly — kept for backwards compat during migration. */
export function threadKey(_canvasId: string, threadId: string): string {
  return threadId;
}

/** Resolve one explicitly targeted execution node. */
function readTargetAgentlet(agentletId: string): { agentletId: string } | null {
  const resolved = resolveConnectedAgentletId(agentletId);
  return resolved ? { agentletId: resolved } : null;
}

/**
 * Poll {@link readTargetAgentlet} until the target agentlet is online or
 * `timeoutMs` elapses. Returns the resolved descriptor or `null` on
 * timeout.
 */
async function waitForTargetAgentlet(
  agentletId: string,
  timeoutMs: number,
): Promise<{ agentletId: string } | null> {
  const deadline = Date.now() + timeoutMs;
  let agentlet = readTargetAgentlet(agentletId);
  while (!agentlet && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    agentlet = readTargetAgentlet(agentletId);
  }
  return agentlet;
}

/**
 * Wait for `sessionId` to report `connected` on the server's
 * connection registry, or return null on timeout.
 */
async function waitForAgentConnection(
  agentletId: string,
  sessionId: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const gateway = getAgentletGateway();
    const conn = gateway?.getSession(agentletId, sessionId);
    if (conn?.status === 'connected') return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/**
 * Ensure a live agent process exists for `threadId`, spawning (or
 * resuming) one via the agentlet if needed.
 *
 * Each thread gets its OWN process — we never share an agentlet
 * connection across threads, even when the recipes are identical,
 * because the upstream CLI's state (session pool, current model,
 * mode) is per-process and would bleed across threads otherwise.
 *
 * Resume: when `existingSessionId` is provided (from the persisted
 * session store), the spawn request includes it so the agentlet can
 * resume a suspended session via `session/resume` or `session/load`
 * instead of creating a new one. The store only persists a sessionId
 * after the FIRST successful prompt for that thread (see
 * `AcpSessionEntry.persistedToDisk` in `session-registry.ts`), which
 * sidesteps the otherwise-common case where an agent like Copilot CLI
 * doesn't persist empty in-memory sessions across process lifetimes —
 * trying to `session/load` such an id would return `Resource not found`
 * and fail the whole spawn. If a resume still fails for a stored id
 * (e.g. the agent itself was wiped between restarts), the orchestrator
 * surfaces the agentlet error to the caller; the user can drop the
 * thread and start a fresh one.
 *
 * `env` is the L1-assembled agent reachback env (Sediment's
 * `HUABU_RFS_URL` / `HUABU_THREAD_ID`), passed straight through to the
 * spawn call — this module neither builds nor interprets it.
 *
 * Cold-start tolerance: we wait up to {@link AGENTLET_READY_TIMEOUT_MS}
 * for the agentlet to come online and up to 3 s for the freshly-spawned
 * agent to finish its handshake. Only after both windows expire (or the
 * target stays unavailable) do we surface a user-facing error.
 *
 * Throws when:
 *   • the target agentlet does not come online,
 *   • the agentlet RPC for spawn fails.
 *
 * Idempotent within a single agentlet's lifetime — repeat calls for
 * the same device and namespace/thread identity return the same `sessionId`
 * until the agent dies or the agentlet is re-forked. Omitting namespace creates
 * an exact unqualified legacy channel, distinct from every qualified one.
 */
/** Process policy of a long-lived, host-owned session that differs from the runtime default. */
export interface AcpLaunchPolicy {
  /** Overrides the runtime idle timeout for this thread; 0 never suspends it. */
  readonly idleTimeoutSecs?: number;
  /** Does not count toward the device's agent limit and is not refused at it. */
  readonly reserved?: boolean;
  /** `_meta` of the ACP session lifecycle requests. */
  readonly sessionNewMeta?: Readonly<Record<string, unknown>>;
}

export async function ensureAgentForThread(
  agentletId: string,
  threadId: string,
  recipe: AcpBindingRecipe,
  existingSessionId?: string,
  env?: Record<string, string>,
  idleTimeoutSecs = 600,
  workloadType: WorkloadType = 'Deployment',
  namespace?: Namespace,
  sessionPreferences?: HarnessSessionPreferences,
  /** Options that do not apply to every spawn; new ones go here, not in another positional parameter. */
  options?: {
    launchPolicy?: Pick<AcpLaunchPolicy, 'reserved' | 'sessionNewMeta'>;
  },
): Promise<{
  agentletId: string;
  sessionId: string;
  pid: number;
  appliedSessionPreferences?: HarnessSessionPreferences;
}> {
  acpBindingRecipeSchema.parse(recipe);
  namespace = namespace ? captureAcpNamespace(namespace) : undefined;
  recipe = structuredClone(recipe);
  env = env ? { ...env } : undefined;
  const clonedPreferences = sessionPreferences
    ? { ...sessionPreferences }
    : undefined;
  agentletId = resolveConnectedAgentletId(agentletId) ?? agentletId;
  const key = acpTransportKey(agentletId, threadId, namespace);
  if (acpSessionRegistry.isClosing(agentletId, threadId, namespace))
    throw new Error(`ACP thread '${threadId}' is closing`);
  const existing = spawnOperations.get(key);
  if (existing) return existing.promise;
  const releasePreparation = acpSessionRegistry.reservePreparation(
    agentletId,
    threadId,
    namespace,
  );
  const token = Symbol('ACP spawn operation');
  const promise = (async () => {
    try {
      return await ensureAgentForThreadInner(
        agentletId,
        threadId,
        recipe,
        existingSessionId,
        env,
        idleTimeoutSecs,
        workloadType,
        namespace,
        clonedPreferences,
        options?.launchPolicy,
      );
    } finally {
      if (spawnOperations.get(key)?.token === token)
        spawnOperations.delete(key);
      releasePreparation();
    }
  })();
  spawnOperations.set(key, { agentletId, threadId, namespace, token, promise });
  return promise;
}

async function ensureAgentForThreadInner(
  agentletId: string,
  threadId: string,
  recipe: AcpBindingRecipe,
  existingSessionId: string | undefined,
  env: Record<string, string> | undefined,
  idleTimeoutSecs: number,
  workloadType: WorkloadType,
  namespace: Namespace | undefined,
  sessionPreferences: HarnessSessionPreferences | undefined,
  launchPolicy:
    | Pick<AcpLaunchPolicy, 'reserved' | 'sessionNewMeta'>
    | undefined,
): Promise<{
  agentletId: string;
  sessionId: string;
  pid: number;
  appliedSessionPreferences?: HarnessSessionPreferences;
}> {
  const agentlet = await waitForTargetAgentlet(
    agentletId,
    AGENTLET_READY_TIMEOUT_MS,
  );
  if (!agentlet) {
    throw new AcpServiceError(
      'placement_unavailable',
      `Target agentlet '${agentletId}' is not connected.`,
    );
  }

  if (acpSessionRegistry.isClosing(agentletId, threadId, namespace))
    throw new Error(`ACP thread '${threadId}' is closing`);
  const cacheKey = acpTransportKey(agentlet.agentletId, threadId, namespace);
  const cached = threadToAgent.get(cacheKey);
  if (cached) {
    if (cached.cleanupRequired)
      throw new AcpServiceError(
        'cleanup_failed',
        `External agent for '${threadId}' still requires process reclamation`,
      );
    const gateway = getAgentletGateway();
    const conn = gateway?.getSession(cached.agentletId, cached.sessionId);
    if (conn && conn.status === 'connected') {
      return {
        agentletId: cached.agentletId,
        sessionId: cached.sessionId,
        pid: cached.pid,
        ...(cached.appliedSessionPreferences
          ? { appliedSessionPreferences: cached.appliedSessionPreferences }
          : {}),
      };
    }
    threadToAgent.delete(cacheKey);
  }

  const gateway = getAgentletGateway();
  if (!gateway) {
    throw new AcpServiceError(
      'bridge_not_mounted',
      'Agentlet Gateway is not mounted',
    );
  }

  // `env` is the L1-assembled reachback env (canvas-scoped RFS URL +
  // thread id). It is passed straight through — this module never reads
  // a host port or interprets any entry. AGENTLET_SERVER / AGENTLET_TOKEN
  // are injected by the daemon itself.
  const spawnEnv = env && Object.keys(env).length > 0 ? env : undefined;
  const supportsSessionPreferences =
    recipe.launch !== undefined &&
    gateway.getAgentlet?.(agentlet.agentletId)?.agentletProfile?.capabilities
      ?.sessionPreferences === true;
  const preferenceAttempts = supportsSessionPreferences
    ? buildSessionPreferenceAttempts(sessionPreferences)
    : [undefined];

  let sessionId!: string;
  let pid!: number;
  let appliedSessionPreferences: HarnessSessionPreferences | undefined;
  try {
    for (let index = 0; index < preferenceAttempts.length; index++) {
      const attemptPreferences = preferenceAttempts[index];
      try {
        const result = await gateway.spawnOnAgentlet(agentlet.agentletId, {
          appId: namespace
            ? threadIdentityKey({ threadId, namespace })
            : threadId,
          workloadType,
          ...(launchPolicy?.reserved ? { reserved: true } : {}),
          ...(existingSessionId ? { sessionId: existingSessionId } : {}),
          sessionSpec: {
            ...(recipe.launch
              ? {
                  launch: recipe.launch,
                }
              : { command: recipe.command }),
            ...(attemptPreferences
              ? { sessionPreferences: attemptPreferences }
              : {}),
            cwd: recipe.cwd,
            autoRestart: recipe.autoRestart,
            idleTimeoutSecs,
            ...(launchPolicy?.sessionNewMeta
              ? { sessionNewMeta: { ...launchPolicy.sessionNewMeta } }
              : {}),
            env: spawnEnv,
          },
        });
        sessionId = result.sessionId;
        pid = result.pid;
        appliedSessionPreferences = result.appliedSessionPreferences;
        break;
      } catch (err) {
        const hasFallback = index < preferenceAttempts.length - 1;
        if (
          attemptPreferences !== undefined &&
          hasFallback &&
          isRetryableSessionPreferenceBootstrapError(err)
        ) {
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (existingSessionId && isSessionResumeUnavailableError(err)) {
      throw new AcpServiceError(
        'session_resume_unavailable',
        `External agent '${recipe.alias}' can no longer resume session '${existingSessionId}'`,
      );
    }
    if (
      err instanceof AgentletRequestError &&
      err.data &&
      typeof err.data === 'object' &&
      (err.data as { code?: unknown }).code === 'capacity_exhausted'
    ) {
      const data = err.data as {
        limit?: unknown;
        active?: {
          total?: unknown;
          jobs?: unknown;
          deployments?: unknown;
          unknown?: unknown;
          stopping?: unknown;
        };
      };
      const diagnostic =
        Number.isSafeInteger(data.limit) &&
        Number.isSafeInteger(data.active?.total) &&
        Number.isSafeInteger(data.active?.jobs) &&
        Number.isSafeInteger(data.active?.deployments) &&
        Number.isSafeInteger(data.active?.unknown) &&
        Number.isSafeInteger(data.active?.stopping)
          ? `limit ${String(data.limit)}; active ${String(data.active?.total)} (${String(data.active?.jobs)} Jobs, ${String(data.active?.deployments)} Deployments, ${String(data.active?.unknown)} unclassified, ${String(data.active?.stopping)} stopping)`
          : message;
      throw new AcpServiceError(
        'capacity_exhausted',
        `External agent capacity is exhausted: ${diagnostic}`,
      );
    }
    // The agentlet RPC itself rejected — typically a bad recipe
    // (command not found, cwd missing) or a daemon-side validation
    // failure. Preserve the daemon's message so the UI can surface
    // the specific reason (e.g. ENOENT path).
    throw new AcpServiceError(
      'spawn_failed',
      `Failed to spawn external agent '${recipe.alias}': ${message}`,
    );
  }

  // Own the process as soon as spawn succeeds, including a failed handshake
  // whose compensation cannot be confirmed. Teardown can then retry it.
  const spawned: CachedAgent = {
    sessionId,
    pid,
    agentletId: agentlet.agentletId,
    threadId,
    namespace,
    ...(appliedSessionPreferences ? { appliedSessionPreferences } : {}),
  };
  threadToAgent.set(cacheKey, spawned);

  // Wait for the agent's WS handshake to complete before reporting
  // success. If the agent never reaches `connected` within the window
  // we surface a `connect_timeout` — the spawn succeeded but the
  // process is silent. Common when the agent is blocked on
  // interactive auth (Copilot OAuth expired) or crashed on startup.
  const connected = await waitForAgentConnection(
    agentlet.agentletId,
    sessionId,
    3000,
  );
  if (!connected) {
    try {
      const result = await gateway.stopOnAgentlet(agentlet.agentletId, {
        sessionId,
      });
      if (!result.stopped) {
        throw new Error('Agentlet did not confirm process reclamation');
      }
      if (threadToAgent.get(cacheKey) === spawned)
        threadToAgent.delete(cacheKey);
    } catch (error) {
      spawned.cleanupRequired = true;
      throw new AcpServiceError(
        'cleanup_failed',
        `External agent '${recipe.alias}' did not connect and its process could not be reclaimed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    throw new AcpServiceError(
      'connect_timeout',
      `External agent '${recipe.alias}' started but did not respond within 3s. The agent may need to re-authenticate (e.g. Copilot OAuth) or has crashed on startup.`,
    );
  }

  return {
    agentletId: agentlet.agentletId,
    sessionId,
    pid,
    ...(appliedSessionPreferences ? { appliedSessionPreferences } : {}),
  };
}

/**
 * Stop the exact spawned process and then drop the cached mapping.
 * Concurrent calls share one stop operation; failures retain the mapping
 * so the caller can retry instead of losing ownership. Omitting namespace
 * requires one unique device/public-thread scope across live processes and
 * pending preparations. Qualified cleanup fences only its own admissions and
 * waits for its reserved startup before reclaiming the exact native session.
 */
export async function releaseThread(
  agentletId: string,
  threadId: string,
  namespace?: Namespace,
): Promise<void> {
  agentletId = resolveConnectedAgentletId(agentletId) ?? agentletId;
  namespace = namespace ? captureAcpNamespace(namespace) : undefined;
  const scopes = acpSessionRegistry.scopes(agentletId, threadId);
  for (const [key, cached] of [...threadToAgent, ...spawnOperations]) {
    if (cached.agentletId === agentletId && cached.threadId === threadId)
      scopes.set(key, cached.namespace);
  }
  if (!namespace && scopes.size > 1)
    throw new Error(`Ambiguous ACP thread '${threadId}'; supply its namespace`);
  const key = namespace
    ? acpTransportKey(agentletId, threadId, namespace)
    : (scopes.keys().next().value ?? acpTransportKey(agentletId, threadId));
  namespace = namespace ?? scopes.get(key);
  const inFlight = releaseOperations.get(key);
  if (inFlight) return inFlight;
  const cleanup = acpSessionRegistry.beginCleanup(
    agentletId,
    threadId,
    namespace,
  );
  const operation = (async () => {
    try {
      // Reservations include session setup and direct spawn calls. A late
      // result stays owned until its exact process can be reclaimed.
      await cleanup.settled;
      if (namespace) acpSessionRegistry.remove(agentletId, threadId, namespace);
      const cached = threadToAgent.get(key);
      if (!cached) return;
      const gateway = getAgentletGateway();
      if (!gateway) throw new Error('Agentlet Gateway is not mounted');
      const result = await gateway.stopOnAgentlet(cached.agentletId, {
        sessionId: cached.sessionId,
      });
      if (!result.stopped) {
        throw new Error('Agentlet did not confirm process reclamation');
      }
      if (threadToAgent.get(key) === cached) threadToAgent.delete(key);
    } catch (error) {
      throw new AcpServiceError(
        'cleanup_failed',
        `Failed to reclaim external agent for '${threadId}': ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  })();
  releaseOperations.set(key, operation);
  try {
    await operation;
  } finally {
    if (releaseOperations.get(key) === operation) releaseOperations.delete(key);
    cleanup.release();
  }
}

/** Test-only: clear the cache between vitest cases. */
export function _resetSpawnOrchestratorForTests(): void {
  threadToAgent.clear();
  releaseOperations.clear();
  spawnOperations.clear();
}
