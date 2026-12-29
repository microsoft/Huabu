// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';

import {
  authorizeArchive,
  createArchiveDirectory,
  directoryId,
} from './archive.js';
import { compactConversations } from './compaction.js';
import { leaveConversationWriters } from './writer-guard.js';
import { getDeploymentEnvironment } from '../../../security/deployment-settings.js';
import { resolveIdentityConfig } from '../../identity/config.js';
import { resolveDeploymentConfig } from '../../security/deployment-config.js';
import { maintenanceRecords } from '../../server-record-shapes.js';
import { getServerRecords, getStructuredStore } from '../../storage/index.js';
import {
  getWorkspaceDirectory,
  getWorkspaceHandle,
  isManagedMode,
} from '../../workspace.js';

import type {
  HistoryAction,
  HistorySettings,
  PickFolderResult,
} from '@huabu/shared';
import type { FastifyInstance } from 'fastify';

const key = { owner: null, name: 'conversation-maintenance' } as const;
type Settings = ReturnType<typeof maintenanceRecords.parse>[string];

export function supportsManagedMaintenance() {
  const identity = resolveIdentityConfig(getDeploymentEnvironment());
  if (identity.provider === 'bubble')
    return (
      identity.authenticators.length > 0 &&
      identity.authenticators.every((entry) => entry.driver !== 'default')
    );
  return !identity.open && Boolean(identity.username || identity.launchToken);
}

function workspace() {
  const root = getWorkspaceDirectory();
  const handle = getWorkspaceHandle();
  if (!root || !handle || getStructuredStore().kind !== 'disk') return null;
  if (isManagedMode()) {
    if (!supportsManagedMaintenance()) return null;
  } else {
    const deployment = resolveDeploymentConfig();
    if (
      deployment.bindScope !== 'loopback' ||
      deployment.allowedHostsConfigured ||
      resolveIdentityConfig(getDeploymentEnvironment()).provider !== 'local'
    )
      return null;
  }
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        handle.workspaceId,
        root,
        directoryId(realpathSync(root)),
      ]),
    )
    .digest('hex');
  return { root, id };
}

function localMinute(now: Date) {
  const pad = (v: number) => String(v).padStart(2, '0');
  return {
    day: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
  };
}

async function read(id: string): Promise<Settings> {
  const value = await getServerRecords().get(key);
  return (
    maintenanceRecords.parse(value ?? {})[id] ?? {
      revision: id,
      enabled: false,
      time: '03:00',
      mode: 'archive',
      directory: null,
      directoryId: null,
      deleteConfirmed: false,
      last: null,
      scheduledDay: null,
    }
  );
}

async function save(id: string, state: Settings) {
  const next = { ...state, revision: randomUUID() };
  await getServerRecords().update(key, (raw) => {
    const records = maintenanceRecords.parse(raw ?? {});
    if ((records[id]?.revision ?? id) !== state.revision)
      throw new Error('Settings changed');
    return maintenanceRecords.parse({ ...records, [id]: next });
  });
  return next;
}

export function startMaintenance(app: FastifyInstance) {
  const stop = new AbortController();
  let running: Promise<void> | undefined;
  let changing = false;
  let timer: NodeJS.Timeout | undefined;
  let minute = Math.floor(Date.now() / 60000);

  function view(s: Settings): HistorySettings {
    return {
      revision: s.revision,
      enabled: s.enabled,
      time: s.time,
      mode: s.mode,
      directory: s.directory,
      last: s.last,
      running: !!running,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }

  async function start(id: string, state: Settings, day?: string) {
    let policy: Parameters<typeof compactConversations>[1];
    if (state.mode === 'archive') {
      if (!state.directory || !state.directoryId)
        throw new Error('Choose an archive directory');
      policy = {
        mode: 'archive',
        target: {
          workspace: id,
          directory: state.directory,
          directoryId: state.directoryId,
        },
      };
    } else {
      if (!state.deleteConfirmed) throw new Error('Deletion not confirmed');
      policy = { mode: 'delete', confirmed: true };
    }
    const current = day
      ? await save(id, { ...state, scheduledDay: day })
      : state;
    const active = workspace();
    if (stop.signal.aborted || active?.id !== id)
      throw new Error('Workspace changed');
    async function execute(root: string) {
      if (
        policy.mode === 'archive' &&
        authorizeArchive(policy.target.directory, root).directoryId !==
          policy.target.directoryId
      )
        throw new Error('Archive unavailable');
      return compactConversations(stop.signal, policy);
    }
    running = execute(active.root)
      .catch(() => {
        app.log.warn('Conversation maintenance interrupted');
        return {
          at: Date.now(),
          mode: state.mode,
          completed: 0,
          skipped: 0,
          failed: 1,
          bytes: 0,
        };
      })
      .then(async (last) => {
        await save(id, { ...current, last });
      })
      .catch(() =>
        app.log.error('Could not save conversation maintenance result'),
      )
      .finally(() => {
        running = undefined;
      });
    return view(current);
  }

  async function tick() {
    const now = new Date();
    const next = Math.floor(now.getTime() / 60000);
    if (next === minute) return;
    minute = next;
    if (changing || running || stop.signal.aborted) return;
    const active = workspace();
    if (!active) return;
    changing = true;
    try {
      const state = await read(active.id);
      const { day, time } = localMinute(now);
      if (
        state.enabled &&
        state.time === time &&
        state.scheduledDay !== day &&
        Math.floor(Date.now() / 60000) === next
      )
        await start(active.id, state, day);
    } finally {
      changing = false;
    }
  }

  app.addHook('onReady', async () => {
    minute = Math.floor(Date.now() / 60000);
    timer = setInterval(() => {
      void tick().catch(() =>
        app.log.warn('Conversation maintenance schedule unavailable'),
      );
    }, 15000).unref();
  });
  app.addHook('preClose', async () => {
    clearInterval(timer);
    stop.abort();
    await running;
  });
  app.addHook('onClose', async () => leaveConversationWriters());

  return async (
    pick: () => Promise<PickFolderResult>,
    action?: HistoryAction,
  ) => {
    const active = workspace();
    if (!active || stop.signal.aborted)
      throw new Error('Maintenance unavailable');
    const { id, root } = active;
    if (!action) return view(await read(id));
    if (changing || running) throw new Error('Maintenance busy');
    changing = true;
    try {
      const state = await read(id);
      if (action.revision !== state.revision || workspace()?.id !== id)
        throw new Error('Settings changed');
      switch (action.action) {
        case 'run':
          return await start(id, state);
        case 'directory':
          if (state.mode !== 'archive')
            throw new Error('Select archive mode first');
          Object.assign(state, createArchiveDirectory(action.path, root));
          break;
        case 'pick': {
          const result = await pick();
          if (!result.ok) {
            if (result.reason === 'cancelled') return view(state);
            throw new Error('Folder picker unavailable');
          }
          if (workspace()?.id !== id) throw new Error('Workspace changed');
          Object.assign(state, authorizeArchive(result.path, root));
          if (state.mode !== 'archive') state.enabled = false;
          state.mode = 'archive';
          state.deleteConfirmed = false;
          break;
        }
        case 'archive':
          state.mode = 'archive';
          state.deleteConfirmed = false;
          state.enabled = false;
          break;
        case 'delete':
          state.mode = 'delete';
          state.deleteConfirmed = action.confirmed;
          state.enabled = false;
          break;
        case 'schedule':
          state.time = action.time;
          state.enabled = action.enabled;
          break;
      }
      if (
        state.mode === 'archive' &&
        state.enabled &&
        (!state.directory || directoryId(state.directory) !== state.directoryId)
      )
        throw new Error('Archive unavailable');
      return view(await save(id, state));
    } finally {
      changing = false;
    }
  };
}
