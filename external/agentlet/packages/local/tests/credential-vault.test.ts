import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ParentProcessVault,
  SecretServiceVault,
  standaloneVault,
  VaultUnavailableError,
  type CommandRunner,
  type ParentPort,
} from '../src/credential-vault.js';

const result = (
  code: number | null,
  stdout = '',
  stderr = '',
  extra: { missing?: boolean; timedOut?: boolean } = {},
) => ({
  code,
  stdout,
  stderr,
  missing: false,
  timedOut: false,
  ...extra,
});

/** In-memory stand-in for `secret-tool` keyed by its attribute list. */
function fakeSecretTool() {
  const items = new Map<string, string>();
  const calls: { args: string[]; stdin: string }[] = [];
  const run: CommandRunner = async (command, args, stdin) => {
    expect(command).toBe('secret-tool');
    calls.push({ args, stdin });
    const [verb, ...rest] = args;
    const attributes = rest.filter((arg) => !arg.startsWith('--')).join('\0');
    if (verb === 'store') {
      items.set(attributes, stdin);
      return result(0);
    }
    if (verb === 'clear') {
      items.delete(attributes);
      return result(0);
    }
    const value = items.get(attributes);
    return value === undefined ? result(1) : result(0, value);
  };
  return { run, items, calls };
}

describe('SecretServiceVault', () => {
  it('stores, reads back and clears one item per host and device', async () => {
    const tool = fakeSecretTool();
    const vault = new SecretServiceVault('https://a.example', 'dev-1', tool.run);
    expect(await vault.read()).toBeNull();
    await vault.write('{"secret":1}');
    expect(await vault.read()).toBe('{"secret":1}');
    const other = new SecretServiceVault('https://b.example', 'dev-1', tool.run);
    expect(await other.read()).toBeNull();
    await vault.write(null);
    expect(await vault.read()).toBeNull();
    // The secret is only ever on stdin.
    for (const call of tool.calls)
      expect(call.args.join(' ')).not.toContain('secret');
  });

  it('explains how to make the keyring available', async () => {
    const missing = new SecretServiceVault('https://a.example', 'd', async () =>
      result(null, '', '', { missing: true }),
    );
    await expect(missing.read()).rejects.toThrow(/libsecret-tools/);
    const locked = new SecretServiceVault('https://a.example', 'd', async () =>
      result(null, '', '', { timedOut: true }),
    );
    await expect(locked.read()).rejects.toThrow(/did not respond/);
    const noBus = new SecretServiceVault('https://a.example', 'd', async () =>
      result(1, '', 'Cannot autolaunch D-Bus without X11 $DISPLAY\n'),
    );
    await expect(noBus.read()).rejects.toBeInstanceOf(VaultUnavailableError);
    await expect(noBus.write('x')).rejects.toThrow(/Cannot autolaunch D-Bus/);
  });

  it('refuses a write the keyring did not keep', async () => {
    const vault = new SecretServiceVault('https://a.example', 'd', async (_c, args) =>
      args[0] === 'store' ? result(0) : result(1),
    );
    await expect(vault.write('value')).rejects.toThrow(/did not keep/);
  });

  it('is the only standalone store, and only on Linux', () => {
    expect(standaloneVault('https://a.example', 'd', 'linux')).toBeInstanceOf(
      SecretServiceVault,
    );
    expect(() => standaloneVault('https://a.example', 'd', 'darwin')).toThrow(
      VaultUnavailableError,
    );
    expect(() => standaloneVault('https://a.example', 'd', 'win32')).toThrow(
      /desktop app/,
    );
  });
});

describe('ParentProcessVault', () => {
  it('asks the parent for the record and surfaces its refusal', async () => {
    let listener: (event: { data: unknown }) => void = () => {};
    let stored: string | null = null;
    const port: ParentPort = {
      on: (_event, handler) => {
        listener = handler;
      },
      postMessage: (message: any) => {
        queueMicrotask(() => {
          if (message.type === 'agentlet:credential-write') {
            if (message.value === 'refuse')
              listener({
                data: {
                  type: 'agentlet:credential-result',
                  id: message.id,
                  error: 'Operating-system credential encryption is required.',
                },
              });
            else {
              stored = message.value;
              listener({
                data: { type: 'agentlet:credential-result', id: message.id },
              });
            }
          } else {
            listener({
              data: {
                type: 'agentlet:credential-result',
                id: message.id,
                value: stored,
              },
            });
          }
        });
      },
    };
    const vault = new ParentProcessVault(port);
    expect(await vault.read()).toBeNull();
    await vault.write('record');
    expect(await vault.read()).toBe('record');
    await expect(vault.write('refuse')).rejects.toThrow(
      /credential encryption is required/,
    );
  });
});

const dist = join(__dirname, '..', 'dist', 'credential-vault.js');
const hasFlock = (() => {
  try {
    execFileSync('flock', ['--version'], { stdio: 'ignore' });
    return process.platform === 'linux' && existsSync(dist);
  } catch {
    return false;
  }
})();

/** A separate Node process using the built RecordLock. */
function lockProcess(lockPath: string, log: string, script: string) {
  return spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { RecordLock } from ${JSON.stringify(pathToFileURL(dist).href)};
       import { appendFileSync } from 'node:fs';
       import { spawn } from 'node:child_process';
       const lock = new RecordLock(${JSON.stringify(lockPath)}, 30);
       const log = (line) => appendFileSync(${JSON.stringify(log)}, line + '\\n');
       ${script}`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
}

describe.skipIf(!hasFlock)('RecordLock across processes', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentlet-lock-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lets one holder in at a time and outlives a killed holder until its helper write ends', async () => {
    const lockPath = join(dir, 'record.lock');
    const log = join(dir, 'log');
    writeFileSync(log, '');
    // The holder hands its lock to a slow helper (standing in for a
    // secret-tool write), then is SIGKILLed mid-critical-section.
    const holder = lockProcess(
      lockPath,
      log,
      `await lock.run(async (fd) => {
         log('holder-in');
         spawn('sh', ['-c', 'sleep 1; echo helper-write >> ${log}'], { stdio: ['ignore', 'ignore', 'ignore', fd], detached: true }).unref();
         process.stdout.write('ready\\n');
         setInterval(() => {}, 1000); await new Promise(() => {});
       });`,
    );
    await new Promise((resolve) => holder.stdout!.once('data', resolve));
    const waiters = Array.from({ length: 4 }, () =>
      lockProcess(
        lockPath,
        log,
        `await lock.run(async () => {
           log('in ' + process.pid);
           await new Promise((r) => setTimeout(r, 100));
           log('out ' + process.pid);
         });`,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    holder.kill('SIGKILL');
    await Promise.all(
      waiters.map(
        (child) =>
          new Promise((resolve) => child.on('exit', (code) => resolve(code))),
      ),
    );
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines[0]).toBe('holder-in');
    // No waiter entered while the dead holder's helper could still write.
    expect(lines[1]).toBe('helper-write');
    const sections = lines.slice(2);
    expect(sections).toHaveLength(8);
    for (let index = 0; index < sections.length; index += 2) {
      const [enter, pid] = sections[index]!.split(' ');
      expect(enter).toBe('in');
      expect(sections[index + 1]).toBe('out ' + pid);
    }
  }, 30_000);

  it('serializes holders within one process', async () => {
    const lockPath = join(dir, 'same.lock');
    const order: string[] = [];
    const { RecordLock } = await import('../src/credential-vault.js');
    const lock = new RecordLock(lockPath, 5);
    await Promise.all(
      ['one', 'two', 'three'].map((name) =>
        lock.run(async () => {
          order.push(`${name}:in`);
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push(`${name}:out`);
        }),
      ),
    );
    expect(order).toEqual([
      'one:in',
      'one:out',
      'two:in',
      'two:out',
      'three:in',
      'three:out',
    ]);
  });

  it('gives up waiting on a live holder after its bound', async () => {
    const lockPath = join(dir, 'busy.lock');
    const log = join(dir, 'busy-log');
    const holder = lockProcess(
      lockPath,
      log,
      `await lock.run(async () => { process.stdout.write('ready\\n'); setInterval(() => {}, 1000); await new Promise(() => {}); });`,
    );
    await new Promise((resolve) => holder.stdout!.once('data', resolve));
    const { RecordLock } = await import('../src/credential-vault.js');
    await expect(new RecordLock(lockPath, 1).run(async () => 1)).rejects.toThrow(
      /still renewing/,
    );
    holder.kill('SIGKILL');
  }, 15_000);
});
