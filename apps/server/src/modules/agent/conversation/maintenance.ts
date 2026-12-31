// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';

import {
  conversationStamps,
  feedConversationMentions,
} from './artifact-mentions.js';
import { runMaintenance } from './maintenance-run.js';
import {
  findStaleConversations,
  removeStaleConversation,
} from './stale-conversations.js';
import { getDeploymentEnvironment } from '../../../security/deployment-settings.js';
import {
  artifactSweepMode,
  artifactSweepSettings,
  legacySweepClock,
  sweepEveryWorkspace,
} from '../../artifact/sweep/schedule.js';
import { resolveIdentityConfig } from '../../identity/config.js';
import { resolveDeploymentConfig } from '../../security/deployment-config.js';
import { maintenanceRecords } from '../../server-record-shapes.js';
import {
  getArchiveStore,
  directoryId,
  getServerRecords,
  getStructuredStore,
} from '../../storage/index.js';
import { leaveConversationWriters } from '../../workspace/writer-guard.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceDirectory,
  getWorkspaceHandle,
  isManagedMode,
} from '../../workspace.js';

import type { SweepConversations } from '../../artifact/sweep/sweep.js';
import type { HistoryAction, HistorySettings } from '@huabu/shared';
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

function diskWorkspace() {
  const root = getWorkspaceDirectory();
  const handle = getWorkspaceHandle();
  if (!root || !handle || getStructuredStore().kind !== 'disk') return null;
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

function allowed() {
  if (isManagedMode()) return supportsManagedMaintenance();
  const deployment = resolveDeploymentConfig();
  return (
    deployment.bindScope === 'loopback' &&
    !deployment.allowedHostsConfigured &&
    resolveIdentityConfig(getDeploymentEnvironment()).provider === 'local'
  );
}

function workspace() {
  const active = diskWorkspace();
  return active && allowed() ? active : null;
}

function localMinute(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const fields = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return {
    day: `${fields.year}-${fields.month}-${fields.day}`,
    time: `${fields.hour}:${fields.minute}`,
  };
}

async function read(id: string): Promise<Settings> {
  const value = await getServerRecords().get(key);
  const state: Settings = maintenanceRecords.parse(value ?? {})[id] ?? {
    revision: id,
    enabled: false,
    time: '03:00',
    mode: 'archive',
    directory: null,
    directoryId: null,
    deleteConfirmed: false,
    last: null,
    scheduledDay: null,
  };
  let directory: string | null;
  try {
    directory = getArchiveStore().location();
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw error;
    // Keep the settings and last result available even when the volume is offline.
    directory = null;
  }
  return {
    ...state,
    enabled:
      state.enabled &&
      (!state.zone ||
        (state.mode === 'archive' &&
          !!state.homeArchive &&
          !!directory &&
          directory === state.directory)),
    directory,
    directoryId: null,
    temporaryArchive: undefined,
    homeArchive: true,
  };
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

export function startMaintenance(
  app: FastifyInstance,
  conversations: SweepConversations = {
    mentions: feedConversationMentions,
    stamps: conversationStamps,
    stale: findStaleConversations,
    remove: removeStaleConversation,
  },
) {
  const stop = new AbortController();
  const legacy = artifactSweepMode();
  const legacySettings = artifactSweepSettings();
  let due = legacySweepClock(Date.now());
  let running: Promise<void> | undefined;
  let stage: HistorySettings['stage'];
  let changing = false;
  let timer: NodeJS.Timeout | undefined;
  let minute = Math.floor(Date.now() / 60000);

  function view(s: Settings): HistorySettings {
    const attachmentsAvailable = !!getArchiveStore().attachments;
    return {
      attachmentsAvailable,
      previousSchedule: s.enabled && !s.zone,
      legacySweep:
        !s.policy &&
        s.zone === undefined &&
        attachmentsAvailable &&
        legacy !== 'off'
          ? legacy
          : undefined,
      stage,
      revision: s.revision,
      enabled: s.enabled && !!s.zone,
      time: s.time,
      mode: 'archive',
      directory: s.directory,
      last: s.last,
      running: !!running,
      zone: s.zone ?? '',
    };
  }

  async function start(
    id: string,
    state: Settings,
    day?: string,
    preview = false,
  ) {
    const current = day
      ? await save(id, { ...state, scheduledDay: day })
      : state;
    const active = workspace();
    if (stop.signal.aborted || active?.id !== id)
      throw new Error('Workspace changed');
    const lease = acquireWorkspaceOperationLease();
    running = runMaintenance(
      view(current),
      active,
      conversations,
      stop.signal,
      preview,
      (next) => {
        stage = next;
      },
    )
      .then(async (last) => {
        if (last.failed)
          app.log.warn(
            { failed: last.failed, failureReason: last.failureReason },
            'Storage maintenance incomplete',
          );
        await save(id, { ...current, last });
      })
      .catch(() =>
        app.log.error('Could not complete or save storage maintenance result'),
      )
      .finally(() => {
        lease.release();
        stage = undefined;
        running = undefined;
      });
    return view(current);
  }

  async function tick() {
    const now = new Date();
    const next = Math.floor(now.getTime() / 60000);
    if (changing || running || stop.signal.aborted) return;
    const oldPass = legacy !== 'off' && due(now.getTime());
    if (next === minute && !oldPass) return;
    const changed = next !== minute;
    minute = next;
    const active = diskWorkspace();
    if (!active && !oldPass) return;
    changing = true;
    try {
      const state = active ? await read(active.id) : null;
      if (stop.signal.aborted || diskWorkspace()?.id !== active?.id) return;
      if (
        changed &&
        active &&
        state &&
        allowed() &&
        state.enabled &&
        state.zone &&
        Math.floor(Date.now() / 60000) === next
      ) {
        const { day, time } = localMinute(now, state.zone);
        if (state.time === time && state.scheduledDay !== day)
          await start(active.id, state, day);
      }
      if (
        oldPass &&
        ((!state?.policy && state?.zone === undefined) ||
          !getArchiveStore().attachments)
      ) {
        await running;
        if (stop.signal.aborted || diskWorkspace()?.id !== active?.id) return;
        stage = 'attachments';
        running = sweepEveryWorkspace(conversations, {
          mode: legacy,
          ...legacySettings,
          signal: stop.signal,
        })
          .then(() => undefined)
          .catch((error: unknown) => {
            if (!stop.signal.aborted)
              app.log.warn({ err: error }, 'Artifact sweep did not finish');
          })
          .finally(() => {
            stage = undefined;
            running = undefined;
          });
      }
    } finally {
      changing = false;
    }
  }

  app.addHook('onReady', async () => {
    due = legacySweepClock(Date.now());
    minute = Math.floor(Date.now() / 60000);
    timer = setInterval(() => {
      void tick().catch(() =>
        app.log.warn('Storage maintenance schedule unavailable'),
      );
    }, 15000).unref();
  });
  app.addHook('preClose', async () => {
    clearInterval(timer);
    stop.abort();
    await running;
  });
  app.addHook('onClose', async () => leaveConversationWriters());

  return async (action?: HistoryAction) => {
    const active = workspace();
    if (!active || stop.signal.aborted)
      throw new Error('Maintenance unavailable');
    const { id } = active;
    if (!action) return view(await read(id));
    if (changing || running) throw new Error('Maintenance busy');
    changing = true;
    try {
      const state = await read(id);
      if (action.revision !== state.revision || workspace()?.id !== id)
        throw new Error('Settings changed');
      if (action.action === 'scan')
        return await start(id, state, undefined, true);
      // Do not carry forward permission for direct deletion or expand a legacy schedule.
      if (!state.zone) state.enabled = false;
      state.mode = 'archive';
      state.deleteConfirmed = false;
      state.policy = undefined;
      state.zone ??= '';
      if (action.action === 'cleanup')
        return await start(id, await save(id, state));
      state.time = action.time;
      state.zone = action.zone;
      state.enabled = action.enabled;
      if (state.enabled && !state.directory)
        throw new Error('Archive unavailable');
      return view(await save(id, state));
    } finally {
      changing = false;
    }
  };
}
