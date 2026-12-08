// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  fetchDesktopAgentCredential,
  fetchDesktopEnrollment,
  desktopRecordBelongsToMember,
  readDesktopDeviceInfo,
} from '../src/desktop.js';

describe('desktop device information', () => {
  it('reads identity from the runtime without starting a worker or requesting credentials', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-device-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
      writeFileSync(
        join(dir, 'device-info.js'),
        'export const version = "2.3.4"; export function resolveDeviceIdentity() { return "stable-device-id"; }',
      );
      expect(await readDesktopDeviceInfo(join(dir, 'index.js'))).toEqual({
        agentletId: 'stable-device-id',
        displayName: `${hostname()}: ${process.platform} ${process.arch}`,
        version: '2.3.4',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects a runtime without version metadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-device-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
      writeFileSync(
        join(dir, 'device-info.js'),
        'export function resolveDeviceIdentity() { return "stable-device-id"; }',
      );
      await expect(
        readDesktopDeviceInfo(join(dir, 'index.js')),
      ).rejects.toThrow('invalid device version');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('desktop device credential exchange', () => {
  it('uses the authenticated fetch implementation and never follows redirects', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ token: 'secret', maxAgents: 3 }));
    expect(
      await fetchDesktopAgentCredential('https://huabu.test', request),
    ).toEqual(['secret', 3]);
    expect(request).toHaveBeenCalledWith(
      new URL('https://huabu.test/api/acp/connection-credentials'),
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://huabu.test',
        },
        body: '{}',
        redirect: 'error',
      }),
    );
  });
  it.each([
    ['http://192.168.1.20:3001/', 'http://192.168.1.20:3001'],
    ['https://HUABU.test:443/', 'https://huabu.test'],
  ])(
    'pins credential requests to the normalized server origin: %s',
    async (origin, expected) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ token: 'secret', maxAgents: 3 }));
      await fetchDesktopAgentCredential(origin, request);
      expect(request).toHaveBeenCalledWith(
        new URL('/api/acp/connection-credentials', expected),
        expect.objectContaining({
          headers: {
            'Content-Type': 'application/json',
            Origin: expected,
          },
          redirect: 'error',
        }),
      );
    },
  );
  it.each([401, 403, 302, 503])(
    'surfaces HTTP %i without returning credentials',
    async (status) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status }));
      await expect(
        fetchDesktopAgentCredential('https://huabu.test', request),
      ).rejects.toThrow(`HTTP ${status}`);
    },
  );
  it.each([
    { token: '', maxAgents: 3 },
    { token: 'secret', maxAgents: 0 },
    { token: 'secret', maxAgents: 1.5 },
    { token: 'secret' },
  ])(
    'rejects malformed credential responses without exposing them',
    async (body) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json(body));
      await expect(
        fetchDesktopAgentCredential('https://huabu.test', request),
      ).rejects.toThrow('invalid device connection credentials');
    },
  );
});

describe('desktop device enrollment exchange', () => {
  const code = 'A'.repeat(43);
  it('requests a code for its own device and the agent limit', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          code,
          expiresAt: '2026-12-08T10:10:00.000Z',
          origin: 'https://huabu.test',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ idleTimeoutSecs: 600, maxAgents: 4 }),
      );
    expect(
      await fetchDesktopEnrollment('https://HUABU.test/', 'dev-1', request),
    ).toEqual({ code, maxAgents: 4 });
    expect(request).toHaveBeenNthCalledWith(
      1,
      new URL('https://huabu.test/api/agentlet/enrollment-codes'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ agentletId: 'dev-1' }),
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://huabu.test',
        },
        redirect: 'error',
      }),
    );
  });
  it('reports a Server without enrollment so the caller keeps the token flow', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 404 }));
    expect(
      await fetchDesktopEnrollment('https://huabu.test', 'dev-1', request),
    ).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('refuses an alias address with the public origin to use, before any further request', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        code,
        expiresAt: '2026-12-08T10:10:00.000Z',
        origin: 'https://huabu.example',
      }),
    );
    await expect(
      fetchDesktopEnrollment('https://alias.example', 'dev-1', request),
    ).rejects.toThrow(
      'Connect Huabu Desktop to https://huabu.example to connect this device',
    );
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403, 429])('surfaces HTTP %i', async (status) => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status }));
    await expect(
      fetchDesktopEnrollment('https://huabu.test', 'dev-1', request),
    ).rejects.toThrow(`HTTP ${status}`);
  });
});

describe('desktop record ownership', () => {
  const generation = (agentletId: string, enrollmentId: string) => ({
    agentletId,
    enrollmentId,
    createdAt: '2026-12-08T10:00:00.000Z',
    revokedAt: null,
    active: true,
  });
  const mine = '11111111-1111-4111-8111-111111111111';
  const theirs = '22222222-2222-4222-8222-222222222222';
  const enrolled = JSON.stringify({
    agentletId: 'dev-1',
    enrollment: { id: mine },
  });
  const pending = JSON.stringify({
    agentletId: 'dev-1',
    pendingEnrollment: { code: 'c' },
  });
  const list = (entries: unknown) =>
    vi.fn<typeof fetch>().mockResolvedValue(Response.json(entries));

  it("accepts a record whose generation is one of the member's own", async () => {
    const request = list([generation('dev-1', mine)]);
    expect(
      await desktopRecordBelongsToMember(
        'https://huabu.test',
        enrolled,
        request,
      ),
    ).toBe(true);
    expect(request).toHaveBeenCalledWith(
      new URL('https://huabu.test/api/agentlet/enrollments'),
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );
  });

  it("refuses another member's record", async () => {
    expect(
      await desktopRecordBelongsToMember(
        'https://huabu.test',
        enrolled,
        list([generation('dev-1', theirs)]),
      ),
    ).toBe(false);
  });

  it('accepts a pending first redemption only when the member already owns the device', async () => {
    expect(
      await desktopRecordBelongsToMember(
        'https://huabu.test',
        pending,
        list([generation('dev-1', mine)]),
      ),
    ).toBe(true);
    expect(
      await desktopRecordBelongsToMember(
        'https://huabu.test',
        pending,
        list([]),
      ),
    ).toBe(false);
  });

  it.each([
    [
      'a failed read',
      vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')),
    ],
    [
      'a missing list',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 404 })),
    ],
    [
      'a malformed list',
      vi.fn<typeof fetch>().mockResolvedValue(Response.json({ wrong: true })),
    ],
  ])(
    'refuses when ownership cannot be checked (%s)',
    async (_name, request) => {
      expect(
        await desktopRecordBelongsToMember(
          'https://huabu.test',
          enrolled,
          request,
        ),
      ).toBe(false);
    },
  );
});
