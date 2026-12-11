/** Protocol version */
export const PROTOCOL_VERSION = '1.0.0';

/** Agentlet → Server method names */
export const AgentletMethods = {
  HELLO: 'agentlet/hello',
} as const;

/** Agent → Server method names */
export const AgentMethods = {
  HELLO: 'agent/hello',
  EXITED: 'agent/exited',
  RESTARTED: 'agent/restarted',
  GOODBYE: 'agent/goodbye',
  OVERFLOW: 'agent/overflow',
  SUSPENDED: 'agent/suspended',
  PONG: 'agent/pong',
} as const;

/** Server → Agent method names */
export const ServerMethods = {
  CHALLENGE: 'agentlet/challenge',
  REPLAY: 'server/replay',
  PING: 'server/ping',
  SHUTDOWN: 'server/shutdown',
  SPAWN: 'server/spawn',
  STOP: 'server/stop',
  LIST: 'server/list',
  SEND_RESOURCE: 'server/sendResource',
  DISCOVER_HARNESSES: 'server/discoverHarnesses',
} as const;

/** Error codes used in agent/hello rejection */
export const ErrorCodes = {
  INVALID_TOKEN: -32001,
  VERSION_MISMATCH: -32002,
  HANDSHAKE_TIMEOUT: -32003,
  DUPLICATE_SESSION: -32004,
  INVALID_REQUEST: -32600,
  PARSE_ERROR: -32700,
} as const;

/** Daemon-owned coordinates and credentials; never session/bootstrap overrides. */
export const DAEMON_ENV_KEYS = ['AGENTLET_SERVER', 'AGENTLET_TOKEN'] as const;

/** One-time enrollment code the daemon reads once at startup and removes from
 * its own environment; never forwarded to spawned agents. */
export const ENROLLMENT_CODE_ENV = 'AGENTLET_ENROLLMENT_CODE';
