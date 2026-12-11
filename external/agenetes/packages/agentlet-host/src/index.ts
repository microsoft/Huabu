/**
 * `@agenetes/agentlet-host` — the Agenetes agentlet transport host.
 *
 * This package mounts `@agenetes/agentlet-gateway` and the process-lifecycle glue
 * that Sediment (L1) previously carried inline under
 * `apps/server/src/modules/agent/acp/`. It owns exactly one embedded
 * agentlet: it mounts the Agentlet Gateway onto the host's
 * Fastify app, forks & supervises the agentlet daemon child, and
 * authenticates its handshake against a host-injected connection token.
 *
 * It is deliberately host-agnostic: every piece of Sediment deployment
 * knowledge (data directory, daemon entry path, connection token) is
 * injected by the host through {@link mountAgenetes}. The package
 * resolves no paths and reads no Sediment-specific env vars.
 *
 */

import { mountAgentProfileRegistry } from './agent-profile-mount.js';
import { setAgentletAccessPolicy } from './agentlet-resolution.js';
import { getDaemonAuth } from './daemon-auth.js';
import { getDaemonSupervisor } from './daemon-supervisor.js';
import { mountAgentletGateway } from './gateway-mount.js';

import type { MountAgentProfileOptions } from './agent-profile-mount.js';
import type {
  AgentletConnection,
  AgentletGateway,
  AgentletGatewayOptions,
} from '@agenetes/agentlet-gateway';
import type { FastifyInstance } from 'fastify';

export { getAgentProfileRegistry } from './agent-profile-mount.js';
export {
  resolveConnectedAgentletId,
  resolveConnectedAgentletIdFromConnections,
} from './agentlet-resolution.js';
export {
  ACP_UPGRADE_PATH,
  getAgentletGateway,
  getAgentletServer,
  mountAgentletGateway,
} from './gateway-mount.js';
export {
  getDaemonSupervisor,
  getDaemonStatus,
  _resetDaemonSupervisorForTests,
} from './daemon-supervisor.js';
export { getDaemonAuth, _resetDaemonAuthForTests } from './daemon-auth.js';

export type { AttachOptions } from './daemon-supervisor.js';
export type { MountAgentProfileOptions } from './agent-profile-mount.js';
export type {
  MountAcpOptions,
  MountAgentletGatewayOptions,
} from './gateway-mount.js';
export type { AgentletStatus } from '@agenetes/protocol';
// Transport wire types re-surfaced from the underlying agentlet protocol,
// so the ACP driver can type its client against the transport facade
// without importing @agentlet/protocol directly (agentlet stays hidden
// behind this L2 transport package).
export type { AgentletConnection };
export type { AgentletHelloContext } from '@agenetes/agentlet-gateway';
export type AgentConnection = Omit<
  AgentletConnection,
  'sessionProfile' | 'agentletProfile'
>;
export type {
  AcpMessage,
  HarnessSessionPreferences,
  LifecycleEvent,
} from '@agentlet/protocol';
export { AgentletRequestError } from '@agenetes/agentlet-gateway';
export { AgentProfileError } from '@agenetes/agent-profile';
export type {
  AcpCommandProfile,
  AgentProfile,
  AgentProfileRegistry,
} from '@agenetes/agent-profile';

/** Host-injected configuration for {@link mountAgenetes}. */
export interface MountAgenetesOptions {
  /**
   * Global, non-ephemeral connection token owned by the host (L1
   * config). Every agentlet control channel and per-session relay
   * socket must present this token. Unlike the previous per-fork mint,
   * this value is stable across daemon restarts so agent reachback
   * credentials survive a re-fork.
   */
  connectionToken: string;
  /**
   * Absolute directory for host-owned state used by supervisor cleanup.
   */
  dataDir: string;
  /**
   * Absolute path to the agentlet daemon entry script, resolved by the
   * host from its own deployment layout (dev vs bundled). The host
   * owns this knowledge; this package never resolves paths.
   */
  daemonEntryPath: string;
  /** Opaque, non-secret bootstrap values forwarded through Agentlet's generic CLI. */
  bootstrapEnv?: Readonly<Record<string, string>>;
  /** Resolve the host-owned process limit on each supervised daemon start. */
  getMaxAgents?: () => number | Promise<number>;
  /**
   * Host-namespaced environment isolation for the forked daemon and
   * every agent it spawns. `hostEnvPrefix` names the host's env
   * namespace (e.g. `HUABU_`); any inherited variable in that namespace
   * is dropped before the daemon inherits it unless it appears in
   * `hostEnvAllowlist`. Non-namespaced OS/toolchain variables always
   * pass through. Leave unset to inherit the full environment.
   */
  hostEnvPrefix?: string;
  hostEnvAllowlist?: readonly string[];
  /**
   * Override the Gateway authenticator. Defaults to the
   * connection-token validator in {@link getDaemonAuth}.
   */
  authenticate?: AgentletGatewayOptions['authenticateAgentlet'];
  enableDeviceEnrollment?: boolean;
  /** Whether this host owns a supervised daemon; false for remote-only hosts. */
  supervise?: boolean;
  /** Host authorization for device placement, including hostname resolution. */
  canAccessAgentlet?: (agentletId: string, requestedId: string) => boolean;
  /**
   * Host-owned storage for the ordinary Profile registry.
   */
  profiles?: MountAgentProfileOptions;
}

/**
 * Mount the Agenetes agentlet transport host onto a Fastify app.
 *
 * Wires the three pieces in dependency order:
 *   1. Store the host connection token so handshakes can be validated.
 *   2. Mount the stateless Agentlet Gateway.
 *   3. Mount the durable Agent Profile registry when configured.
 *   4. Fork & supervise the agentlet daemon child.
 *
 * Idempotent — the underlying server mount and supervisor attach are
 * each no-ops on a second call.
 */
export function mountAgenetes(
  app: FastifyInstance,
  opts: MountAgenetesOptions,
): AgentletGateway {
  getDaemonAuth().setDaemonToken(opts.connectionToken);
  setAgentletAccessPolicy(opts.canAccessAgentlet);
  app.addHook('preClose', async () => setAgentletAccessPolicy());

  const gateway = mountAgentletGateway(app, {
    authenticate: opts.authenticate,
    enableDeviceEnrollment: opts.enableDeviceEnrollment,
  });

  if (opts.profiles) {
    mountAgentProfileRegistry(app, opts.profiles);
  }

  if (opts.supervise !== false)
    getDaemonSupervisor().attach(app, {
      daemonEntryPath: opts.daemonEntryPath,
      bootstrapEnv: opts.bootstrapEnv,
      dataDir: opts.dataDir,
      getMaxAgents: opts.getMaxAgents,
      hostEnvPrefix: opts.hostEnvPrefix,
      hostEnvAllowlist: opts.hostEnvAllowlist,
    });

  return gateway;
}
