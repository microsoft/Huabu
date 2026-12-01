// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * When the artifact sweep runs: shortly after the Server starts, then once a
 * day for as long as it stays up.
 *
 * One schedule serves every deployment — a hosted Server and the one a
 * desktop app starts — once it is switched on.
 */

import {
  sweepWorkspace,
  type SweepConversations,
  type SweepOptions,
  type SweepReport,
} from './sweep.js';
import { getLogger } from '../../../utils/logger.js';
import {
  getWorkspaceRepository,
  materializesWorkspaces,
  openWorkspace,
} from '../../storage/index.js';
import { runInWorkspace } from '../../workspace/context.js';
import { getProcessWorkspaceHandle } from '../../workspace.js';

import type { FastifyInstance } from 'fastify';

const log = getLogger('artifact-sweep');

const DAY_MS = 24 * 60 * 60 * 1000;

/** An artifact nothing uses is set aside once it is this old. */
const UNUSED_AGE_MS = 14 * DAY_MS;
/** A set-aside artifact is deleted after waiting this long. */
const HOLD_MS = 3 * DAY_MS;
/** Startup has its own work to do first. */
const FIRST_RUN_DELAY_MS = 60 * 1000;

export type ArtifactSweepMode = 'off' | 'report' | 'on';

/**
 * `HUABU_ARTIFACT_SWEEP`: `on` sweeps, `report` only logs what a pass would
 * do, and unset or `off` never runs.
 *
 * Off unless asked for: the sweep deletes files, and is switched on where
 * someone has first read what `report` says it would do. Any other value is
 * `off` too — someone who wrote `true` or `dry-run` has not said which.
 */
export function artifactSweepMode(
  env: NodeJS.ProcessEnv = process.env,
): ArtifactSweepMode {
  const value = env['HUABU_ARTIFACT_SWEEP']?.trim().toLowerCase();
  if (value === 'on' || value === 'report') return value;
  if (value !== undefined && value !== '' && value !== 'off')
    log.warn(
      { value },
      'HUABU_ARTIFACT_SWEEP is not on, report or off; the artifact sweep stays off',
    );
  return 'off';
}

/**
 * Sweep every Workspace this Server holds.
 *
 * Where a Workspace is a folder, only the open one: reaching into another
 * folder would prepare it, and it may sit on a drive that is not there.
 */
export async function sweepEveryWorkspace(
  conversations: SweepConversations,
  options: SweepOptions,
): Promise<SweepReport[]> {
  if (materializesWorkspaces()) {
    return getProcessWorkspaceHandle()
      ? [await sweepWorkspace(conversations, options)]
      : [];
  }
  const reports: SweepReport[] = [];
  for (const workspace of await getWorkspaceRepository().list()) {
    options.signal?.throwIfAborted();
    const scope = await openWorkspace(workspace);
    reports.push(
      await runInWorkspace(scope, () => sweepWorkspace(conversations, options)),
    );
  }
  return reports;
}

/**
 * Set the schedule up: it starts when the Server is ready and stops when the
 * Server closes. Call while the Server is still being assembled, which is
 * when hooks may be added.
 */
export function startArtifactSweep(
  app: FastifyInstance,
  conversations: SweepConversations,
  mode: ArtifactSweepMode = artifactSweepMode(),
): void {
  if (mode === 'off') return;
  const stop = new AbortController();
  let running: Promise<void> | null = null;

  const run = (): void => {
    if (running || stop.signal.aborted) return;
    running = sweepEveryWorkspace(conversations, {
      mode,
      unusedAgeMs: UNUSED_AGE_MS,
      holdMs: HOLD_MS,
      signal: stop.signal,
    })
      .then(() => undefined)
      .catch((error: unknown) => {
        // A pass that could not read something changed nothing; the next
        // one starts over.
        if (!stop.signal.aborted)
          log.warn({ err: error }, 'Artifact sweep did not finish');
      })
      .finally(() => {
        running = null;
      });
  };

  let first: NodeJS.Timeout | undefined;
  let daily: NodeJS.Timeout | undefined;
  app.addHook('onReady', async () => {
    first = setTimeout(run, FIRST_RUN_DELAY_MS);
    first.unref();
    daily = setInterval(run, DAY_MS);
    daily.unref();
  });
  app.addHook('preClose', async () => {
    clearTimeout(first);
    clearInterval(daily);
    stop.abort();
    // Storage closes after this hook; a pass must not outlive it.
    await running;
  });
}
