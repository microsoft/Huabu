// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import compress from '@fastify/compress';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import staticPlugin from '@fastify/static';
import { fastify, type FastifyBaseLogger } from 'fastify';

import { getConnectionToken } from './connection-token.js';
import { getDataDir } from './data-dir.js';
import { setHostServerPort } from './host-port.js';
import deviceFilesRoutes from './modules/agent/acp/device-files.route.js';
import { registerHarnessProfileDiscovery } from './modules/agent/acp/harness-profile-discovery.js';
import {
  acpAgentCliRoutes,
  acpAgentletRoutes,
  acpProfilesRoutes,
  acpThreadsRoutes,
  connectionTokenRoutes,
  externalAgentRuntimeConfigRoutes,
  getExternalAgentRuntimeConfig,
  getAgentProfileRegistry,
  installAcpProfileCachePort,
  mountAgenetes,
  resolveDaemonRuntime,
} from './modules/agent/acp/index.js';
import { agentProfileRecordStore } from './modules/agent/acp/profile-registry-store.js';
import { isCurrentReachback } from './modules/agent/acp/reachback-conversation.js';
import { initializeAgentDefaults } from './modules/agent/agent-defaults.js';
import agentDefaultsRoutes from './modules/agent/agent-defaults.route.js';
import { agentThreadService } from './modules/agent/agent-thread.service.js';
import agentRoutes from './modules/agent/agent.route.js';
import agentChangeReviewConfigRoutes from './modules/agent/change-review-config.route.js';
import {
  conversationStamps,
  feedConversationMentions,
} from './modules/agent/conversation/artifact-mentions.js';
import {
  findStaleConversations,
  removeStaleConversation,
} from './modules/agent/conversation/stale-conversations.js';
import inboxRoutes, {
  inboxRoutes as createInboxRoutes,
} from './modules/agent/inbox.route.js';
import llmRoutes from './modules/agent/llm.route.js';
import { registerOpCounterHook } from './modules/agent/memory/op-counter-hook.js';
import skillsRoutes from './modules/agent/skills.route.js';
import { feedDispatchMentions } from './modules/agent/space-assistant/dispatch-mentions.js';
import { spaceDispatchService } from './modules/agent/space-assistant/dispatch-service.js';
import { routerPool } from './modules/agent/space-assistant/router-pool.js';
import { getSpaceAssistantSettings } from './modules/agent/space-assistant/settings.js';
import spaceAssistantRoutes from './modules/agent/space-assistant/space-assistant.route.js';
import artifactRoute from './modules/artifact/artifact.route.js';
import { startArtifactSweep } from './modules/artifact/sweep/schedule.js';
import canvasRoutes from './modules/canvas/canvas.route.js';
import { setCommitReactions } from './modules/canvas/commit-follow-up.js';
import { resetExternalNoteSessions } from './modules/canvas/external-watcher.js';
import externalNoteRoutes from './modules/canvas/external.route.js';
import presenceRoutes from './modules/canvas/presence.route.js';
import syncRoutes from './modules/canvas/sync.route.js';
import {
  connectedDeviceAccess,
  readDeviceAccess,
} from './modules/identity/agent-credentials.js';
import { createIdentity, registerIdentity } from './modules/identity/index.js';
import peopleRoutes from './modules/identity/people.route.js';
import integrationsRoutes from './modules/integrations/integrations.route.js';
import interactiveViewRoutes from './modules/interactive-view/interactive-view.route.js';
import {
  preprocessAfterWrites,
  waitForNodePreprocessing,
} from './modules/preprocessing/node-jobs.js';
import rfsRoutes from './modules/remote_fs/rfs.route.js';
import canaryRedeployRoutes from './modules/security/canary-redeploy.route.js';
import { createCorsOptions } from './modules/security/cors.js';
import deploymentRoutes from './modules/security/deployment.route.js';
import {
  registerHostGuard,
  registerOriginGuard,
  resolveAllowedHostnames,
} from './modules/security/index.js';
import { resolveConfiguredPublicOrigin } from './modules/security/public-origin.js';
import { createApplicationRateLimitOptions } from './modules/security/rate-limit.js';
import { registerSpaceAccess } from './modules/security/space-access.js';
import serviceRoutes from './modules/services/services.route.js';
import { closeStorage } from './modules/storage/index.js';
import webRoutes from './modules/web/web.route.js';
import { registerWebShell } from './modules/web-shell.js';
import { workspaceScopedRoutes } from './modules/workspace/scoped-routes.js';
import { registerWorkspaceRequiredGuard } from './modules/workspace-required.js';
import { initWorkspaceFromEnv } from './modules/workspace.js';
import workspaceRoutes from './modules/workspace.route.js';
import workspacesRoutes from './modules/workspaces.route.js';
import { preloadSkills } from './prompt/index.js';
import { getDeploymentEnvironment } from './security/deployment-settings.js';
import { MAX_UPLOAD_BYTES } from './upload-limits.js';
import { logger } from './utils/logger.js';

// Lock the workspace at startup if HUABU_WORKSPACE is set (managed mode).
// In free mode this is a no-op and the client will activate at runtime.
initWorkspaceFromEnv();

// Eagerly scan + validate every SKILL.md frontmatter at boot so a malformed
// skill (missing `appliesTo`, mismatched `id`, etc.) crashes the process at
// startup instead of surfacing as a 500 on the first agent request. The
// catalogue rendered into every system prompt depends on this metadata
// being consistent — see apps/server/src/prompt/skills/loader.ts.
preloadSkills();

// Inject our shared pino instance (see utils/logger.ts) so that
// Fastify's request-scoped `request.log.*` and service-layer
// `getLogger('subsystem')` calls share the same streams, level config,
// and on-disk log file. Avoids the historical split between Fastify's
// own structured logs and ad-hoc `console.*` calls scattered across
// the service layer.
//
// The cast through `FastifyBaseLogger` is a TS-only workaround:
// pino 10 added `msgPrefix` to its `BaseLogger` interface but
// Fastify 5's `FastifyBaseLogger` doesn't declare it. Runtime is
// fully compatible — pino's `Logger` is a superset of every method
// Fastify actually invokes. Without the cast, every downstream
// plugin / route that takes `FastifyInstance` would see the generic
// resolved to pino's stricter `Logger` and fail to type-check.
export const app = fastify({
  loggerInstance: logger as unknown as FastifyBaseLogger,
  bodyLimit: MAX_UPLOAD_BYTES, // large enough for canvas bundle imports
});

// Register response compression
app.register(compress);

// ── CORS ─────────────────────────────────────────────────────────────
// Locked down to a static allowlist derived from `HUABU_ALLOWED_HOSTS`
// plus the loopback defaults — see `modules/security`. The cross-origin
// write guard (see `origin-guard.ts`) enforces the same allowlist for
// non-safe methods at the HTTP layer using `Sec-Fetch-Site` with an
// `Origin`/loopback fallback; this CORS config keeps the browser from
// even attempting cross-origin reads of sensitive GET endpoints.
const allowedHostnames = resolveAllowedHostnames();
app.register(cors, createCorsOptions(allowedHostnames));

// ── Network security guards ──────────────────────────────────────────
// Registered before identity admission so misaddressed requests fail fast with
// a clear 403 instead of an auth challenge. Order matters:
//   hostGuard → originGuard → identity → workspace guard → Space access → routes.
registerHostGuard(app);
registerOriginGuard(app);

// Bound request admission independently from authentication. The limiter keys
// the direct TCP peer and deliberately ignores forwarding headers; supported
// reverse proxies therefore share one conservative bucket until Huabu defines
// an explicit trusted-proxy contract.
app.register(rateLimit, createApplicationRateLimitOptions());

// Register multipart for file uploads.
// The file-size ceiling is shared with `bodyLimit` above and tunable via
// `HUABU_MAX_UPLOAD_BYTES`; canvas imports bundle their `.artifacts/` dir
// and can be large.
app.register(multipart, {
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
  },
});

// Identity is selected once; a failed Bubble lookup never becomes local access.
const identity = createIdentity(getDeploymentEnvironment());
registerIdentity(app, {
  enrollments: identity.enrollments,
  service: identity.service,
  getConnectionToken,
  isCurrentReachback,
  secureOrigin: resolveConfiguredPublicOrigin()?.startsWith('https:') ?? false,
});
// An embedded Bubble serves its own API beside Huabu's, behind the same host,
// origin and rate-limit guards; clients address it as `<origin>/bubble`.
if (identity.bubble) app.register(identity.bubble, { prefix: '/bubble' });
app.register(peopleRoutes, {
  prefix: '/api/people',
  service: identity.service,
});

// Register @fastify/static to enable `reply.sendFile()`.
// Actual artifact serving uses a dynamic root resolved at request time
// (see artifact.route.ts), so we pass `serve: false` here and use the
// OS temp dir as a throwaway root that is never directly served.
app.register(staticPlugin, {
  root: tmpdir(),
  serve: false,
});

// Guard: reject requests to non-workspace routes when workspace is not yet configured.
// The workspace routes themselves are always allowed so the client can set the path.
registerWorkspaceRequiredGuard(app);

// Every Space a request names is authorized before its route runs.
registerSpaceAccess(app);

app.register(agentRoutes, { prefix: '/api/agent' });
app.register(inboxRoutes, { prefix: '/api/agent' });
app.register(agentChangeReviewConfigRoutes, {
  prefix: '/api/agent-change-review',
});
app.register(canvasRoutes, { prefix: '/api/canvas' });
app.register(externalNoteRoutes, { prefix: '/api/canvas' });
app.register(syncRoutes, { prefix: '/api/canvas' });
app.register(presenceRoutes, { prefix: '/api/canvas' });
app.register(webRoutes, { prefix: '/api/web' });
app.register(artifactRoute, { prefix: '/api/canvas' });

app.register(llmRoutes, { prefix: '/api/llm' });
app.register(integrationsRoutes, { prefix: '/api/integrations' });
app.register(serviceRoutes, { prefix: '/api/services' });
app.register(deploymentRoutes, {
  prefix: '/api/deployment',
  deviceEnrollment: identity.enrollments
    ? 'available'
    : identity.bubble
      ? 'public-origin-missing'
      : 'local-mode',
});
app.register(canaryRedeployRoutes, {
  prefix: '/api/deployment/canary',
});
app.register(interactiveViewRoutes, { prefix: '/api/interactive-views' });
app.register(skillsRoutes, { prefix: '/api/skills' });
app.register(workspaceRoutes, { prefix: '/api/workspace' });
app.register(workspacesRoutes, { prefix: '/api/workspaces' });
app.register(rfsRoutes, { prefix: '/api/rfs' });
app.register(createInboxRoutes('/:canvasId/agent/:threadId/inbox'), {
  prefix: '/api/rfs',
});
app.register(
  workspaceScopedRoutes(createInboxRoutes('/:canvasId/agent/:threadId/inbox')),
  { prefix: '/api/rfs/w/:workspaceId' },
);
// An agent's reachback names the Workspace its run started in.
app.register(workspaceScopedRoutes(rfsRoutes), {
  prefix: '/api/rfs/w/:workspaceId',
});

// ── External agent (ACP) transport host ───────────────────────────────
// Mount the Agenetes agentlet transport host (`@agenetes/agentlet-host`).
// It mounts the Gateway and authenticates private user devices in Bubble mode.
// Local mode also supervises the implicit user's local agentlet daemon.
// The daemon owns the agent worker pool; the server selects a caller-owned
// Profile. Device credentials are revealed only by an explicit no-store action.
//
// L1 owns all deployment-layout knowledge and injects it downward:
// authentication, device ownership, the data directory, and the resolved
// absolute daemon entry path.
//
// Legacy migration: older builds persisted an `enabled` flag + shared
// token in `data/acp-config.json`. The file is no longer read; if it
// exists we silently delete it so a stale 0600 file does not linger.
// The transport host also drops `data/acp-tickets.json` on attach.
try {
  const legacyAcpConfigPath = join(getDataDir(), 'acp-config.json');
  unlinkSync(legacyAcpConfigPath);
  app.log.info(
    `[acp] removed legacy ${legacyAcpConfigPath} \u2014 pairing is now daemon-managed`,
  );
} catch (err) {
  // ENOENT is the happy path (no legacy file to remove); anything else
  // is non-fatal — the bridge does not depend on the file.
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
    app.log.warn({ err }, '[acp] could not remove legacy acp-config.json');
  }
}
const daemonRuntime = resolveDaemonRuntime();
if (!daemonRuntime.artifacts.serviceSdkEntry) {
  app.log.warn(
    '[acp] Service SDK artifact missing; direct HTTP remains available, rebuild client-runtime to use JS Service entries',
  );
}
const agentletGateway = mountAgenetes(app, {
  connectionToken: getConnectionToken(),
  // Placement only ever chooses among connected devices, whose owner the
  // handshake already established, so it reads no storage.
  canAccessAgentlet: (agentletId, requestedId) =>
    connectedDeviceAccess().canUse(agentletId, requestedId),
  ...(identity.authenticateAgentlet
    ? {
        enableDeviceEnrollment: !!identity.enrollments,
        authenticate: identity.authenticateAgentlet,
        supervise: false,
      }
    : {}),
  dataDir: getDataDir(),
  daemonEntryPath: daemonRuntime.artifacts.daemonEntry ?? '',
  bootstrapEnv: daemonRuntime.bootstrapEnv,
  getMaxAgents: async () => (await getExternalAgentRuntimeConfig()).maxAgents,
  // Host-namespaced env isolation: the agentlet daemon and every external
  // agent it spawns are host-agnostic and must receive their Huabu
  // coordinates only through explicit injection (per-agent reachback env),
  // never through ambient inheritance. Strip the entire `HUABU_` namespace
  // from the forked daemon's environment (empty allowlist — the daemon
  // needs none of it) so host secrets like `HUABU_SECRET_KEY` and unrelated
  // host config never leak into untrusted agent processes. See
  // docs/architecture/agent-reachback.md ("Environment injection and isolation").
  hostEnvPrefix: 'HUABU_',
  hostEnvAllowlist: [],
  profiles: {
    store: agentProfileRecordStore(
      identity.service.provider === 'bubble'
        ? 'user-agent-profiles'
        : 'agent-profiles',
    ),
    // Profiles name devices that may be offline: read ownership once per
    // registry operation. Only Bubble restricts devices to their owners;
    // local mode has one person, who may use every device, so it reads none.
    ...(identity.service.provider === 'bubble'
      ? {
          resolveAccess: async () => {
            const access = await readDeviceAccess();
            return (profile: { agentletId: string }) =>
              access.canUse(profile.agentletId);
          },
        }
      : {}),
    ...(identity.service.provider === 'local'
      ? { legacyStorageDir: join(getDataDir(), 'agent-team') }
      : {}),
    legacyCommandProfiles: [],
  },
});
let unregisterHarnessDiscovery: (() => void) | undefined;
app.addHook('onReady', async () => {
  agentThreadService.inbox.configure(identity.service, app.log);
  await agentThreadService.inbox.start();
  // Dispatches a restart left open resume here (local mode) or when their Workspace next calls in.
  // With the feature off nothing is looked for: no Space is asked about a queue.
  if ((await getSpaceAssistantSettings()).enabled) spaceDispatchService.kick();
  const registry = getAgentProfileRegistry();
  if (registry) await initializeAgentDefaults(await registry.listProfiles());
  unregisterHarnessDiscovery = registerHarnessProfileDiscovery({
    gateway: agentletGateway,
    getRegistry: getAgentProfileRegistry,
    log: app.log,
    onProfilesDiscovered: initializeAgentDefaults,
  });
});
app.addHook('preClose', async () => unregisterHarnessDiscovery?.());
app.addHook('preClose', () => agentThreadService.inbox.close());
app.addHook('onClose', async () => {
  spaceDispatchService.stop();
  await routerPool.stopAll();
});
// Files nothing uses any more go away on their own: once shortly after start,
// then daily. The agent domain says what conversations still mention.
startArtifactSweep(app, {
  mentions: feedConversationMentions,
  stamps: conversationStamps,
  stale: findStaleConversations,
  remove: removeStaleConversation,
  queued: feedDispatchMentions,
});
// Release every active external-note session on shutdown. Their `fs.watch`
// handles are otherwise only closed on a workspace switch, so a
// force-terminated process leaves them open — and on virtual/network
// filesystems (Google Drive) an abandoned watch request can stay wedged
// after the process is gone. Closing them here lets `app.close()` (driven
// by the SIGTERM/SIGINT handlers in server.ts) tear them down gracefully.
setCommitReactions(preprocessAfterWrites);
app.addHook('onClose', async () => resetExternalNoteSessions());
// Close the storage connections on graceful shutdown. Disk holds nothing a
// process exit would not release, so this earns its place by being the seat
// a connection-holding backend will need — a pool nobody closes leaks on
// every restart, and the lifecycle is where that is visible.
// Preprocessing follows every committed write and writes its result: what
// is running finishes first. One hook, so the order does not depend on the
// order hooks are run in.
app.addHook('onClose', async () => {
  await waitForNodePreprocessing();
  await closeStorage();
});
// Capture the bound TCP port for the local RFS reachback fallback. Public
// deployments use their configured canonical origin instead.
app.addHook('onListen', async () => {
  const addr = app.server.address();
  if (addr && typeof addr !== 'string') setHostServerPort(addr.port);
});
// Inject the L1-owned profile-schema-cache port into the ACP composition
// shell so out-of-turn meta pushes feed the cache without L2 importing it
// (M3). See modules/agent/acp/profile-cache-port.ts.
installAcpProfileCachePort();
app.register(acpProfilesRoutes, { prefix: '/api/acp' });
app.register(deviceFilesRoutes, { prefix: '/api/acp' });
app.register(agentDefaultsRoutes, { prefix: '/api/agent/defaults' });
app.register(spaceAssistantRoutes, { prefix: '/api/space-assistant' });
app.register(acpAgentletRoutes, { prefix: '/api/acp' });
app.register(acpAgentCliRoutes, { prefix: '/api/acp' });
app.register(acpThreadsRoutes, { prefix: '/api/acp' });
app.register(externalAgentRuntimeConfigRoutes, { prefix: '/api/acp' });
app.register(connectionTokenRoutes, {
  prefix: '/api/acp',
  enrollments: identity.enrollments,
});
app.log.info(
  '[acp] agentlet Gateway mounted — embedded agentlet will start on server ready',
);

// Memory op-counter: bump the per-canvas counter on every successful
// mutating HTTP request scoped to a canvas. Registered last so all
// route handlers are already in place. See
// `modules/agent/memory/op-counter-hook.ts` for the policy details
// (which URLs are skipped, how the weight is derived).
registerOpCounterHook(app);

// ── Electron / production: serve pre-built web assets ─────────────────
// When WEB_DIST_PATH is set (injected by the Electron main process at
// startup), Fastify serves the compiled web SPA from that directory.
// All non-/api paths fall back to index.html so React Router works.
// In dev mode and standalone-server deployments this block is skipped
// entirely — no behaviour change.
const webDistPath = process.env.WEB_DIST_PATH;
if (webDistPath) {
  registerWebShell(app, webDistPath);
  app.log.info(`[web] serving static assets from ${webDistPath}`);
}
