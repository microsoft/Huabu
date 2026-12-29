// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { prepareCompaction, type CompactionPlan } from '@agenetes/agenetes';

import { serveWorkerJobs } from '../../web/worker-protocol.js';

export interface Inspection {
  file: string;
  database: string;
  threadId: string;
  cancelled: Int32Array;
}

// Pace 256 KiB reads on this dedicated worker, not the foreground libuv pool.
serveWorkerJobs<Inspection, CompactionPlan>(
  ({ file, database, threadId, cancelled }) =>
    prepareCompaction(file, database, threadId, () => {
      Atomics.wait(cancelled, 0, 0, 16);
      if (Atomics.load(cancelled, 0)) throw new Error('Compaction cancelled');
    }),
);
