// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { DatabaseSync } from 'node:sqlite';

import { z } from 'zod';

import {
  agentBindingSchema,
  agentInitialPreferencesSchema,
  agentRequestSchema,
  agentTurnAcceptedSchema,
  automationConfigSchema,
  automationSchema,
  chatEnvelopeSchema,
  isCanvasIntent,
  REASONING_EFFORT_VALUES,
} from '@huabu/shared';

import { updateEnvelopeComments } from './conversation/envelope.js';
import { createKeyedMutex } from '../../utils/keyed-mutex.js';
import { withCanvasMutex } from '../canvas/write-coordinator.js';
import {
  agentExecutionDatabase,
  getStructuredStore,
} from '../storage/index.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceHandle,
} from '../workspace.js';

import type {
  Automation,
  AutomationConfig,
  AgentTurnAccepted,
  InboxEdit,
  InboxMessage,
  InboxSnapshot,
} from '@huabu/shared';
import type { Pool, PoolClient } from 'pg';

export const persistedInvocationSchema = z.object({
  schemaVersion: z.literal(1),
  principalId: z.string().nullable(),
  threadId: z.string(),
  canvasId: z.string(),
  requestId: z.string(),
  content: z.string(),
  edited: z.literal(true).optional(),
  mode: z.enum(['ask', 'operate']),
  envelope: chatEnvelopeSchema,
  requestBinding: agentBindingSchema.optional(),
  requestedCwd: z.string().optional(),
  requestedPreferences: agentInitialPreferencesSchema.optional(),
  modelId: z.string().optional(),
  reasoningEffort: z.enum(REASONING_EFFORT_VALUES).nullable().optional(),
  request: agentRequestSchema.optional(),
  acceptance: agentTurnAcceptedSchema.optional(),
});
export type PersistedInvocation = z.infer<typeof persistedInvocationSchema>;

function encodePayload(payload: PersistedInvocation): string {
  persistedInvocationSchema.parse(payload);
  const encoded = JSON.stringify(payload);
  if (Buffer.byteLength(encoded) > 8 * 1024 * 1024)
    throw Object.assign(new Error('Inbox message exceeds the 8 MiB limit'), {
      statusCode: 413,
    });
  return encoded;
}

function requestInput(payload: PersistedInvocation): string {
  const input = agentRequestSchema.parse(
    payload.request ?? { content: payload.content },
  );
  delete input.noWait;
  delete input.resumeInbox;
  return JSON.stringify(input);
}

export interface StoredMessage {
  id: string;
  threadId: string;
  sequence: number;
  status:
    | 'pending'
    | 'dispatching'
    | 'accepted'
    | 'completed'
    | 'cancelled'
    | 'failed'
    | 'uncertain';
  source: InboxMessage['source'];
  createdAt: number;
  payload: PersistedInvocation;
  error?: string;
}

const serialize = createKeyedMutex();
const initialized = new WeakSet<Pool | DatabaseSync>();

function scopeKey(canvasId: string) {
  const workspace = getWorkspaceHandle();
  if (!workspace) throw new Error('Inbox requires a Workspace');
  return JSON.stringify([workspace.workspaceId, canvasId]);
}

function decodeScope(key: unknown) {
  const [workspaceId, canvasId] = z
    .tuple([z.string(), z.string()])
    .parse(JSON.parse(String(key)));
  return { workspaceId, canvasId };
}

function lastAutomationRun(
  automation: Automation | undefined,
): number | undefined {
  if (!automation) return undefined;
  if (automation.lastRunAt !== undefined) return automation.lastRunAt;
  if (!automation.deliveries) return undefined;
  // Legacy resources encode their last occurrence in the next-run deadline.
  const schedule = automation.config.schedule;
  return schedule.kind === 'once'
    ? Date.parse(schedule.at)
    : automation.nextRunAt === null
      ? undefined
      : automation.nextRunAt - schedule.everySeconds * 1000;
}

function nextAutomationRun(
  schedule: AutomationConfig['config']['schedule'],
  lastRunAt: number | undefined,
): number | null {
  const start = Date.parse(
    schedule.kind === 'once' ? schedule.at : schedule.startsAt,
  );
  if (lastRunAt === undefined || start > lastRunAt) return start;
  if (schedule.kind === 'once') return null;
  const interval = schedule.everySeconds * 1000;
  return start + (Math.floor((lastRunAt - start) / interval) + 1) * interval;
}

const schema = `
  CREATE TABLE IF NOT EXISTS server_agent_inboxes (
    scope_key TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    next_sequence BIGINT NOT NULL DEFAULT 1,
    revision BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (scope_key, thread_id)
  );
  CREATE TABLE IF NOT EXISTS server_agent_inbox_messages (
    scope_key TEXT NOT NULL,
    id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    sequence BIGINT NOT NULL,
    status TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    terminal_at BIGINT,
    payload TEXT NOT NULL,
    error TEXT,
    PRIMARY KEY (scope_key, id),
    UNIQUE (scope_key, thread_id, sequence)
  );
  CREATE INDEX IF NOT EXISTS server_agent_inbox_pending
    ON server_agent_inbox_messages(scope_key, thread_id, status, sequence);
  CREATE TABLE IF NOT EXISTS server_agent_automations (
    scope_key TEXT NOT NULL,
    id TEXT NOT NULL,
    principal_id TEXT,
    enabled INTEGER NOT NULL,
    next_run_at BIGINT,
    body TEXT NOT NULL,
    PRIMARY KEY (scope_key, id)
  );
  CREATE INDEX IF NOT EXISTS server_agent_automations_due
    ON server_agent_automations(enabled, next_run_at, scope_key);
`;

interface Database {
  query(
    sql: string,
    values?: Array<string | number | null>,
  ): Promise<Record<string, unknown>[]>;
}

interface Session extends Database {
  id: string;
}

async function withDatabase<T>(
  key: string,
  action: (db: Database) => Promise<T>,
): Promise<T> {
  const db = agentExecutionDatabase();
  if (db instanceof DatabaseSync) {
    // Only Disk owns its connection. A savepoint across awaits on the shared
    // SQLite connection could capture unrelated Space transactions.
    const dedicated = getStructuredStore().kind === 'disk';
    return serialize('execution-sqlite', async () => {
      if (!initialized.has(db)) {
        db.exec(schema);
        initialized.add(db);
      }
      if (dedicated) db.exec('SAVEPOINT agent_execution');
      try {
        const result = await action({
          query: async (sql, values = []) => db.prepare(sql).all(...values),
        });
        if (dedicated) db.exec('RELEASE agent_execution');
        return result;
      } catch (error) {
        if (dedicated)
          db.exec('ROLLBACK TO agent_execution; RELEASE agent_execution');
        throw error;
      }
    });
  }
  if (!initialized.has(db)) {
    await serialize('execution-schema', async () => {
      if (initialized.has(db)) return;
      await db.query(schema);
      initialized.add(db);
    });
  }
  return serialize(key, async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const result = await action({
        query: (sql, values = []) => queryPostgres(client, sql, values),
      });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}

async function withStore<T>(
  canvasId: string,
  action: (session: Session) => Promise<T>,
  lockCanvas = false,
): Promise<T> {
  const lease = acquireWorkspaceOperationLease();
  try {
    const id = scopeKey(canvasId);
    const run = () => withDatabase(id, (db) => action({ ...db, id }));
    return await (lockCanvas ? withCanvasMutex(canvasId, run) : run());
  } finally {
    lease.release();
  }
}

async function queryPostgres(
  client: PoolClient,
  sql: string,
  values: Array<string | number | null>,
) {
  let parameter = 0;
  return (
    await client.query(
      sql.replaceAll('?', () => `$${++parameter}`),
      values,
    )
  ).rows as Record<string, unknown>[];
}

function decodeMessage(row: Record<string, unknown>): StoredMessage {
  const payload = persistedInvocationSchema.parse(
    JSON.parse(String(row.payload)),
  );
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    sequence: Number(row.sequence),
    status: z
      .enum([
        'pending',
        'dispatching',
        'accepted',
        'completed',
        'cancelled',
        'failed',
        'uncertain',
      ])
      .parse(row.status),
    source: z.enum(['chat', 'rfs', 'automation']).parse(row.source),
    createdAt: Number(row.created_at),
    payload,
    ...(typeof row.error === 'string' ? { error: row.error } : {}),
  };
}

export class InboxStore {
  private readonly pauseControls = new Map<
    string,
    { next: number; latest: number; users: number }
  >();

  async enqueue(
    canvasId: string,
    id: string,
    payload: PersistedInvocation,
    source: InboxMessage['source'],
    onInserted?: () => void,
  ): Promise<boolean> {
    const encoded = encodePayload(payload);
    return withStore(
      canvasId,
      async (s) => {
        const existing = await s.query(
          'SELECT payload FROM server_agent_inbox_messages WHERE scope_key=? AND id=?',
          [s.id, id],
        );
        if (existing.length) {
          const previous = persistedInvocationSchema.parse(
            JSON.parse(String(existing[0]?.payload)),
          );
          if (
            previous.threadId !== payload.threadId ||
            previous.principalId !== payload.principalId ||
            previous.content !== payload.content ||
            requestInput(previous) !== requestInput(payload)
          )
            throw Object.assign(
              new Error(
                'Inbox request identity was reused with different input',
              ),
              { statusCode: 409 },
            );
          return false;
        }
        const count = await s.query(
          "SELECT COUNT(*) AS count FROM server_agent_inbox_messages WHERE scope_key=? AND thread_id=? AND status IN ('pending','dispatching','uncertain','failed')",
          [s.id, payload.threadId],
        );
        if (Number(count[0]?.count) >= 100)
          throw Object.assign(new Error('Inbox queue is full (100 messages)'), {
            statusCode: 409,
          });
        await s.query(
          'INSERT INTO server_agent_inboxes(scope_key,thread_id) VALUES (?,?) ON CONFLICT DO NOTHING',
          [s.id, payload.threadId],
        );
        const rows = await s.query(
          'UPDATE server_agent_inboxes SET next_sequence=next_sequence+1,revision=revision+1 WHERE scope_key=? AND thread_id=? RETURNING next_sequence',
          [s.id, payload.threadId],
        );
        await s.query(
          'INSERT INTO server_agent_inbox_messages(scope_key,id,thread_id,sequence,status,source,created_at,payload) VALUES (?,?,?,?,?,?,?,?)',
          [
            s.id,
            id,
            payload.threadId,
            Number(rows[0]?.next_sequence) - 1,
            'pending',
            source,
            Date.now(),
            encoded,
          ],
        );
        await s.query(
          "DELETE FROM server_agent_inbox_messages WHERE scope_key=? AND status IN ('accepted','completed','cancelled') AND terminal_at<?",
          [s.id, Date.now() - 86_400_000],
        );
        onInserted?.();
        return true;
      },
      true,
    );
  }

  async snapshot(canvasId: string, threadId: string): Promise<InboxSnapshot>;
  async snapshot(
    canvasId: string,
    threadId: string,
    revision: number | undefined,
  ): Promise<InboxSnapshot | null>;
  async snapshot(
    canvasId: string,
    threadId: string,
    revision?: number,
  ): Promise<InboxSnapshot | null> {
    return withStore(canvasId, async (s) => {
      const state = await s.query(
        'SELECT paused,revision FROM server_agent_inboxes WHERE scope_key=? AND thread_id=?',
        [s.id, threadId],
      );
      if (
        revision !== undefined &&
        revision === Number(state[0]?.revision ?? 0)
      )
        return null;
      const rows = await s.query(
        "SELECT * FROM server_agent_inbox_messages WHERE scope_key=? AND thread_id=? AND status IN ('pending','dispatching','uncertain','failed') ORDER BY sequence",
        [s.id, threadId],
      );
      return {
        paused: Number(state[0]?.paused ?? 0) === 1,
        revision: Number(state[0]?.revision ?? 0),
        messages: rows.map(decodeMessage).map((m) => ({
          id: m.id,
          threadId: m.threadId,
          sequence: m.sequence,
          status: z
            .enum(['pending', 'dispatching', 'uncertain', 'failed'])
            .parse(m.status),
          content: m.payload.content,
          ...(m.payload.edited && { edited: m.payload.edited }),
          request: m.payload.request,
          source: m.source,
          createdAt: m.createdAt,
          error: m.error,
        })),
      };
    });
  }

  async head(
    canvasId: string,
    threadId: string,
  ): Promise<StoredMessage | null> {
    return withStore(canvasId, async (s) => {
      const state = await s.query(
        'SELECT paused FROM server_agent_inboxes WHERE scope_key=? AND thread_id=?',
        [s.id, threadId],
      );
      if (Number(state[0]?.paused ?? 0)) return null;
      const rows = await s.query(
        "SELECT id,status FROM server_agent_inbox_messages WHERE scope_key=? AND thread_id=? AND status IN ('pending','dispatching','uncertain','failed') ORDER BY sequence LIMIT 1",
        [s.id, threadId],
      );
      if (rows[0]?.status !== 'pending') return null;
      const claimed = await s.query(
        "UPDATE server_agent_inbox_messages SET status='dispatching' WHERE scope_key=? AND id=? AND status='pending' RETURNING *",
        [s.id, String(rows[0].id)],
      );
      if (claimed.length)
        await s.query(
          'UPDATE server_agent_inboxes SET revision=revision+1 WHERE scope_key=? AND thread_id=?',
          [s.id, threadId],
        );
      return claimed[0] ? decodeMessage(claimed[0]) : null;
    });
  }

  async get(
    canvasId: string,
    threadId: string,
    id: string,
  ): Promise<StoredMessage | null> {
    return withStore(canvasId, async (s) => {
      const rows = await s.query(
        'SELECT * FROM server_agent_inbox_messages WHERE scope_key=? AND thread_id=? AND id=?',
        [s.id, threadId, id],
      );
      return rows[0] ? decodeMessage(rows[0]) : null;
    });
  }

  async state(
    canvasId: string,
    id: string,
    status: string,
    error?: string,
    acceptance?: AgentTurnAccepted,
  ): Promise<void> {
    await withStore(canvasId, async (s) => {
      if (acceptance) {
        const rows = await s.query(
          'SELECT payload FROM server_agent_inbox_messages WHERE scope_key=? AND id=?',
          [s.id, id],
        );
        if (rows[0]) {
          const payload = persistedInvocationSchema.parse(
            JSON.parse(String(rows[0].payload)),
          );
          await s.query(
            "UPDATE server_agent_inbox_messages SET payload=? WHERE scope_key=? AND id=? AND status<>'cancelled'",
            [JSON.stringify({ ...payload, acceptance }), s.id, id],
          );
        }
      }
      const changed = await s.query(
        "UPDATE server_agent_inbox_messages SET status=?,error=?,terminal_at=CASE WHEN ? IN ('accepted','completed','cancelled') THEN COALESCE(terminal_at,?) ELSE NULL END WHERE scope_key=? AND id=? AND status<>'cancelled' RETURNING thread_id",
        [status, error ?? null, status, Date.now(), s.id, id],
      );
      if (changed[0])
        await s.query(
          'UPDATE server_agent_inboxes SET revision=revision+1 WHERE scope_key=? AND thread_id=?',
          [s.id, String(changed[0].thread_id)],
        );
    });
  }

  async pause(
    canvasId: string,
    threadId: string,
    paused: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const control = this.beginPauseControl(canvasId, threadId);
    try {
      await control.pause(paused, signal);
    } finally {
      control.release();
    }
  }

  /** Keep control intent order across asynchronous admission, not completion order. */
  beginPauseControl(canvasId: string, threadId: string) {
    const key = JSON.stringify([
      getWorkspaceHandle()?.workspaceId,
      canvasId,
      threadId,
    ]);
    const state = this.pauseControls.get(key) ?? {
      next: 0,
      latest: 0,
      users: 0,
    };
    const sequence = ++state.next;
    state.users++;
    this.pauseControls.set(key, state);
    let released = false;
    return {
      pause: async (paused: boolean, signal?: AbortSignal): Promise<void> => {
        if (released) throw new Error('Inbox pause control was released');
        signal?.throwIfAborted();
        state.latest = Math.max(state.latest, sequence);
        await withStore(canvasId, async (s) => {
          signal?.throwIfAborted();
          if (state.latest !== sequence) return;
          await s.query(
            'INSERT INTO server_agent_inboxes(scope_key,thread_id,paused,revision) VALUES (?,?,?,1) ON CONFLICT(scope_key,thread_id) DO UPDATE SET paused=excluded.paused,revision=server_agent_inboxes.revision+1 WHERE server_agent_inboxes.paused<>excluded.paused',
            [s.id, threadId, paused ? 1 : 0],
          );
        });
      },
      release: () => {
        if (released) return;
        released = true;
        if (--state.users === 0) this.pauseControls.delete(key);
      },
    };
  }

  async promote(
    canvasId: string,
    threadId: string,
    id: string,
  ): Promise<StoredMessage> {
    return withStore(canvasId, async (s) => {
      const rows = await s.query(
        'SELECT MIN(sequence) AS first FROM server_agent_inbox_messages WHERE scope_key=? AND thread_id=?',
        [s.id, threadId],
      );
      const changed = await s.query(
        "UPDATE server_agent_inbox_messages SET sequence=?,status='dispatching' WHERE scope_key=? AND thread_id=? AND id=? AND status='pending' RETURNING *",
        [Number(rows[0]?.first ?? 0) - 1, s.id, threadId, id],
      );
      if (!changed[0])
        throw Object.assign(new Error('Message is already being dispatched'), {
          statusCode: 409,
        });
      await s.query(
        'UPDATE server_agent_inboxes SET revision=revision+1 WHERE scope_key=? AND thread_id=?',
        [s.id, threadId],
      );
      return decodeMessage(changed[0]);
    });
  }

  async recover() {
    return withDatabase('recovery', async (s) => {
      await s.query(
        "UPDATE server_agent_inboxes SET revision=revision+1 WHERE (scope_key,thread_id) IN (SELECT scope_key,thread_id FROM server_agent_inbox_messages WHERE status IN ('dispatching','completed'))",
      );
      await s.query(
        "UPDATE server_agent_inbox_messages SET status='uncertain',error='Server stopped during dispatch; confirm delivery before resubmitting' WHERE status='dispatching'",
      );
      await s.query(
        "UPDATE server_agent_inbox_messages SET status='accepted',terminal_at=COALESCE(terminal_at,?) WHERE status='completed'",
        [Date.now()],
      );
      const rows = await s.query(
        `SELECT m.scope_key,m.thread_id,m.id FROM server_agent_inbox_messages m
         JOIN server_agent_inboxes i USING(scope_key,thread_id)
         WHERE i.paused=0 AND m.status='pending' AND NOT EXISTS (
           SELECT 1 FROM server_agent_inbox_messages earlier
           WHERE earlier.scope_key=m.scope_key AND earlier.thread_id=m.thread_id
           AND earlier.sequence<m.sequence AND earlier.status IN ('pending','failed','uncertain'))`,
      );
      return rows.map((row) => ({
        ...decodeScope(row.scope_key),
        threadId: String(row.thread_id),
        id: String(row.id),
      }));
    });
  }

  async waitingSpaces(threadId: string) {
    const workspaceId = getWorkspaceHandle()?.workspaceId;
    return withDatabase('waiting', async (s) => {
      const rows = await s.query(
        "SELECT DISTINCT scope_key FROM server_agent_inbox_messages WHERE thread_id=? AND status IN ('pending','dispatching','failed','uncertain')",
        [threadId],
      );
      return rows
        .map((row) => decodeScope(row.scope_key))
        .filter((scope) => scope.workspaceId === workspaceId)
        .map((scope) => scope.canvasId);
    });
  }

  async failRecovered(
    target: {
      workspaceId: string;
      canvasId: string;
      threadId: string;
      id: string;
    },
    error: string,
  ) {
    const key = JSON.stringify([target.workspaceId, target.canvasId]);
    await withDatabase(key, async (s) => {
      const changed = await s.query(
        "UPDATE server_agent_inbox_messages SET status='failed',error=? WHERE scope_key=? AND id=? AND status='pending' RETURNING id",
        [error, key, target.id],
      );
      if (changed.length)
        await s.query(
          'UPDATE server_agent_inboxes SET revision=revision+1,paused=1 WHERE scope_key=? AND thread_id=?',
          [key, target.threadId],
        );
    });
  }

  async nextDeadline() {
    return withDatabase('schedule', async (s) => {
      const [row] = await s.query(
        'SELECT next_run_at FROM server_agent_automations WHERE enabled=1 AND next_run_at IS NOT NULL ORDER BY next_run_at LIMIT 1',
      );
      return row ? Number(row.next_run_at) : null;
    });
  }

  async dueAutomations(now: number) {
    return withDatabase('schedule', async (s) => {
      const rows = await s.query(
        'SELECT scope_key,body FROM server_agent_automations WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at',
        [now],
      );
      return rows.map((row) => ({
        ...decodeScope(row.scope_key),
        automation: automationSchema.parse(JSON.parse(String(row.body))),
      }));
    });
  }

  async edit(
    canvasId: string,
    threadId: string,
    id: string,
    principalId: string | null,
    edit: InboxEdit,
  ): Promise<void> {
    await withStore(canvasId, async (s) => {
      const conflict = Object.assign(
        new Error('Queued message changed or is no longer editable'),
        {
          statusCode: 409,
        },
      );
      const [row] = await s.query(
        "SELECT payload FROM server_agent_inbox_messages WHERE scope_key=? AND thread_id=? AND id=? AND source='chat' AND status='pending'",
        [s.id, threadId, id],
      );
      if (!row) throw conflict;
      const original = String(row.payload);
      const payload = persistedInvocationSchema.parse(JSON.parse(original));
      if (payload.principalId !== principalId)
        throw Object.assign(
          new Error('Only the sender can edit a queued message'),
          {
            statusCode: 403,
          },
        );
      const { request } = payload;
      const quotes = request?.quotedComments ?? [];
      if (
        !request ||
        isCanvasIntent(request.inputKind) ||
        isCanvasIntent(payload.envelope.user.inputKind) ||
        payload.content !== edit.expectedContent ||
        quotes.length !== edit.expectedComments.length ||
        quotes.some(({ comment }, i) => comment !== edit.expectedComments[i])
      )
        throw conflict;

      const quotedComments = edit.comments.length
        ? edit.comments.map(({ index, comment }) => {
            const quote = quotes[index];
            if (!quote) throw conflict;
            return { ...quote, comment };
          })
        : undefined;
      payload.content = edit.content;
      payload.edited = true;
      request.content = edit.content;
      request.quotedComments = quotedComments;
      if (!agentRequestSchema.safeParse(request).success)
        throw Object.assign(new Error('Message content is required'), {
          statusCode: 400,
        });
      payload.envelope.user.text = edit.content;
      updateEnvelopeComments(
        payload.envelope,
        canvasId,
        request.canvasContext?.selectedNodes,
        quotedComments,
      );
      const changed = await s.query(
        "UPDATE server_agent_inbox_messages SET payload=? WHERE scope_key=? AND thread_id=? AND id=? AND status='pending' AND payload=? RETURNING id",
        [encodePayload(payload), s.id, threadId, id, original],
      );
      if (!changed.length) throw conflict;
      await s.query(
        'UPDATE server_agent_inboxes SET revision=revision+1 WHERE scope_key=? AND thread_id=?',
        [s.id, threadId],
      );
    });
  }

  async cancel(canvasId: string, threadId: string, id: string): Promise<void> {
    await withStore(canvasId, async (s) => {
      const changed = await s.query(
        "UPDATE server_agent_inbox_messages SET status='cancelled',terminal_at=? WHERE scope_key=? AND thread_id=? AND id=? AND status IN ('pending','uncertain','failed') RETURNING id",
        [Date.now(), s.id, threadId, id],
      );
      if (!changed.length)
        throw Object.assign(new Error('Only waiting messages can be removed'), {
          statusCode: 409,
        });
      await s.query(
        'UPDATE server_agent_inboxes SET revision=revision+1 WHERE scope_key=? AND thread_id=?',
        [s.id, threadId],
      );
    });
  }

  async automations(
    canvasId: string,
    automationId?: string,
  ): Promise<Array<{ automation: Automation; principalId: string | null }>> {
    return withStore(canvasId, async (s) =>
      (
        await s.query(
          'SELECT body,principal_id FROM server_agent_automations WHERE scope_key=?' +
            (automationId === undefined ? '' : ' AND id=?'),
          [s.id, ...(automationId === undefined ? [] : [automationId])],
        )
      ).map((row) => ({
        automation: automationSchema.parse(JSON.parse(String(row.body))),
        principalId:
          typeof row.principal_id === 'string' ? row.principal_id : null,
      })),
    );
  }

  async saveAutomation(
    canvasId: string,
    input: AutomationConfig & { id: string },
    principalId: string | null,
    requireExisting = false,
  ): Promise<Automation> {
    return withStore(
      canvasId,
      async (s) => {
        const config = automationConfigSchema.parse({
          schemaVersion: input.schemaVersion,
          name: input.name,
          type: input.type,
          enabled: input.enabled,
          config: input.config,
        });
        const rows = await s.query(
          'SELECT body FROM server_agent_automations WHERE scope_key=? AND id=?',
          [s.id, input.id],
        );
        const previous = rows[0]
          ? automationSchema.parse(JSON.parse(String(rows[0].body)))
          : undefined;
        if (requireExisting && !previous)
          throw Object.assign(new Error('Automation not found'), {
            statusCode: 404,
          });
        const schedule = config.config.schedule;
        const lastRunAt = lastAutomationRun(previous);
        const changed =
          !previous ||
          JSON.stringify(previous.config.schedule) !== JSON.stringify(schedule);
        if (!changed && previous.nextRunAt === null && config.enabled)
          throw Object.assign(
            new Error(
              'A completed one-shot automation needs a new scheduled time',
            ),
            { statusCode: 409 },
          );
        const automation: Automation = {
          ...config,
          id: input.id,
          nextRunAt: changed
            ? nextAutomationRun(schedule, lastRunAt)
            : previous.nextRunAt,
          ...(lastRunAt !== undefined ? { lastRunAt } : {}),
          deliveries: previous?.deliveries ?? 0,
          lastError: null,
        };
        const count = await s.query(
          'SELECT COUNT(*) AS count FROM server_agent_automations WHERE scope_key=? AND id<>?',
          [s.id, automation.id],
        );
        if (Number(count[0]?.count) >= 100)
          throw Object.assign(
            new Error('Space automation limit reached (100)'),
            {
              statusCode: 409,
            },
          );
        await s.query(
          'INSERT INTO server_agent_automations(scope_key,id,principal_id,enabled,next_run_at,body) VALUES (?,?,?,?,?,?) ON CONFLICT(scope_key,id) DO UPDATE SET principal_id=excluded.principal_id,enabled=excluded.enabled,next_run_at=excluded.next_run_at,body=excluded.body',
          [
            s.id,
            automation.id,
            principalId,
            automation.enabled ? 1 : 0,
            automation.nextRunAt,
            JSON.stringify(automationSchema.parse(automation)),
          ],
        );
        return automation;
      },
      true,
    );
  }

  async setAutomationEnabled(
    canvasId: string,
    threadId: string,
    id: string,
    enabled: boolean,
    principalId: string | null,
  ): Promise<Automation> {
    return withStore(
      canvasId,
      async (s) => {
        const rows = await s.query(
          'SELECT body FROM server_agent_automations WHERE scope_key=? AND id=?',
          [s.id, id],
        );
        const current = rows[0]
          ? automationSchema.parse(JSON.parse(String(rows[0].body)))
          : undefined;
        if (!current || current.config.targetThreadId !== threadId)
          throw Object.assign(new Error('Automation not found'), {
            statusCode: 404,
          });
        if (enabled && current.nextRunAt === null)
          throw Object.assign(
            new Error(
              'A completed one-shot automation needs a new scheduled time',
            ),
            { statusCode: 409 },
          );
        const updated: Automation = { ...current, enabled, lastError: null };
        await s.query(
          'UPDATE server_agent_automations SET principal_id=?,enabled=?,body=? WHERE scope_key=? AND id=?',
          [
            principalId,
            enabled ? 1 : 0,
            JSON.stringify(automationSchema.parse(updated)),
            s.id,
            id,
          ],
        );
        return updated;
      },
      true,
    );
  }

  async retainedPayloads(
    canvasId: string,
  ): Promise<Array<PersistedInvocation | Automation | { threadId: string }>> {
    return withStore(canvasId, async (s) => {
      const messages = (
        await s.query(
          "SELECT payload,status FROM server_agent_inbox_messages WHERE scope_key=? AND status NOT IN ('completed','cancelled') AND (status<>'accepted' OR terminal_at IS NULL OR terminal_at>=?)",
          [s.id, Date.now() - 86_400_000],
        )
      ).map((row) => {
        const payload = persistedInvocationSchema.parse(
          JSON.parse(String(row.payload)),
        );
        return row.status === 'accepted'
          ? { threadId: payload.threadId }
          : payload;
      });
      const automations = (
        await s.query(
          'SELECT body FROM server_agent_automations WHERE scope_key=? AND next_run_at IS NOT NULL',
          [s.id],
        )
      ).map((row) => automationSchema.parse(JSON.parse(String(row.body))));
      return [...messages, ...automations];
    });
  }

  async hasExecutionState(
    canvasId: string,
    threadId: string,
  ): Promise<boolean> {
    return withStore(canvasId, async (s) => {
      const messages = await s.query(
        "SELECT id FROM server_agent_inbox_messages WHERE scope_key=? AND thread_id=? AND status NOT IN ('accepted','completed','cancelled') LIMIT 1",
        [s.id, threadId],
      );
      if (messages.length) return true;
      return (
        await s.query(
          'SELECT body FROM server_agent_automations WHERE scope_key=?',
          [s.id],
        )
      ).some(
        (row) =>
          automationSchema.parse(JSON.parse(String(row.body))).config
            .targetThreadId === threadId,
      );
    });
  }

  async deleteAutomation(canvasId: string, id: string): Promise<void> {
    await withStore(canvasId, async (s) => {
      await s.query(
        'DELETE FROM server_agent_automations WHERE scope_key=? AND id=?',
        [s.id, id],
      );
    });
  }

  async finishAutomation(
    canvasId: string,
    previous: Automation,
    next: Automation,
    workspaceId = getWorkspaceHandle()?.workspaceId,
  ): Promise<void> {
    if (!workspaceId) throw new Error('Automation requires a Workspace');
    const id = JSON.stringify([workspaceId, canvasId]);
    await withDatabase(id, async (db) => {
      const s = { ...db, id };
      const rows = await s.query(
        'SELECT body FROM server_agent_automations WHERE scope_key=? AND id=?',
        [s.id, previous.id],
      );
      if (!rows[0]) return;
      const current = automationSchema.parse(JSON.parse(String(rows[0].body)));
      const sameSchedule =
        current.nextRunAt === previous.nextRunAt &&
        current.config.targetThreadId === previous.config.targetThreadId &&
        JSON.stringify(current.config.schedule) ===
          JSON.stringify(previous.config.schedule);
      if (
        next.lastError !== null &&
        JSON.stringify(current) !== JSON.stringify(previous)
      )
        return;
      if (!sameSchedule && next.deliveries <= previous.deliveries) return;
      const lastRunAt =
        next.lastRunAt === undefined
          ? lastAutomationRun(current)
          : Math.max(
              lastAutomationRun(current) ?? next.lastRunAt,
              next.lastRunAt,
            );
      const updated: Automation = {
        ...current,
        nextRunAt: sameSchedule
          ? next.nextRunAt
          : nextAutomationRun(current.config.schedule, lastRunAt),
        deliveries: sameSchedule
          ? next.deliveries
          : current.deliveries + next.deliveries - previous.deliveries,
        ...(lastRunAt !== undefined ? { lastRunAt } : {}),
        lastError: sameSchedule ? next.lastError : current.lastError,
        enabled: current.enabled && (!sameSchedule || next.enabled),
      };
      await s.query(
        'UPDATE server_agent_automations SET enabled=?,next_run_at=?,body=? WHERE scope_key=? AND id=?',
        [
          updated.enabled ? 1 : 0,
          updated.nextRunAt,
          JSON.stringify(automationSchema.parse(updated)),
          s.id,
          previous.id,
        ],
      );
    });
  }
}
