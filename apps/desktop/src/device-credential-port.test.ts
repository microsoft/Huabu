// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { serveDeviceCredential } from './device-credential-port';
import { DesktopSecureSecretStore } from './secure-secrets';

/** Reversible stand-in for safeStorage that marks its ciphertext. */
const codec = {
  encryptString: (value: string) =>
    Buffer.from(`sealed:${Buffer.from(value).toString('hex')}`),
  decryptString: (value: Buffer) =>
    Buffer.from(value.toString().slice('sealed:'.length), 'hex').toString(),
};

class Worker extends EventEmitter {
  replies: Record<string, unknown>[] = [];
  postMessage(message: Record<string, unknown>) {
    this.replies.push(message);
  }
  request(message: Record<string, unknown>) {
    this.emit('message', message);
    return this.replies.at(-1);
  }
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'huabu-device-slot-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('desktop device credential slot', () => {
  it('keeps the worker record only as encrypted ciphertext in its own slot', () => {
    const store = new DesktopSecureSecretStore(dir, codec);
    store.set('legacy', 'other-entry');
    const worker = new Worker();
    serveDeviceCredential(
      worker,
      () => store,
      'device:abc',
      () => {},
    );
    expect(
      worker.request({ type: 'agentlet:credential-read', id: 'r1' }),
    ).toEqual({ type: 'agentlet:credential-result', id: 'r1', value: null });
    expect(
      worker.request({
        type: 'agentlet:credential-write',
        id: 'w1',
        value: '{"refresh":"synthetic-secret"}',
      }),
    ).toEqual({ type: 'agentlet:credential-result', id: 'w1' });
    const file = readFileSync(join(dir, 'secure-secrets.json'), 'utf8');
    expect(file).not.toContain('synthetic-secret');
    expect(new DesktopSecureSecretStore(dir, codec).get('device:abc')).toBe(
      '{"refresh":"synthetic-secret"}',
    );
    // The worker cannot name another slot.
    worker.request({
      type: 'agentlet:credential-write',
      id: 'w2',
      value: null,
      slot: 'legacy',
    });
    expect(store.get('legacy')).toBe('other-entry');
    expect(store.get('device:abc')).toBeNull();
  });

  it('refuses every request while OS encryption is unavailable', () => {
    const store = new DesktopSecureSecretStore(dir, codec);
    const worker = new Worker();
    serveDeviceCredential(
      worker,
      () => store,
      'device:abc',
      () => {
        throw new Error(
          'Operating-system credential encryption is required to connect local Agents.',
        );
      },
    );
    expect(
      worker.request({
        type: 'agentlet:credential-write',
        id: 'w1',
        value: 'record',
      }),
    ).toEqual({
      type: 'agentlet:credential-result',
      id: 'w1',
      error:
        'Operating-system credential encryption is required to connect local Agents.',
    });
    expect(store.get('device:abc')).toBeNull();
  });

  it('ignores unrelated messages and rejects malformed records', () => {
    const store = new DesktopSecureSecretStore(dir, codec);
    const worker = new Worker();
    serveDeviceCredential(
      worker,
      () => store,
      'device:abc',
      () => {},
    );
    worker.emit('message', { type: 'agentlet:ready', agentletId: 'x' });
    expect(worker.replies).toEqual([]);
    expect(
      worker.request({ type: 'agentlet:credential-write', id: 'w', value: 7 }),
    ).toMatchObject({ error: 'Invalid device credential record.' });
  });

  it('refuses a write that arrives after the port was retired', () => {
    const store = new DesktopSecureSecretStore(dir, codec);
    const worker = new Worker();
    const port = serveDeviceCredential(
      worker,
      () => store,
      'device:abc',
      () => {},
    );
    worker.request({
      type: 'agentlet:credential-write',
      id: 'w1',
      value: 'record',
    });
    // Disconnect: retire first, then remove the record.
    port.retire();
    store.set('device:abc', null);
    expect(
      worker.request({
        type: 'agentlet:credential-write',
        id: 'w2',
        value: 'late',
      }),
    ).toMatchObject({ id: 'w2', error: expect.stringContaining('no longer') });
    expect(store.get('device:abc')).toBeNull();
  });
});
