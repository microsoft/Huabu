// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createId, type CanvasNodeId } from '@huabu/shared';
import { nodeRevisionOf } from '@huabu/shared/canvas-engine';

import { agenetes } from './agenetes/drivers.js';
import { buildHuabuPiWorkloadSpec } from './agenetes/pi-driver.js';
import { ConversationTitleConflictError } from './conversation-title-node-store.js';
import {
  ConversationTitleService,
  CONVERSATION_TITLE_METADATA_KEY,
  conversationTitleService,
} from './conversation-title.service.js';
import {
  executeOnServer,
  hydrateCanvasNodes,
} from '../canvas/canvas-executor.js';
import { subscribeCanvasUpdates } from '../canvas/canvas-sync.js';
import { PreprocessDispatcher } from '../preprocessing/dispatcher.js';
import { ProviderManager } from '../preprocessing/provider-manager.js';
import { createSpace, space } from '../storage/index.js';
import {
  forEachProductProfile,
  mountTestWorkspace,
  type MountedTestStorage,
} from '../storage/testing.js';
import { canvasAcpNamespace } from '../workspace/paths.js';

import type { CanvasNode } from '@huabu/shared/canvas-engine';
import type { MockInstance } from 'vitest';

forEachProductProfile((profile, label) => {
  describe(`Unified conversation naming (${label})`, () => {
    let mounted: MountedTestStorage;
    let canvasId: string;
    let threadId: string;
    let nodeId: CanvasNodeId;
    let service: ConversationTitleService;
    let generate: MockInstance<ProviderManager['generateContentMeta']>;
    beforeEach(async () => {
      mounted = await mountTestWorkspace(profile, 'unified-titles-');
      canvasId = createId('canvas');
      threadId = createId('thread');
      nodeId = createId('node');
      await createSpace(canvasId, 'Titles');
      service = new ConversationTitleService();
      generate = vi
        .spyOn(ProviderManager.prototype, 'generateContentMeta')
        .mockResolvedValue({ label: 'Unused utility title' });
    });
    afterEach(async () => {
      await agenetes.close(threadId);
      vi.restoreAllMocks();
      await mounted.close();
    });
    async function realize() {
      return await agenetes.create(
        buildHuabuPiWorkloadSpec({
          kind: 'internal',
          workloadType: 'Deployment',
          threadId,
          namespace: canvasAcpNamespace(canvasId),
          canvasId,
          systemPrompt: 'Test',
          toolNames: [],
          initialMessages: [],
          maxIterations: 1,
          toolExecution: 'sequential',
        }),
      );
    }
    async function create(data: Record<string, unknown> = {}) {
      await executeOnServer({
        canvasId,
        originator: { source: 'ui' },
        commands: [
          {
            type: 'CREATE_NODES',
            nodes: [
              {
                id: nodeId,
                nodeType: 'question',
                position: { x: 0, y: 0 },
                data: {
                  threadId,
                  agentBinding: { kind: 'internal' },
                  content: 'First user prompt',
                  label: 'Question',
                  labelSource: 'auto',
                  ...data,
                },
              },
            ],
          },
        ],
      });
    }
    async function current() {
      const handle = space(canvasId);
      const canvas = await handle.read();
      const node = hydrateCanvasNodes(
        await handle.nodes.list(),
        canvas?.state.nodes as CanvasNode[],
      ).find((node) => node.id === nodeId);
      if (!node) throw new Error(`Expected Question node ${nodeId}`);
      return node;
    }
    async function rename(
      labelSource: 'user' | 'agent',
      label = 'Explicit name',
    ) {
      await executeOnServer({
        canvasId,
        originator: { source: 'ui' },
        commands: [
          {
            type: 'MERGE_NODE_DATA',
            patches: [{ nodeId, patch: { label, labelSource } }],
          },
        ],
      });
    }
    async function notify(title: string) {
      let finished = false;
      vi.spyOn(agenetes, 'notifications').mockImplementationOnce(
        async function* () {
          yield { sessionInfo: { title, updatedAt: null } };
          finished = true;
        },
      );
      service.subscribe(canvasId, threadId);
      await vi.waitFor(() => expect(finished).toBe(true));
    }

    it('preprocess establishes deterministic fallback without calling ProviderManager or realizing a thread', async () => {
      await create();
      const createHandle = vi.spyOn(agenetes, 'create');
      const dispatcher = new PreprocessDispatcher();
      const request = {
        canvasId,
        nodeId,
        nodeType: 'question' as const,
        snapshot: {
          content: 'First user prompt',
          title: 'Question',
          labelSource: 'auto',
        },
      };
      expect((await dispatcher.preprocess(request)).patch).toEqual({});
      expect((await current()).data.label).toBe('First user prompt');
      await conversationTitleService.start(
        canvasId,
        threadId,
        'First user prompt',
      );
      expect(createHandle).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect(
        await agenetes.record(canvasAcpNamespace(canvasId), threadId),
      ).toBeUndefined();
      const before = (await space(canvasId).read())?.version;
      await dispatcher.preprocess(request);
      expect((await space(canvasId).read())?.version).toBe(before);
      await mounted.reopen();
      expect(await service.get(canvasId, threadId)).toEqual({
        title: 'First user prompt',
        source: 'fallback',
      });
    });

    it('start persists fallback and setAgentTitle publishes agentNodeProjection + nodeContentRevisions', async () => {
      await create();
      const events = vi.fn();
      const unsubscribe = subscribeCanvasUpdates(canvasId, events);
      try {
        await service.start(canvasId, threadId, 'First user prompt');
        expect((await current()).data.label).toBe('First user prompt');
        expect(generate).not.toHaveBeenCalled();
        const result = await service.setAgentTitle(
          canvasId,
          threadId,
          'Agent refined topic',
        );
        expect(result).toEqual({
          exists: true,
          title: { title: 'Agent refined topic', source: 'agent' },
          updated: true,
        });
        expect((await current()).data.label).toBe('Agent refined topic');
        expect(events).toHaveBeenCalledTimes(2);
        expect(events.mock.calls[1][0].data.agentNodeProjection).toBe(true);
        const stored = await space(canvasId).nodes.read(nodeId);
        expect(events.mock.calls[1][0].data.nodeContentRevisions).toEqual({
          [nodeId]: nodeRevisionOf(stored?.record ?? {}),
        });
      } finally {
        unsubscribe();
      }
    });

    it('protects user node renames strictly while allowing agent-owned nodes to retitle on topic drift', async () => {
      await create();
      await rename('agent', 'Initial agent label');
      await notify('Late ACP');
      expect((await current()).data.label).toBe('Initial agent label');
      expect(await service.get(canvasId, threadId)).toEqual({
        title: 'Initial agent label',
        source: 'agent',
      });
      expect(
        await service.setAgentTitle(canvasId, threadId, 'Drifted agent label'),
      ).toEqual({
        exists: true,
        title: { title: 'Drifted agent label', source: 'agent' },
        updated: true,
      });
      expect((await current()).data.label).toBe('Drifted agent label');

      await rename('user', 'Explicit user label');
      expect(
        await service.setAgentTitle(
          canvasId,
          threadId,
          'Blocked agent overwrite',
        ),
      ).toEqual({
        exists: true,
        title: { title: 'Explicit user label', source: 'user' },
        updated: false,
        reason: 'user_title_protected',
      });
      await notify('Late ACP');
      expect((await current()).data.label).toBe('Explicit user label');
      expect(await service.get(canvasId, threadId)).toEqual({
        title: 'Explicit user label',
        source: 'user',
      });
    });

    it('retains valid ACP, filters multiline updates, and lets setAgentTitle outrank ACP', async () => {
      await create();
      await realize();
      await service.initialize(canvasId, threadId, 'First user prompt');
      await notify('ACP title');
      await notify('Bad\nACP');
      expect(await service.get(canvasId, threadId)).toEqual({
        title: 'ACP title',
        source: 'acp',
      });
      const version = (await space(canvasId).read())?.version;
      await notify('ACP title');
      expect((await space(canvasId).read())?.version).toBe(version);
      await service.setAgentTitle(canvasId, threadId, 'Agent topic');
      await notify('Late ACP');
      expect(await service.get(canvasId, threadId)).toEqual({
        title: 'Agent topic',
        source: 'agent',
      });
      expect(
        (await agenetes.record(canvasAcpNamespace(canvasId), threadId))
          ?.hostMetadata,
      ).toBeUndefined();
    });

    it.each(['fallback', 'acp', 'agent', 'generated', 'user'] as const)(
      'transfers %s Chat authority at conversion and preserves priority rules',
      async (source) => {
        await realize();
        await agenetes.updateHostMetadata(
          canvasAcpNamespace(canvasId),
          threadId,
          {
            [CONVERSATION_TITLE_METADATA_KEY]: {
              title: 'Latest backend title',
              source,
            },
          },
        );
        await create({ label: 'Stale frontend title' });
        expect((await current()).data.label).toBe('Latest backend title');
        expect((await service.get(canvasId, threadId)).source).toBe(
          source === 'generated' ? 'agent' : source,
        );
        const drift = await service.setAgentTitle(
          canvasId,
          threadId,
          'Post-conversion agent title',
        );
        if (source === 'user') {
          expect(drift).toEqual({
            exists: true,
            title: { title: 'Latest backend title', source: 'user' },
            updated: false,
            reason: 'user_title_protected',
          });
        } else {
          expect(drift).toEqual({
            exists: true,
            title: { title: 'Post-conversion agent title', source: 'agent' },
            updated: true,
          });
          expect((await current()).data.label).toBe(
            'Post-conversion agent title',
          );
        }
        await service.setUserTitle(
          canvasId,
          threadId,
          'Manual after conversion',
        );
        expect((await current()).data.labelSource).toBe('user');
        expect(await service.get(canvasId, threadId)).toEqual({
          title: 'Manual after conversion',
          source: 'user',
        });
      },
    );

    it.each([
      { source: 'fallback', collision: false },
      { source: 'fallback', collision: true },
      { source: 'acp', collision: false },
      { source: 'acp', collision: true },
    ] as const)(
      'preserves punctuation in passive $source titles with collision=$collision across repeated writes and reload',
      async ({ source, collision }) => {
        const title = 'Plan: next steps?';
        await create({ content: title });
        if (collision) {
          await executeOnServer({
            canvasId,
            originator: { source: 'ui' },
            commands: [
              {
                type: 'CREATE_NODES',
                nodes: [
                  {
                    nodeType: 'note',
                    position: { x: 300, y: 0 },
                    data: { label: 'Plan_ next steps_' },
                  },
                ],
              },
            ],
          });
        }
        const synchronize = () =>
          source === 'fallback'
            ? service.ensureFallback(canvasId, threadId, title)
            : notify(title);
        await synchronize();
        const expected = collision ? `${title} (2)` : title;
        expect((await current()).data.label).toBe(expected);
        expect(await service.get(canvasId, threadId)).toEqual({
          title: expected,
          source,
        });
        const version = (await space(canvasId).read())?.version;
        await synchronize();
        expect((await space(canvasId).read())?.version).toBe(version);
        await mounted.reopen();
        expect((await current()).data.label).toBe(expected);
        expect(await service.get(canvasId, threadId)).toEqual({
          title: expected,
          source,
        });
      },
    );

    it.each(['agent', 'user'] as const)(
      'throws ConversationTitleConflictError on explicit %s title collision without mutating the Question node',
      async (source) => {
        await create();
        await service.ensureFallback(canvasId, threadId, 'First user prompt');
        await executeOnServer({
          canvasId,
          originator: { source: 'ui' },
          commands: [
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  nodeType: 'note',
                  position: { x: 300, y: 0 },
                  data: { label: 'Taken_ topic_' },
                },
              ],
            },
          ],
        });
        const beforeVersion = (await space(canvasId).read())?.version;
        await expect(
          source === 'agent'
            ? service.setAgentTitle(canvasId, threadId, 'Taken: topic?')
            : service.setUserTitle(canvasId, threadId, 'Taken: topic?'),
        ).rejects.toBeInstanceOf(ConversationTitleConflictError);
        expect((await current()).data.label).toBe('First user prompt');
        expect((await space(canvasId).read())?.version).toBe(beforeVersion);
      },
    );
  });
});
