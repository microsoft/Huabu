import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

/**
 * Durable, OS-protected storage for one device credential record.
 *
 * The record is an opaque string written and replaced as a whole, so a commit
 * is atomic. Implementations never fall back to plaintext files: when the
 * protected backend is unavailable they throw a {@link VaultUnavailableError}
 * that explains how to make it available.
 */
export interface DeviceCredentialVault {
  /** Name of the backend for status and error messages; never secret. */
  readonly label: string;
  /** Current record, or null when none is stored. */
  read(): Promise<string | null>;
  /** Replace the record, or remove it with null. Resolves once durable. */
  write(value: string | null): Promise<void>;
}

/** The protected store cannot be used; `message` tells the user what to do. */
export class VaultUnavailableError extends Error {}

/** Where the daemon keeps its device credential. */
export type CredentialStoreKind = 'secret-service' | 'parent-process';

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The helper executable does not exist. */
  missing: boolean;
  /** The helper did not finish in time, for example on a locked keyring
   * waiting for an unlock prompt that nobody can answer. */
  timedOut: boolean;
}

const HELPER_TIMEOUT_MS = 20_000;

/** Runs one helper process with the secret only on stdin, never in argv. */
export type CommandRunner = (
  command: string,
  args: string[],
  stdin: string,
) => Promise<CommandResult>;

const runCommand: CommandRunner = (command, args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    let missing = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, HELPER_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') missing = true;
      else {
        clearTimeout(timer);
        reject(error);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, missing, timedOut });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });

const SECRET_SERVICE_HELP =
  'The standalone Agentlet keeps its device credential in the desktop keyring (Secret Service). ' +
  'Install `secret-tool` (package libsecret-tools), sign in to a desktop session with an unlocked keyring such as GNOME Keyring or KWallet, ' +
  'then run the command again. On a machine without a keyring, connect this device from the host\'s desktop app or with a connection token instead.';

/**
 * Linux Secret Service through the `secret-tool` client. The record is one
 * item identified by the host origin and device ID. The secret travels on
 * stdin and stdout only.
 */
export class SecretServiceVault implements DeviceCredentialVault {
  readonly label = 'Secret Service keyring';
  private readonly attributes: string[];

  constructor(
    origin: string,
    agentletId: string,
    private readonly run: CommandRunner = runCommand,
  ) {
    this.attributes = [
      'service',
      'agentlet-device-credential',
      'origin',
      origin,
      'agentlet-id',
      agentletId,
    ];
  }

  private async secretTool(
    args: string[],
    stdin = '',
  ): Promise<CommandResult> {
    const result = await this.run('secret-tool', args, stdin);
    if (result.missing)
      throw new VaultUnavailableError(
        `secret-tool was not found. ${SECRET_SERVICE_HELP}`,
      );
    if (result.timedOut)
      throw new VaultUnavailableError(
        `The Secret Service keyring did not respond; it may be locked or missing. ${SECRET_SERVICE_HELP}`,
      );
    return result;
  }

  private unavailable(result: CommandResult): VaultUnavailableError {
    const detail = result.stderr.trim().split('\n')[0]?.slice(0, 200);
    return new VaultUnavailableError(
      `The Secret Service keyring is unavailable${detail ? ` (${detail})` : ''}. ${SECRET_SERVICE_HELP}`,
    );
  }

  async read(): Promise<string | null> {
    const result = await this.secretTool(['lookup', ...this.attributes]);
    if (result.code === 0) return result.stdout || null;
    // A lookup that finds nothing exits 1 without a message.
    if (result.code === 1 && !result.stderr.trim()) return null;
    throw this.unavailable(result);
  }

  async write(value: string | null): Promise<void> {
    if (value === null) {
      const result = await this.secretTool(['clear', ...this.attributes]);
      if (result.code !== 0 && result.stderr.trim())
        throw this.unavailable(result);
    } else {
      const result = await this.secretTool(
        ['store', '--label=Agentlet device credential', ...this.attributes],
        value,
      );
      if (result.code !== 0) throw this.unavailable(result);
    }
    // A keyring can acknowledge a write it did not keep (for example a
    // locked or session-only collection); only a matching read-back commits.
    if ((await this.read()) !== value)
      throw new VaultUnavailableError(
        `The Secret Service keyring did not keep the device credential. ${SECRET_SERVICE_HELP}`,
      );
  }
}

/** Messages between the daemon and an embedding parent process. */
export type ParentVaultRequest =
  | { type: 'agentlet:credential-read'; id: string }
  | { type: 'agentlet:credential-write'; id: string; value: string | null };
export type ParentVaultResponse = {
  type: 'agentlet:credential-result';
  id: string;
  value?: string | null;
  error?: string;
};

export interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

/**
 * The parent process owns the protected store (for example Electron
 * `safeStorage`) and decides which record this daemon may use. The daemon
 * sends only the record; it cannot address another entry.
 */
export class ParentProcessVault implements DeviceCredentialVault {
  readonly label = 'parent application credential store';
  private readonly pending = new Map<
    string,
    { resolve(value: string | null): void; reject(error: Error): void }
  >();

  constructor(private readonly port: ParentPort) {
    port.on('message', ({ data }) => {
      const message = data as Partial<ParentVaultResponse> | null;
      if (message?.type !== 'agentlet:credential-result' || !message.id)
        return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (typeof message.error === 'string')
        waiter.reject(new VaultUnavailableError(message.error));
      else if (message.value === null || typeof message.value === 'string')
        waiter.resolve(message.value);
      else waiter.resolve(null);
    });
  }

  private request(
    message:
      | Omit<Extract<ParentVaultRequest, { type: 'agentlet:credential-read' }>, 'id'>
      | Omit<
          Extract<ParentVaultRequest, { type: 'agentlet:credential-write' }>,
          'id'
        >,
  ): Promise<string | null> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new VaultUnavailableError(
            'The application did not answer a device credential request.',
          ),
        );
      }, 30_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.port.postMessage({ ...message, id });
    });
  }

  read(): Promise<string | null> {
    return this.request({ type: 'agentlet:credential-read' });
  }

  async write(value: string | null): Promise<void> {
    await this.request({ type: 'agentlet:credential-write', value });
  }
}

/** The standalone daemon's protected store on this platform. */
export function standaloneVault(
  origin: string,
  agentletId: string,
  platform: NodeJS.Platform = process.platform,
): DeviceCredentialVault {
  if (platform === 'linux') return new SecretServiceVault(origin, agentletId);
  throw new VaultUnavailableError(
    `The standalone Agentlet has no protected device credential store on ${platform}. ` +
      "Connect this device from the host's desktop app, which uses the operating system credential store, or with a connection token instead.",
  );
}
