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
import { leaveConversationWriters } from './writer-guard.js';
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

function localMinute(now: Date) {
  const pad = (v: number) => String(v).padStart(2, '0');
  return {
    day: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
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
    // Settings reports an unavailable directory without blocking confirmed deletion.
    directory = null;
  }
  if (
    state.mode === 'archive' &&
    (!state.homeArchive || !directory || directory !== state.directory)
  )
    state.enabled = false;
  return {
    ...state,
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
      policy: s.policy ?? {
        conversations: true,
        attachments: false,
        conversationDays: 0,
        attachmentDays: 14,
        retentionDays: null,
      },
      legacySweep:
        !s.policy && attachmentsAvailable && legacy !== 'off'
          ? legacy
          : undefined,
      stage,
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

  async function start(
    id: string,
    state: Settings,
    day?: string,
    preview = false,
  ) {
    if (state.mode === 'delete' && !state.deleteConfirmed)
      throw new Error('Deletion not confirmed');
    if (state.policy?.attachments && !getArchiveStore().attachments)
      throw new Error('Attachment maintenance unavailable');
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
      const { day, time } = localMinute(now);
      if (
        changed &&
        active &&
        state &&
        allowed() &&
        state.enabled &&
        state.time === time &&
        state.scheduledDay !== day &&
        Math.floor(Date.now() / 60000) === next
      )
        await start(active.id, state, day);
      if (oldPass && (!state?.policy || !getArchiveStore().attachments)) {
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
      switch (action.action) {
        case 'run':
        case 'scan':
          return await start(id, state, undefined, action.action === 'scan');
        case 'configure':
          if (
            legacy !== 'off' &&
            !state.policy &&
            getArchiveStore().attachments &&
            !action.confirmed
          )
            throw new Error('Schedule replacement not confirmed');
          if (
            (state.mode === 'delete' || action.policy.retentionDays !== null) &&
            !action.confirmed
          )
            throw new Error('Deletion not confirmed');
          if (state.mode === 'delete' && action.policy.retentionDays !== null)
            throw new Error('Retention requires archiving');
          if (action.policy.attachments && !getArchiveStore().attachments)
            throw new Error('Attachment maintenance unavailable');
          state.policy = action.policy;
          state.enabled = false;
          break;
        case 'archive':
          state.mode = 'archive';
          if (state.policy) state.policy.retentionDays = null;
          state.deleteConfirmed = false;
          state.enabled = false;
          break;
        case 'delete':
          if (!!state.policy?.attachments !== !!action.attachments)
            throw new Error('Deletion scope not confirmed');
          state.mode = 'delete';
          if (state.policy) state.policy.retentionDays = null;
          state.deleteConfirmed = action.confirmed;
          state.enabled = false;
          break;
        case 'schedule':
          state.time = action.time;
          state.enabled = action.enabled;
          break;
      }
      if (state.mode === 'archive' && state.enabled && !state.directory)
        throw new Error('Archive unavailable');
      return view(await save(id, state));
    } finally {
      changing = false;
    }
  };
}
