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
  REASONING_EFFORT_VALUES,
} from '@huabu/shared';

import { safeJoin } from '../../utils/fs.js';
import { createKeyedMutex } from '../../utils/keyed-mutex.js';
import { withCanvasMutex } from '../canvas/write-coordinator.js';
import { space } from '../storage/index.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceHandle,
} from '../workspace.js';

import type {
  Automation,
  AutomationConfig,
  AgentTurnAccepted,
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
const postgresSchemas = new WeakSet<Pool>();
const namespace = 'huabu.agentexecution';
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

const schema = (foreignKey: string) => `
  CREATE TABLE IF NOT EXISTS agent_inboxes (
    extension_id INTEGER NOT NULL ${foreignKey},
    thread_id TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    next_sequence BIGINT NOT NULL DEFAULT 1,
    revision BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (extension_id, thread_id)
  );
  CREATE TABLE IF NOT EXISTS agent_inbox_messages (
    extension_id INTEGER NOT NULL ${foreignKey},
    id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    sequence BIGINT NOT NULL,
    status TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    terminal_at BIGINT,
    payload TEXT NOT NULL,
    error TEXT,
    PRIMARY KEY (extension_id, id),
    UNIQUE (extension_id, thread_id, sequence)
  );
  CREATE INDEX IF NOT EXISTS agent_inbox_pending
    ON agent_inbox_messages(extension_id, thread_id, status, sequence);
  CREATE TABLE IF NOT EXISTS agent_automations (
    extension_id INTEGER NOT NULL ${foreignKey},
    id TEXT NOT NULL,
    principal_id TEXT,
    enabled INTEGER NOT NULL,
    next_run_at BIGINT,
    body TEXT NOT NULL,
    PRIMARY KEY (extension_id, id)
  );
  CREATE INDEX IF NOT EXISTS agent_automations_due
    ON agent_automations(extension_id, enabled, next_run_at);
`;

interface Session {
  id: number;
  query(
    sql: string,
    values?: Array<string | number | null>,
  ): Promise<Record<string, unknown>[]>;
}

async function withStore<T>(
  canvasId: string,
  action: (session: Session) => Promise<T>,
  lockCanvas = false,
): Promise<T> {
  const lease = acquireWorkspaceOperationLease();
  try {
    const run = () =>
      serialize(
        JSON.stringify([getWorkspaceHandle()?.workspaceId, canvasId]),
        async () => {
          const substrate = await space(canvasId).extension(namespace);
          if (!substrate) throw new Error('Inbox Space no longer exists');
          if (substrate.kind === 'postgres') {
            await serialize('agent-inbox-postgres-schema', async () => {
              if (postgresSchemas.has(substrate.database)) return;
              await substrate.database.query(
                schema(
                  'REFERENCES space_extensions(extension_id) ON DELETE CASCADE',
                ),
              );
              await substrate.database.query(
                'ALTER TABLE agent_inbox_messages ADD COLUMN IF NOT EXISTS terminal_at BIGINT',
              );
              await substrate.database.query(
                "UPDATE agent_inbox_messages SET terminal_at=$1 WHERE terminal_at IS NULL AND status IN ('completed','cancelled')",
                [Date.now()],
              );
              postgresSchemas.add(substrate.database);
            });
            const client = await substrate.database.connect();
            try {
              await client.query('BEGIN');
              const result = await action({
                id: substrate.extensionId,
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
          }
          const disk = substrate.kind === 'disk';
          const db = disk
            ? new DatabaseSync(safeJoin(substrate.directory, 'state.sqlite'))
            : substrate.database;
          try {
            if (disk)
              db.exec(
                'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000',
              );
            db.exec(
              schema(
                disk
                  ? ''
                  : 'REFERENCES space_extensions(extension_id) ON DELETE CASCADE',
              ),
            );
            if (
              !db
                .prepare('PRAGMA table_info(agent_inbox_messages)')
                .all()
                .some((column) => column.name === 'terminal_at')
            ) {
              db.exec(
                'ALTER TABLE agent_inbox_messages ADD COLUMN terminal_at BIGINT',
              );
              // Older terminal rows have no completion time; retain them from upgrade.
              db.prepare(
                "UPDATE agent_inbox_messages SET terminal_at=? WHERE status IN ('completed','cancelled')",
              ).run(Date.now());
            }
            if (disk) db.exec('SAVEPOINT agent_execution');
            try {
              const result = await action({
                id: disk ? 0 : substrate.extensionId,
                query: async (sql, values = []) =>
                  db.prepare(sql).all(...values),
              });
              if (disk) db.exec('RELEASE agent_execution');
              return result;
            } catch (error) {
              if (disk)
                db.exec('ROLLBACK TO agent_execution; RELEASE agent_execution');
              throw error;
            }
          } finally {
            if (disk) db.close();
          }
        },
      );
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
    source: z
      .enum(['chat', 'rfs', 'automation', 'space-assistant'])
      .parse(row.source),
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
    persistedInvocationSchema.parse(payload);
    if (Buffer.byteLength(JSON.stringify(payload)) > 8 * 1024 * 1024)
      throw Object.assign(new Error('Inbox message exceeds the 8 MiB limit'), {
        statusCode: 413,
      });
    return withStore(
      canvasId,
      async (s) => {
        const existing = await s.query(
          'SELECT payload FROM agent_inbox_messages WHERE extension_id=? AND id=?',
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
          "SELECT COUNT(*) AS count FROM agent_inbox_messages WHERE extension_id=? AND thread_id=? AND status IN ('pending','dispatching','uncertain','failed')",
          [s.id, payload.threadId],
        );
        if (Number(count[0]?.count) >= 100)
          throw Object.assign(new Error('Inbox queue is full (100 messages)'), {
            statusCode: 409,
          });
        await s.query(
          'INSERT INTO agent_inboxes(extension_id,thread_id) VALUES (?,?) ON CONFLICT DO NOTHING',
          [s.id, payload.threadId],
        );
        const rows = await s.query(
          'UPDATE agent_inboxes SET next_sequence=next_sequence+1,revision=revision+1 WHERE extension_id=? AND thread_id=? RETURNING next_sequence',
          [s.id, payload.threadId],
        );
        await s.query(
          'INSERT INTO agent_inbox_messages(extension_id,id,thread_id,sequence,status,source,created_at,payload) VALUES (?,?,?,?,?,?,?,?)',
          [
            s.id,
            id,
            payload.threadId,
            Number(rows[0]?.next_sequence) - 1,
            'pending',
            source,
            Date.now(),
            JSON.stringify(payload),
          ],
        );
        await s.query(
          "DELETE FROM agent_inbox_messages WHERE extension_id=? AND status IN ('accepted','completed','cancelled') AND terminal_at<?",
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
        'SELECT paused,revision FROM agent_inboxes WHERE extension_id=? AND thread_id=?',
        [s.id, threadId],
      );
      if (
        revision !== undefined &&
        revision === Number(state[0]?.revision ?? 0)
      )
        return null;
      const rows = await s.query(
        "SELECT * FROM agent_inbox_messages WHERE extension_id=? AND thread_id=? AND status IN ('pending','dispatching','uncertain','failed') ORDER BY sequence",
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
        'SELECT paused FROM agent_inboxes WHERE extension_id=? AND thread_id=?',
        [s.id, threadId],
      );
      if (Number(state[0]?.paused ?? 0)) return null;
      const rows = await s.query(
        "SELECT * FROM agent_inbox_messages WHERE extension_id=? AND thread_id=? AND status IN ('pending','dispatching','uncertain','failed') ORDER BY sequence LIMIT 1",
        [s.id, threadId],
      );
      if (!rows[0]) return null;
      const message = decodeMessage(rows[0]);
      if (message.status !== 'pending') return null;
      const claimed = await s.query(
        "UPDATE agent_inbox_messages SET status='dispatching' WHERE extension_id=? AND id=? AND status='pending' RETURNING id",
        [s.id, message.id],
      );
      if (claimed.length)
        await s.query(
          'UPDATE agent_inboxes SET revision=revision+1 WHERE extension_id=? AND thread_id=?',
          [s.id, threadId],
        );
      return claimed.length ? message : null;
    });
  }

  async get(
    canvasId: string,
    threadId: string,
    id: string,
  ): Promise<StoredMessage | null> {
    if (!(await space(canvasId).extension(namespace, true))) return null;
    return withStore(canvasId, async (s) => {
      const rows = await s.query(
        'SELECT * FROM agent_inbox_messages WHERE extension_id=? AND thread_id=? AND id=?',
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
          'SELECT payload FROM agent_inbox_messages WHERE extension_id=? AND id=?',
          [s.id, id],
        );
        if (rows[0]) {
          const payload = persistedInvocationSchema.parse(
            JSON.parse(String(rows[0].payload)),
          );
          await s.query(
            "UPDATE agent_inbox_messages SET payload=? WHERE extension_id=? AND id=? AND status<>'cancelled'",
            [JSON.stringify({ ...payload, acceptance }), s.id, id],
          );
        }
      }
      const changed = await s.query(
        "UPDATE agent_inbox_messages SET status=?,error=?,terminal_at=CASE WHEN ? IN ('accepted','completed','cancelled') THEN COALESCE(terminal_at,?) ELSE NULL END WHERE extension_id=? AND id=? AND status<>'cancelled' RETURNING thread_id",
        [status, error ?? null, status, Date.now(), s.id, id],
      );
      if (changed[0])
        await s.query(
          'UPDATE agent_inboxes SET revision=revision+1 WHERE extension_id=? AND thread_id=?',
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
            'INSERT INTO agent_inboxes(extension_id,thread_id,paused,revision) VALUES (?,?,?,1) ON CONFLICT(extension_id,thread_id) DO UPDATE SET paused=excluded.paused,revision=agent_inboxes.revision+1 WHERE agent_inboxes.paused<>excluded.paused',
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

  async promote(canvasId: string, threadId: string, id: string): Promise<void> {
    await withStore(canvasId, async (s) => {
      const rows = await s.query(
        'SELECT MIN(sequence) AS first FROM agent_inbox_messages WHERE extension_id=? AND thread_id=?',
        [s.id, threadId],
      );
      const changed = await s.query(
        "UPDATE agent_inbox_messages SET sequence=?,status='dispatching' WHERE extension_id=? AND thread_id=? AND id=? AND status='pending' RETURNING id",
        [Number(rows[0]?.first ?? 0) - 1, s.id, threadId, id],
      );
      if (!changed.length)
        throw Object.assign(new Error('Message is already being dispatched'), {
          statusCode: 409,
        });
      await s.query(
        'UPDATE agent_inboxes SET revision=revision+1 WHERE extension_id=? AND thread_id=?',
        [s.id, threadId],
      );
    });
  }

  async recover(canvasId: string): Promise<string[]> {
    return withStore(canvasId, async (s) => {
      await s.query(
        "UPDATE agent_inboxes SET revision=revision+1 WHERE extension_id=? AND thread_id IN (SELECT thread_id FROM agent_inbox_messages WHERE extension_id=? AND status IN ('dispatching','completed'))",
        [s.id, s.id],
      );
      await s.query(
        "UPDATE agent_inbox_messages SET status='uncertain',error='Server stopped during dispatch; confirm delivery before resubmitting' WHERE extension_id=? AND status='dispatching'",
        [s.id],
      );
      await s.query(
        "UPDATE agent_inbox_messages SET status='accepted',terminal_at=COALESCE(terminal_at,?) WHERE extension_id=? AND status IN ('accepted','completed')",
        [Date.now(), s.id],
      );
      const rows = await s.query(
        "SELECT DISTINCT thread_id FROM agent_inbox_messages WHERE extension_id=? AND status IN ('pending','uncertain','failed')",
        [s.id],
      );
      return rows.map((row) => String(row.thread_id));
    });
  }

  async pendingThreads(canvasId: string): Promise<string[]> {
    return withStore(canvasId, async (s) =>
      (
        await s.query(
          "SELECT DISTINCT thread_id FROM agent_inbox_messages WHERE extension_id=? AND status='pending'",
          [s.id],
        )
      ).map((row) => String(row.thread_id)),
    );
  }

  async cancel(canvasId: string, threadId: string, id: string): Promise<void> {
    await withStore(canvasId, async (s) => {
      const changed = await s.query(
        "UPDATE agent_inbox_messages SET status='cancelled',terminal_at=? WHERE extension_id=? AND thread_id=? AND id=? AND status IN ('pending','uncertain','failed') RETURNING id",
        [Date.now(), s.id, threadId, id],
      );
      if (!changed.length)
        throw Object.assign(new Error('Only waiting messages can be removed'), {
          statusCode: 409,
        });
      await s.query(
        'UPDATE agent_inboxes SET revision=revision+1 WHERE extension_id=? AND thread_id=?',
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
          'SELECT body,principal_id FROM agent_automations WHERE extension_id=?' +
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
          'SELECT body FROM agent_automations WHERE extension_id=? AND id=?',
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
          'SELECT COUNT(*) AS count FROM agent_automations WHERE extension_id=? AND id<>?',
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
          'INSERT INTO agent_automations(extension_id,id,principal_id,enabled,next_run_at,body) VALUES (?,?,?,?,?,?) ON CONFLICT(extension_id,id) DO UPDATE SET principal_id=excluded.principal_id,enabled=excluded.enabled,next_run_at=excluded.next_run_at,body=excluded.body',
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
          'SELECT body FROM agent_automations WHERE extension_id=? AND id=?',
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
          'UPDATE agent_automations SET principal_id=?,enabled=?,body=? WHERE extension_id=? AND id=?',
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
    if (!(await space(canvasId).extension(namespace, true))) return [];
    return withStore(canvasId, async (s) => {
      const messages = (
        await s.query(
          "SELECT payload,status FROM agent_inbox_messages WHERE extension_id=? AND status NOT IN ('completed','cancelled') AND (status<>'accepted' OR terminal_at IS NULL OR terminal_at>=?)",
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
          'SELECT body FROM agent_automations WHERE extension_id=? AND next_run_at IS NOT NULL',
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
    if (!(await space(canvasId).extension(namespace, true))) return false;
    return withStore(canvasId, async (s) => {
      const messages = await s.query(
        "SELECT id FROM agent_inbox_messages WHERE extension_id=? AND thread_id=? AND status NOT IN ('accepted','completed','cancelled') LIMIT 1",
        [s.id, threadId],
      );
      if (messages.length) return true;
      return (
        await s.query(
          'SELECT body FROM agent_automations WHERE extension_id=?',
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
        'DELETE FROM agent_automations WHERE extension_id=? AND id=?',
        [s.id, id],
      );
    });
  }

  async finishAutomation(
    canvasId: string,
    previous: Automation,
    next: Automation,
  ): Promise<void> {
    await withStore(canvasId, async (s) => {
      const rows = await s.query(
        'SELECT body FROM agent_automations WHERE extension_id=? AND id=?',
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
        'UPDATE agent_automations SET enabled=?,next_run_at=?,body=? WHERE extension_id=? AND id=?',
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
