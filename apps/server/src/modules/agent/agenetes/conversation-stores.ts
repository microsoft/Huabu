// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Which Agenetes conversation stores this deployment runs on.
 *
 * Agenetes takes its three storage ports at mount, once, while the storage
 * profile is only known at runtime and the active Workspace can change under
 * a running process. So the mounted stores are dispatchers: each call picks
 * the implementation that suits the namespace it was handed.
 *
 * The choice is made per namespace rather than per process because that is
 * where the answer actually lives. A namespace carries a `storage.root` when
 * the Space it belongs to is a directory, and does not when it is rows — the
 * same fact the Space facade reports, arriving here through Agenetes's own
 * vocabulary.
 *
 * The in-memory fall-through is not a backend choice. It is what an *unnamed*
 * namespace has always got: a conversation with no Space to belong to, which
 * Agenetes explicitly treats as non-persistent.
 */

import { lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

import {
  FileEventLogStore,
  FileThreadStore,
  FileTurnStore,
  InMemoryEventLogStore,
  InMemoryThreadStore,
  InMemoryTurnStore,
  isEventLogRecord,
} from '@agenetes/agenetes';
import { AgenetesError, threadIdentityKey } from '@agenetes/runtime';

import {
  PostgresThreadStore,
  PostgresEventLogStore,
  PostgresTurnStore,
} from './postgres-stores.js';
import {
  SqliteEventLogStore,
  SqliteThreadStore,
  SqliteTurnStore,
} from './sqlite-stores.js';
import { safeJoin } from '../../../utils/fs.js';
import { logger } from '../../../utils/logger.js';
import {
  getStructuredStore,
  registerSpaceDirHandleOwner,
} from '../../storage/index.js';
import { resolveCanvasAcpNamespace } from '../../workspace/paths.js';
import { joinConversationWriters } from '../../workspace/writer-guard.js';
import { acquireWorkspaceOperationLease } from '../../workspace.js';
import {
  appendRecentConversationTurn,
  preserveRecentConversationBeforeHistoryDelete,
} from '../recent-conversation.js';

import type {
  CompactionPlan,
  EventLogRecord,
  EventLogStore,
  PersistedTurn,
  ThreadRecord,
  ThreadStore,
  TurnStore,
  TurnStorePageOptions,
} from '@agenetes/agenetes';
import type { AgentSubmission, Namespace } from '@agenetes/protocol';

interface Backing {
  readonly threads: ThreadStore;
  readonly events: EventLogStore;
  readonly turns:
    | FileTurnStore
    | InMemoryTurnStore
    | SqliteTurnStore
    | PostgresTurnStore;
}

const fileTurns = new FileTurnStore();
const fileThreads = new FileThreadStore();
// A peer can advance and retire logs while this server has no membership.
const fileBackings = new WeakMap<
  object,
  Backing & { events: FileEventLogStore }
>();
function fileBacking() {
  const membership = joinConversationWriters() ?? fileTurns;
  let backing = fileBackings.get(membership);
  if (!backing) {
    backing = {
      threads: fileThreads,
      events: new FileEventLogStore(fileTurns),
      turns: fileTurns,
    };
    fileBackings.set(membership, backing);
  }
  return backing;
}
const fileTurnOwners = new Map<string, { namespace: Namespace }>();

function registerFileTurnOwner(namespace: Namespace): void {
  const key = threadIdentityKey({ namespace, threadId: '' });
  const existing = fileTurnOwners.get(key);
  if (existing) {
    existing.namespace = namespace;
    return;
  }
  const owner = { namespace };
  fileTurnOwners.set(key, owner);
  registerSpaceDirHandleOwner(namespace.name, {
    release: () => fileTurns.close(owner.namespace),
    reacquire: () => undefined,
  });
}

const postgres: Backing = {
  threads: new PostgresThreadStore(),
  events: new PostgresEventLogStore(),
  turns: new PostgresTurnStore(),
};

const sqlite: Backing = {
  threads: new SqliteThreadStore(),
  events: new SqliteEventLogStore(),
  turns: new SqliteTurnStore(),
};

/**
 * Shared, so an unnamed namespace keeps one conversation for the life of the
 * process instead of a fresh empty one per port.
 */
const memory: Backing = {
  threads: new InMemoryThreadStore(),
  events: new InMemoryEventLogStore(),
  turns: new InMemoryTurnStore(),
};

/** The stores that own this namespace's durable conversation state. */
function backingFor(namespace: Namespace): Backing {
  // A directory to write into settles it: that is the Disk profile. Tier 1
  // and thread metadata remain files; Tier 2 is the Space-owned SQLite store.
  if (namespace.storage?.root) {
    const file = fileBacking();
    registerFileTurnOwner(namespace);
    return file;
  }
  if (!namespace.name) return memory;
  // Every other profile answers from the structured store it was selected
  // with; a missing Space is each adapter's own case, not a fall-through.
  const kind = getStructuredStore().kind;
  if (kind === 'postgres') return postgres;
  if (kind === 'sqlite') return sqlite;
  throw new Error('A named Disk conversation requires a storage root');
}

async function inNamespace<T>(
  namespace: Namespace,
  action: (current: Namespace, backing: Backing) => T | Promise<T>,
): Promise<T> {
  if (!namespace.name) return action(namespace, memory);
  const lease = acquireWorkspaceOperationLease();
  try {
    const current = resolveCanvasAcpNamespace(namespace);
    return await action(current, backingFor(current));
  } finally {
    lease.release();
  }
}

/** Rebind renamed storage while preserving a persisted Workspace's authority. */
function currentThreadRecord(
  current: Namespace,
  record: ThreadRecord,
): ThreadRecord {
  if (!current.name) return record;
  const priorOwner =
    'ownerId' in record.spec.namespace
      ? record.spec.namespace.ownerId
      : undefined;
  if (priorOwner !== undefined && priorOwner !== current.ownerId)
    throw new AgenetesError(
      'invalid_workload',
      'Thread belongs to another namespace',
      { reason: 'namespace_conflict' },
    );
  // Only ownerless legacy records adopt the resolved Workspace. Storage paths
  // are host-owned and may change on rename; they are never durable authority.
  return { ...record, spec: { ...record.spec, namespace: current } };
}

export const conversationThreadStore: ThreadStore = {
  upsert: (namespace, threadId, record: ThreadRecord) =>
    inNamespace(namespace, (current, backing) =>
      backing.threads.upsert(
        current,
        threadId,
        currentThreadRecord(current, record),
      ),
    ),
  get: (namespace, threadId) =>
    inNamespace(namespace, async (current, backing) => {
      const record = await backing.threads.get(current, threadId);
      return record ? currentThreadRecord(current, record) : record;
    }),
  list: (namespace) =>
    inNamespace(namespace, async (current, backing) =>
      (await backing.threads.list(current)).map((record) =>
        currentThreadRecord(current, record),
      ),
    ),
  delete: (namespace, threadId) =>
    inNamespace(namespace, (current, backing) =>
      backing.threads.delete(current, threadId),
    ),
};

async function publishActivity(
  namespace: Namespace,
  threadId: string,
  ts: number,
) {
  if (!namespace.name) return;
  try {
    // The Canvas executor imports drivers; load it only after the stores are mounted.
    const { projectAgentConversationActivity } =
      await import('../../canvas/agent-node-projection.js');
    await projectAgentConversationActivity(namespace.name, threadId, ts);
  } catch (error) {
    // The authoritative log is already committed; a display projection cannot reject the turn.
    logger.error(
      { err: error, canvasId: namespace.name, threadId },
      'Conversation activity projection failed',
    );
  }
}

export const conversationEventLogStore: EventLogStore = {
  appendTurnStart: (namespace, threadId, request: AgentSubmission | null) =>
    inNamespace(namespace, async (current, backing) => {
      const entry = await appendRecentConversationTurn(
        current,
        threadId,
        request,
        backing.events,
      );
      await publishActivity(current, threadId, entry.ts);
      return entry;
    }),
  append: (namespace, threadId, event) =>
    inNamespace(namespace, async (current, backing) => {
      const entry = await backing.events.append(current, threadId, event);
      if (event.type === 'done' || event.type === 'error')
        await publishActivity(current, threadId, entry.ts);
      return entry;
    }),
  read: (namespace, threadId, sinceSeq) =>
    inNamespace(namespace, (current, backing) =>
      backing.events.read(current, threadId, sinceSeq),
    ),
  readRecords: (namespace, threadId, sinceSeq) =>
    inNamespace(namespace, (current, backing) =>
      backing.events.readRecords(current, threadId, sinceSeq),
    ),
  maxSeq: (namespace, threadId) =>
    inNamespace(namespace, (current, backing) =>
      backing.events.maxSeq(current, threadId),
    ),
  replace: (namespace, threadId, records: readonly EventLogRecord[]) =>
    inNamespace(namespace, (current, backing) =>
      backing.events.replace(current, threadId, records),
    ),
  delete: (namespace, threadId) =>
    inNamespace(namespace, async (current, backing) => {
      const events = backing.events;
      await preserveRecentConversationBeforeHistoryDelete(
        current,
        threadId,
        events,
      );
      await events.delete(current, threadId);
    }),
};

/**
 * An event log kept as a file in which a line is not JSON, or a record is of
 * no known shape. Readers can scan the raw lines before the file closes.
 */
export class DamagedEventLogError extends Error {
  constructor(
    readonly file: string,
    readonly line: number,
  ) {
    super(`Damaged event log '${file}' at line ${line}`);
    this.name = 'DamagedEventLogError';
  }
}

/** Where a file-backed thread's event log is, as `FileEventLogStore` keeps it. */
function eventLogFile(namespace: Namespace, threadId: string): string {
  return safeJoin(
    namespace.storage?.root ?? '',
    'chat_v2',
    `${threadId}.events.jsonl`,
  );
}

/** Avoid seeding a cold sequence cache from the entire file during a sweep. */
export function sweepEventStamp(
  namespace: Namespace,
  threadId: string,
): Promise<string> {
  return inNamespace(namespace, async (current, backing) => {
    if (!(backing.events instanceof FileEventLogStore))
      return String(await backing.events.maxSeq(current, threadId));
    const file = eventLogFile(current, threadId);
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return 'absent';
    if (!stat.isFile()) throw new Error(`Cannot read '${file}'`);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`;
  });
}

/** Scan a fixed prefix twice only on damage, without reopening a replaced path. */
export function scanSweepEvents(
  namespace: Namespace,
  threadId: string,
  visit: (record: EventLogRecord) => void,
  signal?: AbortSignal,
  rawOnDamage?: (line: string) => void,
): Promise<void> {
  return inNamespace(namespace, async (current, backing) => {
    if (!(backing.events instanceof FileEventLogStore)) {
      for (const record of await backing.events.readRecords(current, threadId))
        visit(record);
      return;
    }
    const file = eventLogFile(current, threadId);
    const handle = await open(file, 'r').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw new Error(`Cannot read '${file}'`, { cause: error });
      },
    );
    if (!handle) return;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error(`Cannot read '${file}'`);
      const buffer = Buffer.alloc(64 * 1024);
      const scan = async (
        accept: (line: string, terminated: boolean) => void,
      ) => {
        const decoder = new StringDecoder('utf8');
        let pending = '';
        for (let offset = 0; offset < stat.size; ) {
          signal?.throwIfAborted();
          const { bytesRead } = await handle.read(
            buffer,
            0,
            Math.min(buffer.length, stat.size - offset),
            offset,
          );
          if (!bytesRead) throw new Error(`Cannot read '${file}'`);
          offset += bytesRead;
          const lines = (
            pending + decoder.write(buffer.subarray(0, bytesRead))
          ).split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) accept(line, true);
        }
        signal?.throwIfAborted();
        accept(pending + decoder.end(), false);
      };
      let number = 0;
      let damage: DamagedEventLogError | undefined;
      await scan((line, terminated) => {
        number++;
        if (!line.trim()) return;
        let record: unknown;
        try {
          record = JSON.parse(line.trim());
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          // An interrupted final append is tolerated by readRecordsStrict.
          if (!terminated) return;
        }
        if (isEventLogRecord(record)) visit(record);
        else damage ??= new DamagedEventLogError(file, number);
      });
      if (damage) {
        if (rawOnDamage) await scan(rawOnDamage);
        throw damage;
      }
    } finally {
      await handle.close();
    }
  });
}

export const conversationTurnStore = {
  checkpoint: (namespace, threadId) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns === fileTurns
        ? fileTurns.checkpoint(current, threadId)
        : undefined,
    ),
  get: (namespace, threadId, reference) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns.get(current, threadId, reference),
    ),
  append: (namespace, threadId, persisted: PersistedTurn) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns.append(current, threadId, persisted),
    ),
  list: (namespace, threadId) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns.list(current, threadId),
    ),
  page: (namespace, threadId, options: TurnStorePageOptions) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns.page(current, threadId, options),
    ),
  count: (namespace, threadId) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns.count(current, threadId),
    ),
  fence: (namespace, threadId) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns.fence(current, threadId),
    ),
  replace: (namespace, threadId, persisted: readonly PersistedTurn[]) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns.replace(current, threadId, persisted),
    ),
  delete: (namespace, threadId) =>
    inNamespace(namespace, (current, backing) =>
      backing.turns.delete(current, threadId),
    ),
} satisfies TurnStore;

export function compactIdleFile(
  namespace: Namespace,
  threadId: string,
  plan: CompactionPlan,
): boolean {
  const current = resolveCanvasAcpNamespace(namespace);
  if (
    !current.storage?.root ||
    current.storage.root !== namespace.storage?.root
  )
    return false;
  registerFileTurnOwner(current);
  return fileBacking().events.compact(current, threadId, plan);
}
