// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash } from 'node:crypto';

import { WorkerJobError, WorkerLane } from './worker-lane.js';
import { getLogger } from '../../utils/logger.js';

import type { WorkerFailure } from './worker-lane.js';

const log = getLogger('web-render');

/**
 * Markdown -> sanitized HTML for the Web node's reader and compact preview.
 *
 * `marked` backtracks super-linearly on some inputs (4 KB of `[a](` takes about
 * a second, 12 KB about 30 s, and it grows cubically), and a page converted to
 * Markdown can contain exactly that. Running it on the Server's event loop
 * froze every route for minutes, so rendering happens in a worker thread that
 * is terminated when a job overruns. A node whose content failed is remembered
 * for a while, so a client asking again gets the failure straight away
 * instead of another round of parsing.
 */

export type WebRenderKind = 'reader' | 'preview';

export type WebRenderFailure = 'too-large' | WorkerFailure;

export class WebRenderError extends Error {
  readonly reason: WebRenderFailure;
  constructor(reason: WebRenderFailure, message: string) {
    super(message);
    this.name = 'WebRenderError';
    this.reason = reason;
  }
}

/** Longer content is refused without being parsed. */
export const MAX_RENDER_CHARS = 1_000_000;
const RENDER_TIMEOUT_MS = 5_000;
/** Requests that may wait for the worker; a few seconds of work at most. */
const MAX_QUEUED_RENDERS = 32;
const FAILURE_TTL_MS = 5 * 60_000;
const MAX_REMEMBERED_FAILURES = 500;

const lane = new WorkerLane<{ kind: WebRenderKind; markdown: string }, string>(
  'web-render.worker',
  new URL('./web-render.worker.ts', import.meta.url),
  MAX_QUEUED_RENDERS,
);

/** Failure -> expiry time; insertion order doubles as eviction order. */
const failures = new Map<
  string,
  { reason: Exclude<WorkerFailure, 'busy'>; until: number }
>();

function rememberFailure(
  key: string,
  reason: Exclude<WorkerFailure, 'busy'>,
): void {
  failures.delete(key);
  failures.set(key, { reason, until: Date.now() + FAILURE_TTL_MS });
  if (failures.size > MAX_REMEMBERED_FAILURES) {
    failures.delete(failures.keys().next().value as string);
  }
}

/**
 * Render a node's Markdown off the event loop.
 *
 * `nodeKey` identifies the node (`canvasId/nodeId`); a failure is remembered
 * against it and the content hash (for either kind, since both parse the same
 * Markdown), so edited content is tried again.
 */
export async function renderWebMarkdown(
  nodeKey: string,
  kind: WebRenderKind,
  markdown: string,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  if (markdown.length > MAX_RENDER_CHARS) {
    throw new WebRenderError(
      'too-large',
      `Content exceeds ${MAX_RENDER_CHARS} characters`,
    );
  }
  const key = `${nodeKey}\0${createHash('sha1').update(markdown).digest('hex')}`;
  const remembered = (): WorkerJobError | undefined => {
    const entry = failures.get(key);
    if (!entry) return undefined;
    if (entry.until > Date.now()) {
      return new WorkerJobError(entry.reason, 'Rendering failed earlier');
    }
    failures.delete(key);
    return undefined;
  };
  const earlier = remembered();
  if (earlier) throw new WebRenderError(earlier.reason, earlier.message);

  try {
    return await lane.run(
      { kind, markdown },
      options.timeoutMs ?? RENDER_TIMEOUT_MS,
      // Requests queued behind a failing render of the same content fail with
      // it instead of each taking their own turn.
      remembered,
    );
  } catch (error) {
    if (!(error instanceof WorkerJobError)) throw error;
    const failure = new WebRenderError(error.reason, error.message);
    // A full queue says nothing about this content.
    if (error.reason === 'busy') throw failure;
    rememberFailure(key, error.reason);
    log.warn(
      { nodeKey, kind, reason: failure.reason, chars: markdown.length },
      'Web content rendering failed',
    );
    throw failure;
  }
}
