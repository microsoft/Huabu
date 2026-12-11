import { randomBytes } from 'node:crypto';

import {
  AgentletMethods,
  AgentMethods,
  ErrorCodes,
  ServerMethods,
  type AgentHelloParams,
  type AgentHelloResult,
  type AgentletHelloParams,
  type AgentletHelloResult,
  type HarnessDiscoveryParams,
  type HarnessDiscoveryResult,
  type JsonRpcError,
  type JsonRpcMessage,
  type SendResourceParams,
  type SpawnParams,
  type SpawnResult,
  type StopParams,
  type StopResult,
} from '@agentlet/protocol';
import { WebSocket, WebSocketServer } from 'ws';

import { LiveAgentletConnection } from './connection.js';
import {
  AgentletGatewayError,
  parseHarnessDiscoveryResult,
} from './harness-discovery.js';
import { HeartbeatLedger } from './heartbeat.js';
import { AgentletRequestError } from './request-error.js';

import type {
  AgentletConnection,
  AgentletConnectionStatus,
  AgentletGatewayLogger,
  AgentletGatewayOptions,
} from './types.js';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_CONTROL_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_SPAWN_REQUEST_TIMEOUT_MS = 240_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_OUTBOUND_BUFFER_LIMIT = 100;
const DEFAULT_INBOUND_PRE_ATTACH_BUFFER_LIMIT = 1_000;

const noopLogger: AgentletGatewayLogger = {
  info: () => {},
  warn: () => {},
};

interface PendingRequest {
  agentletId: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface HelloRequest {
  jsonrpc: '2.0';
  method: string;
  id: string | number;
  params: Record<string, unknown>;
}

export class AgentletGateway {
  private readonly options: AgentletGatewayOptions;
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly agentlets = new Map<string, LiveAgentletConnection>();
  private readonly sessions = new Map<
    string,
    Map<string, LiveAgentletConnection>
  >();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly agentletChangeHandlers = new Set<
    (event: {
      agentletId: string;
      status: 'connected' | 'disconnected';
    }) => void
  >();
  private readonly handshakeTimeout: number;
  private readonly controlRequestTimeout: number;
  private readonly spawnRequestTimeout: number;
  private readonly heartbeatInterval: number;
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly heartbeats = new WeakMap<
    WebSocket,
    { socket: Socket; ledger: HeartbeatLedger }
  >();
  private readonly outboundBufferLimit: number;
  private readonly inboundPreAttachBufferLimit: number;
  private readonly logger: AgentletGatewayLogger;
  private requestId = 1_000;
  private closed = false;

  constructor(options: AgentletGatewayOptions) {
    this.options = options;
    this.handshakeTimeout =
      options.handshakeTimeout ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.controlRequestTimeout =
      options.controlRequestTimeout ?? DEFAULT_CONTROL_REQUEST_TIMEOUT_MS;
    this.spawnRequestTimeout =
      options.spawnRequestTimeout ?? DEFAULT_SPAWN_REQUEST_TIMEOUT_MS;
    this.heartbeatInterval =
      options.heartbeatInterval ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.outboundBufferLimit =
      options.outboundBufferLimit ?? DEFAULT_OUTBOUND_BUFFER_LIMIT;
    this.inboundPreAttachBufferLimit =
      options.inboundPreAttachBufferLimit ??
      DEFAULT_INBOUND_PRE_ATTACH_BUFFER_LIMIT;
    this.logger = options.logger ?? noopLogger;
    this.assertPositiveInteger(this.heartbeatInterval, 'heartbeatInterval');
    this.assertPositiveInteger(this.outboundBufferLimit, 'outboundBufferLimit');
    this.assertPositiveInteger(
      this.inboundPreAttachBufferLimit,
      'inboundPreAttachBufferLimit',
    );
    this.heartbeatTimer = setInterval(
      () => this.checkConnectionHeartbeats(),
      this.heartbeatInterval,
    );
    this.heartbeatTimer.unref();
  }

  get connectionCount(): number {
    let count = this.agentlets.size;
    for (const sessions of this.sessions.values()) {
      count += sessions.size;
    }
    return count;
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.onWebSocket(ws, request);
    });
  }

  getAgentlet(agentletId: string): AgentletConnection | undefined {
    return this.agentlets.get(agentletId);
  }

  getAgentlets(filter?: {
    status?: AgentletConnectionStatus;
  }): AgentletConnection[] {
    return [...this.agentlets.values()].filter(
      (connection) =>
        filter?.status === undefined || connection.status === filter.status,
    );
  }

  onAgentletsChanged(
    handler: (event: {
      agentletId: string;
      status: 'connected' | 'disconnected';
    }) => void,
  ): () => void {
    this.agentletChangeHandlers.add(handler);
    return () => this.agentletChangeHandlers.delete(handler);
  }

  getSession(
    agentletId: string,
    nativeSessionId: string,
  ): AgentletConnection | undefined {
    return this.sessions.get(agentletId)?.get(nativeSessionId);
  }

  getSessions(
    agentletId?: string,
    filter?: { status?: AgentletConnectionStatus },
  ): AgentletConnection[] {
    const connections = agentletId
      ? [...(this.sessions.get(agentletId)?.values() ?? [])]
      : [...this.sessions.values()].flatMap((sessions) => [
          ...sessions.values(),
        ]);
    return connections.filter(
      (connection) =>
        filter?.status === undefined || connection.status === filter.status,
    );
  }

  async spawnOnAgentlet(
    agentletId: string,
    params: SpawnParams,
  ): Promise<SpawnResult> {
    const connection =
      params.sessionSpec.launch !== undefined ||
      params.sessionSpec.sessionPreferences !== undefined
        ? this.requireConnectedAgentlet(agentletId)
        : undefined;
    if (params.sessionSpec.launch !== undefined) {
      if (
        connection?.agentletProfile?.capabilities?.harnessLaunch?.version !== 2
      ) {
        throw new AgentletGatewayError(
          'harness_launch_unsupported',
          `Agentlet does not support structured harness launch v1: ${agentletId}`,
        );
      }
    }
    let outboundParams = params;
    if (
      params.sessionSpec.sessionPreferences !== undefined &&
      connection?.agentletProfile?.capabilities?.sessionPreferences !== true
    ) {
      const { sessionPreferences: _omitted, ...restSpec } = params.sessionSpec;
      outboundParams = { ...params, sessionSpec: restSpec };
    }
    return this.sendControlRequest(
      agentletId,
      ServerMethods.SPAWN,
      outboundParams,
      this.spawnRequestTimeout,
    );
  }

  stopOnAgentlet(agentletId: string, params: StopParams): Promise<StopResult> {
    return this.sendControlRequest(agentletId, ServerMethods.STOP, params);
  }

  listOnAgentlet(agentletId: string): Promise<{
    agents: Array<{
      sessionId: string;
      appId?: string;
      command: string;
      pid: number;
      cwd: string;
      status: string;
    }>;
  }> {
    return this.sendControlRequest(agentletId, ServerMethods.LIST, {});
  }

  async discoverHarnesses(
    agentletId: string,
    params: HarnessDiscoveryParams,
  ): Promise<HarnessDiscoveryResult> {
    const connection = this.requireConnectedAgentlet(agentletId);
    if (
      connection.agentletProfile?.capabilities?.harnessDiscovery?.version !== 2
    ) {
      throw new AgentletGatewayError(
        'harness_discovery_unsupported',
        `Agentlet does not support harness discovery v2: ${agentletId}`,
      );
    }
    return parseHarnessDiscoveryResult(
      await this.sendControlRequest<unknown>(
        agentletId,
        ServerMethods.DISCOVER_HARNESSES,
        params,
      ),
    );
  }

  sendResource(agentletId: string, params: SendResourceParams): void {
    const connection = this.agentlets.get(agentletId);
    if (!connection || connection.status !== 'connected') return;
    connection.sendRaw({
      jsonrpc: '2.0',
      method: ServerMethods.SEND_RESOURCE,
      params: params as unknown as Record<string, unknown>,
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeatTimer);
    for (const connection of this.allConnections()) {
      connection.disconnect('server_shutting_down');
    }
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Agentlet Gateway closed'));
    }
    for (const ws of this.wss.clients) {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(1001, 'server_shutting_down');
      }
    }
    this.pendingRequests.clear();
    this.agentlets.clear();
    this.sessions.clear();
    this.wss.close();
  }

  private onWebSocket(ws: WebSocket, request: IncomingMessage): void {
    let handshakeComplete = false;
    const ledger = new HeartbeatLedger(this.heartbeatInterval);
    this.heartbeats.set(ws, { socket: request.socket, ledger });
    ws.on('pong', (data: Buffer) => {
      if (data.length === 4) ledger.answered(data.readUInt32BE(0));
      else ledger.answeredOldest();
    });
    // Any frame from the peer proves the connection is alive.
    ws.on('message', () => ledger.heard(Date.now()));
    const url = new URL(request.url ?? '', 'http://localhost');
    const token = url.searchParams.get('token') ?? '';
    const queryRole = url.searchParams.get('role');
    const queryId = url.searchParams.get('id') ?? '';

    const mode = url.searchParams.get('auth');
    if (
      mode !== null &&
      (mode !== 'v2' ||
        !this.options.enableDeviceEnrollment ||
        url.searchParams.has('token'))
    ) {
      ws.on('error', () => {});
      this.rejectAuthentication(
        ws,
        1,
        new Error('Unsupported Agentlet authentication'),
      );
      return;
    }
    const nonce =
      mode === 'v2' ? randomBytes(32).toString('base64url') : undefined;
    if (nonce)
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: ServerMethods.CHALLENGE,
          params: { nonce },
        }),
      );

    const handshakeTimer = setTimeout(() => {
      if (handshakeComplete) return;
      this.sendError(ws, 1, {
        code: ErrorCodes.HANDSHAKE_TIMEOUT,
        message: 'Handshake timeout',
      });
      ws.close(4003, 'Handshake timeout');
    }, this.handshakeTimeout);

    ws.on('message', async (data, isBinary) => {
      if (isBinary) {
        ws.close(4002, 'Binary frames not supported');
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        ws.close(4001, 'Invalid JSON');
        return;
      }
      if (!this.isJsonRpcMessage(parsed)) {
        this.rejectInvalidHello(ws, 1, 'Invalid JSON-RPC message');
        return;
      }
      const message = parsed;

      if (!handshakeComplete) {
        if (!this.isHelloRequest(message)) {
          this.rejectInvalidHello(ws, 1, 'Expected hello request');
          return;
        }
        const hello = message;
        if ((hello.params.auth !== undefined) !== (nonce !== undefined)) {
          this.rejectAuthentication(
            ws,
            hello.id,
            new Error('Hello authentication mode mismatch'),
          );
          return;
        }
        clearTimeout(handshakeTimer);
        handshakeComplete = true;
        if (hello.method === AgentletMethods.HELLO) {
          if (queryRole && queryRole !== 'agentlet') {
            ws.close(
              4004,
              `Role mismatch: expected ${queryRole} hello, got agentlet/hello`,
            );
            return;
          }
          await this.handleAgentletHello(ws, token, queryId, hello, nonce);
        } else if (hello.method === AgentMethods.HELLO) {
          if (queryRole && queryRole !== 'session') {
            ws.close(
              4004,
              `Role mismatch: expected ${queryRole} hello, got agent/hello`,
            );
            return;
          }
          await this.handleSessionHello(ws, token, hello, nonce);
        } else {
          ws.close(4004, 'Expected agentlet/hello or agent/hello');
        }
        return;
      }

      const connection = this.findConnectionByWs(ws);
      if (!connection) return;
      if (
        connection.role === 'agentlet' &&
        'id' in message &&
        !('method' in message) &&
        this.hasPendingRequest(connection.agentletId, message.id)
      ) {
        this.handlePendingResponse(connection.agentletId, message);
      } else {
        connection.handleIncomingMessage(message);
      }
    });

    ws.on('close', () => {
      clearTimeout(handshakeTimer);
      const connection = this.findConnectionByWs(ws);
      if (!connection) return;
      connection.handleWsClose('websocket_closed');
    });

    ws.on('error', () => {
      clearTimeout(handshakeTimer);
    });
  }

  private checkConnectionHeartbeats(): void {
    for (const ws of this.wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const heartbeat = this.heartbeats.get(ws);
      if (!heartbeat) continue;
      const { action, seq } = heartbeat.ledger.tick(
        Date.now(),
        heartbeat.socket.bytesWritten,
        heartbeat.socket.bytesRead,
      );
      if (action === 'terminate') {
        // Otherwise the close looks the same as one the peer or a proxy made.
        this.logger.warn(
          {
            bytesWritten: heartbeat.socket.bytesWritten,
            bytesRead: heartbeat.socket.bytesRead,
            remoteAddress: heartbeat.socket.remoteAddress,
          },
          '[agentlet-gateway] heartbeat unanswered; terminating connection',
        );
        ws.terminate();
      } else if (action === 'ping' && seq !== undefined) {
        const payload = Buffer.alloc(4);
        payload.writeUInt32BE(seq >>> 0, 0);
        ws.ping(payload);
      }
    }
  }

  private async handleAgentletHello(
    ws: WebSocket,
    token: string,
    queryId: string,
    message: HelloRequest,
    nonce?: string,
  ): Promise<void> {
    const params = message.params as unknown as AgentletHelloParams;
    if (!params.agentletId || !params.agentletProfile) {
      this.rejectInvalidHello(
        ws,
        message.id,
        'Missing agentletId or agentletProfile',
      );
      return;
    }
    if (queryId && queryId !== params.agentletId) {
      this.rejectInvalidHello(
        ws,
        message.id,
        `Query param id "${queryId}" does not match agentletId "${params.agentletId}"`,
      );
      return;
    }

    let auth;
    try {
      auth = nonce
        ? await this.options.authenticateAgentlet(params.agentletId, '', {
            nonce,
            role: 'agentlet',
            auth: params.auth,
          })
        : await this.options.authenticateAgentlet(params.agentletId, token);
    } catch (error) {
      this.rejectAuthentication(ws, message.id, error);
      return;
    }
    if (this.closed || ws.readyState !== WebSocket.OPEN) return;

    const existing = this.agentlets.get(params.agentletId);
    if (existing) {
      if (existing.status === 'connected') {
        this.rejectInvalidHello(
          ws,
          message.id,
          `Agentlet ID "${params.agentletId}" is already connected. Retry with --agentlet-id <unique-id>.`,
        );
        return;
      }
      this.rejectPendingRequests(params.agentletId);
      existing.handleReconnect(ws, {
        metadata: auth.metadata ?? {},
        agentletProfile: params.agentletProfile,
      });
      this.sendResult(ws, message.id, {
        agentletId: params.agentletId,
        status: 'registered',
      } satisfies AgentletHelloResult);
      existing.flushOutboundBuffer();
      this.notifyConnectionCallback(
        'onReconnection',
        this.options.onReconnection,
        existing,
      );
      this.notifyAgentletsChanged(params.agentletId, 'connected');
      return;
    }

    const connection = new LiveAgentletConnection({
      sessionId: params.agentletId,
      agentletId: params.agentletId,
      role: 'agentlet',
      metadata: auth.metadata ?? {},
      ws,
      outboundBufferLimit: this.outboundBufferLimit,
      inboundPreAttachBufferLimit: this.inboundPreAttachBufferLimit,
      logger: this.logger,
      agentletProfile: params.agentletProfile,
      onDisconnection: (closed, reason) =>
        this.notifyDisconnection(closed, reason),
    });
    this.agentlets.set(params.agentletId, connection);
    this.sendResult(ws, message.id, {
      agentletId: params.agentletId,
      status: 'registered',
    } satisfies AgentletHelloResult);
    this.notifyConnectionCallback(
      'onConnection',
      this.options.onConnection,
      connection,
    );
    this.notifyAgentletsChanged(params.agentletId, 'connected');
  }

  private async handleSessionHello(
    ws: WebSocket,
    token: string,
    message: HelloRequest,
    nonce?: string,
  ): Promise<void> {
    const params = message.params as unknown as AgentHelloParams;
    const agentletId = params.sessionProfile?.agentletId;
    if (!params.sessionId || !params.sessionProfile || !agentletId) {
      this.rejectInvalidHello(
        ws,
        message.id,
        'Missing sessionId, sessionProfile, or sessionProfile.agentletId',
      );
      return;
    }

    let auth;
    try {
      auth = nonce
        ? await this.options.authenticateAgentlet(agentletId, '', {
            nonce,
            role: 'session',
            sessionId: params.sessionId,
            auth: params.auth,
          })
        : await this.options.authenticateAgentlet(agentletId, token);
    } catch (error) {
      this.rejectAuthentication(ws, message.id, error);
      return;
    }
    if (this.closed || ws.readyState !== WebSocket.OPEN) return;

    let sessions = this.sessions.get(agentletId);
    if (!sessions) {
      sessions = new Map();
      this.sessions.set(agentletId, sessions);
    }
    const existing = sessions.get(params.sessionId);
    if (existing) {
      existing.handleReconnect(ws, {
        metadata: auth.metadata ?? {},
        sessionProfile: params.sessionProfile,
      });
      this.sendResult(ws, message.id, {
        sessionId: params.sessionId,
        status: 'connected',
      } satisfies AgentHelloResult);
      existing.flushOutboundBuffer();
      this.notifyConnectionCallback(
        'onReconnection',
        this.options.onReconnection,
        existing,
      );
      return;
    }

    const connection = new LiveAgentletConnection({
      sessionId: params.sessionId,
      agentletId,
      role: 'agent-session',
      metadata: auth.metadata ?? {},
      ws,
      outboundBufferLimit: this.outboundBufferLimit,
      inboundPreAttachBufferLimit: this.inboundPreAttachBufferLimit,
      logger: this.logger,
      sessionProfile: params.sessionProfile,
      onDisconnection: (closed, reason) =>
        this.notifyDisconnection(closed, reason),
    });
    sessions.set(params.sessionId, connection);
    this.sendResult(ws, message.id, {
      sessionId: params.sessionId,
      status: 'connected',
    } satisfies AgentHelloResult);
    this.notifyConnectionCallback(
      'onConnection',
      this.options.onConnection,
      connection,
    );
  }

  private async sendControlRequest<T>(
    agentletId: string,
    method: string,
    params: unknown,
    timeoutMs = this.controlRequestTimeout,
  ): Promise<T> {
    const connection = this.requireConnectedAgentlet(agentletId);
    const id = ++this.requestId;
    const key = this.requestKey(agentletId, id);

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(key);
        reject(new Error(`Agentlet request timed out: ${method}`));
      }, timeoutMs);
      this.pendingRequests.set(key, {
        agentletId,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        connection.sendRaw({
          jsonrpc: '2.0',
          method,
          id,
          params: params as Record<string, unknown>,
        });
      } catch (error) {
        clearTimeout(timer);
        this.pendingRequests.delete(key);
        reject(error);
      }
    });
  }

  private requireConnectedAgentlet(agentletId: string): LiveAgentletConnection {
    const connection = this.agentlets.get(agentletId);
    if (!connection || connection.status !== 'connected') {
      throw new AgentletGatewayError(
        'agentlet_disconnected',
        `Agentlet not found or disconnected: ${agentletId}`,
      );
    }
    return connection;
  }

  private handlePendingResponse(
    agentletId: string,
    message: JsonRpcMessage,
  ): void {
    if (!('id' in message)) return;
    const key = this.requestKey(agentletId, message.id);
    const pending = this.pendingRequests.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(key);
    if ('error' in message && message.error) {
      if (
        typeof message.error.code !== 'number' ||
        typeof message.error.message !== 'string'
      ) {
        pending.reject(new Error('Malformed Agentlet JSON-RPC error'));
      } else {
        pending.reject(new AgentletRequestError(message.error));
      }
    } else if ('result' in message) {
      pending.resolve(message.result);
    } else {
      pending.reject(
        new Error('Agentlet JSON-RPC response has no result or error'),
      );
    }
  }

  private hasPendingRequest(agentletId: string, id: string | number): boolean {
    return this.pendingRequests.has(this.requestKey(agentletId, id));
  }

  private requestKey(agentletId: string, id: string | number): string {
    return `${agentletId}:${id}`;
  }

  private findConnectionByWs(
    ws: WebSocket,
  ): LiveAgentletConnection | undefined {
    for (const connection of this.allConnections()) {
      if (connection.hasWs(ws)) return connection;
    }
    return undefined;
  }

  private allConnections(): LiveAgentletConnection[] {
    return [
      ...this.agentlets.values(),
      ...[...this.sessions.values()].flatMap((sessions) => [
        ...sessions.values(),
      ]),
    ];
  }

  private rejectInvalidHello(
    ws: WebSocket,
    id: string | number,
    message: string,
  ): void {
    this.sendError(ws, id, {
      code: ErrorCodes.INVALID_REQUEST,
      message,
    });
    ws.close(4001, 'Invalid hello params');
  }

  private rejectAuthentication(
    ws: WebSocket,
    id: string | number,
    error: unknown,
  ): void {
    this.sendError(ws, id, {
      code: ErrorCodes.INVALID_TOKEN,
      message: error instanceof Error ? error.message : 'Authentication failed',
    });
    ws.close(4001, 'Authentication failed');
  }

  private sendResult(
    ws: WebSocket,
    id: string | number,
    result: unknown,
  ): void {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  private sendError(
    ws: WebSocket,
    id: string | number,
    error: JsonRpcError,
  ): void {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, error }));
  }

  private notifyConnectionCallback(
    name: 'onConnection' | 'onReconnection',
    callback: ((connection: AgentletConnection) => void) | undefined,
    connection: AgentletConnection,
  ): void {
    if (!callback) return;
    try {
      callback(connection);
    } catch (error) {
      this.logger.warn(
        {
          callback: name,
          agentletId: connection.agentletId,
          sessionId: connection.sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
        'Agentlet Gateway lifecycle callback failed',
      );
    }
  }

  private notifyDisconnection(
    connection: AgentletConnection,
    reason: string,
  ): void {
    if (connection.role === 'agentlet') {
      this.rejectPendingRequests(connection.agentletId);
      this.notifyAgentletsChanged(connection.agentletId, 'disconnected');
    }
    const callback = this.options.onDisconnection;
    if (!callback) return;
    try {
      callback(connection, reason);
    } catch (error) {
      this.logger.warn(
        {
          callback: 'onDisconnection',
          agentletId: connection.agentletId,
          sessionId: connection.sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
        'Agentlet Gateway lifecycle callback failed',
      );
    }
  }

  private rejectPendingRequests(agentletId: string): void {
    for (const [key, pending] of this.pendingRequests) {
      if (pending.agentletId !== agentletId) continue;
      clearTimeout(pending.timer);
      this.pendingRequests.delete(key);
      pending.reject(
        new AgentletGatewayError(
          'agentlet_disconnected',
          `Agentlet connection changed: ${agentletId}`,
        ),
      );
    }
  }

  private notifyAgentletsChanged(
    agentletId: string,
    status: 'connected' | 'disconnected',
  ): void {
    for (const handler of this.agentletChangeHandlers) {
      try {
        handler({ agentletId, status });
      } catch (error) {
        this.logger.warn(
          {
            callback: 'onAgentletsChanged',
            error: error instanceof Error ? error.message : String(error),
          },
          'Agentlet Gateway machine-list callback failed',
        );
      }
    }
  }

  private assertPositiveInteger(value: number, name: string): void {
    if (!Number.isInteger(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive integer`);
    }
  }

  private isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
    return (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>)['jsonrpc'] === '2.0'
    );
  }

  private isHelloRequest(message: JsonRpcMessage): message is HelloRequest {
    if (!('method' in message) || !('id' in message)) return false;
    if (typeof message.method !== 'string') return false;
    if (typeof message.id !== 'string' && typeof message.id !== 'number') {
      return false;
    }
    return (
      'params' in message &&
      typeof message.params === 'object' &&
      message.params !== null &&
      !Array.isArray(message.params)
    );
  }
}
