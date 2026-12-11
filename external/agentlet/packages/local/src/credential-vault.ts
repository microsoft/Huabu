import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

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
  /**
   * Run `work` as the only reader-writer of this record among local
   * processes. A holder that dies releases it; a helper still writing for a
   * dead holder keeps it until that write has finished or been killed.
   */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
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

/**
 * Runs one helper process with the secret only on stdin, never in argv.
 * `lockFd`, when given, is handed to the helper so the record lock outlives
 * this process until the helper exits.
 */
export type CommandRunner = (
  command: string,
  args: string[],
  stdin: string,
  lockFd?: number,
) => Promise<CommandResult>;

const runCommand: CommandRunner = (command, args, stdin, lockFd) =>
  new Promise((resolve, reject) => {
    // `timeout` bounds the helper even if this process dies first, so a lock
    // it holds is always released. Without DISPLAY, libdbus cannot autolaunch
    // a long-lived bus daemon that would inherit the lock.
    const { DISPLAY: _display, ...env } = process.env;
    const child = spawn(
      'timeout',
      ['--kill-after=2s', `${HELPER_TIMEOUT_MS / 1000}s`, command, ...args],
      {
        stdio: ['pipe', 'pipe', 'pipe', ...(lockFd === undefined ? [] : [lockFd])],
        shell: false,
        env,
      },
    );
    let stdout = '';
    let stderr = '';
    let missing = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, HELPER_TIMEOUT_MS + 5_000);
    child.stdout!.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr!.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') missing = true;
      else {
        clearTimeout(timer);
        reject(error);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout,
        stderr,
        // timeout(1): 127 command not found, 124 timed out, 137 killed.
        missing: missing || code === 127,
        timedOut: timedOut || code === 124 || code === 137,
      });
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(stdin);
  });

const SECRET_SERVICE_HELP =
  'The standalone Agentlet keeps its device credential in the desktop keyring (Secret Service). ' +
  'Install `secret-tool` (package libsecret-tools), sign in to a desktop session with an unlocked keyring such as GNOME Keyring or KWallet, ' +
  'then run the command again. On a machine without a keyring, connect this device from the host\'s desktop app or with a connection token instead.';

/**
 * Exclusive lock on one record among local Linux processes: `flock(1)` on an
 * open file description. The kernel releases it only when every process
 * holding that description has exited, so a dead holder never needs to be
 * judged stale and a helper it handed the descriptor to keeps the lock until
 * its write is over. Within one process, holders queue in order.
 */
export class RecordLock {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly path: string,
    private readonly waitSeconds = 60,
  ) {}

  run<T>(work: (fd: number) => Promise<T>): Promise<T> {
    const next = this.queue.then(() => this.hold(work));
    this.queue = next.catch(() => {});
    return next;
  }

  private async hold<T>(work: (fd: number) => Promise<T>): Promise<T> {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const fd = openSync(this.path, 'a', 0o600);
    try {
      const status = await new Promise<number | 'missing'>((resolve) => {
        const child = spawn(
          'flock',
          ['--exclusive', '--wait', String(this.waitSeconds), '3'],
          { stdio: ['ignore', 'ignore', 'ignore', fd] },
        );
        child.on('error', (error: NodeJS.ErrnoException) =>
          resolve(error.code === 'ENOENT' ? 'missing' : 1),
        );
        child.on('close', (code) => resolve(code ?? 1));
      });
      if (status === 'missing')
        throw new VaultUnavailableError(
          'flock (util-linux) was not found; it serializes device credential renewals between local processes.',
        );
      if (status !== 0)
        throw new Error(
          'Another local process is still renewing this device credential; retrying.',
        );
      return await work(fd);
    } finally {
      closeSync(fd);
    }
  }
}

/** Default lock file for one host and device record. */
export function recordLockPath(origin: string, agentletId: string): string {
  const id = createHash('sha256')
    .update(`${origin}\n${agentletId}`)
    .digest('base64url')
    .slice(0, 32);
  return join(homedir(), '.agentlet', 'locks', `device-credential-${id}.lock`);
}

/**
 * Linux Secret Service through the `secret-tool` client. The record is one
 * item identified by the host origin and device ID. The secret travels on
 * stdin and stdout only.
 */
export class SecretServiceVault implements DeviceCredentialVault {
  readonly label = 'Secret Service keyring';
  private readonly attributes: string[];
  private readonly lock: RecordLock;
  /** The record lock's descriptor while this process holds it. */
  private held: number | undefined;

  constructor(
    origin: string,
    agentletId: string,
    private readonly run: CommandRunner = runCommand,
    lockPath = recordLockPath(origin, agentletId),
  ) {
    this.lock = new RecordLock(lockPath);
    this.attributes = [
      'service',
      'agentlet-device-credential',
      'origin',
      origin,
      'agentlet-id',
      agentletId,
    ];
  }

  exclusive<T>(work: () => Promise<T>): Promise<T> {
    return this.lock.run(async (fd) => {
      this.held = fd;
      try {
        return await work();
      } finally {
        this.held = undefined;
      }
    });
  }

  private async secretTool(
    args: string[],
    stdin = '',
  ): Promise<CommandResult> {
    const result = await this.run('secret-tool', args, stdin, this.held);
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
  private queue: Promise<unknown> = Promise.resolve();

  /** The parent runs at most one worker per record, and stops answering a
   * worker before it is replaced, so ordering within this process is
   * complete exclusion. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }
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
