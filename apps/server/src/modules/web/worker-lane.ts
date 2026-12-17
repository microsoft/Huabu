// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import { getLogger } from '../../utils/logger.js';

import type { WorkerReply } from './worker-protocol.js';

const log = getLogger('worker-lane');

/** A runaway job that exhausts memory ends the worker, not the Server. */
const WORKER_HEAP_MB = 256;

export type WorkerFailure = 'timeout' | 'failed';

export class WorkerJobError extends Error {
  readonly reason: WorkerFailure;
  constructor(reason: WorkerFailure, message: string) {
    super(message);
    this.name = 'WorkerJobError';
    this.reason = reason;
  }
}

interface Job<Res> {
  id: number;
  request: unknown;
  timeoutMs: number;
  timer?: NodeJS.Timeout;
  /** Called when the job reaches the front; an error fails it unrun. */
  precheck?: () => WorkerJobError | undefined;
  resolve: (result: Res) => void;
  reject: (error: WorkerJobError) => void;
}

/**
 * One worker thread that runs CPU-heavy parsing one job at a time, off the
 * Server's event loop.
 *
 * A job that overruns its deadline terminates the worker (the only way to stop
 * a runaway synchronous parse); the next job starts a fresh one. A worker that
 * runs out of memory or crashes fails its current job and is replaced the same
 * way. Queued jobs wait for the worker, and their deadline starts when they do.
 */
export class WorkerLane<Req, Res> {
  private readonly queue: Job<Res>[] = [];
  private current: Job<Res> | undefined;
  private worker: Worker | undefined;
  private nextJobId = 1;

  /**
   * @param workerName Bundle file name without extension, next to `server.js`.
   * @param sourceUrl The worker's `.ts` file, used when running from source.
   */
  constructor(
    private readonly workerName: string,
    private readonly sourceUrl: URL,
  ) {}

  /**
   * `precheck` runs when the job's turn comes, so a job that queued behind an
   * identical failing one can be refused without being run.
   */
  run(
    request: Req,
    timeoutMs: number,
    precheck?: () => WorkerJobError | undefined,
  ): Promise<Res> {
    return new Promise<Res>((resolve, reject) => {
      this.queue.push({
        id: this.nextJobId++,
        request,
        timeoutMs,
        precheck,
        resolve,
        reject,
      });
      this.pump();
    });
  }

  private workerFile(): string {
    const bundled = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      `${this.workerName}.js`,
    );
    return existsSync(bundled) ? bundled : fileURLToPath(this.sourceUrl);
  }

  private spawn(): Worker {
    const file = this.workerFile();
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
    spawned.on('message', (reply: WorkerReply<Res>) => {
      const job = this.current;
      if (this.worker !== spawned || job?.id !== reply.id) return;
      if (reply.ok) this.finish(job, reply.result);
      else this.finish(job, new WorkerJobError('failed', reply.message));
    });
    const lost = (error: Error): void => {
      if (this.worker !== spawned) return;
      this.worker = undefined;
      log.warn({ err: error, worker: this.workerName }, 'Worker ended');
      if (this.current) {
        this.finish(this.current, new WorkerJobError('failed', error.message));
      }
    };
    spawned.on('error', lost);
    spawned.on('exit', (code) => lost(new Error(`exited with code ${code}`)));
    // After the listeners: adding a `message` listener references the worker
    // again. An idle worker must not keep the Server process alive.
    spawned.unref();
    return spawned;
  }

  private finish(job: Job<Res>, outcome: Res | WorkerJobError): void {
    clearTimeout(job.timer);
    if (this.current === job) this.current = undefined;
    if (outcome instanceof WorkerJobError) job.reject(outcome);
    else job.resolve(outcome);
    this.pump();
  }

  private pump(): void {
    if (this.current) return;
    const job = this.queue.shift();
    if (!job) return;
    const refused = job.precheck?.();
    if (refused) {
      job.reject(refused);
      this.pump();
      return;
    }
    this.current = job;
    const active = (this.worker ??= this.spawn());
    job.timer = setTimeout(() => {
      if (this.worker === active) this.worker = undefined;
      void active.terminate();
      this.finish(
        job,
        new WorkerJobError('timeout', `Took longer than ${job.timeoutMs} ms`),
      );
    }, job.timeoutMs);
    active.postMessage({ id: job.id, request: job.request });
  }
}
