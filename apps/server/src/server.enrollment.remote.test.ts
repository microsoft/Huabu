// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { expect, inject, it, vi } from 'vitest';

import {
  fetchDesktopAgentCredential,
  fetchDesktopEnrollment,
} from '@huabu/client-runtime/desktop';

import type {} from './test-support/storage-containers.js';

async function stop(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    await exit;
    expect(child.exitCode).toBe(0);
  } finally {
    clearTimeout(timeout);
  }
}

it('keeps a running v1 daemon across Bubble restarts with and without enrollment', async () => {
  const db = new URL(inject('postgresUrl'));
  const admin = new Pool({ connectionString: db.href });
  try {
    await admin.query('CREATE DATABASE bubble_restart');
  } finally {
    await admin.end();
  }
  db.pathname = '/bubble_restart';
  const sql = new Pool({ connectionString: db.href });
  const tables = async () =>
    (
      await sql.query(
        "SELECT tablename FROM pg_tables WHERE schemaname='huabu_identity' AND tablename LIKE 'agentlet_%' ORDER BY tablename",
      )
    ).rows.map((row) => row.tablename);
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP');
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  const origin = 'http://127.0.0.1:' + address.port;
  const ws = origin.replace('http:', 'ws:') + '/api/acp/agent';
  const headers = {
    authorization: 'Bearer restart-owner',
    'content-type': 'application/json',
  };
  const dataDir = process.env.HUABU_DATA_DIR;
  if (!dataDir) throw new Error('Expected the temporary Vitest data directory');
  const env = {
    ...process.env,
    HUABU_STRUCTURED_BACKEND: 'disk',
    HUABU_BLOB_BACKEND: 'disk',
    HUABU_WORKSPACE: join(dataDir, 'workspace'),
    HUABU_IDENTITY_PROVIDER: 'bubble',
    HUABU_POSTGRES_URL: db.href,
    HUABU_BUBBLE_OWNER: 'owner',
    HUABU_BUBBLE_AUTH: JSON.stringify([
      {
        driver: 'master-key',
        masterKey: 'restart-owner',
        defaultPrincipalId: 'owner',
      },
    ]),
    HUABU_CONNECTION_TOKEN: 'restart-test-installation',
    HUABU_BIND_HOST: '127.0.0.1',
    SERVER_PORT: String(address.port),
    LOG_LEVEL: 'warn',
  };
  let server: ChildProcess | undefined;
  let daemon: ChildProcess | undefined;
  let readyCount = 0;
  let missingOriginWarning = false;
  const boot = (publicOrigin?: string, bindHost = '127.0.0.1') => {
    missingOriginWarning = false;
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/server.ts'],
      {
        cwd: fileURLToPath(new URL('../', import.meta.url)),
        env: {
          ...env,
          HUABU_PUBLIC_ORIGIN: publicOrigin,
          HUABU_BIND_HOST: bindHost,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    server = child;
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        if (
          line.includes('Agentlet enrollment unavailable: HUABU_PUBLIC_ORIGIN')
        )
          missingOriginWarning = true;
      });
    }
    return server;
  };
  const readiness = async (expected: string) => {
    await vi.waitFor(
      async () => {
        expect(server?.exitCode).toBeNull();
        const response = await fetch(origin + '/api/deployment/readiness', {
          headers,
          signal: AbortSignal.timeout(1000),
        });
        expect(response.status).toBe(200);
        expect((await response.json()).deviceEnrollment).toBe(expected);
      },
      { timeout: 25_000, interval: 150 },
    );
  };
  const connected = (count: number) =>
    vi.waitFor(
      () => {
        expect(daemon?.exitCode).toBeNull();
        expect(readyCount).toBe(count);
      },
      { timeout: 15_000, interval: 100 },
    );
  try {
    for (const [invalid, bind] of [
      ['not-an-origin', '127.0.0.1'],
      [undefined, '0.0.0.0'],
    ] as const) {
      expect((await once(boot(invalid, bind), 'exit'))[0]).toBe(1);
    }
    boot();
    await readiness('public-origin-missing');
    expect(missingOriginWarning).toBe(true);
    expect(await tables()).toEqual([]);
    expect(
      (
        await fetch(origin + '/api/agentlet/enrollment-codes', {
          method: 'POST',
          headers,
          body: '{}',
        })
      ).status,
    ).toBe(404);
    const refused = new WebSocket(ws + '?auth=v2');
    const message = await new Promise<MessageEvent>((resolve, reject) => {
      refused.onmessage = resolve;
      refused.onerror = () => reject(new Error('Expected a protocol refusal'));
    });
    expect(JSON.parse(String(message.data)).error.message).toBe(
      'Unsupported Agentlet authentication',
    );
    refused.close();
    const signedInFetch: typeof fetch = (input, init) => {
      const signedHeaders = new Headers(init?.headers);
      signedHeaders.set('authorization', headers.authorization);
      return fetch(input, { ...init, headers: signedHeaders });
    };
    expect(
      await fetchDesktopEnrollment(origin, 'restart-device', signedInFetch),
    ).toBeNull();
    const [token] = await fetchDesktopAgentCredential(origin, signedInFetch);
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL(
            '../../../external/agentlet/packages/local/dist/index.js',
            import.meta.url,
          ),
        ),
        'daemon',
        '--server',
        ws,
        '--allow-insecure',
        '--agentlet-id',
        'restart-device',
        '--reconnect-max',
        '1',
      ],
      {
        env: { ...process.env, AGENTLET_TOKEN: token },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    daemon = child;
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (line.includes('"event":"daemon_ready"')) readyCount++;
    });
    await connected(1);
    for (const count of [2, 3]) {
      await stop(server);
      boot(origin);
      await readiness('available');
      await connected(count);
      expect(await tables()).toEqual([
        'agentlet_enrollment_codes',
        'agentlet_enrollments',
        'agentlet_refresh_challenges',
      ]);
      const enrollment = await fetchDesktopEnrollment(
        origin,
        'restart-device',
        signedInFetch,
      );
      expect(enrollment?.issuer.principalId).toBe('owner');
      expect(enrollment?.maxAgents).toBeGreaterThan(0);
    }
  } finally {
    try {
      await stop(daemon);
    } finally {
      try {
        await stop(server);
      } finally {
        await sql.end();
      }
    }
  }
}, 120_000);
