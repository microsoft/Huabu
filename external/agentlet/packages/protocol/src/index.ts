// @agentlet/protocol — Shared type definitions for the Agentlet protocol
//
// This package is the single source of truth for all protocol types.
// Both the `agentlet` daemon and its host-side Gateway depend on it.

export {
  PROTOCOL_VERSION,
  DAEMON_ENV_KEYS,
  AgentletMethods,
  AgentMethods,
  ServerMethods,
  ErrorCodes,
  ENROLLMENT_CODE_ENV,
} from './constants.js';

export * from './filesystem.js';

export {
  DEVICE_AUTH_QUERY,
  DEVICE_HELLO_SCHEME,
  DEVICE_PROOF_DOMAIN,
  deviceProofInput,
} from './device-enrollment.js';
export type {
  DeviceProofFields,
  DevicePublicKey,
  DeviceTokens,
  RedeemEnrollmentRequest,
  RefreshChallengeRequest,
  RefreshChallengeResponse,
  RefreshEnrollmentRequest,
} from './device-enrollment.js';

export {
  parseAcpHarnessLaunch,
  parseAgentProfileLaunch,
  parseHarnessSessionPreferences,
} from './harness.js';
export {
  CUSTOM_COMMAND_WRAPPER_ID,
  CUSTOM_COMMAND_CAPABILITIES,
} from './harness.js';
export type {
  AgentProfileLaunch,
  AcpHarnessLaunch,
  HarnessCapabilities,
  HarnessLaunchOptions,
  HarnessLaunchPlan,
  HarnessSessionPreferences,
} from './harness.js';

export type {
  JsonRpcRequest,
  JsonRpcNotification,
  JsonRpcSuccessResponse,
  JsonRpcErrorResponse,
  JsonRpcError,
  JsonRpcResponse,
  JsonRpcMessage,
  AcpMessage,
} from './json-rpc.js';

export type {
  AgentletProfile,
  AgentletHelloAuth,
  AgentletHelloParams,
  AgentletHelloResult,
  SessionProfile,
  SessionSpec,
  AgentHelloParams,
  AgentHelloResult,
  AgentHelloError,
  AgentExitedParams,
  AgentRestartedParams,
  AgentGoodbyeParams,
  AgentOverflowParams,
  AgentSuspendedParams,
  ServerReplayParams,
  ServerPingParams,
  AgentPongParams,
  ServerShutdownParams,
  SpawnParams,
  SpawnResult,
  SessionResumeUnavailableErrorData,
  CapacityExhaustedErrorData,
  AgentStopFailedErrorData,
  StopParams,
  StopResult,
  ListParams,
  ListResult,
  SendResourceParams,
  HarnessCatalogueEntry,
  HarnessDiscoveryEntry,
  HarnessDiscoveryParams,
  HarnessDiscoveryResult,
  LifecycleEvent,
} from './messages.js';

export type { AuthResult, AgentConnection } from './gateway-types.js';
