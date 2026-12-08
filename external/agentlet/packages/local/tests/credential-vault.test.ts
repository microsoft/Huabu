import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ParentProcessVault,
  SecretServiceVault,
  standaloneVault,
  VaultUnavailableError,
  type CommandRunner,
  type ParentPort,
} from '../src/credential-vault.js';
import { withFileLock } from '../src/file-lock.js';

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

describe('withFileLock', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentlet-lock-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('serializes holders and releases only its own lock', async () => {
    const path = join(dir, 'a.lock');
    const order: string[] = [];
    await Promise.all(
      ['one', 'two', 'three'].map((name) =>
        withFileLock(path, async () => {
          order.push(`${name}:in`);
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push(`${name}:out`);
        }),
      ),
    );
    for (let index = 0; index < order.length; index += 2)
      expect(order[index]!.split(':')[0]).toBe(order[index + 1]!.split(':')[0]);
  });

  it('recovers a lock left by a process that exited', async () => {
    const path = join(dir, 'b.lock');
    const child = spawn(process.execPath, ['-e', '']);
    const pid = await new Promise<number>((resolve) =>
      child.on('exit', () => resolve(child.pid!)),
    );
    const { hostname } = await import('node:os');
    writeFileSync(path, JSON.stringify({ pid, host: hostname(), token: 'x' }));
    expect(await withFileLock(path, async () => 'acquired', 2000)).toBe(
      'acquired',
    );
  });

  it('waits for a live holder and times out', async () => {
    const path = join(dir, 'c.lock');
    const { hostname } = await import('node:os');
    writeFileSync(
      path,
      JSON.stringify({ pid: process.pid, host: hostname(), token: 'live' }),
    );
    await expect(withFileLock(path, async () => 1, 200)).rejects.toThrow(
      /Timed out/,
    );
    expect(JSON.parse(readFileSync(path, 'utf8')).token).toBe('live');
  });
});
