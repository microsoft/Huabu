// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  compactionFileStamp,
  prepareCompaction,
  type CompactionPlan,
} from '@agenetes/agenetes';

import { archiveEvents, type ArchiveTarget } from '../../storage/index.js';
import { serveWorkerJobs } from '../../web/worker-protocol.js';

export interface Inspection {
  file: string;
  database: string;
  threadId: string;
  cancelled: Int32Array;
  archive?: ArchiveTarget;
  stamp: string;
}

export interface Inspected {
  plan: CompactionPlan;
  bytes: number;
  archive?: ReturnType<typeof archiveEvents>;
}

// Pace 256 KiB reads on this dedicated worker, not the foreground libuv pool.
serveWorkerJobs<Inspection, Inspected | null>(
  ({ file, database, threadId, cancelled, archive, stamp }) => {
    const pace = () => {
      Atomics.wait(cancelled, 0, 0, 16);
      if (Atomics.load(cancelled, 0)) throw new Error('Compaction cancelled');
    };
    const plan = prepareCompaction(file, database, threadId, pace);
    if (plan.fileStamp !== stamp) return null;
    // Keep the final synchronous transaction small, including rows that move.
    const first = plan.repairs[0];
    if (first) {
      if (plan.repairs.length + plan.count - first.ordinal + 1 > 32)
        return null;
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        const moved = db
          .prepare(
            'SELECT sum(length(CAST(turn_json AS BLOB))) AS bytes FROM turns WHERE thread_id=? AND ordinal>=?',
          )
          .get(threadId, first.ordinal);
        if (
          plan.repairs.reduce(
            (n, r) => n + Buffer.byteLength(r.json),
            Number(moved?.bytes ?? 0),
          ) >
          256 * 1024
        )
          return null;
      } finally {
        db.close();
      }
    }
    const bytes = statSync(file).size;
    const copy = archive
      ? archiveEvents(
          archive,
          file,
          threadId,
          plan.through,
          pace,
          compactionFileStamp,
        )
      : undefined;
    if (compactionFileStamp(file) !== stamp) return null;
    return { plan, bytes, archive: copy };
  },
);
