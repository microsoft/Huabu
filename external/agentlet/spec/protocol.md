# Agentlet Protocol

The definitive machine-readable contract is the TypeScript API in [`packages/protocol/src`](../packages/protocol/src). Wire method names retain the `server/*` prefix for compatibility even when the host implementation is called a Gateway.

## 1. Connection model

Agentlet uses two independent outbound WebSocket connection roles:

| Role       | Identity        | First message    | Purpose                                                                               |
| ---------- | --------------- | ---------------- | ------------------------------------------------------------------------------------- |
| `agentlet` | `agentletId`    | `agentlet/hello` | Machine-level control channel for spawn, stop, list, resource delivery, and shutdown. |
| `session`  | ACP `sessionId` | `agent/hello`    | Per-agent ACP relay channel with bootstrap metadata.                                  |

The WebSocket URL includes `role`, `id`, and `token` query parameters. The Gateway authenticates the token and verifies that the query identity matches the hello payload before registering the connection.

```text
/api/bridge?role=agentlet&id=<agentletId>&token=<token>
/api/bridge?role=session&id=<sessionId>&token=<token>
```

Control and session channels report the same `agentletId`. Disconnecting one role does not implicitly disconnect the other role.

## 2. Lifecycle

```text
daemon -> Gateway: connect role=agentlet
daemon -> Gateway: agentlet/hello
Gateway -> daemon: server/spawn
daemon -> ACP process: initialize
daemon -> ACP process: session/new | session/resume | session/load
daemon -> Gateway: connect role=session
daemon -> Gateway: agent/hello
Gateway <-> daemon <-> ACP process: transparent ACP JSON-RPC relay
```

`agentlet/hello` carries the execution-node profile:

```json
{
  "jsonrpc": "2.0",
  "method": "agentlet/hello",
  "id": 1,
  "params": {
    "agentletId": "worker-01",
    "agentletProfile": {
      "bridge": { "name": "agentlet", "version": "1.0.0" },
      "machine": { "hostname": "worker-01", "platform": "linux" },
      "capabilities": {
        "autoRestart": false,
        "bufferLimit": 1000,
        "maxAgents": 10,
        "harnessDiscovery": { "version": 1 }
      }
    }
  }
}
```

`agent/hello` carries the ACP session identity and the complete live `sessionProfile`, including process details, ACP bootstrap capability flags, initialization results, and the optional `session/new` response.

Both hello methods are requests and require a matching JSON-RPC response before ordinary traffic begins.

## 3. Control methods

### Daemon to Gateway

| Method            | Shape        | Meaning                                            |
| ----------------- | ------------ | -------------------------------------------------- |
| `agentlet/hello`  | Request      | Register or reconnect the machine control channel. |
| `agent/hello`     | Request      | Register or reconnect one ACP session channel.     |
| `agent/exited`    | Notification | Agent process exited.                              |
| `agent/restarted` | Notification | Agent process restarted after a crash.             |
| `agent/goodbye`   | Notification | Daemon or session is shutting down.                |
| `agent/overflow`  | Notification | A bounded reconnect buffer dropped messages.       |
| `agent/suspended` | Notification | Idle timeout suspended a resumable session.        |
| `agent/pong`      | Notification | Application-level heartbeat response.              |

After `agent/suspended`, a stop or recovery for the same Session ID waits for the in-flight suspension cleanup. Cleanup releases only the process instance it owns.

### Gateway to daemon

| Method                     | Shape        | Meaning                                                                                                                      |
| -------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `server/spawn`             | Request      | Launch and bootstrap an ACP agent.                                                                                           |
| `server/stop`              | Request      | Stop one managed agent session.                                                                                              |
| `server/list`              | Request      | List the daemon's active agents.                                                                                             |
| `server/discoverHarnesses` | Request      | Discover the daemon's static ACP harness catalogue, optionally preparing local workspaces.                                   |
| `server/sendResource`      | Notification | Write a host-provided resource through the daemon environment registry.                                                      |
| `server/replay`            | Notification | Replay Gateway-to-daemon messages buffered during disconnection.                                                             |
| `server/ping`              | Notification | Application-level heartbeat request.                                                                                         |
| `server/shutdown`          | Notification | Stop gracefully, except reason `server_shutting_down`, which stops managed agents but keeps the daemon waiting to reconnect. |

For `server/shutdown` with `{ "reason": "server_shutting_down" }`, the host is stopping its service. Agentlet closes the old control connection, stops existing agents and pending launches, and reconnects using its existing identity and credentials. Device reconnection does not resume old ACP sessions or tasks. Other reasons, including an omitted reason, retain the terminal graceful-shutdown behavior. User interruption remains terminal. Control reconnection uses exponential delays beginning at one second, capped by `--reconnect-max` (30 seconds by default), with no attempt limit and a reset after a successful handshake. Authentication rejection is terminal rather than a transient reconnect condition.

`server/discoverHarnesses` accepts omitted params, `{}`, or `{ "prepareWorkspaces": boolean }`; every other option and invalid request shape is rejected with `-32602`. The advertised `AgentletProfile.capabilities.harnessDiscovery` is `{ version: 2 }`. Unsupported daemons must not be inferred to support discovery.

Discovery includes a final `custom` descriptor for manual selection, with `status: "ready"` and no executable probe or workspace preparation. Hosts must not auto-provision it. Capabilities are required booleans: Custom supports only `customLaunchCommand`, while known Definitions may support `autoApprove` and do not support command overrides.

The result is `{ harnesses: HarnessDiscoveryEntry[] }`, including the complete Definition registry in stable order. Each entry contains `id`, `displayName`, `installHint`, `capabilities: { autoApprove, customLaunchCommand }`, and `status: "ready" | "adapter-missing" | "not-found"`, with optional `version`, `workingDirPath`, and `diagnostics: Array<{ code, message }>`.

Discovery is read-only unless `prepareWorkspaces` is explicitly true. PATH lookup uses bounded `execFile` calls. Windows scans every `where.exe` result and accepts absolute `.exe`, `.com`, `.cmd`, and `.bat` candidates; Unix requires an absolute `which` result. Optional version probing uses `cmd.exe` for Windows wrappers and shell-free execution on Unix. Version failures produce `version_unknown` or `version_probe_failed` while retaining `status: "ready"`. Discovery never installs tools, copies skills or prompts, provisions credentials, or starts an ACP session.

With preparation enabled, only ready non-Custom entries receive reusable directories under the daemon's own `homedir()/.agentlet/workspace/<definition-id>`. Neither roots nor IDs are supplied remotely. Directory creation never clears existing data; failure returns `workspace_failed` without `workingDirPath` and without a fallback path.

The retired `agent-team/*` RPCs return unknown-method errors; there is no setup worker or progress notification.

All JSON-RPC envelopes and method payloads are defined in [`messages.ts`](../packages/protocol/src/messages.ts) and [`json-rpc.ts`](../packages/protocol/src/json-rpc.ts).

## 4. Spawn and bootstrap

`server/spawn` includes a host correlation `appId`, an optional `workloadType` (`Job` or `Deployment`) used only for aggregate diagnostics, an optional native ACP `sessionId`, and a `sessionSpec`. The daemon advertises `capabilities.harnessLaunch: { version: 2 }` and `capabilities.sessionPreferences: true`.

The daemon accepts either trusted `sessionSpec.command` or structured `sessionSpec.launch`. Structured launch selects a registered Definition by `harnessId`, validates bounded options, and compiles a trusted shell command immediately before execution; command launch remains explicit host-authorized shell code. Both use the target platform shell. Optional `sessionSpec.sessionPreferences` (`{ model?: string, thoughtLevel?: string }`) supplies ephemeral per-session model or thought-level preferences validated as safe tokens; Definitions that map a knob to process-scoped CLI flags (such as `copilot` via `--model` and `--reasoning-effort`) append those flags and echo the applied subset in `SpawnResult.appliedSessionPreferences`, while other Definitions and custom commands leave `appliedSessionPreferences` unset so the host can fall back to the ACP control channel. Historical optional `sessionSpec.launchPlan` data is validated then ignored and is never executable input. Any `sessionSpec.agentTeam` field is explicitly rejected with `-32602`; there is no manifest resolution or silent fallback.

For a fresh session the daemon performs:

1. `initialize`
2. `session/new`
3. session WebSocket connection
4. `agent/hello`

When `sessionId` is supplied, the daemon prefers `session/resume` and falls back to `session/load` when supported. If native recovery is unavailable because the method is unsupported, the session does not exist, or the ACP resource is missing, the spawn error carries `data: { "code": "session_resume_unavailable" }`.

The host must include the required spawn parameters in every request. Agentlet has no durable session store.

Historical Team manifest data is described in [`agent-team.md`](agent-team.md); it is not a runtime launch contract.

The daemon enforces its startup `--max-agents` value against the authoritative managed-process map and tracked pending launches. Failed bootstrap and cancelled-launch cleanups remain tracked and reserve capacity until the owned tree exits; cleanup failures are logged and retried after one second while the daemon is active. New spawns during shutdown or planned-restart cleanup are rejected with `data: { code: "daemon_stopping" }` before any process starts, so launches cannot escape the cleanup snapshot. A capacity-rejected spawn returns JSON-RPC error data `{ code: "capacity_exhausted", limit, active: { total, jobs, deployments, unknown, stopping } }`; these counts reveal no session IDs, commands, or host correlation IDs.

`server/stop` addresses one exact native `sessionId`. It is idempotent and returns `{ stopped: true, disposition: "stopped" | "already_absent" }`. For a present process, the daemon closes stdin, escalates through termination and kill with bounded exit waits, suppresses auto-restart, and removes the capacity slot only after the owned process tree exits. POSIX launches use a dedicated process group retained after the shell exits; Windows uses bounded, awaited `taskkill /PID <pid> /T /F`. Bootstrap failure, idle suspension, shutdown, and planned restart use the same cleanup path; reconnection waits for cleanup. Children that deliberately create another POSIX session are outside the owned group. Failure returns `data: { code: "agent_stop_failed", stillRunning: true }`.

Idle cleanup rejection is handled and leaves the agent tracked as stopping so an explicit stop can retry. Shutdown attempts pending and managed cleanup concurrently, awaits every result even when another attempt fails, closes connections, and only then chooses its exit code. Any cleanup failure makes shutdown nonzero rather than skipping remaining agents.

## 5. ACP relay

After `agent/hello` succeeds, every WebSocket text frame on the session channel contains exactly one ACP JSON-RPC message.

```text
Gateway -> session WebSocket -> agent stdin
agent stdout -> session WebSocket -> Gateway
```

The daemon appends newline framing when writing to agent stdin and reads agent stdout line by line. Invalid JSON and binary WebSocket frames are rejected rather than forwarded.

Agentlet performs ACP session bootstrap locally before opening the session connection. The Gateway does not send `initialize` or `session/new` through the relay.

Idle suspension measures host-to-agent inactivity only when no host request is awaiting an agent response. A pending request such as `session/prompt` keeps the session active for its entire duration; the idle countdown restarts after the matching success or error response arrives.

## 6. Reconnection and buffering

When the machine control WebSocket disconnects unexpectedly, the daemon reconnects with exponential backoff capped by `--reconnect-max`, then repeats `agentlet/hello` with the same `agentletId`.

Session WebSockets do not reconnect automatically. Closing a session connection stops its relay and reclaims its ACP process. An ACP process exit also closes the old session transport immediately, reports `willRestart: false`, and never starts a replacement behind the old relay. Legacy `sessionSpec.autoRestart` remains accepted but is ignored; the daemon advertises `autoRestart: false`. A later host `server/spawn` can recover the prior native Session ID after awaiting any outstanding cleanup of that identity, and publishes a replacement relay only after `initialize` and capability-selected `session/resume` or `session/load` succeed. Cleanup failure retains ownership and rejects recovery.

The Gateway surfaces a local `agent/disconnected` lifecycle event when a session WebSocket closes so host clients can reject pending requests and discard connection-scoped state. This event is not an on-wire agent notification.

The daemon uses bounded FIFO buffers for ACP notifications emitted during bootstrap and through the short window before the new session relay attaches. The embedding Gateway rejects sends through a disconnected session instead of buffering prompts for a replacement process, and invalidates session readiness on exit, suspension, goodbye, or transport close. Machine control-channel buffering remains independent. Neither side provides durable replay, sequence acknowledgement, or deduplication.

## 7. Identity and placement

The daemon's `agentletId` defaults to the persistent UUID in `~/.agentlet/device.json` and can be supplied explicitly with `--agentlet-id`. The identity file is created atomically on first use; an invalid existing file is an error rather than a reason to rotate identity. An explicit override does not rewrite the default identity. The same identity appears in the control query, `agentlet/hello`, session query context, and `sessionProfile.agentletId`; hostname, platform, and architecture are separate informational metadata.

The native ACP `sessionId` is established by session bootstrap and is the routing identity for one session connection. The embedding control plane selects the target `agentletId`; the daemon does not choose workload placement.

## 8. Security boundary

- Production connections require `wss://`; `--allow-insecure` permits `ws://` only when explicitly requested.
- The Gateway authenticates both control and session connections before accepting hello.
- Agent commands run with the daemon process's operating-system permissions.
- Both compiled known-harness commands and explicit Custom commands use the target platform shell. Known commands are built only from trusted static Definition tokens and bounded options; Custom commands are trusted control-plane input.
- Resource destinations interpolate only the explicit frozen daemon bootstrap map.

The Custom shell spawn carries a narrowly scoped `codeql[js/command-line-injection]` annotation because executing host-authorized shell code is its intended capability, including pipelines and custom launch scripts. This is not a sanitizer, an executable allow-list, a sandbox, or proof of interactive confirmation: the host must authorize commands for the target machine and must not interpolate prompts or other untrusted content into them. Known Definitions share shell execution but compile only trusted fixed tokens and bounded options. The annotation requires compatible alert-suppression analysis and alert handling; adding it alone does not guarantee dismissal in GitHub code scanning.

## 9. Resource distribution

`server/sendResource` runs on the machine-level control channel and carries `{ destination, content }`.

The destination may reference explicit bootstrap values such as `${AGENTLET_REACHBACK_DIR}` when the host configured them through `--env-inject` or `bootstrapEnv`. There is no implicit directory or ambient interpolation lookup. The daemon interpolates the destination, creates parent directories, writes the text content, and logs success or a non-fatal resource failure.

Hosts should send resources when a daemon connects and repeat them after reconnect. Writes are overwrite-based and idempotent.

The host-agnostic Reachback contract is documented in [`agent-reachback.md`](agent-reachback.md).

## 10. Source references

| Contract                                               | Source                                                                                                                                                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Method constants and error codes                       | [`packages/protocol/src/constants.ts`](../packages/protocol/src/constants.ts)                                                                                                                                                                     |
| JSON-RPC envelopes and ACP message alias               | [`packages/protocol/src/json-rpc.ts`](../packages/protocol/src/json-rpc.ts)                                                                                                                                                                       |
| Hello, lifecycle, spawn, replay, and resource payloads | [`packages/protocol/src/messages.ts`](../packages/protocol/src/messages.ts)                                                                                                                                                                       |
| Shared Gateway-facing connection types                 | [`packages/protocol/src/gateway-types.ts`](../packages/protocol/src/gateway-types.ts)                                                                                                                                                             |
| Daemon implementation                                  | [`packages/local/src/agentlet.ts`](../packages/local/src/agentlet.ts)                                                                                                                                                                             |
| Harness Definitions, registry, and probes              | [`packages/local/src/harnesses/registry.ts`](../packages/local/src/harnesses/registry.ts), [`detect.ts`](../packages/local/src/harnesses/detect.ts), [`common/command-discovery.ts`](../packages/local/src/harnesses/common/command-discovery.ts) |
| Daemon-owned reusable workspaces                       | [`packages/local/src/harnesses/workspace.ts`](../packages/local/src/harnesses/workspace.ts)                                                                                                                                                       |
| WebSocket client and reconnect behavior                | [`packages/local/src/ws-client.ts`](../packages/local/src/ws-client.ts)                                                                                                                                                                           |
