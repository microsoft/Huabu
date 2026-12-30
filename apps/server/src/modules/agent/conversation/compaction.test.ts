// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  type StatOptions,
  chmodSync,
  mkdirSync,
  linkSync,
  unlinkSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  rmSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { FileEventLogStore } from '@agenetes/agenetes';
import fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';

import { historyActionSchema } from '@huabu/shared';

import { authorizeArchive, archiveEvents, directoryId } from './archive.js';
import * as archive from './archive.js';
import { compactConversations } from './compaction.js';
import { startMaintenance } from './maintenance.js';
import {
  leaveConversationWriters,
  withSoleWriter,
  retainExportHistory,
} from './writer-guard.js';
import { safeJoin } from '../../../utils/fs.js';
import { createLocalIdentityService } from '../../identity/local.js';
import { setRequestIdentity } from '../../identity/request.js';
import {
  getServerRecords,
  withSpaceDirHandlesReleased,
} from '../../storage/index.js';
import {
  mountTestWorkspace,
  type MountedTestStorage,
} from '../../storage/testing.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import * as workspace from '../../workspace.js';
import workspaceRoutes from '../../workspace.route.js';
import {
  conversationEventLogStore as events,
  conversationTurnStore as turns,
} from '../agenetes/conversation-stores.js';
import { InboxStore } from '../inbox-store.js';
import * as recent from '../recent-conversation.js';
import { acquireAgentTurn } from '../turn-lease.js';

import type * as FsModule from 'node:fs';

// Simulate root-owned links without requiring privileges or changing real ownership.
const linkOwners = vi.hoisted(() => new Map<string, number>());
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof FsModule>();
  return {
    ...fs,
    lstatSync(file: string, options?: StatOptions) {
      const stat = fs.lstatSync(file, options);
      const uid = linkOwners.get(file);
      if (uid !== undefined && stat?.isSymbolicLink())
        Object.assign(stat, { uid: options?.bigint ? BigInt(uid) : uid });
      return stat;
    },
  };
});

let mounted: MountedTestStorage;
let temp: string;
const canvasId = 'canvas-maintenance';
afterEach(async () => {
  linkOwners.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  leaveConversationWriters();
  await withSpaceDirHandlesReleased(canvasId, () => undefined);
  await mounted.close();
  vi.unstubAllEnvs();
  rmSync(temp, { recursive: true, force: true });
});

async function setup() {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'huabu-maintenance-')));
  vi.spyOn(archive, 'archiveTempRoot').mockReturnValue(temp);
  vi.stubEnv('HUABU_DATA_DIR', temp);
  mounted = await mountTestWorkspace(
    { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
    'huabu-compaction-',
  );
  await mounted.storage.structured
    .spaces()
    .create({ canvasId, title: 'Maintenance' });
  return canvasAcpNamespace(canvasId);
}

it('shows the fixed server path only to a managed owner and rejects client destinations', async () => {
  await setup();
  vi.spyOn(workspace, 'isManagedMode').mockReturnValue(true);
  vi.stubEnv('HUABU_BASIC_AUTH_USER', 'test');
  vi.stubEnv('HUABU_BASIC_AUTH_PASS', 'test');
  const app = fastify();
  const service = createLocalIdentityService({
    username: 'test',
    password: 'test',
  });
  const identity = await service.authenticate({
    authorization: `Basic ${Buffer.from('test:test').toString('base64')}`,
    loopback: false,
  });
  if (!identity) throw new Error('Expected a test owner');
  let owner = true;
  app.addHook('onRequest', async (request) => {
    setRequestIdentity(request, { ...identity, owner });
  });
  await app.register(workspaceRoutes, { prefix: '/workspace' });
  const request = { remoteAddress: '192.0.2.1' };
  const url = '/workspace/conversation-maintenance';
  try {
    const info = await app.inject({ ...request, url: '/workspace' });
    expect(info.json().capabilities).toMatchObject({
      conversationMaintenance: true,
      nativePicker: false,
      canChangeWorkspace: false,
    });
    const initial = await app.inject({ ...request, url });
    expect(initial.statusCode).toBe(200);
    const directory = join(temp, 'huabu', 'archive');
    expect(initial.json()).toMatchObject({ directory, enabled: false });
    const revision = initial.json().revision;
    for (const payload of [
      { action: 'directory', path: temp, revision },
      { action: 'pick', revision },
      { action: 'run', path: temp, revision },
    ])
      expect(
        (await app.inject({ ...request, url, method: 'POST', payload }))
          .statusCode,
      ).toBe(400);
    owner = false;
    expect(
      (
        await app.inject({
          ...request,
          url,
          method: 'POST',
          payload: { action: 'run', revision },
        })
      ).statusCode,
    ).toBe(403);
    expect(existsSync(directory)).toBe(false);
    owner = true;
    vi.stubEnv('HUABU_BASIC_AUTH_USER', undefined);
    vi.stubEnv('HUABU_BASIC_AUTH_PASS', undefined);
    vi.stubEnv('HUABU_AUTH_MODE', 'none');
    expect((await app.inject({ ...request, url })).statusCode).toBe(403);
    expect(
      (await app.inject({ ...request, url: '/workspace' })).json().capabilities
        .conversationMaintenance,
    ).toBeUndefined();
  } finally {
    await app.close();
  }
});

it('refuses unsafe temporary parents and reuses an existing private archive', async () => {
  await setup();
  const prepare = () =>
    archive.prepareTemporaryArchive(temp, mounted.workspacePath);
  const parent = join(temp, 'huabu');
  symlinkSync(mounted.workspacePath, parent, 'junction');
  expect(prepare).toThrow();
  expect(existsSync(join(mounted.workspacePath, 'archive'))).toBe(false);
  unlinkSync(parent);
  mkdirSync(parent, { mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(parent, 0o755);
    expect(prepare).toThrow();
    chmodSync(parent, 0o700);
  }
  const first = prepare();
  expect(first.directory).toBe(join(parent, 'archive'));
  expect(prepare()).toEqual(first);
});

it.skipIf(process.platform === 'win32')(
  'accepts root and server-owned redirects but not foreign links, writable ancestors or a linked archive',
  async () => {
    await setup();
    const entry = join(temp, 'huabu');
    const alias = join(temp, 'nvme');
    const volume = join(temp, 'volume');
    const parent = join(volume, 'huabu');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    symlinkSync(join(alias, 'huabu'), entry);
    symlinkSync(volume, alias);
    linkOwners.set(entry, 0);
    linkOwners.set(alias, 12345);
    const prepare = () =>
      archive.prepareTemporaryArchive(temp, mounted.workspacePath);
    expect(prepare).toThrow(archive.ArchiveLinkError);
    linkOwners.set(alias, 0);
    chmodSync(volume, 0o777);
    expect(prepare).toThrow(archive.ArchiveLinkError);
    chmodSync(volume, 0o700);
    expect(() => archive.prepareTemporaryArchive(temp, volume)).toThrow();
    const destination = join(parent, 'archive');
    expect(existsSync(destination)).toBe(false);
    symlinkSync(temp, destination);
    linkOwners.set(destination, 0);
    expect(prepare).toThrow(archive.ArchiveLinkError);
    unlinkSync(destination);
    const target = prepare();
    expect(target.directory).toBe(destination);
    linkOwners.delete(alias);
    expect(prepare()).toEqual(target);
    linkOwners.delete(entry);
    expect(prepare()).toEqual(target);
  },
);

it('does not transfer a legacy schedule to temporary storage and retains events on an unsafe target', async () => {
  const ns = await setup();
  const app = fastify();
  const maintenance = startMaintenance(app);
  await app.ready();
  try {
    const { revision } = await maintenance();
    await getServerRecords().update(
      { owner: null, name: 'conversation-maintenance' },
      () => ({
        [revision]: {
          revision: 'legacy',
          mode: 'archive',
          enabled: true,
          time: '03:00',
          directory: temp,
          directoryId: directoryId(temp),
          last: null,
          scheduledDay: null,
          deleteConfirmed: false,
        },
      }),
    );
    expect(await maintenance()).toMatchObject({
      revision: 'legacy',
      enabled: false,
      directory: join(temp, 'huabu', 'archive'),
    });
    await events.appendTurnStart(ns, 'unsafe', null);
    symlinkSync(mounted.workspacePath, join(temp, 'huabu'), 'junction');
    linkOwners.set(join(temp, 'huabu'), 12345);
    await maintenance({ action: 'run', revision: 'legacy' });
    await vi.waitFor(async () =>
      expect((await maintenance()).last).toMatchObject({
        failed: 1,
        failureReason: 'archiveLink',
      }),
    );
    expect(await events.readRecords(ns, 'unsafe')).toHaveLength(1);
  } finally {
    await app.close();
  }
});

it('archives exact bytes before retirement, reuses a published copy and isolates later batches', async () => {
  const ns = await setup();
  const target = {
    ...authorizeArchive(temp, mounted.workspacePath),
    workspace: 'workspace',
  };
  const policy = { mode: 'archive', target } as const;
  if (!ns.storage?.root) throw new Error('Expected Disk storage');
  const source = safeJoin(ns.storage.root, 'chat_v2', 'idle.events.jsonl');
  await events.appendTurnStart(ns, 'idle', null);
  const original = readFileSync(source);
  const copy = archiveEvents(
    { ...target, canvasId },
    source,
    'idle',
    1,
    () => {},
  );
  linkSync(
    copy.dest,
    safeJoin(
      temp,
      'HuabuArchives',
      'workspace',
      canvasId,
      'idle',
      '.a14c725d-6148-47bc-8849-f1a7ea26c983.partial',
    ),
  );
  expect(
    await compactConversations(new AbortController().signal, policy),
  ).toMatchObject({ completed: 1, bytes: original.length, failed: 0 });
  expect(readFileSync(copy.dest)).toEqual(original);
  expect(existsSync(source)).toBe(false);
  expect((await events.appendTurnStart(ns, 'idle', null)).seq).toBe(2);
  expect(
    (await compactConversations(new AbortController().signal, policy))
      .completed,
  ).toBe(1);
  expect(
    readdirSync(safeJoin(temp, 'HuabuArchives', 'workspace', canvasId, 'idle')),
  ).toHaveLength(2);
});

it('never falls back to deletion for a changed target or conflicting archive', async () => {
  const ns = await setup();
  expect(() => directoryId('relative')).toThrow();
  expect(() => directoryId(`${temp}/../other`)).toThrow();
  expect(() =>
    authorizeArchive(mounted.workspacePath, mounted.workspacePath),
  ).toThrow();
  const target = {
    ...authorizeArchive(temp, mounted.workspacePath),
    workspace: 'workspace',
  };
  await events.appendTurnStart(ns, 'idle', null);
  if (!ns.storage?.root) throw new Error('Expected Disk storage');
  const source = safeJoin(ns.storage.root, 'chat_v2', 'idle.events.jsonl');
  const copy = archiveEvents(
    { ...target, canvasId },
    source,
    'idle',
    1,
    () => {},
  );
  writeFileSync(copy.dest, 'conflict');
  for (const directoryId of [target.directoryId, 'changed']) {
    const result = await compactConversations(new AbortController().signal, {
      mode: 'archive',
      target: { ...target, directoryId },
    });
    expect(result).toMatchObject({ completed: 0, failed: 1, bytes: 0 });
    expect(await events.readRecords(ns, 'idle')).toHaveLength(1);
    expect(readFileSync(copy.dest, 'utf8')).toBe('conflict');
  }
});

it('defaults off, requires consent, runs manually without a schedule and skips missed minutes', async () => {
  const ns = await setup();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date(2026, 1, 1, 3, 5));
  let app = fastify();
  let maintenance = startMaintenance(app);
  await app.ready();
  try {
    const initial = await maintenance();
    expect(initial).toMatchObject({
      enabled: false,
      mode: 'archive',
      directory: join(temp, 'huabu', 'archive'),
      last: null,
    });
    const revision = initial.revision;
    expect(
      historyActionSchema.safeParse({ action: 'delete', revision }).success,
    ).toBe(false);
    expect(
      historyActionSchema.safeParse({ action: 'pick', revision, path: temp })
        .success,
    ).toBe(false);
    await events.appendTurnStart(ns, 'manual', null);
    const run = await maintenance({
      action: 'run',
      revision,
    });
    expect(run).toMatchObject({ enabled: false, running: true });
    await expect(maintenance({ action: 'run', revision })).rejects.toThrow();
    await vi.waitFor(
      async () => expect((await maintenance()).last?.completed).toBe(1),
      { timeout: 5000 },
    );
    const latest = await maintenance();
    const scheduled = await maintenance({
      action: 'schedule',
      revision: latest.revision,
      enabled: true,
      time: '03:00',
    });
    await events.appendTurnStart(ns, 'daily', null);
    await app.close();
    app = fastify();
    maintenance = startMaintenance(app);
    await app.ready();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await maintenance()).toMatchObject({
      enabled: true,
      running: false,
      revision: scheduled.revision,
    });
    expect(await events.readRecords(ns, 'daily')).toHaveLength(1);
    vi.setSystemTime(new Date(2026, 1, 2, 3, 0));
    await vi.advanceTimersByTimeAsync(15000);
    await vi.waitFor(
      async () =>
        expect((await maintenance()).revision).not.toBe(scheduled.revision),
      { timeout: 5000 },
    );
    await vi.waitFor(
      async () => expect(await events.readRecords(ns, 'daily')).toHaveLength(0),
      { timeout: 5000 },
    );
  } finally {
    await app.close();
  }
});

it('defers a repair exceeding the foreground transaction budget', async () => {
  const ns = await setup();
  await events.appendTurnStart(ns, 'large', null);
  await events.append(ns, 'large', {
    type: 'text_delta',
    data: { content: 'x'.repeat(256 * 1024) },
  });
  const result = await compactConversations(new AbortController().signal, {
    mode: 'delete',
    confirmed: true,
  });
  expect(result).toMatchObject({ skipped: 1, failed: 0, completed: 0 });
  expect(await events.readRecords(ns, 'large')).toHaveLength(2);
  expect(await turns.count(ns, 'large')).toBe(0);
});

it('repairs only idle Disk conversations and preserves subsequent sequence numbers', async () => {
  const ns = await setup();
  const signal = new AbortController().signal;
  vi.spyOn(InboxStore.prototype, 'hasExecutionState').mockImplementation(
    async (_, id) => id === 'queued',
  );
  for (const id of ['active', 'queued', 'idle'])
    await events.appendTurnStart(ns, id, null);
  const release = acquireAgentTurn('active', ns);
  if (!release) throw new Error('Expected free thread');
  try {
    await compactConversations(signal, { mode: 'delete', confirmed: true });
    expect(await events.readRecords(ns, 'active')).toHaveLength(1);
    expect(await events.readRecords(ns, 'queued')).toHaveLength(1);
    expect(await events.readRecords(ns, 'idle')).toHaveLength(0);
    expect(await turns.list(ns, 'idle')).toMatchObject([
      { turn: { isIncomplete: true } },
    ]);
    expect((await events.appendTurnStart(ns, 'idle', null)).seq).toBe(2);
  } finally {
    release();
  }
});

it('retains the source when the recent conversation cannot be repaired', async () => {
  const ns = await setup();
  await events.appendTurnStart(ns, 'pending', null);
  const repair = vi
    .spyOn(recent, 'preserveRecentConversationBeforeHistoryDelete')
    .mockRejectedValueOnce(new Error('Index unavailable'));
  await compactConversations(new AbortController().signal, {
    mode: 'delete',
    confirmed: true,
  });
  expect(repair).toHaveBeenCalledOnce();
  expect(await events.readRecords(ns, 'pending')).toHaveLength(1);
  expect(await turns.count(ns, 'pending')).toBe(0);
});

it('leaves maintenance to a later pass while a second server holds the workspace', async () => {
  await setup();
  const finish = retainExportHistory(canvasId);
  expect(withSoleWriter(canvasId, () => true)).toBe(false);
  finish();
  expect(withSoleWriter(canvasId, () => true)).toBe(true);
  const peer = new DatabaseSync(
    safeJoin(mounted.workspacePath, '.conversation-writers.sqlite'),
  );
  try {
    peer.exec('BEGIN; SELECT * FROM sqlite_schema');
    expect(withSoleWriter(canvasId, () => true)).toBe(false);
  } finally {
    peer.close();
  }
  expect(withSoleWriter(canvasId, () => true)).toBe(true);
});

it('refuses retirement if the registered lock gains another link', async () => {
  await setup();
  expect(withSoleWriter(canvasId, () => true)).toBe(true);
  const lock = safeJoin(mounted.workspacePath, '.conversation-writers.sqlite');
  const alias = safeJoin(mounted.workspacePath, 'lock-alias');
  linkSync(lock, alias);
  const commit = vi.fn(() => true);
  try {
    expect(withSoleWriter(canvasId, commit)).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  } finally {
    unlinkSync(alias);
  }
  expect(withSoleWriter(canvasId, commit)).toBe(true);
});

it('allows foreground work during a large scan and abandons a changed snapshot', async () => {
  const ns = await setup();
  await turns.count(ns, 'long');
  const writer = new FileEventLogStore();
  writer.appendTurnStart(ns, 'long', null);
  const event = {
    type: 'text_delta' as const,
    data: { content: 'x'.repeat(4096) },
  };
  for (let i = 0; i < 512; i++) writer.append(ns, 'long', event);
  const check = vi
    .spyOn(InboxStore.prototype, 'hasExecutionState')
    .mockResolvedValue(false);
  const run = compactConversations(new AbortController().signal, {
    mode: 'delete',
    confirmed: true,
  });
  await vi.waitFor(() => expect(check).toHaveBeenCalled(), { interval: 5 });
  await delay(20);
  const other = await events.appendTurnStart(ns, 'foreground', null);
  expect(other.seq).toBe(1);
  writer.append(ns, 'long', event);
  await run;
  expect(await events.readRecords(ns, 'long')).toHaveLength(514);
  expect(await turns.count(ns, 'long')).toBe(0);
});
