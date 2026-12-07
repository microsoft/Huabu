// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { acpSessionRegistry } from '@agenetes/acp-driver';

import {
  recentCanvasConversationParamsSchema,
  renameSpaceBodySchema,
  spaceCardAgentSchema,
  spaceCardQuerySchema,
  TOPIC_ATTENTION_PRIORITY,
  workspaceActiveAgentsQuerySchema,
} from '@huabu/shared';

import { publishCanvasUpdate } from './canvas-sync.js';
import { withCanvasMutex } from './write-coordinator.js';
import { agentThreadService } from '../agent/agent-thread.service.js';
import { canReadSpace, getSpaceAccess } from '../security/space-access.js';
import {
  getStructuredStore,
  isWorldCanvasId,
  space,
} from '../storage/index.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import { acquireWorkspaceOperationLease } from '../workspace.js';

import type {
  SpaceAgentActivity,
  SpaceCardSnapshot,
  TopicAttentionStatus,
  WorkspaceActiveAgentSpace,
} from '@huabu/shared';
import type { FastifyInstance } from 'fastify';

const MAX_RECENT_WORKSPACE_SPACES = 50;
const RECENT_IDLE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_RECENT_IDLE_AGENTS = 20;

function activeAgentPriority(
  status: SpaceAgentActivity[number]['status'],
): number {
  if (
    status === 'approval' ||
    status === 'error' ||
    status === 'unread' ||
    status === 'running'
  ) {
    return TOPIC_ATTENTION_PRIORITY[status as TopicAttentionStatus];
  }
  return 0;
}

export function summarizeSpaceAgents(
  nodes: readonly unknown[],
  isActive: (threadId: string) => boolean,
  needsApproval: (threadId: string) => boolean,
): SpaceAgentActivity {
  const agents: SpaceAgentActivity = [];
  const seen = new Set<string>();
  for (const raw of nodes) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      !('type' in raw) ||
      raw.type !== 'question'
    )
      continue;
    if (!('data' in raw) || !raw.data || typeof raw.data !== 'object') continue;
    const data = raw.data;
    if (
      !('threadId' in data) ||
      typeof data.threadId !== 'string' ||
      !data.threadId ||
      seen.has(data.threadId)
    )
      continue;
    seen.add(data.threadId);
    let status: SpaceAgentActivity[number]['status'] = 'idle';
    if (isActive(data.threadId)) {
      status =
        needsApproval(data.threadId) ||
        ('awaitingApproval' in data && data.awaitingApproval === true)
          ? 'approval'
          : 'running';
    } else if ('status' in data) {
      if (data.status === 'running') status = 'unknown';
      else if ('viewed' in data && data.viewed === false) {
        if (data.status === 'error') status = 'error';
        else if (data.status === 'done') status = 'unread';
      }
    }
    const parsed = spaceCardAgentSchema.safeParse({
      ...data,
      nodeId: 'id' in raw ? raw.id : undefined,
      title: null,
      status,
    });
    if (!parsed.success) throw new Error('Invalid Space Agent identity');
    agents.push(parsed.data);
  }
  return agents;
}

export function registerSpaceCardRoutes(app: FastifyInstance): void {
  app.get('/active-agents', async (request, reply) => {
    const parsed = workspaceActiveAgentsQuerySchema.safeParse(request.query);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ message: 'Invalid workspace active agents query' });
    reply.header('Cache-Control', 'no-store');
    const { excludeCanvasId } = parsed.data;
    const lease = acquireWorkspaceOperationLease();
    try {
      const summaries = await getStructuredStore().spaces().list();
      const activeIds = agentThreadService.activeCanvasIds();
      const sortedSummaries = summaries
        .filter(
          (summary) =>
            summary.canvasId !== excludeCanvasId &&
            !isWorldCanvasId(summary.canvasId),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const summaryCanvasIds = new Set(
        sortedSummaries.map((summary) => summary.canvasId),
      );

      const candidateIds = new Set<string>();
      for (const id of activeIds) {
        if (
          id !== excludeCanvasId &&
          !isWorldCanvasId(id) &&
          summaryCanvasIds.has(id)
        ) {
          candidateIds.add(id);
        }
      }
      for (const summary of sortedSummaries) {
        if (candidateIds.size >= MAX_RECENT_WORKSPACE_SPACES + activeIds.size) {
          break;
        }
        candidateIds.add(summary.canvasId);
      }

      const recentCutoff = Date.now() - RECENT_IDLE_WINDOW_MS;
      const scannedSpaces = await Promise.all(
        [...candidateIds].map(async (canvasId) => {
          try {
            if (!(await canReadSpace(request, canvasId))) {
              return null;
            }
            const access = await getSpaceAccess(request, canvasId);
            if (!access.write) {
              return null;
            }

            const handle = space(canvasId);
            const record = await handle.read();
            if (!record) {
              return null;
            }

            const namespace = canvasAcpNamespace(canvasId);
            const allAgents = summarizeSpaceAgents(
              record.state.nodes,
              (threadId) => agentThreadService.isActive(threadId, canvasId),
              (threadId) =>
                acpSessionRegistry.hasPendingPermissions(threadId, namespace),
            );
            const attentionAgents = allAgents.filter(
              (agent) => activeAgentPriority(agent.status) > 0,
            );
            const recentIdleAgents = allAgents.filter(
              (agent) =>
                agent.status === 'idle' &&
                typeof agent.lastActivityAt === 'number' &&
                agent.lastActivityAt >= recentCutoff,
            );
            if (attentionAgents.length === 0 && recentIdleAgents.length === 0) {
              return null;
            }
            return {
              canvasId,
              handle,
              record,
              attentionAgents,
              recentIdleAgents,
            };
          } catch (error) {
            request.log.error(
              { err: error, canvasId },
              'Workspace active agent scan failed for Space',
            );
            return null;
          }
        }),
      );

      const validSpaces = scannedSpaces.filter(
        (item): item is NonNullable<typeof item> => item !== null,
      );

      // Keep all attention-needing/running agents unbounded and cap global
      // recent idle history to MAX_RECENT_IDLE_AGENTS so clients can switch
      // 5 / 10 / 20 locally without extra round-trips.
      const allowedRecentIdleKeys = new Set(
        validSpaces
          .flatMap((entry) =>
            entry.recentIdleAgents.map((agent) => ({
              key: `${entry.canvasId}:${agent.threadId}`,
              lastActivityAt: agent.lastActivityAt ?? 0,
              updatedAt: entry.record.updatedAt,
            })),
          )
          .sort((a, b) => {
            if (b.lastActivityAt !== a.lastActivityAt) {
              return b.lastActivityAt - a.lastActivityAt;
            }
            return b.updatedAt - a.updatedAt;
          })
          .slice(0, MAX_RECENT_IDLE_AGENTS)
          .map((item) => item.key),
      );

      const evaluated = await Promise.all(
        validSpaces.map(
          async (
            scanned,
          ): Promise<{
            entry: WorkspaceActiveAgentSpace;
            maxPriority: number;
            maxActivityAt: number;
          } | null> => {
            try {
              const notable = [
                ...scanned.attentionAgents,
                ...scanned.recentIdleAgents.filter((agent) =>
                  allowedRecentIdleKeys.has(
                    `${scanned.canvasId}:${agent.threadId}`,
                  ),
                ),
              ];
              if (notable.length === 0) {
                return null;
              }

              const labels = await scanned.handle.nodes.readMany(
                notable.map((agent) => agent.nodeId),
              );
              for (const agent of notable) {
                agent.title = labels.get(agent.nodeId)?.record.label ?? null;
              }
              notable.sort((a, b) => {
                const prioDiff =
                  activeAgentPriority(b.status) - activeAgentPriority(a.status);
                if (prioDiff !== 0) {
                  return prioDiff;
                }
                return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
              });

              const maxPriority = activeAgentPriority(notable[0].status);
              const maxActivityAt = notable.reduce(
                (max, agent) => Math.max(max, agent.lastActivityAt ?? 0),
                0,
              );
              return {
                entry: {
                  canvasId: scanned.canvasId,
                  title: scanned.record.title,
                  updatedAt: scanned.record.updatedAt,
                  agents: notable,
                },
                maxPriority,
                maxActivityAt,
              };
            } catch (error) {
              request.log.error(
                { err: error, canvasId: scanned.canvasId },
                'Workspace active agent label read failed for Space',
              );
              return null;
            }
          },
        ),
      );

      const spaces = evaluated
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((a, b) => {
          if (b.maxPriority !== a.maxPriority) {
            return b.maxPriority - a.maxPriority;
          }
          if (b.maxActivityAt !== a.maxActivityAt) {
            return b.maxActivityAt - a.maxActivityAt;
          }
          return b.entry.updatedAt - a.entry.updatedAt;
        })
        .map((item) => item.entry);

      return reply.send({ spaces });
    } finally {
      lease.release();
    }
  });

  app.post('/cards/query', async (request, reply) => {
    const parsed = spaceCardQuerySchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ message: 'Invalid Space card query' });
    reply.header('Cache-Control', 'no-store');
    const lease = acquireWorkspaceOperationLease();
    try {
      const entries = await Promise.all(
        [...new Set(parsed.data.canvasIds)].map(
          async (canvasId): Promise<[string, SpaceCardSnapshot]> => {
            try {
              // A Space the caller may not read is indistinguishable from a
              // missing one.
              if (!(await canReadSpace(request, canvasId)))
                return [canvasId, { status: 'missing' }];
              const handle = space(canvasId);
              const record = await handle.read();
              if (!record) return [canvasId, { status: 'missing' }];
              const namespace = canvasAcpNamespace(canvasId);
              const activity = summarizeSpaceAgents(
                record.state.nodes,
                (threadId) => agentThreadService.isActive(threadId, canvasId),
                (threadId) =>
                  acpSessionRegistry.hasPendingPermissions(threadId, namespace),
              );
              const labels = await handle.nodes.readMany(
                activity.map((agent) => agent.nodeId),
              );
              for (const agent of activity) {
                agent.title = labels.get(agent.nodeId)?.record.label ?? null;
              }
              return [
                canvasId,
                {
                  status: 'ready',
                  title: record.title,
                  updatedAt: record.updatedAt,
                  activity,
                  access: await getSpaceAccess(request, canvasId),
                },
              ];
            } catch (error) {
              request.log.error(
                { err: error, canvasId },
                'Space activity read failed',
              );
              return [canvasId, { status: 'error' }];
            }
          },
        ),
      );
      return reply.send({ spaces: Object.fromEntries(entries) });
    } finally {
      lease.release();
    }
  });

  app.patch(
    '/:canvasId/title',
    { config: { spaceAccess: 'manage' } },
    async (request, reply) => {
      const params = recentCanvasConversationParamsSchema.safeParse(
        request.params,
      );
      const body = renameSpaceBodySchema.safeParse(request.body);
      if (!params.success || !body.success)
        return reply.code(400).send({ message: 'Invalid Space rename' });
      const { canvasId } = params.data;
      const lease = acquireWorkspaceOperationLease();
      try {
        return await withCanvasMutex(canvasId, async () => {
          const handle = space(canvasId);
          const current = await handle.read();
          if (!current)
            return reply.code(404).send({ message: 'Space not found' });
          if (current.title !== body.data.expectedTitle)
            return reply.code(409).send({
              code: 'SPACE_TITLE_CHANGED',
              message: 'The Space name changed. Refresh and try again.',
            });
          const renamed = await getStructuredStore()
            .spaces()
            .rename({ canvasId, title: body.data.title });
          if (!renamed.ok)
            return reply
              .code(
                renamed.reason === 'not-found'
                  ? 404
                  : renamed.reason === 'world-forbidden'
                    ? 403
                    : 409,
              )
              .send({
                code:
                  renamed.reason === 'title-conflict'
                    ? 'CANVAS_TITLE_CONFLICT'
                    : 'SPACE_RENAME_REJECTED',
                message: 'Unable to rename this Space',
              });
          const record = {
            ...renamed.record,
            version: current.version + 1,
            updatedAt: Date.now(),
          };
          const written = await handle.write({
            expectedVersion: current.version,
            nextRecord: record,
            nodeMutations: [],
          });
          if (!written.ok)
            throw new Error(
              `Space rename metadata write failed: ${written.reason}`,
            );
          // The rename advances the version without changing a node, so it
          // is published as the update that takes pages from the previous
          // version to this one — they stay in step and show the new title
          // instead of loading the Space again.
          publishCanvasUpdate(canvasId, {
            type: 'update',
            data: {
              fromVersion: current.version,
              toVersion: record.version,
              deltas: [],
              pendingEffects: {
                mutatedNodeIds: [],
                deletedNodeIds: [],
                contentEditedNodeIds: [],
                deferredFitFrameIds: [],
              },
              title: record.title,
            },
          });
          return reply.send({
            title: record.title,
            updatedAt: record.updatedAt,
          });
        });
      } catch (error) {
        request.log.error({ err: error, canvasId }, 'Space rename failed');
        return reply.code(500).send({
          code: 'SPACE_RENAME_FAILED',
          message:
            'Unable to confirm the Space rename. Refresh before retrying.',
        });
      } finally {
        lease.release();
      }
    },
  );
}
