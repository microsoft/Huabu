import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  AgentletMethods,
  AgentMethods,
  DEVICE_AUTH_QUERY,
  ErrorCodes,
  PROTOCOL_VERSION,
  ServerMethods,
  type AgentletHelloAuth,
  type AgentletHelloParams,
  type AgentletHelloResult,
  type AgentHelloParams,
  type AgentHelloResult,
  type AgentletProfile,
  type SessionProfile,
  type JsonRpcMessage,
} from '@agentlet/protocol';
import type { SessionProfile as BootstrapProfile } from './session-bootstrap.js';
import { monitorConnection } from './connection-health.js';
import type {
  DeviceAccess,
  DeviceCredentials,
} from './device-credentials.js';

export interface WsClientOptions {
  serverUrl: string;
  token: string;
  /** Answer the host's socket challenge with this device credential instead
   * of sending `token`. */
  credentials?: DeviceCredentials;
  /** Access prepared before dialing, used for the first hello while it is
   * comfortably valid so the hello clock never covers a renewal. */
  access?: DeviceAccess;
  sessionId: string;
  /** Connection role — agentlet control channel or per-session relay */
  role: 'agentlet' | 'session';
  /** Machine identity shared by the control and session channels */
  agentletId: string;
  /** Agent process info (required for role=session) */
  agent?: {
    command: string;
    pid: number;
    cwd: string;
  };
  /** ACP session capabilities (from bootstrap) */
  session?: BootstrapProfile;
  capabilities: {
    autoRestart: boolean;
    bufferLimit: number;
    maxAgents?: number;
  };
  heartbeatInterval?: number;
  allowInsecure?: boolean;
  machine?: { hostname: string; platform: string; arch: string };
}

export interface WsClientEvents {
  open: [];
  message: [data: JsonRpcMessage];
  close: [code: number, reason: string];
  error: [error: Error];
  handshake_ok: [result: AgentHelloResult];
  handshake_error: [error: { code: number; message: string }];
}

/** A prepared access token must outlive the hello by at least this long. */
const PREPARED_ACCESS_MIN_MS = 5_000;

export class WsClient extends EventEmitter<WsClientEvents> {
  private ws: WebSocket | null = null;
  private health: ReturnType<typeof monitorConnection> | null = null;
  private readonly options: WsClientOptions;
  private handshakeReceived = false;
  private helloSent = false;
  private access: DeviceAccess | null = null;

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  constructor(options: WsClientOptions) {
    super();
    this.options = options;

    if (!options.allowInsecure && !options.serverUrl.startsWith('wss://')) {
      throw new Error(
        `Server URL must use wss:// (got ${options.serverUrl}). ` +
          'Use --allow-insecure for local development.',
      );
    }
  }

  connect(): void {
    if (this.ws) {
      throw new Error('WebSocket already connected');
    }

    this.handshakeReceived = false;
    this.helloSent = false;
    // Token, role, and id go in query params
    const url = new URL(this.options.serverUrl);
    if (this.options.credentials)
      url.searchParams.set('auth', DEVICE_AUTH_QUERY);
    else url.searchParams.set('token', this.options.token);
    url.searchParams.set(
      'role',
      this.options.role === 'agentlet' ? 'agentlet' : 'session',
    );
    url.searchParams.set(
      'id',
      this.options.role === 'agentlet'
        ? this.options.agentletId
        : this.options.sessionId,
    );
    this.ws = new WebSocket(url.toString(), { handshakeTimeout: 10_000 });
    this.health = monitorConnection(
      this.ws,
      this.options.heartbeatInterval ?? 30,
    );

    this.ws.on('open', () => {
      this.emit('open');
      // A challenged socket says hello only after the host's nonce arrives.
      if (!this.options.credentials) this.sendHello();
    });

    this.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.emit(
          'error',
          new Error('Received binary WebSocket frame (protocol violation)'),
        );
        return;
      }

      const text = data.toString();
      try {
        const msg = JSON.parse(text) as JsonRpcMessage;
        this.handleMessage(msg);
      } catch {
        this.emit(
          'error',
          new Error(`Invalid JSON from server: ${text.slice(0, 200)}`),
        );
      }
    });

    this.ws.on('close', (code, reason) => {
      this.health?.stop();
      this.ws = null;
      this.emit('close', code, reason.toString());
    });

    this.ws.on('error', (err) => {
      this.emit('error', err);
    });
  }

  send(message: JsonRpcMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(message));
    return true;
  }

  close(code = 1000, reason = ''): void {
    this.health?.stop();
    this.ws?.close(code, reason);
  }

  private sendHello(auth?: AgentletHelloAuth): void {
    this.helloSent = true;
    if (this.options.role === 'agentlet') {
      this.sendAgentletHello(auth);
    } else {
      this.sendAgentHello(auth);
    }
  }

  /** Sign this socket's nonce with the shared device access. */
  private async answerChallenge(nonce: unknown): Promise<void> {
    const credentials = this.options.credentials!;
    const ws = this.ws;
    this.helloSent = true;
    try {
      const prepared = this.options.access;
      this.options.access = undefined;
      const access =
        prepared && prepared.expiresAt - Date.now() > PREPARED_ACCESS_MIN_MS
          ? prepared
          : await credentials.access();
      if (this.ws !== ws || !ws) return;
      this.access = access;
      this.sendHello(
        credentials.helloAuth(
          access,
          nonce as string,
          this.options.role,
          this.options.role === 'session' ? this.options.sessionId : '',
        ),
      );
    } catch (error) {
      if (this.ws !== ws) return;
      this.handshakeReceived = true;
      this.emit('handshake_error', {
        code: -32001,
        message: error instanceof Error ? error.message : String(error),
      });
      ws?.close(1000, 'Device credential unavailable');
    }
  }

  private sendAgentletHello(auth?: AgentletHelloAuth): void {
    const agentletProfile: AgentletProfile = {
      bridge: { name: 'agentlet', version: PROTOCOL_VERSION },
      capabilities: this.options.capabilities,
    };
    if (this.options.machine) {
      agentletProfile.machine = this.options.machine;
    }

    const params: AgentletHelloParams = {
      ...(auth ? { auth } : {}),
      agentletId: this.options.agentletId,
      agentletProfile,
    };

    this.send({
      jsonrpc: '2.0' as const,
      method: AgentletMethods.HELLO,
      id: 1,
      params: params as unknown as Record<string, unknown>,
    });
  }

  private sendAgentHello(auth?: AgentletHelloAuth): void {
    const sessionProfile: SessionProfile = {
      agentletId: this.options.agentletId,
      bridge: { name: 'agentlet', version: PROTOCOL_VERSION },
      agent: this.options.agent!,
      capabilities: this.options.capabilities,
    };

    if (this.options.session) {
      sessionProfile.session = {
        supportsLoad: this.options.session.supportsLoad,
        supportsResume: this.options.session.supportsResume,
        initializeResult: this.options.session.initializeResult,
        newSessionResult: this.options.session.newSessionResult,
      };
    }

    if (this.options.machine) {
      sessionProfile.machine = this.options.machine;
    }

    const params: AgentHelloParams = {
      ...(auth ? { auth } : {}),
      sessionId: this.options.sessionId,
      sessionProfile,
    };

    const hello = {
      jsonrpc: '2.0' as const,
      method: AgentMethods.HELLO,
      id: 1,
      params: params as unknown as Record<string, unknown>,
    };

    this.send(hello);
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (
      this.options.credentials &&
      !this.helloSent &&
      'method' in msg &&
      !('id' in msg) &&
      msg.method === ServerMethods.CHALLENGE
    ) {
      void this.answerChallenge(msg.params?.['nonce']);
      return;
    }
    if (!this.handshakeReceived && 'id' in msg && msg.id === 1) {
      this.handshakeReceived = true;
      this.health?.handshakeComplete();
      if ('error' in msg && msg.error) {
        // Only an authentication refusal says anything about the credential.
        if (this.access && msg.error.code === ErrorCodes.INVALID_TOKEN)
          this.options.credentials?.refused(this.access);
        this.emit('handshake_error', msg.error);
      } else if ('result' in msg) {
        this.emit('handshake_ok', msg.result as AgentHelloResult);
      }
      return;
    }

    this.emit('message', msg);
  }
}
