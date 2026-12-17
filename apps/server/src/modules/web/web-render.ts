// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import { getLogger } from '../../utils/logger.js';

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

export type WebRenderFailure = 'too-large' | 'timeout' | 'failed';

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
const FAILURE_TTL_MS = 5 * 60_000;
const MAX_REMEMBERED_FAILURES = 500;
/** A runaway parse that exhausts memory ends the worker, not the Server. */
const WORKER_HEAP_MB = 256;

interface Job {
  id: number;
  kind: WebRenderKind;
  markdown: string;
  timeoutMs: number;
  timer?: NodeJS.Timeout;
  resolve: (html: string) => void;
  reject: (error: WebRenderError) => void;
}

type WorkerReply =
  | { id: number; ok: true; html: string }
  | { id: number; ok: false; message: string };

const queue: Job[] = [];
let current: Job | undefined;
let worker: Worker | undefined;
let nextJobId = 1;

/** Failure -> expiry time; insertion order doubles as eviction order. */
const failures = new Map<string, { reason: WebRenderFailure; until: number }>();

function workerPath(): string {
  const bundled = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'web-render.worker.js',
  );
  if (existsSync(bundled)) return bundled;
  return fileURLToPath(new URL('./web-render.worker.ts', import.meta.url));
}

function spawnWorker(): Worker {
  const file = workerPath();
  const spawned = new Worker(file, {
    resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    // Source-mode callers (dev server, tests) need tsx to load the .ts file.
    ...(file.endsWith('.ts')
      ? {
          execArgv: [
            ...process.execArgv,
            '--import',
            import.meta.resolve('tsx'),
          ],
        }
      : {}),
  });
  // An idle worker must not keep the Server process alive.
  spawned.unref();
  spawned.on('message', (reply: WorkerReply) => {
    if (worker !== spawned || current?.id !== reply.id) return;
    if (reply.ok) finish(current, reply.html);
    else finish(current, new WebRenderError('failed', reply.message));
  });
  const lost = (error: Error): void => {
    if (worker !== spawned) return;
    worker = undefined;
    log.warn({ err: error }, 'Web render worker ended');
    if (current) finish(current, new WebRenderError('failed', error.message));
  };
  spawned.on('error', lost);
  spawned.on('exit', (code) => lost(new Error(`exited with code ${code}`)));
  return spawned;
}

function finish(job: Job, outcome: string | WebRenderError): void {
  clearTimeout(job.timer);
  if (current === job) current = undefined;
  if (typeof outcome === 'string') job.resolve(outcome);
  else job.reject(outcome);
  pump();
}

function pump(): void {
  if (current) return;
  const job = queue.shift();
  if (!job) return;
  current = job;
  const active = (worker ??= spawnWorker());
  job.timer = setTimeout(() => {
    // Only a terminated worker stops a runaway parse.
    if (worker === active) worker = undefined;
    void active.terminate();
    finish(
      job,
      new WebRenderError(
        'timeout',
        `Rendering took longer than ${job.timeoutMs} ms`,
      ),
    );
  }, job.timeoutMs);
  active.postMessage({ id: job.id, kind: job.kind, markdown: job.markdown });
}

function rememberFailure(key: string, reason: WebRenderFailure): void {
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
  const remembered = failures.get(key);
  if (remembered) {
    if (remembered.until > Date.now()) {
      throw new WebRenderError(remembered.reason, 'Rendering failed earlier');
    }
    failures.delete(key);
  }

  try {
    return await new Promise<string>((resolve, reject) => {
      queue.push({
        id: nextJobId++,
        kind,
        markdown,
        timeoutMs: options.timeoutMs ?? RENDER_TIMEOUT_MS,
        resolve,
        reject,
      });
      pump();
    });
  } catch (error) {
    if (error instanceof WebRenderError) {
      rememberFailure(key, error.reason);
      log.warn(
        { nodeKey, kind, reason: error.reason, chars: markdown.length },
        'Web content rendering failed',
      );
    }
    throw error;
  }
}
