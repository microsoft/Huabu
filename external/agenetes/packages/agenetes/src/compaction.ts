import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

import {
  agentStreamEventSchema,
  agentSubmissionSchema,
  agentTurnSchema,
} from '@agenetes/protocol';

import { projectIncompleteTurn } from './materialize-history.js';

import type { EventLogRecord, TurnStartLogEntry } from './event-log.js';
import type { LogCheckpoint } from './turn-store.js';

export interface CompactionPlan extends LogCheckpoint {
  generation: number;
  count: number;
  previous: number;
  fileStamp: string;
  databaseStamp: string;
  repairs: {
    ordinal: number;
    seqStart: number;
    seqEnd: number;
    json: string;
  }[];
}

export function fileIdentity(stat: {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function fileStamp(file: string, identityOnly = false): string {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n)
    throw new Error('Not a private regular log file');
  const identity = fileIdentity(stat);
  return identityOnly
    ? identity
    : `${identity}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`;
}

// Worker only. Bound memory independently of the length of the conversation.
function* lines(file: string, onChunk?: () => void) {
  const fd = openSync(file, 'r');
  const chunk = Buffer.alloc(256 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  try {
    for (;;) {
      const n = readSync(fd, chunk);
      if (!n) break;
      const parts = (
        pending + decoder.decode(chunk.subarray(0, n), { stream: true })
      ).split('\n');
      pending = parts.pop()!;
      if (pending.length > 8 * 1024 * 1024) throw new Error('Oversized event');
      yield* parts;
      onChunk?.();
    }
    if (pending || decoder.decode()) throw new Error('Unterminated event');
  } finally {
    closeSync(fd);
  }
}

function parse(line: string): EventLogRecord {
  let record: EventLogRecord;
  try {
    record = JSON.parse(line);
  } catch {
    throw new Error('Malformed event JSON');
  }
  if (
    !record ||
    typeof record !== 'object' ||
    !Number.isSafeInteger(record.seq) ||
    record.seq < 1 ||
    !Number.isSafeInteger(record.ts) ||
    ('kind' in record
      ? record.kind !== 'turn_start' ||
        'event' in record ||
        (record.request !== null &&
          !agentSubmissionSchema.safeParse(record.request).success)
      : !agentStreamEventSchema.safeParse(record.event).success)
  )
    throw new Error('Invalid event record');
  return record;
}

/** Read-only preparation; the owner must revalidate identity and exclude writers at commit. */
export function prepareCompaction(
  file: string,
  database: string,
  threadId: string,
  onChunk?: () => void,
): CompactionPlan {
  const stamp = fileStamp(file);
  const databaseStamp = fileStamp(database, true);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec('BEGIN');
    const previous = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_checkpoints'",
      )
      .get()
      ? Number(
          db
            .prepare('SELECT through FROM event_checkpoints WHERE thread_id=?')
            .get(threadId)?.through ?? 0,
        )
      : 0;
    const generation = Number(
      db
        .prepare('SELECT generation FROM turn_generations WHERE thread_id=?')
        .get(threadId)?.generation ?? 1,
    );
    const ranges = db
      .prepare(
        'SELECT ordinal,seq_start,seq_end FROM turns WHERE thread_id=? ORDER BY ordinal',
      )
      .all(threadId);
    const read = db.prepare(
      'SELECT turn_json FROM turns WHERE thread_id=? AND ordinal=?',
    );
    const repairs: CompactionPlan['repairs'] = [];
    let index = 0,
      seq = 0,
      lastActivity = 0,
      bytes = 0,
      repairBytes = 0;
    let start: TurnStartLogEntry | undefined;
    let records: EventLogRecord[] = [];
    let expected = 1;
    for (const [i, row] of ranges.entries()) {
      const a = Number(row.seq_start),
        b = Number(row.seq_end);
      if (
        row.ordinal !== i + 1 ||
        !Number.isSafeInteger(a) ||
        !Number.isSafeInteger(b) ||
        a < 1 ||
        b < 0
      )
        throw new Error('Invalid turn range');
      if (a > b) {
        if (expected !== 1 || a !== 1 || b !== 0)
          throw new Error('Ambiguous imported range');
        index++;
        continue;
      }
      if (
        a < expected ||
        (expected <= previous && (a !== expected || b > previous))
      )
        throw new Error('Inconsistent turn coverage');
      expected = b + 1;
    }
    if (expected <= previous) throw new Error('Missing checkpoint coverage');
    function finish() {
      if (!start) return;
      const row = ranges[index];
      const projected = projectIncompleteTurn(start.request, records);
      const text = projected.transcript
        .filter((m) => m.type === 'text')
        .map((m) => m.data.content)
        .join('');
      for (const r of records) {
        if (
          'event' in r &&
          r.event.type === 'done' &&
          r.event.data.message &&
          !text.includes(r.event.data.message)
        )
          throw new Error('Terminal text not covered by transcript');
      }
      if (row && Number(row.seq_start) <= seq) {
        if (row.seq_start !== start.seq || row.seq_end !== seq)
          throw new Error('Turn boundary mismatch');
        const stored: unknown = JSON.parse(
          String(read.get(threadId, row.ordinal)?.turn_json),
        );
        if (
          !agentTurnSchema.safeParse(stored).success ||
          !stored ||
          typeof stored !== 'object' ||
          !('request' in stored) ||
          !('transcript' in stored) ||
          !isDeepStrictEqual(stored.request, start.request) ||
          !isDeepStrictEqual(
            stored.transcript,
            JSON.parse(JSON.stringify(projected.transcript)),
          )
        )
          throw new Error('Turn does not match event projection');
        index++;
      } else {
        const json = JSON.stringify(projected);
        repairBytes += Buffer.byteLength(json);
        if (
          repairBytes > 4 * 1024 * 1024 ||
          repairs.length >= 128 ||
          ranges.length - index > 512
        )
          throw new Error('Recovery exceeds maintenance budget');
        repairs.push({
          ordinal: index + repairs.length + 1,
          seqStart: start.seq,
          seqEnd: seq,
          json,
        });
      }
      records = [];
      bytes = 0;
    }
    for (const line of lines(file, onChunk)) {
      const record = parse(line);
      if (!seq && record.seq > 1) {
        seq = record.seq - 1;
        if (seq > previous) throw new Error('Missing event prefix');
        while (index < ranges.length && Number(ranges[index]!.seq_end) <= seq)
          index++;
        if (!index || ranges[index - 1]!.seq_end !== seq)
          throw new Error('Invalid checkpoint boundary');
      }
      if (record.seq !== seq + 1) throw new Error('Event sequence gap');
      if ('kind' in record) {
        finish();
        start = record;
      } else {
        if (!start) throw new Error('Missing turn boundary');
        records.push(record);
      }
      bytes += line.length;
      if (bytes > 32 * 1024 * 1024)
        throw new Error('Turn exceeds maintenance budget');
      seq = record.seq;
      lastActivity = record.ts;
    }
    finish();
    if (
      !start ||
      seq < previous ||
      index !== ranges.length ||
      stamp !== fileStamp(file)
    )
      throw new Error('Incomplete or changed event snapshot');
    return {
      generation,
      count: ranges.length,
      previous,
      through: seq,
      lastActivity,
      fileStamp: stamp,
      databaseStamp,
      repairs,
    };
  } finally {
    db.close();
  }
}
