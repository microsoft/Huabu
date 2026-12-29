// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { parentPort } from 'node:worker_threads';

/** What a worker thread sends back for one job. */
export type WorkerReply<Res> =
  | { id: number; ok: true; result: Res }
  | { id: number; ok: false; message: string };

/**
 * Answer a `WorkerLane`'s jobs with `handler`. Called from a worker file; this
 * module imports nothing from the Server so the worker stays small.
 */
export function serveWorkerJobs<Req, Res>(
  handler: (request: Req) => Res,
): void {
  parentPort?.on('message', (job: { id: number; request: Req }) => {
    try {
      const result = handler(job.request);
      parentPort?.postMessage({ id: job.id, ok: true, result });
    } catch (error) {
      parentPort?.postMessage({
        id: job.id,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
