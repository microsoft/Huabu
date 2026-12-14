// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTH_REQUIRED_EVENT, apiFetch } from './_client';
import { getIdentity } from './identity';
import {
  invalidateStartupPrefetch,
  STARTUP_PREFETCH_MAX_AGE_MS,
  STARTUP_PREFETCH_PATHS,
  settleStartupIdentity,
  takeStartupIdentity,
  takeStartupResponse,
} from './startupPrefetch';
import { getWorkspaceInfo } from './workspace';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const member = (principalId = 'alice') => ({
  provider: 'bubble',
  principal: { principalId, kind: 'user', displayName: principalId },
  member: true,
  owner: false,
});

type Key = keyof typeof STARTUP_PREFETCH_PATHS;

/** What the inline script leaves behind, with each response chosen here. */
function seedBatch(responses: Partial<Record<Key, Response | null>>) {
  window.__huabuStartupPrefetch = {
    startedAt: performance.now(),
    stale: false,
    close: () => undefined,
    requests: Object.fromEntries(
      Object.entries(responses).map(([key, response]) => [
        key,
        Promise.resolve(response),
      ]),
    ),
  };
}

beforeEach(() => invalidateStartupPrefetch());
afterEach(() => {
  invalidateStartupPrefetch();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the inline script', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'startup-prefetch.inline.js'),
    'utf8',
  );
  const run = (win: Record<string, unknown>, fetchImpl: typeof fetch) =>
    new Function('window', 'fetch', 'performance', 'BroadcastChannel', source)(
      win,
      fetchImpl,
      performance,
      BroadcastChannel,
    );

  it('starts exactly the reads the app takes, under the same keys', () => {
    const fetchSpy = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response('{}'),
    );
    const win: Record<string, unknown> = {};
    run(win, fetchSpy as unknown as typeof fetch);

    const batch = win.__huabuStartupPrefetch as {
      requests: Record<string, unknown>;
    };
    expect(Object.keys(batch.requests).sort()).toEqual(
      Object.keys(STARTUP_PREFETCH_PATHS).sort(),
    );
    expect(fetchSpy.mock.calls.map(([url]) => url).sort()).toEqual(
      Object.values(STARTUP_PREFETCH_PATHS).sort(),
    );
    // Identity is never answered from a cache.
    expect(fetchSpy).toHaveBeenCalledWith(STARTUP_PREFETCH_PATHS.identity, {
      cache: 'no-store',
    });
  });

  it('reads nothing on the desktop Shell page', () => {
    const fetchSpy = vi.fn();
    const win: Record<string, unknown> = {
      electronBridge: { tabs: { context: { role: 'shell' } } },
    };
    run(win, fetchSpy as unknown as typeof fetch);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(win.__huabuStartupPrefetch).toBeUndefined();
  });

  it('reads on a desktop content page', () => {
    const fetchSpy = vi.fn(async () => new Response('{}'));
    const win: Record<string, unknown> = {
      electronBridge: { tabs: { context: { role: 'home' } } },
    };
    run(win, fetchSpy as unknown as typeof fetch);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('turns a network failure into "no answer", never an unhandled rejection', async () => {
    const win: Record<string, unknown> = {};
    run(
      win,
      vi.fn(async () => Promise.reject(new TypeError('offline'))),
    );
    const batch = win.__huabuStartupPrefetch as {
      requests: Record<string, Promise<unknown>>;
    };
    await expect(batch.requests.identity).resolves.toBeNull();
    await expect(batch.requests.canvas).resolves.toBeNull();
  });
});

describe('what may be taken, and when', () => {
  it('hands the identity out once, and the other reads only after it vouched for the batch', async () => {
    seedBatch({
      identity: json(member()),
      workspace: json({ configured: true }),
    });

    // Nothing but the identity is usable first.
    await expect(takeStartupResponse('/api/workspace')).resolves.toBeNull();

    const identity = await takeStartupIdentity();
    expect(identity).not.toBeNull();
    settleStartupIdentity(member(), true);
    await expect(takeStartupIdentity()).resolves.toBeNull();

    // The batch was handed over the first time ...
    const workspace = await takeStartupResponse('/api/workspace');
    expect(await workspace?.json()).toEqual({ configured: true });
    // ... and is gone for a second reader.
    await expect(takeStartupResponse('/api/workspace')).resolves.toBeNull();
  });

  it.each([401, 403, 500])(
    'drops the whole batch when the identity answers %i',
    async (status) => {
      seedBatch({
        identity: json({}, status),
        workspace: json({ configured: true }),
      });
      await expect(takeStartupIdentity()).resolves.toBeNull();
      settleStartupIdentity(member(), false);
      await expect(takeStartupResponse('/api/workspace')).resolves.toBeNull();
    },
  );

  it('drops the batch when the identity never arrived', async () => {
    seedBatch({ identity: null, workspace: json({ configured: true }) });
    await expect(takeStartupIdentity()).resolves.toBeNull();
    await expect(takeStartupResponse('/api/workspace')).resolves.toBeNull();
  });

  it('drops the batch for a caller who is not a member', async () => {
    seedBatch({ identity: json(member()), workspace: json({}) });
    await takeStartupIdentity();
    settleStartupIdentity({ ...member(), member: false }, true);
    await expect(takeStartupResponse('/api/workspace')).resolves.toBeNull();
  });

  it('drops the batch when a later identity read names another principal', async () => {
    seedBatch({ identity: json(member('alice')), workspace: json({}) });
    await takeStartupIdentity();
    settleStartupIdentity(member('alice'), true);
    settleStartupIdentity(member('bob'), false);
    await expect(takeStartupResponse('/api/workspace')).resolves.toBeNull();
  });

  it('keeps the batch when a later identity read names the same principal', async () => {
    seedBatch({ identity: json(member('alice')), workspace: json({ a: 1 }) });
    await takeStartupIdentity();
    settleStartupIdentity(member('alice'), true);
    settleStartupIdentity(member('alice'), false);
    expect(await (await takeStartupResponse('/api/workspace'))?.json()).toEqual(
      { a: 1 },
    );
  });

  it('drops the batch when the session changes before the read is taken', async () => {
    seedBatch({ identity: json(member()), workspace: json({}) });
    await takeStartupIdentity();
    settleStartupIdentity(member(), true);
    invalidateStartupPrefetch();
    await expect(takeStartupResponse('/api/workspace')).resolves.toBeNull();
  });

  it('drops a read the session changed under while it was in flight', async () => {
    let finish!: (response: Response) => void;
    seedBatch({ identity: json(member()) });
    const batch = window.__huabuStartupPrefetch;
    if (!batch) throw new Error('batch not seeded');
    batch.requests.workspace = new Promise((resolve) => (finish = resolve));
    await takeStartupIdentity();
    settleStartupIdentity(member(), true);

    const pending = takeStartupResponse('/api/workspace');
    invalidateStartupPrefetch();
    finish(json({ stale: true }));
    await expect(pending).resolves.toBeNull();
  });

  it('ignores a batch older than its limit', async () => {
    seedBatch({ identity: json(member()), workspace: json({}) });
    vi.spyOn(performance, 'now').mockReturnValue(
      (window.__huabuStartupPrefetch?.startedAt ?? 0) +
        STARTUP_PREFETCH_MAX_AGE_MS +
        1,
    );
    await expect(takeStartupIdentity()).resolves.toBeNull();
  });

  it('never offers an unlisted path, a query string or another origin', async () => {
    seedBatch({ identity: json(member()), canvas: json({ canvases: [] }) });
    await takeStartupIdentity();
    settleStartupIdentity(member(), true);
    await expect(takeStartupResponse('/api/canvas?x=1')).resolves.toBeNull();
    await expect(
      takeStartupResponse('https://other.example/api/canvas'),
    ).resolves.toBeNull();
    await expect(takeStartupResponse('/api/identity')).resolves.toBeNull();
    expect(await (await takeStartupResponse('/api/canvas'))?.json()).toEqual({
      canvases: [],
    });
  });
});

describe('answers that arrive late or out of order', () => {
  it('does not use an identity that arrives after its batch grew too old', async () => {
    let arrive!: (response: Response) => void;
    seedBatch({});
    const batch = window.__huabuStartupPrefetch;
    if (!batch) throw new Error('batch not seeded');
    batch.requests.identity = new Promise((resolve) => (arrive = resolve));

    const pending = takeStartupIdentity();
    vi.spyOn(performance, 'now').mockReturnValue(
      batch.startedAt + STARTUP_PREFETCH_MAX_AGE_MS + 1,
    );
    arrive(json(member()));
    await expect(pending).resolves.toBeNull();
  });

  it('does not use an identity that arrives after its batch was dropped', async () => {
    let arrive!: (response: Response) => void;
    seedBatch({});
    const batch = window.__huabuStartupPrefetch;
    if (!batch) throw new Error('batch not seeded');
    batch.requests.identity = new Promise((resolve) => (arrive = resolve));

    const pending = takeStartupIdentity();
    invalidateStartupPrefetch();
    arrive(json(member()));
    await expect(pending).resolves.toBeNull();
  });

  it('does not use a read that arrives after its batch grew too old', async () => {
    let arrive!: (response: Response) => void;
    seedBatch({ identity: json(member()) });
    const batch = window.__huabuStartupPrefetch;
    if (!batch) throw new Error('batch not seeded');
    batch.requests.canvas = new Promise((resolve) => (arrive = resolve));
    await takeStartupIdentity();
    settleStartupIdentity(member(), true);

    const pending = takeStartupResponse('/api/canvas');
    vi.spyOn(performance, 'now').mockReturnValue(
      batch.startedAt + STARTUP_PREFETCH_MAX_AGE_MS + 1,
    );
    arrive(json({ canvases: [] }));
    await expect(pending).resolves.toBeNull();
  });

  // Without Web Locks two identity reads can overlap: the network's answer
  // (Bob) may settle before the prefetched one (Alice) does.
  it('does not let a late prefetched identity vouch for a batch after another read settled', async () => {
    seedBatch({ identity: json(member('alice')), workspace: json({ a: 1 }) });
    const early = await takeStartupIdentity();
    expect(early).not.toBeNull();

    settleStartupIdentity(member('bob'), false); // the network answer lands first
    settleStartupIdentity(member('alice'), true); // then the prefetched one
    await expect(takeStartupResponse('/api/workspace')).resolves.toBeNull();
  });
});

describe('a session change heard before the app could listen', () => {
  it('makes the inline script mark its batch stale', async () => {
    const source = readFileSync(
      resolve(process.cwd(), 'startup-prefetch.inline.js'),
      'utf8',
    );
    const win: Record<string, unknown> = {};
    new Function('window', 'fetch', 'performance', 'BroadcastChannel', source)(
      win,
      vi.fn(async () => json(member())),
      performance,
      BroadcastChannel,
    );
    const batch = win.__huabuStartupPrefetch as { stale: boolean };

    const peer = new BroadcastChannel('huabu.session');
    peer.postMessage('changed');
    peer.close();
    await vi.waitFor(() => expect(batch.stale).toBe(true));
    window.__huabuStartupPrefetch = batch as never;

    await expect(takeStartupIdentity()).resolves.toBeNull();
    expect(window.__huabuStartupPrefetch).toBeUndefined();
  });
});

describe('through the API client', () => {
  it('answers getIdentity and then a plain read from the batch, with no request of their own', async () => {
    const network = vi.fn(async () => new Response('network', { status: 500 }));
    vi.stubGlobal('fetch', network);
    seedBatch({
      identity: json(member()),
      workspace: json({ mode: 'managed' }),
      canvas: json({ canvases: [] }),
    });

    expect((await getIdentity())?.principal.principalId).toBe('alice');
    expect(await getWorkspaceInfo()).toEqual({ mode: 'managed' });
    expect(network).not.toHaveBeenCalled();

    // The batch is spent: a refresh asks the Server again.
    network.mockResolvedValueOnce(json({ mode: 'managed', fresh: true }));
    expect(await getWorkspaceInfo()).toEqual({ mode: 'managed', fresh: true });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('asks the Server itself when the batch holds a failure, without announcing a lapsed login', async () => {
    const heard = vi.fn();
    window.addEventListener(AUTH_REQUIRED_EVENT, heard);
    const network = vi.fn(async () => json({ canvases: ['fresh'] }));
    vi.stubGlobal('fetch', network);
    seedBatch({
      identity: json(member()),
      canvas: json({ code: 'IDENTITY_REQUIRED', message: 'sign in' }, 401),
    });
    await getIdentity();

    // The free-mode shape: a Space list asked for before a Workspace existed.
    await expect(apiFetch('/canvas')).resolves.toEqual({
      canvases: ['fresh'],
    });
    expect(network).toHaveBeenCalledTimes(1);
    expect(heard).not.toHaveBeenCalled();
    window.removeEventListener(AUTH_REQUIRED_EVENT, heard);
  });

  it('still announces a lapsed login when a read the app made itself is refused', async () => {
    const heard = vi.fn();
    window.addEventListener(AUTH_REQUIRED_EVENT, heard);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({ code: 'IDENTITY_REQUIRED', message: 'sign in' }, 401),
      ),
    );
    await expect(apiFetch('/canvas')).rejects.toMatchObject({ status: 401 });
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener(AUTH_REQUIRED_EVENT, heard);
  });

  it('leaves a page with no session exactly as the sign-in flow expects: no event, one normal identity read', async () => {
    const heard = vi.fn();
    window.addEventListener(AUTH_REQUIRED_EVENT, heard);
    const refused = () =>
      json({ code: 'IDENTITY_REQUIRED', message: 'sign in' }, 401);
    const network = vi.fn(async () => refused());
    vi.stubGlobal('fetch', network);
    seedBatch({
      identity: refused(),
      workspace: refused(),
      workspaces: refused(),
      canvas: refused(),
    });

    await expect(getIdentity()).resolves.toBeNull();
    // The batch is gone and was never shown to the app, so nothing was
    // announced; only the normal identity read went out.
    expect(window.__huabuStartupPrefetch).toBeUndefined();
    expect(heard).not.toHaveBeenCalled();
    expect(network).toHaveBeenCalledTimes(1);
    window.removeEventListener(AUTH_REQUIRED_EVENT, heard);
  });

  it('does not use the batch for the identity when the read is refused', async () => {
    const network = vi.fn(async () => json({}, 401));
    vi.stubGlobal('fetch', network);
    seedBatch({ identity: json({}, 401), workspace: json({ stale: true }) });

    await expect(getIdentity()).resolves.toBeNull();
    // The refusal came from the Server itself, so the batch is gone too.
    network.mockResolvedValueOnce(json({ fresh: true }));
    await expect(getWorkspaceInfo()).resolves.toEqual({ fresh: true });
  });

  it('refuses another user the first user’s reads', async () => {
    const network = vi.fn(async () => json(member('bob')));
    vi.stubGlobal('fetch', network);
    seedBatch({ identity: json(member('alice')), workspace: json({ a: 1 }) });
    await getIdentity(); // taken from the batch: alice
    // A second identity read (another check) now says bob.
    await getIdentity();
    network.mockResolvedValueOnce(json({ fresh: true }));
    await expect(getWorkspaceInfo()).resolves.toEqual({ fresh: true });
  });

  it('never takes the batch for a read with a signal, headers or any other option', async () => {
    const network = vi.fn(async () => json({ ok: true }));
    vi.stubGlobal('fetch', network);
    seedBatch({ identity: json(member()), workspace: json({ a: 1 }) });
    await getIdentity();

    await apiFetch('/workspace', { signal: new AbortController().signal });
    await apiFetch('/workspace', { headers: { 'x-test': '1' } });
    await apiFetch('/workspace', { cache: 'no-store' });
    expect(network).toHaveBeenCalledTimes(3);
    // The batch was left untouched for the read that can use it.
    expect(await getWorkspaceInfo()).toEqual({ a: 1 });
  });
});

describe('writes', () => {
  it('drop the batch, so a Workspace switch never shows the previous Workspace’s Spaces', async () => {
    const network = vi.fn(async () => json({ canvases: ['of-B'] }));
    vi.stubGlobal('fetch', network);
    seedBatch({
      identity: json(member()),
      canvas: json({ canvases: ['of-A'] }),
    });
    await getIdentity();

    await apiFetch('/workspace', { method: 'PUT', json: { path: '/b' } });
    await expect(apiFetch('/canvas')).resolves.toEqual({
      canvases: ['of-B'],
    });
    expect(network).toHaveBeenCalledTimes(2);
  });
});

describe('session changes', () => {
  it('drop the batch when this tab writes the session', async () => {
    vi.resetModules();
    const prefetch = await import('./startupPrefetch');
    const identity = await import('./identity');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    seedBatch({ identity: json(member()), workspace: json({ a: 1 }) });
    await prefetch.takeStartupIdentity();
    prefetch.settleStartupIdentity(member(), true);

    await identity.startSession('token');

    await expect(
      prefetch.takeStartupResponse('/api/workspace'),
    ).resolves.toBeNull();
  });

  it('drop the batch when a peer tab announces one', async () => {
    vi.resetModules();
    const prefetch = await import('./startupPrefetch');
    await import('./identity');
    seedBatch({ identity: json(member()), workspace: json({ a: 1 }) });
    await prefetch.takeStartupIdentity();
    prefetch.settleStartupIdentity(member(), true);

    const peer = new BroadcastChannel('huabu.session');
    peer.postMessage('changing');
    peer.close();
    // Wait for the announcement without taking anything out of the batch.
    await vi.waitFor(() =>
      expect(window.__huabuStartupPrefetch).toBeUndefined(),
    );
    await expect(
      prefetch.takeStartupResponse('/api/workspace'),
    ).resolves.toBeNull();
  });
});
