// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  mkdirSync,
  lstatSync,
  renameSync,
  linkSync,
  unlinkSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  rmSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  utimesSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import {
  compactionFileStamp,
  FileEventLogStore,
  FileTurnStore,
  prepareCompaction,
} from '@agenetes/agenetes';
import fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';

import { historyActionSchema } from '@huabu/shared';

import { compactConversations } from './compaction.js';
import { startMaintenance } from './maintenance.js';
import * as privateConfig from '../../../security/private-config.js';
import { safeJoin } from '../../../utils/fs.js';
import { createLocalIdentityService } from '../../identity/local.js';
import { setRequestIdentity } from '../../identity/request.js';
import * as archive from '../../storage/backends/disk/archive-store.js';
import {
  authorizeArchive,
  archiveEvents,
  directoryId,
} from '../../storage/backends/disk/archive-store.js';
import { canvasRoot } from '../../storage/backends/disk/layout.js';
import {
  getArchiveStore,
  getServerRecords,
  space,
  withSpaceDirHandlesReleased,
} from '../../storage/index.js';
import {
  mountTestWorkspace,
  type MountedTestStorage,
} from '../../storage/testing.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import {
  leaveConversationWriters,
  reserveAttachmentSweep,
  withSoleWriter,
  retainExportHistory,
} from '../../workspace/writer-guard.js';
import * as workspace from '../../workspace.js';
import workspaceRoutes from '../../workspace.route.js';
import {
  conversationEventLogStore as events,
  conversationTurnStore as turns,
} from '../agenetes/conversation-stores.js';
import { InboxStore } from '../inbox-store.js';
import * as recent from '../recent-conversation.js';
import { acquireAgentTurn } from '../turn-lease.js';

let mounted: MountedTestStorage;
let temp: string;
const canvasId = 'canvas-maintenance';
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  leaveConversationWriters();
  await withSpaceDirHandlesReleased(canvasId, () => undefined);
  await mounted.close();
  vi.unstubAllEnvs();
  rmSync(temp, { recursive: true, force: true });
});

async function setup() {
  vi.spyOn(performance, 'eventLoopUtilization').mockReturnValue({
    active: 0,
    idle: 1,
    utilization: 0,
  });
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'huabu-maintenance-')));
  vi.spyOn(archive, 'archiveHome').mockReturnValue(temp);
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
    const directory = join(temp, '.huabu', 'archive');
    expect(initial.json()).toMatchObject({ directory, enabled: false });
    const revision = initial.json().revision;
    for (const payload of [
      { action: 'directory', path: temp, revision },
      { action: 'pick', revision },
      { action: 'cleanup', path: temp, revision },
      {
        action: 'automatic',
        enabled: true,
        time: '03:00',
        zone: 'Invalid/Zone',
        revision,
      },
      { action: 'delete', confirmed: true, revision },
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
          payload: { action: 'cleanup', revision },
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

it('creates missing home folders only on demand and reuses the archive', async () => {
  await setup();
  const directory = join(temp, '.huabu', 'archive');
  expect(archive.archivePath(temp)).toBe(directory);
  expect(existsSync(directory)).toBe(false);
  const prepare = () =>
    archive.prepareHomeArchive(temp, mounted.workspacePath, directory);
  const first = prepare();
  expect(first.directory).toBe(directory);
  expect(prepare()).toEqual(first);
});

it('follows home and archive links but rejects a changed destination or Workspace overlap', async () => {
  await setup();
  const parent = join(temp, 'config');
  const destination = join(temp, 'archive-volume');
  mkdirSync(parent);
  mkdirSync(destination);
  symlinkSync(parent, join(temp, '.huabu'), 'junction');
  const link = join(parent, 'archive');
  symlinkSync(
    process.platform === 'win32' ? destination : '../archive-volume',
    link,
    'junction',
  );
  expect(archive.archivePath(temp)).toBe(destination);
  const prepare = (expected: string) =>
    archive.prepareHomeArchive(temp, mounted.workspacePath, expected);
  expect(prepare(destination).directory).toBe(destination);
  unlinkSync(link);
  symlinkSync(mounted.workspacePath, link, 'junction');
  expect(() => prepare(destination)).toThrow(archive.ArchiveLinkError);
  expect(() => prepare(realpathSync(mounted.workspacePath))).toThrow(
    /outside the Workspace/,
  );
});

it('disables the daily archive when the account redirects its archive folder', async () => {
  await setup();
  const app = fastify();
  const maintenance = startMaintenance(app);
  await app.ready();
  try {
    const { revision } = await maintenance();
    const enabled = await maintenance({
      action: 'automatic',
      zone: 'UTC',
      revision,
      enabled: true,
      time: '03:00',
    });
    expect(enabled.enabled).toBe(true);
    const destination = join(temp, 'archive-volume');
    mkdirSync(destination);
    mkdirSync(join(temp, '.huabu'));
    symlinkSync(destination, join(temp, '.huabu', 'archive'), 'junction');
    expect(await maintenance()).toMatchObject({
      directory: destination,
      enabled: false,
    });
    expect(readdirSync(destination)).toEqual([]);
  } finally {
    await app.close();
  }
});

it.each([true, undefined] as const)(
  'does not transfer old schedules (temporary: %s) and retains events on Workspace overlap',
  async (temporaryArchive) => {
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
            directory: temporaryArchive ? join(temp, 'huabu', 'archive') : temp,
            directoryId: temporaryArchive ? null : directoryId(temp),
            temporaryArchive,
            last: null,
            scheduledDay: null,
            deleteConfirmed: false,
          },
        }),
      );
      expect(await maintenance()).toMatchObject({
        revision: 'legacy',
        enabled: false,
        previousSchedule: true,
        directory: join(temp, '.huabu', 'archive'),
      });
      await events.appendTurnStart(ns, 'unsafe', null);
      symlinkSync(mounted.workspacePath, join(temp, '.huabu'), 'junction');
      await maintenance({ action: 'cleanup', revision: 'legacy' });
      await vi.waitFor(async () =>
        expect((await maintenance()).last).toMatchObject({
          failed: 2,
          failureReason: 'archiveDirectory',
        }),
      );
      expect(await events.readRecords(ns, 'unsafe')).toHaveLength(1);
    } finally {
      await app.close();
    }
  },
);

it('rejects a replaced attachment directory during asynchronous ACL validation', async () => {
  await setup();
  const target = {
    ...authorizeArchive(temp, mounted.workspacePath),
    workspace: 'workspace',
    canvasId,
  };
  vi.spyOn(privateConfig, 'assertPrivatePathAsync').mockImplementationOnce(
    async (dir) => {
      renameSync(dir, safeJoin(temp, 'previous'));
      mkdirSync(dir, { mode: 0o700 });
    },
  );
  await expect(
    archive.archiveFolderAsync(target, 'attachments', true),
  ).rejects.toThrow(archive.ArchiveLinkError);
  expect(readdirSync(safeJoin(temp, 'HuabuArchives'))).toEqual([]);
});

it('reuses only an empty single-link retirement receipt without extending retention', async () => {
  await setup();
  const dir = safeJoin(temp, 'receipts');
  mkdirSync(dir, { mode: 0o700 });
  const copy = { dest: safeJoin(dir, 'copy'), stamp: 'original' };
  await archive.recordRetirement(copy);
  const [name] = readdirSync(dir);
  if (!name) throw new Error('Missing receipt');
  const marker = safeJoin(dir, name);
  utimesSync(marker, 100, 100);
  await archive.recordRetirement(copy);
  expect(lstatSync(marker).mtimeMs).toBe(100000);
  const alias = safeJoin(dir, 'alias');
  linkSync(marker, alias);
  await expect(archive.recordRetirement(copy)).rejects.toThrow();
  unlinkSync(alias);
  writeFileSync(marker, 'invalid');
  await expect(archive.recordRetirement(copy)).rejects.toThrow();
});

function homeTarget(expected = join(temp, '.huabu', 'archive')) {
  return {
    ...archive.prepareHomeArchive(temp, mounted.workspacePath, expected),
    workspace: 'workspace',
  };
}

it('keeps expired copies when account redirection occurs during permission checks', async () => {
  await setup();
  const original = join(temp, 'original');
  const other = join(temp, 'other');
  const link = join(temp, '.huabu', 'archive');
  mkdirSync(original);
  mkdirSync(other);
  mkdirSync(join(temp, '.huabu'));
  symlinkSync(original, link, 'junction');
  const target = { ...homeTarget(original), canvasId };
  const dir = safeJoin(
    archive.archiveFolder(target, 'conversations', true),
    'idle',
  );
  mkdirSync(dir, { mode: 0o700 });
  const dest = safeJoin(dir, `1-${'a'.repeat(64)}.events.jsonl`);
  writeFileSync(dest, 'retained', { mode: 0o600 });
  await archive.recordRetirement({ dest, stamp: compactionFileStamp(dest) });
  const check = privateConfig.assertPrivatePathAsync;
  vi.spyOn(privateConfig, 'assertPrivatePathAsync').mockImplementation(
    async (file, directory) => {
      await check(file, directory);
      if (file === dest) {
        unlinkSync(link);
        symlinkSync(other, link, 'junction');
      }
    },
  );
  await expect(
    getArchiveStore().expireConversations(
      target,
      Infinity,
      false,
      new AbortController().signal,
      { count: 0, bytes: 0 },
      compactionFileStamp,
    ),
  ).rejects.toThrow(archive.ArchiveLinkError);
  expect(realpathSync(link)).toBe(other);
  expect(readFileSync(dest, 'utf8')).toBe('retained');
  expect(readdirSync(dir)).toHaveLength(2);
});

it('refuses publication if the thread directory is redirected during a paced copy', async () => {
  const ns = await setup();
  const target = homeTarget();
  if (!ns.storage?.root) throw new Error('Expected Disk storage');
  await events.appendTurnStart(ns, 'idle', null);
  const source = safeJoin(ns.storage.root, 'chat_v2', 'idle.events.jsonl');
  const thread = safeJoin(
    target.directory,
    'HuabuArchives',
    target.workspace,
    canvasId,
    'conversations',
    'idle',
  );
  const moved = safeJoin(temp, 'moved');
  const pace = vi.fn().mockImplementationOnce(() => {
    renameSync(thread, moved);
    symlinkSync(moved, thread, 'junction');
  });
  expect(() =>
    archiveEvents(
      { ...target, canvasId },
      source,
      'idle',
      1,
      pace,
      compactionFileStamp,
    ),
  ).toThrow();
  expect(
    readdirSync(moved).some((name) => name.endsWith('.events.jsonl')),
  ).toBe(false);
  expect(existsSync(source)).toBe(true);
});

it.each(['account', 'thread'])(
  'retains the source when the %s directory redirects after worker verification',
  async (kind) => {
    const ns = await setup();
    const link = join(temp, '.huabu', 'archive');
    const original = join(temp, 'original');
    mkdirSync(original);
    mkdirSync(join(temp, '.huabu'));
    symlinkSync(original, link, 'junction');
    const target = homeTarget(original);
    await events.appendTurnStart(ns, 'idle', null);
    const redirect = vi
      .spyOn(recent, 'preserveRecentConversationBeforeHistoryDelete')
      .mockImplementationOnce(async () => {
        const moved = safeJoin(temp, 'moved');
        if (kind === 'account') {
          mkdirSync(moved);
          unlinkSync(link);
          symlinkSync(moved, link, 'junction');
        } else {
          const thread = safeJoin(
            target.directory,
            'HuabuArchives',
            target.workspace,
            canvasId,
            'conversations',
            'idle',
          );
          renameSync(thread, moved);
          symlinkSync(moved, thread, 'junction');
        }
      });
    const result = await compactConversations(new AbortController().signal, {
      mode: 'archive',
      target,
    });
    expect(redirect).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ completed: 0, failed: 1 });
    expect(await events.readRecords(ns, 'idle')).toHaveLength(1);
    expect(await turns.count(ns, 'idle')).toBe(0);
  },
);

it('archives exact bytes before retirement, reuses a published copy and isolates later batches', async () => {
  const ns = await setup();
  const target = homeTarget();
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
    compactionFileStamp,
  );
  linkSync(
    copy.dest,
    safeJoin(
      target.directory,
      'HuabuArchives',
      'workspace',
      canvasId,
      'conversations',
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
    readdirSync(
      safeJoin(
        target.directory,
        'HuabuArchives',
        'workspace',
        canvasId,
        'conversations',
        'idle',
      ),
    ).filter((name) => name.endsWith('.events.jsonl')),
  ).toHaveLength(2);
});

it('never falls back to deletion for a changed target or conflicting archive', async () => {
  const ns = await setup();
  expect(() => directoryId('relative')).toThrow();
  expect(() => directoryId(`${temp}/../other`)).toThrow();
  expect(() =>
    authorizeArchive(mounted.workspacePath, mounted.workspacePath),
  ).toThrow();
  const target = homeTarget();
  await events.appendTurnStart(ns, 'idle', null);
  if (!ns.storage?.root) throw new Error('Expected Disk storage');
  const source = safeJoin(ns.storage.root, 'chat_v2', 'idle.events.jsonl');
  const copy = archiveEvents(
    { ...target, canvasId },
    source,
    'idle',
    1,
    () => {},
    compactionFileStamp,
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

it('runs manually when off and schedules once across a repeated local hour', async () => {
  const ns = await setup();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-10-31T05:35:00Z'));
  let app = fastify();
  let maintenance = startMaintenance(app);
  await app.ready();
  try {
    const initial = await maintenance();
    expect(initial).toMatchObject({
      enabled: false,
      mode: 'archive',
      directory: join(temp, '.huabu', 'archive'),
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
      action: 'cleanup',
      revision,
    });
    expect(run).toMatchObject({ enabled: false, running: true });
    await expect(
      maintenance({ action: 'cleanup', revision }),
    ).rejects.toThrow();
    await vi.waitFor(
      async () => expect((await maintenance()).last?.completed).toBe(1),
      { timeout: 5000 },
    );
    const latest = await maintenance();
    const scheduled = await maintenance({
      action: 'automatic',
      zone: 'America/New_York',
      revision: latest.revision,
      enabled: true,
      time: '01:30',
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
    vi.setSystemTime(new Date('2026-11-01T05:30:00Z'));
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
    await vi.waitFor(async () =>
      expect((await maintenance()).running).toBe(false),
    );
    const first = await maintenance();
    vi.setSystemTime(new Date('2026-11-01T06:30:00Z'));
    await vi.advanceTimersByTimeAsync(15000);
    await delay(50);
    expect((await maintenance()).revision).toBe(first.revision);
  } finally {
    await app.close();
  }
});

it('persists manual takeover before the first attachment inspection', async () => {
  await setup();
  vi.stubEnv('HUABU_ARTIFACT_SWEEP', 'report');
  const app = fastify();
  const observed: unknown[] = [];
  const maintenance = startMaintenance(app, {
    mentions: async () => {
      observed.push(
        await getServerRecords().get({
          owner: null,
          name: 'conversation-maintenance',
        }),
      );
      return new Map();
    },
    stamps: async () => new Map(),
    stale: async () => ({ threads: new Map(), undated: 0 }),
    remove: async () => false,
  });
  await app.ready();
  try {
    const { revision, legacySweep } = await maintenance();
    expect(legacySweep).toBe('report');
    const run = await maintenance({ action: 'cleanup', revision });
    await vi.waitFor(async () =>
      expect((await maintenance()).running).toBe(false),
    );
    expect(observed[0]).toMatchObject({
      [revision]: {
        revision: run.revision,
        zone: '',
        enabled: false,
        last: null,
      },
    });
  } finally {
    await app.close();
  }
});

it('excludes new peer writers until attachment retirement finishes', async () => {
  const ns = await setup();
  await events.appendTurnStart(ns, 'active', null);
  const peer = new DatabaseSync(
    safeJoin(mounted.workspacePath, '.conversation-writers.sqlite'),
  );
  try {
    const release = reserveAttachmentSweep(mounted.workspacePath);
    try {
      await events.appendTurnStart(ns, 'local', null);
      expect(() => peer.exec('SELECT * FROM sqlite_schema')).toThrow(/locked/);
    } finally {
      release();
    }
    peer.exec('SELECT * FROM sqlite_schema');
  } finally {
    peer.close();
  }
});

it('leaves attachments untouched until peer cleaners and writers leave', async () => {
  await setup();
  const app = fastify();
  const maintenance = startMaintenance(app);
  await app.ready();
  const peer = new DatabaseSync(
    safeJoin(mounted.workspacePath, '.conversation-writers.sqlite'),
  );
  try {
    const name = 'artifact-contended.png';
    const artifacts = space(canvasId).artifacts;
    await artifacts.put(name, Buffer.from('only copy'));
    utimesSync(safeJoin(canvasRoot(canvasId), '.artifacts', name), 1, 1);
    async function cleanup() {
      await maintenance({
        action: 'cleanup',
        revision: (await maintenance()).revision,
      });
      await vi.waitFor(async () =>
        expect((await maintenance()).running).toBe(false),
      );
      return (await maintenance()).last?.attachments;
    }
    peer.exec('BEGIN IMMEDIATE');
    expect(await cleanup()).toMatchObject({ completed: 0, failed: 1 });
    expect(await artifacts.read(name)).toEqual(Buffer.from('only copy'));
    peer.exec('ROLLBACK; BEGIN; SELECT * FROM sqlite_schema');
    expect(await cleanup()).toMatchObject({ completed: 0, failed: 1 });
    expect(await artifacts.read(name)).toEqual(Buffer.from('only copy'));
    peer.exec('ROLLBACK');
    expect(await cleanup()).toMatchObject({ completed: 1, failed: 0 });
    expect(await artifacts.head(name)).toBeNull();
    peer.exec('BEGIN IMMEDIATE; ROLLBACK');
  } finally {
    peer.close();
    await app.close();
  }
});

it('reports completed transfers even when a later attachment conflicts', async () => {
  await setup();
  const app = fastify();
  const maintenance = startMaintenance(app);
  await app.ready();
  try {
    const { revision, directory } = await maintenance();
    if (!directory) throw new Error('Expected archive path');
    const artifacts = space(canvasId).artifacts;
    for (const name of ['artifact-a.png', 'artifact-b.png']) {
      await artifacts.put(name, Buffer.from('abc'));
      utimesSync(safeJoin(canvasRoot(canvasId), '.artifacts', name), 1, 1);
    }
    const [first, second] = await artifacts.list();
    if (!first || !second) throw new Error('Missing test attachments');
    const folder = safeJoin(
      directory,
      'HuabuArchives',
      revision,
      canvasId,
      'attachments',
    );
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(safeJoin(folder, second.name), 'existing');
    await maintenance({ action: 'cleanup', revision });
    await vi.waitFor(async () =>
      expect((await maintenance()).running).toBe(false),
    );
    expect(readFileSync(safeJoin(folder, first.name), 'utf8')).toBe('abc');
    expect(readFileSync(safeJoin(folder, second.name), 'utf8')).toBe(
      'existing',
    );
    expect((await maintenance()).last).toMatchObject({
      completed: 1,
      bytes: 3,
      failed: 1,
      attachments: { completed: 1, bytes: 3, failed: 1 },
    });
  } finally {
    await app.close();
  }
});

it('requires explicit takeover and does not extend legacy deletion consent to attachments', async () => {
  await setup();
  vi.stubEnv('HUABU_ARTIFACT_SWEEP', 'report');
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date(2026, 1, 1, 12, 0));
  const app = fastify();
  const mentions = vi.fn(async () => new Map<string, string>());
  const maintenance = startMaintenance(app, {
    mentions,
    stamps: async () => new Map(),
    stale: async () => ({ threads: new Map(), undated: 0 }),
    remove: async () => false,
  });
  await app.ready();
  try {
    const { revision, legacySweep } = await maintenance();
    expect(legacySweep).toBe('report');
    const adopted = await maintenance({
      action: 'automatic',
      revision,
      enabled: true,
      time: '03:00',
      zone: 'UTC',
    });
    expect(adopted.legacySweep).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () => {
      await maintenance({
        action: 'automatic',
        zone: 'UTC',
        revision: adopted.revision,
        time: '03:00',
        enabled: false,
      });
    });
    expect(mentions).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('previews both cleaners without writing, then expires only verified managed copies', async () => {
  const ns = await setup();
  const app = fastify();
  const maintenance = startMaintenance(app);
  await app.ready();
  const day = 86_400_000;
  const name = 'artifact-first000-0000-4000-8000-000000000000.png';
  try {
    await events.appendTurnStart(ns, 'scan', null);
    await space(canvasId).artifacts.put(name, Buffer.from('abc'));
    const old = new Date(Date.now() - day * 16);
    utimesSync(safeJoin(canvasRoot(canvasId), '.artifacts', name), old, old);
    const { revision, directory } = await maintenance();
    if (!directory) throw new Error('Expected archive path');
    async function run(action: 'cleanup' | 'scan') {
      await maintenance({ action, revision: (await maintenance()).revision });
      await vi.waitFor(
        async () => expect((await maintenance()).running).toBe(false),
        { timeout: 10000 },
      );
      return (await maintenance()).last;
    }
    const both = {
      completed: 2,
      failed: 0,
      attachments: { completed: 1, bytes: 3 },
      conversations: { completed: 1 },
    };
    expect(await run('scan')).toMatchObject({ ...both, preview: true });
    expect(existsSync(directory)).toBe(false);
    expect(await events.readRecords(ns, 'scan')).toHaveLength(1);
    expect(await space(canvasId).artifacts.head(name)).not.toBeNull();
    expect(await run('cleanup')).toMatchObject({ ...both, preview: false });
    const root = safeJoin(directory, 'HuabuArchives', revision, canvasId);
    const thread = safeJoin(root, 'conversations', 'scan');
    const attachment = safeJoin(root, 'attachments', name);
    const archived = readdirSync(thread).find((file) =>
      file.endsWith('.events.jsonl'),
    );
    if (!archived) throw new Error('Missing archived log');
    const copy = safeJoin(thread, archived);
    const foreign = safeJoin(thread, `42-${'a'.repeat(64)}.events.jsonl`);
    writeFileSync(foreign, 'unmanaged');
    utimesSync(foreign, 1, 1);
    expect(readFileSync(attachment, 'utf8')).toBe('abc');
    const receipt = readdirSync(thread).find((file) =>
      file.endsWith('.24h.retired'),
    );
    if (!receipt) throw new Error('Missing receipt');
    const now = new Date();
    utimesSync(safeJoin(thread, receipt), now, now);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now.getTime() + day - 10000);
    expect(await run('cleanup')).toMatchObject({ expired: { count: 0 } });
    vi.setSystemTime(now.getTime() + day);
    expect(await run('scan')).toMatchObject({
      preview: true,
      expired: { count: 2 },
    });
    expect(existsSync(copy)).toBe(true);
    expect(existsSync(attachment)).toBe(true);
    expect(await run('cleanup')).toMatchObject({
      expired: { count: 2 },
      failed: 0,
    });
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(attachment)).toBe(false);
    expect(readFileSync(foreign, 'utf8')).toBe('unmanaged');
  } finally {
    await app.close();
  }
}, 30000);

it('preserves completed retirements when shutdown cancels the next Space', async () => {
  const ns = await setup();
  const other = 'canvas-second';
  await mounted.storage.structured
    .spaces()
    .create({ canvasId: other, title: 'Second' });
  const stop = new AbortController();
  const record = archive.recordRetirement;
  const receipt = vi
    .spyOn(archive, 'recordRetirement')
    .mockImplementationOnce(async (copy) => {
      await record(copy);
      stop.abort();
    });
  try {
    await events.appendTurnStart(ns, 'idle', null);
    await events.appendTurnStart(canvasAcpNamespace(other), 'idle', null);
    const result = await compactConversations(stop.signal, {
      mode: 'archive',
      target: homeTarget(),
    });
    expect(receipt).toHaveBeenCalledOnce();
    expect(result.completed).toBe(1);
    expect(result.bytes).toBeGreaterThan(0);
  } finally {
    await withSpaceDirHandlesReleased(other, () => undefined);
  }
});

it('defers conversation preview when the foreground event loop is busy', async () => {
  const ns = await setup();
  await events.appendTurnStart(ns, 'busy', null);
  vi.mocked(performance.eventLoopUtilization).mockReturnValue({
    active: 9,
    idle: 1,
    utilization: 0.9,
  });
  const result = await compactConversations(new AbortController().signal, {
    mode: 'archive',
    target: homeTarget(),
    preview: true,
  });
  expect(result).toMatchObject({ skipped: 1, completed: 0, failed: 0 });
  expect(await events.readRecords(ns, 'busy')).toHaveLength(1);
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

it('reseeds event sequences after a peer advances and retires an inactive Workspace log', async () => {
  const ns = await setup();
  if (!ns.storage?.root) throw new Error('Expected Disk storage');
  const dir = safeJoin(ns.storage.root, 'chat_v2');
  await events.appendTurnStart(ns, 'idle', null);
  workspace.setWorkspacePath(safeJoin(temp, 'next'));
  const peerTurns = new FileTurnStore();
  try {
    const peer = new FileEventLogStore(peerTurns);
    expect(peer.appendTurnStart(ns, 'idle', null).seq).toBe(2);
    const plan = prepareCompaction(
      safeJoin(dir, 'idle.events.jsonl'),
      safeJoin(dir, 'turns.sqlite'),
      'idle',
    );
    expect(peer.compact(ns, 'idle', plan)).toBe(true);
  } finally {
    peerTurns.close(ns);
    workspace.commitWorkspacePath(mounted.workspacePath);
  }
  expect((await events.appendTurnStart(ns, 'idle', null)).seq).toBe(3);
});

it('registers a Disk writer before any conversation access', async () => {
  await setup();
  const next = safeJoin(temp, 'next');
  workspace.setWorkspacePath(next);
  const peer = new DatabaseSync(safeJoin(next, '.conversation-writers.sqlite'));
  try {
    expect(() => peer.exec('BEGIN EXCLUSIVE')).toThrow(/locked/);
    workspace.commitWorkspacePath(mounted.workspacePath);
    peer.exec('BEGIN EXCLUSIVE');
    expect(() => workspace.commitWorkspacePath(next)).toThrow(/locked/);
    expect(workspace.getWorkspacePath()).toBe(mounted.workspacePath);
  } finally {
    peer.close();
  }
});

it('releases the previous writer only after exports drain and activation commits', async () => {
  await setup();
  const next = safeJoin(temp, 'next');
  const finish = retainExportHistory(canvasId);
  const peer = new DatabaseSync(
    safeJoin(mounted.workspacePath, '.conversation-writers.sqlite'),
  );
  try {
    try {
      expect(() => workspace.setWorkspacePath(next)).toThrow(
        workspace.WorkspaceOperationInProgressError,
      );
      expect(() => peer.exec('BEGIN EXCLUSIVE')).toThrow();
    } finally {
      finish();
    }
    workspace.commitWorkspacePath(mounted.workspacePath);
    expect(() => peer.exec('BEGIN EXCLUSIVE')).toThrow();
    workspace.setWorkspacePath(next);
    peer.exec('BEGIN EXCLUSIVE; ROLLBACK');
  } finally {
    peer.close();
    workspace.commitWorkspacePath(mounted.workspacePath);
  }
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

it('keeps its reader while a peer is between releasing its reader and acquiring exclusivity', async () => {
  await setup();
  const root = mounted.workspacePath;
  const peer = new DatabaseSync(safeJoin(root, '.conversation-writers.sqlite'));
  const admission = new DatabaseSync(
    safeJoin(root, '.conversation-upgrade.sqlite'),
  );
  try {
    peer.exec('BEGIN; SELECT * FROM sqlite_schema');
    admission.exec('BEGIN EXCLUSIVE');
    peer.exec('ROLLBACK');
    const commit = vi.fn(() => true);
    expect(withSoleWriter(canvasId, commit)).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(() => reserveAttachmentSweep(root)).toThrow(/sole writer/);
    expect(() => peer.exec('BEGIN EXCLUSIVE')).toThrow(/locked/);
    admission.exec('ROLLBACK');
    expect(withSoleWriter(canvasId, commit)).toBe(true);
  } finally {
    admission.close();
    peer.close();
  }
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
