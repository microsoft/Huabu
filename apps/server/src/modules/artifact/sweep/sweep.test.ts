// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createId } from '@huabu/shared';

import { createMentionScanner } from './mentions.js';
import { sweepWorkspace, type SweepOptions } from './sweep.js';
import {
  conversationEventLogStore,
  conversationThreadStore,
  conversationTurnStore,
} from '../../agent/agenetes/conversation-stores.js';
import { createChatSubmission } from '../../agent/agenetes/handle.js';
import {
  conversationStamps,
  feedConversationMentions,
} from '../../agent/conversation/artifact-mentions.js';
import {
  findStaleConversations,
  removeStaleConversation,
} from '../../agent/conversation/stale-conversations.js';
import { InboxStore } from '../../agent/inbox-store.js';
import { feedDispatchMentions } from '../../agent/space-assistant/dispatch-mentions.js';
import { dispatchStore } from '../../agent/space-assistant/dispatch-store.js';
import { routerThreadIdFor } from '../../agent/space-assistant/router-thread-id.js';
import {
  acquireAgentSessionControl,
  acquireAgentTurn,
} from '../../agent/turn-lease.js';
import { diskSpaceDispatchesPath } from '../../storage/backends/disk/data-dir.js';
import {
  SPACE_MEMORY_BLOB_NAME,
  agentExecutionDatabase,
  createSpace,
  space,
} from '../../storage/index.js';
import {
  forEachProductProfile,
  mountTestWorkspace,
  type MountedTestStorage,
} from '../../storage/testing.js';
import {
  canvasAcpNamespace,
  hasWorkspaceSettingDirectory,
} from '../../workspace/paths.js';
import { getWorkspaceHandle } from '../../workspace.js';

import type { ThreadRecord } from '@agenetes/agenetes';
import type { CanvasChangeRecord } from '@huabu/shared/canvas-engine';

const DAY = 24 * 60 * 60 * 1000;
const CONVERSATIONS = {
  mentions: feedConversationMentions,
  stamps: conversationStamps,
  stale: findStaleConversations,
  remove: removeStaleConversation,
  queued: feedDispatchMentions,
};
const UNUSED_AGE_MS = 14 * DAY;
const HOLD_MS = 3 * DAY;

const png = (label: string) =>
  `artifact-${label}-0000-4000-8000-000000000000.png`;

/** One artifact per way of being, or not being, in use. */
const FILE = {
  nodeSrc: png('nodesrc0'),
  nodeCover: png('nodecovr'),
  inBody: png('inbody00'),
  otherSpace: png('otherspc'),
  sent: png('sent0000'),
  replyText: png('replytxt'),
  liveTurn: png('liveturn'),
  pendingReview: png('pendingr'),
  memory: png('memory00'),
  page: 'artifact-page0000-0000-4000-8000-000000000000.html',
  pageImage: png('pageimg0'),
  bigPage: 'artifact-bigpage0-0000-4000-8000-000000000000.html',
  bigPageImage: png('bigpgimg'),
  snapshot: 'artifact-snapshot-0000-4000-8000-000000000000.mhtml',
  snapshotImage: png('snapimg0'),
  liveReply: png('liverply'),
  toolOnly: png('toolonly'),
  thinkingOnly: png('thinking'),
  orphan: png('orphan00'),
} as const;

const USED = [
  FILE.nodeSrc,
  FILE.nodeCover,
  FILE.inBody,
  FILE.otherSpace,
  FILE.sent,
  FILE.replyText,
  FILE.liveTurn,
  FILE.pendingReview,
  FILE.memory,
  FILE.page,
  FILE.pageImage,
  FILE.bigPage,
  FILE.bigPageImage,
  FILE.snapshot,
  FILE.snapshotImage,
  FILE.liveReply,
];
/** Unused and old, but not named by the Server: never set aside. */
const FOREIGN = 'frame-12.png';

/** The body each artifact is written with: its own name, unless it is a page. */
function bodyOf(name: string): Buffer {
  if (name === FILE.page) return Buffer.from(`<img src="${FILE.pageImage}">`);
  if (name === FILE.bigPage) {
    // The cited name straddles the boundary between two stream chunks.
    const tag = `<img src="${FILE.bigPageImage}">`;
    return Buffer.from('x'.repeat(64 * 1024 - 30) + tag + 'y'.repeat(1000));
  }
  if (name === FILE.snapshot) {
    // Quoted-printable text breaks long lines with `=`, here inside the name.
    const half = Math.floor(FILE.snapshotImage.length / 2);
    return Buffer.from(
      `Content-Transfer-Encoding: quoted-printable\r\n\r\n<img src=3D"${FILE.snapshotImage.slice(0, half)}=\r\n${FILE.snapshotImage.slice(half)}">`,
    );
  }
  return Buffer.from(name);
}
const UNUSED = [FILE.toolOnly, FILE.thinkingOnly, FILE.orphan];

function threadRecord(canvasId: string, threadId: string): ThreadRecord {
  return {
    driverSchemaVersion: 1,
    spec: {
      kind: 'test',
      workloadType: 'Deployment',
      threadId,
      namespace: { name: canvasId },
      spec: {},
    },
    state: { driverState: {} },
  } as unknown as ThreadRecord;
}

const names = async (canvasId: string, area: 'artifacts' | 'held') =>
  (await space(canvasId)[area].list()).map((blob) => blob.name).sort();

forEachProductProfile((profile, label) => {
  describe(`artifact sweep (${label})`, () => {
    let mounted: MountedTestStorage;
    let canvasId: string;
    let otherCanvasId: string;
    const threadId = 'thread-sweep-1';

    /** A pass as if `days` had gone by since the files were written. */
    const sweep = (days: number, mode: SweepOptions['mode'] = 'on') =>
      sweepWorkspace(CONVERSATIONS, {
        mode,
        unusedAgeMs: UNUSED_AGE_MS,
        holdMs: HOLD_MS,
        now: () => Date.now() + days * DAY,
      });

    async function writeNodes(
      id: string,
      nodes: readonly {
        id: string;
        type: string;
        data?: Record<string, unknown>;
        record: Record<string, unknown>;
      }[],
    ): Promise<void> {
      const current = await space(id).read();
      if (!current) throw new Error('Space is missing');
      const result = await space(id).write({
        expectedVersion: current.version,
        nextRecord: {
          ...current,
          version: current.version + 1,
          state: {
            nodes: [
              ...current.state.nodes,
              ...nodes.map((node) => ({
                id: node.id,
                type: node.type,
                position: { x: 0, y: 0 },
                data: node.data ?? {},
              })),
            ],
            edges: current.state.edges,
          },
        },
        nodeMutations: nodes.map((node) => ({
          kind: 'put' as const,
          nodeId: node.id,
          record: {
            nodeId: node.id,
            type: node.type,
            label: node.id,
            content: '',
            ...node.record,
          },
          authoritativeInsert: true,
        })),
      });
      if (!result.ok) throw new Error('Space write was refused');
    }

    beforeEach(async () => {
      mounted = await mountTestWorkspace(profile, 'artifact-sweep-');
      canvasId = createId('canvas');
      otherCanvasId = createId('canvas');
      for (const [id, title] of [
        [canvasId, 'Sweep'],
        [otherCanvasId, 'Other'],
      ] as const) {
        const created = await createSpace(id, title);
        if (!created.ok) throw new Error('Space creation failed');
      }

      const { artifacts, memory } = space(canvasId);
      for (const name of [...USED, ...UNUSED, FOREIGN])
        await artifacts.put(name, bodyOf(name));
      await memory.put(
        SPACE_MEMORY_BLOB_NAME,
        Buffer.from(`The chart is ${FILE.memory}.`),
      );

      await writeNodes(canvasId, [
        { id: 'node-image', type: 'image', record: { src: FILE.nodeSrc } },
        {
          id: 'node-video',
          type: 'video',
          data: { coverUrl: FILE.nodeCover },
          record: {},
        },
        {
          id: 'node-note',
          type: 'note',
          record: { content: `Intro\n![](${FILE.inBody})` },
        },
        { id: 'node-web', type: 'web', record: { src: FILE.page } },
        { id: 'node-web-big', type: 'web', record: { src: FILE.bigPage } },
        {
          id: 'node-web-snapshot',
          type: 'web',
          record: { src: 'https://example.com', mhtmlArtifact: FILE.snapshot },
        },
        {
          id: 'node-agent',
          type: 'question',
          data: { threadId },
          record: {},
        },
      ]);
      // A node of another Space citing this Space's file by URL.
      await writeNodes(otherCanvasId, [
        {
          id: 'node-borrowed',
          type: 'image',
          record: {
            src: `/api/canvas/${canvasId}/artifact/${FILE.otherSpace}`,
          },
        },
      ]);

      const namespace = canvasAcpNamespace(canvasId);
      await conversationThreadStore.upsert(
        namespace,
        threadId,
        threadRecord(canvasId, threadId),
      );
      await conversationTurnStore.append(namespace, threadId, {
        turn: {
          request: createChatSubmission({
            user: {
              content: 'look at this',
              attachments: [{ url: FILE.sent, source: 'upload' }],
            },
          } as never),
          transcript: [
            {
              type: 'thinking',
              data: { content: `maybe ${FILE.thinkingOnly}` },
            },
            {
              type: 'tool_call',
              data: {
                toolCallId: 'call-1',
                title: 'write',
                rawInput: { path: FILE.toolOnly },
                rawOutput: `wrote ${FILE.toolOnly}`,
              },
            },
            { type: 'text', data: { content: `Saved as\n${FILE.replyText}` } },
          ],
        },
        seqStart: 1,
        seqEnd: 1,
      } as never);
      // The folded turn's own event, so the next one comes after its fence.
      await conversationEventLogStore.append(namespace, threadId, {
        type: 'end',
        data: {},
      });
      // A turn still running: recorded as events, not yet folded.
      await conversationEventLogStore.appendTurnStart(
        namespace,
        threadId,
        createChatSubmission({
          user: {
            content: 'and this one',
            attachments: [{ url: FILE.liveTurn, source: 'upload' }],
          },
        } as never) as never,
      );
      // Its reply so far, with the name split around a tool-call update.
      const half = Math.floor(FILE.liveReply.length / 2);
      for (const event of [
        {
          type: 'text_delta',
          data: { content: `see ${FILE.liveReply.slice(0, half)}` },
        },
        { type: 'tool_call_update', data: { toolCallId: 'call-2' } },
        { type: 'text_delta', data: { content: FILE.liveReply.slice(half) } },
      ])
        await conversationEventLogStore.append(
          namespace,
          threadId,
          event as never,
        );
      await space(canvasId).changes.append(threadId, [
        {
          id: 'change-1',
          kind: 'delete',
          label: 'Deleted: an image',
          nodeId: 'node-removed',
          revertDeltas: [
            {
              type: 'INSERT_NODE',
              node: {
                id: 'node-removed',
                type: 'image',
                position: { x: 0, y: 0 },
                data: { label: 'Chart', src: FILE.pendingReview },
              },
            },
          ],
        } as unknown as CanvasChangeRecord,
      ]);
    });

    afterEach(async () => {
      await mounted?.close();
    });

    it('leaves a file alone until it is old enough', async () => {
      const report = await sweep(13);

      expect(await names(canvasId, 'held')).toEqual([]);
      expect(report.recent.count).toBe(UNUSED.length + 1);
      expect(report.setAside.count).toBe(0);
      expect(report.artifacts.count).toBe(USED.length + UNUSED.length + 1);
    });

    it('only reports in report mode', async () => {
      const report = await sweep(15, 'report');

      expect(report.setAside.count).toBe(UNUSED.length);
      expect(await names(canvasId, 'held')).toEqual([]);
      expect(await names(canvasId, 'artifacts')).toEqual(
        [...USED, ...UNUSED, FOREIGN].sort(),
      );
    });

    it('sets aside what nothing uses and keeps the rest', async () => {
      const report = await sweep(15);

      expect(await names(canvasId, 'held')).toEqual([...UNUSED].sort());
      expect(await names(canvasId, 'artifacts')).toEqual(
        [...USED, FOREIGN].sort(),
      );
      expect(report.setAside.count).toBe(UNUSED.length);
      // Not a name the Server gives: left where it is, however unused.
      expect(report.foreign.count).toBe(1);
      // The bytes moved with the name.
      expect(await space(canvasId).held.read(FILE.orphan)).toEqual(
        Buffer.from(FILE.orphan),
      );
    });

    it('puts a set-aside file back once something names it again', async () => {
      await sweep(15);
      await writeNodes(canvasId, [
        { id: 'node-again', type: 'image', record: { src: FILE.orphan } },
      ]);

      // A day after the files were set aside.
      const report = await sweep(1);

      expect(report.restored.count).toBe(1);
      expect(report.waiting.count).toBe(UNUSED.length - 1);
      expect(await names(canvasId, 'held')).toEqual(
        UNUSED.filter((name) => name !== FILE.orphan).sort(),
      );
      expect(await names(canvasId, 'artifacts')).toEqual(
        [...USED, FOREIGN, FILE.orphan].sort(),
      );
      expect(await space(canvasId).artifacts.read(FILE.orphan)).toEqual(
        Buffer.from(FILE.orphan),
      );
    });

    it('drops the copy in held when the file is back in artifacts', async () => {
      await sweep(15);
      // What a pass that stopped half way leaves: the file in both areas.
      await space(canvasId).artifacts.put(FILE.orphan, Buffer.from('newer'));
      await writeNodes(canvasId, [
        { id: 'node-again', type: 'image', record: { src: FILE.orphan } },
      ]);

      await sweep(1);

      expect(await names(canvasId, 'held')).not.toContain(FILE.orphan);
      expect(await space(canvasId).artifacts.read(FILE.orphan)).toEqual(
        Buffer.from('newer'),
      );
    });

    it('does not delete an expired file that is named again', async () => {
      await sweep(15);
      await writeNodes(canvasId, [
        { id: 'node-again', type: 'image', record: { src: FILE.orphan } },
      ]);

      // Past the hold: named again, so put back rather than deleted.
      const report = await sweep(4);

      expect(report.deleted.count).toBe(UNUSED.length - 1);
      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('deletes a file that waited out the hold', async () => {
      await sweep(15);

      // Set aside "now"; two days later it is still waiting.
      expect((await sweep(2)).waiting.count).toBe(UNUSED.length);
      expect(await names(canvasId, 'held')).toEqual([...UNUSED].sort());

      const report = await sweep(4);

      expect(report.deleted.count).toBe(UNUSED.length);
      expect(await names(canvasId, 'held')).toEqual([]);
      expect(await names(canvasId, 'artifacts')).toEqual(
        [...USED, FOREIGN].sort(),
      );
    });

    it('sets nothing aside when a node file lost its header', async () => {
      const tree = space(canvasId).diskTree;
      // Only a backend that keeps node contents in files a person can edit.
      if (!tree) return;
      const nodesDir = path.join(tree.directory(), 'nodes');
      const file = readdirSync(nodesDir).find((name) =>
        readFileSync(path.join(nodesDir, name), 'utf8').includes(FILE.nodeSrc),
      );
      if (!file) throw new Error('Expected the image node to have a file');
      // A header that no longer parses: the file reads back without `src`.
      writeFileSync(
        path.join(nodesDir, file),
        `---\nid: node-image\ntype: image\nsrc: [${FILE.nodeSrc}\n---\n`,
      );

      const report = await sweep(15);

      expect(report.skippedSpaces).toBe(1);
      expect(report.setAside.count).toBe(0);
      expect(await names(canvasId, 'held')).toEqual([]);
      expect(await space(canvasId).artifacts.head(FILE.nodeSrc)).not.toBeNull();
    });

    it('sets nothing aside when a node file is gone', async () => {
      const tree = space(canvasId).diskTree;
      if (!tree) return;
      const nodesDir = path.join(tree.directory(), 'nodes');
      const file = readdirSync(nodesDir).find((name) =>
        readFileSync(path.join(nodesDir, name), 'utf8').includes(FILE.nodeSrc),
      );
      if (!file) throw new Error('Expected the image node to have a file');
      rmSync(path.join(nodesDir, file));

      const report = await sweep(15);

      expect(report.skippedSpaces).toBe(1);
      expect(report.setAside.count).toBe(0);
      expect(await names(canvasId, 'held')).toEqual([]);
    });

    it('sets nothing aside in a Space while another does not line up', async () => {
      const tree = space(canvasId).diskTree;
      if (!tree) return;
      const stray = png('otherspace');
      await space(otherCanvasId).artifacts.put(stray, Buffer.from(stray));
      const nodesDir = path.join(tree.directory(), 'nodes');
      const file = readdirSync(nodesDir).find((name) =>
        readFileSync(path.join(nodesDir, name), 'utf8').includes(FILE.nodeSrc),
      );
      if (!file) throw new Error('Expected the image node to have a file');
      rmSync(path.join(nodesDir, file));

      const report = await sweep(15);

      expect(report.setAside.count).toBe(0);
      expect(await names(otherCanvasId, 'held')).toEqual([]);
      expect(await space(otherCanvasId).artifacts.head(stray)).not.toBeNull();
    });

    it('changes nothing when a conversation cannot be read', async () => {
      await expect(
        sweepWorkspace(
          {
            ...CONVERSATIONS,
            mentions: async () => {
              throw new Error('conversation store unavailable');
            },
          },
          {
            mode: 'on',
            unusedAgeMs: UNUSED_AGE_MS,
            holdMs: HOLD_MS,
            now: () => Date.now() + 15 * DAY,
          },
        ),
      ).rejects.toThrow('conversation store unavailable');

      expect(await names(canvasId, 'held')).toEqual([]);
      expect(await names(canvasId, 'artifacts')).toEqual(
        [...USED, ...UNUSED, FOREIGN].sort(),
      );
    });

    /** Conversations that run `action` once, as the pass starts judging. */
    const meanwhile = (action: () => Promise<void>, onCall = 1) => {
      let calls = 0;
      return {
        ...CONVERSATIONS,
        stamps: async (id: string, options?: { signal?: AbortSignal }) => {
          calls += 1;
          if (calls === onCall) await action();
          return conversationStamps(id, options);
        },
      };
    };
    const sweepWith = (conversations: typeof CONVERSATIONS, days = 15) =>
      sweepWorkspace(conversations, {
        mode: 'on',
        unusedAgeMs: UNUSED_AGE_MS,
        holdMs: HOLD_MS,
        now: () => Date.now() + days * DAY,
      });

    async function enqueueArtifactReference(
      status = 'pending',
      targetCanvasId = otherCanvasId,
      targetThreadId = 'thread-paused',
    ) {
      const store = new InboxStore();
      await store.enqueue(
        targetCanvasId,
        'waiting-reference',
        {
          schemaVersion: 1,
          principalId: null,
          requestId: 'waiting-reference',
          canvasId: targetCanvasId,
          threadId: targetThreadId,
          content: 'Use the captured attachment',
          mode: 'operate',
          envelope: {
            user: {
              text: 'Use the captured attachment',
              attachments: [
                {
                  type: 'text',
                  source: 'upload',
                  content: `/api/canvas/${canvasId}/artifact/${FILE.orphan}`,
                },
              ],
            },
            skills: { invokedIds: [], resolved: [] },
            focus: {
              selection: {
                refs: [],
                selectedIds: [],
                imageAttachments: [],
                snapshotAttachments: [],
              },
            },
          },
        },
        'rfs',
      );
      await store.state(targetCanvasId, 'waiting-reference', status);
      await store.pause(targetCanvasId, targetThreadId, true);
    }

    it.each(['pending', 'dispatching', 'uncertain', 'failed'])(
      'keeps artifacts referenced only by a %s Inbox envelope',
      async (status) => {
        await enqueueArtifactReference(status);
        await sweep(15);
        expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
        expect(await names(canvasId, 'held')).not.toContain(FILE.orphan);
      },
    );

    it('hands accepted input references to canonical Tier 1 without losing cross-Space artifacts', async () => {
      await enqueueArtifactReference('dispatching');
      const store = new InboxStore();
      const message = await store.get(
        otherCanvasId,
        'thread-paused',
        'waiting-reference',
      );
      if (!message) throw new Error('Missing admitted artifact reference');
      const namespace = canvasAcpNamespace(otherCanvasId);
      await conversationThreadStore.upsert(
        namespace,
        message.threadId,
        threadRecord(otherCanvasId, message.threadId),
      );
      await conversationEventLogStore.appendTurnStart(
        namespace,
        message.threadId,
        createChatSubmission(message.payload.envelope),
      );
      await store.state(otherCanvasId, message.id, 'accepted');
      expect(await store.retainedPayloads(otherCanvasId)).toEqual([
        { threadId: message.threadId },
      ]);
      await sweep(15);
      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
      expect(await names(canvasId, 'held')).not.toContain(FILE.orphan);
    });

    it('rechecks Inbox references admitted after the initial scan before removing artifact bytes', async () => {
      await sweepWith(meanwhile(() => enqueueArtifactReference('uncertain')));
      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
      expect(await names(canvasId, 'held')).not.toContain(FILE.orphan);
    });

    async function scheduleArtifactReference(
      enabled: boolean,
      targetCanvasId = otherCanvasId,
      targetThreadId = 'thread-paused',
    ) {
      await new InboxStore().saveAutomation(
        targetCanvasId,
        {
          schemaVersion: 1,
          id: '00000000-0000-4000-8000-000000000002',
          name: 'Future reference',
          type: 'scheduled-message',
          enabled,
          config: {
            targetThreadId,
            message: `Use /api/canvas/${canvasId}/artifact/${FILE.orphan}`,
            schedule: { kind: 'once', at: '2099-01-01T00:00:00Z' },
          },
        },
        null,
      );
    }

    it.each([true, false])(
      'keeps artifacts referenced only by an Automation with enabled=%s',
      async (enabled) => {
        await scheduleArtifactReference(enabled);
        await sweep(15);
        expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
        expect(await names(canvasId, 'held')).not.toContain(FILE.orphan);
      },
    );

    it('rechecks Automation references saved after the initial scan before removing artifact bytes', async () => {
      await sweepWith(meanwhile(() => scheduleArtifactReference(true)));
      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
      expect(await names(canvasId, 'held')).not.toContain(FILE.orphan);
    });

    it('keeps a file a node started using after the Spaces were read', async () => {
      const report = await sweepWith(
        meanwhile(() =>
          writeNodes(otherCanvasId, [
            {
              id: 'node-late',
              type: 'image',
              record: {
                src: `/api/canvas/${canvasId}/artifact/${FILE.orphan}`,
              },
            },
          ]),
        ),
      );

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
      expect(await names(canvasId, 'held')).toEqual(
        UNUSED.filter((name) => name !== FILE.orphan).sort(),
      );
      expect(report.setAside.count).toBe(UNUSED.length - 1);
    });

    it('keeps the new bytes of a file written again while it was being set aside', async () => {
      // Once for the world of no Space, once per Space, then the first
      // look that decides: the copies are made by then.
      const deciding = 4;
      const report = await sweepWith(
        meanwhile(
          () =>
            space(canvasId)
              .artifacts.put(FILE.orphan, Buffer.from('replaced'))
              .then(() => undefined),
          deciding,
        ),
      );

      expect(await space(canvasId).artifacts.read(FILE.orphan)).toEqual(
        Buffer.from('replaced'),
      );
      expect(await names(canvasId, 'held')).not.toContain(FILE.orphan);
      expect(report.setAside.count).toBe(UNUSED.length - 1);
    });

    it('keeps a file a conversation named after it was read', async () => {
      const report = await sweepWith(
        meanwhile(async () => {
          await conversationEventLogStore.appendTurnStart(
            canvasAcpNamespace(canvasId),
            threadId,
            createChatSubmission({
              user: {
                content: 'use the old one',
                attachments: [{ url: FILE.orphan, source: 'upload' }],
              },
            } as never) as never,
          );
        }),
      );

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
      expect(report.setAside.count).toBe(UNUSED.length - 1);
    });

    it('keeps a file named by a change that appeared after the Spaces were read', async () => {
      await sweepWith(
        meanwhile(async () => {
          await space(canvasId).changes.append(threadId, [
            {
              id: 'change-late',
              kind: 'delete',
              label: 'Deleted: an image',
              nodeId: 'node-late',
              revertDeltas: [
                {
                  type: 'INSERT_NODE',
                  node: {
                    id: 'node-late',
                    type: 'image',
                    position: { x: 0, y: 0 },
                    data: { label: 'Late', src: FILE.orphan },
                  },
                },
              ],
            } as unknown as CanvasChangeRecord,
          ]);
        }),
      );

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('sets nothing aside when a Space appeared after the Spaces were listed', async () => {
      const report = await sweepWith(
        meanwhile(async () => {
          const created = await createSpace(createId('canvas'), 'Late');
          if (!created.ok) throw new Error('Space creation failed');
        }),
      );

      expect(report.setAside.count).toBe(0);
      expect(await names(canvasId, 'held')).toEqual([]);
      expect(await names(canvasId, 'artifacts')).toEqual(
        [...USED, ...UNUSED, FOREIGN].sort(),
      );
    });

    it('keeps a file a task names', async () => {
      await space(canvasId).tasks.create({
        taskId: 'task-1',
        canvasId,
        goal: `Redraw ${FILE.orphan} every week`,
        defaultRootProfileId: 'profile',
        anchorNodeId: 'node-agent',
        createdAt: Date.now(),
      });

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('keeps a file the Workspace memory names', async () => {
      if (!hasWorkspaceSettingDirectory()) return;
      const setting = path.join(mounted.workspacePath, 'setting');
      mkdirSync(setting, { recursive: true });
      writeFileSync(
        path.join(setting, 'user.md'),
        `My logo is /api/canvas/${canvasId}/artifact/${FILE.orphan}`,
      );

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    describe('an event log with a damaged line', () => {
      /** The log of a thread, or `undefined` when it is not kept as a file. */
      const logOf = (thread: string): string | undefined => {
        const root = canvasAcpNamespace(canvasId).storage?.root;
        return root
          ? path.join(root, 'chat_v2', `${thread}.events.jsonl`)
          : undefined;
      };

      /**
       * A write cut short, followed by the records after it: a line that is
       * not the last and is not JSON, naming `name` where nothing reads it.
       */
      const damage = (thread: string, name: string): boolean => {
        const file = logOf(thread);
        if (!file) return false;
        const [first = '', ...rest] = readFileSync(file, 'utf8').split('\n');
        writeFileSync(
          file,
          [
            first,
            `{"seq":9,"ts":1,"event":{"type":"tool_call","data":"${name}`,
            ...rest,
          ].join('\n'),
        );
        return true;
      };

      it('does not end the pass, and counts every name in the log as in use', async () => {
        if (!damage(threadId, FILE.orphan)) return;

        const report = await sweep(15);

        expect(report.damagedConversations).toBe(1);
        expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
        expect(await names(canvasId, 'held')).toEqual(
          UNUSED.filter((name) => name !== FILE.orphan).sort(),
        );
      });

      it('is counted and kept in report mode too', async () => {
        if (!damage(threadId, FILE.orphan)) return;

        const report = await sweep(15, 'report');

        expect(report.damagedConversations).toBe(1);
        expect(report.setAside.count).toBe(UNUSED.length - 1);
      });

      it('is told of even when every name was already found', async () => {
        if (!damage(threadId, FILE.orphan)) return;
        const damaged: string[] = [];

        await feedConversationMentions(canvasId, createMentionScanner([]), {
          onDamaged: (thread) => damaged.push(thread),
        });

        expect(damaged).toEqual([threadId]);
      });

      it('counts none when no log is damaged', async () => {
        expect((await sweep(15)).damagedConversations).toBe(0);
      });

      it('ends the pass when the log cannot be read at all', async () => {
        const file = logOf(threadId);
        if (!file) return;
        rmSync(file);
        mkdirSync(file);

        await expect(sweep(15)).rejects.toThrow(/Cannot read/);

        expect(await names(canvasId, 'held')).toEqual([]);
      });

      it('keeps a conversation no node owns, whatever its age', async () => {
        const lost = 'thread-sweep-damaged';
        const namespace = canvasAcpNamespace(canvasId);
        await conversationThreadStore.upsert(
          namespace,
          lost,
          threadRecord(canvasId, lost),
        );
        await conversationEventLogStore.appendTurnStart(namespace, lost, null);
        await conversationEventLogStore.append(namespace, lost, {
          type: 'end',
          data: {},
        });
        if (!damage(lost, FILE.orphan)) return;

        const report = await sweep(15);

        expect(report.conversationsRemoved).toBe(0);
        expect(report.damagedConversations).toBe(1);
        expect(
          (await conversationThreadStore.list(namespace)).map(
            (record) => record.spec.threadId,
          ),
        ).toContain(lost);
        expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
      });
    });

    it('keeps the images of a page a node took up after the Spaces were read', async () => {
      const page = 'artifact-latepage-0000-4000-8000-000000000000.html';
      const image = png('lateimg0');
      await space(canvasId).artifacts.put(
        page,
        Buffer.from(`<img src="${image}">`),
      );
      await space(canvasId).artifacts.put(image, Buffer.from(image));

      await sweepWith(
        meanwhile(() =>
          writeNodes(canvasId, [
            { id: 'node-late-page', type: 'web', record: { src: page } },
          ]),
        ),
      );

      expect(await names(canvasId, 'artifacts')).toEqual(
        expect.arrayContaining([page, image]),
      );
      expect(await names(canvasId, 'held')).not.toContain(image);
    });

    it('keeps the images of a page uploaded after the Spaces were listed', async () => {
      const page = 'artifact-newpage0-0000-4000-8000-000000000000.html';
      await sweepWith(
        meanwhile(async () => {
          await space(canvasId).artifacts.put(
            page,
            Buffer.from(`<img src="${FILE.orphan}">`),
          );
          await writeNodes(canvasId, [
            { id: 'node-new-page', type: 'web', record: { src: page } },
          ]);
        }),
      );

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('keeps the images of a page the Server did not name', async () => {
      const page = 'chart.html';
      await space(canvasId).artifacts.put(
        page,
        Buffer.from(`<img src="${FILE.orphan}">`),
      );

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toEqual(
        expect.arrayContaining([page, FILE.orphan]),
      );
    });

    it('stops when a skill holds a link', async () => {
      if (!hasWorkspaceSettingDirectory()) return;
      const skill = path.join(mounted.workspacePath, 'setting', 'skills', 's3');
      mkdirSync(skill, { recursive: true });
      symlinkSync(
        path.join(mounted.workspacePath, 'setting'),
        path.join(skill, 'linked'),
      );

      await expect(sweep(15)).rejects.toThrow(/holds a link/);

      expect(await names(canvasId, 'held')).toEqual([]);
    });

    it('keeps a file a skill resource of any kind names', async () => {
      if (!hasWorkspaceSettingDirectory()) return;
      const skill = path.join(mounted.workspacePath, 'setting', 'skills', 's2');
      mkdirSync(skill, { recursive: true });
      writeFileSync(path.join(skill, 'run.py'), `IMAGE = "${FILE.orphan}"`);

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('keeps a file a long snapshot name encoded across two chunks names', async () => {
      const snapshot = 'artifact-qpchunk0-0000-4000-8000-000000000000.mhtml';
      const encoded = FILE.orphan.replaceAll('-', '=2D');
      // The encoded name straddles the 64 KiB boundary between two chunks.
      const head = 'x'.repeat(64 * 1024 - 20);
      await space(canvasId).artifacts.put(
        snapshot,
        Buffer.from(
          `Content-Transfer-Encoding: quoted-printable\r\n\r\n${head}<img src=3D"${encoded}">`,
        ),
      );
      await writeNodes(canvasId, [
        { id: 'node-qp2', type: 'web', record: { mhtmlArtifact: snapshot } },
      ]);

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('keeps a file a snapshot page names with an encoded hyphen', async () => {
      const snapshot = 'artifact-qpsnap00-0000-4000-8000-000000000000.mhtml';
      await space(canvasId).artifacts.put(
        snapshot,
        Buffer.from(
          `Content-Transfer-Encoding: quoted-printable\r\n\r\n<img src=3D"${FILE.orphan.replaceAll('-', '=2D')}">`,
        ),
      );
      await writeNodes(canvasId, [
        { id: 'node-qp', type: 'web', record: { mhtmlArtifact: snapshot } },
      ]);

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('follows a page edited during the pass that only an unchanged conversation names', async () => {
      const page = 'artifact-editpage-0000-4000-8000-000000000000.html';
      await space(canvasId).artifacts.put(page, Buffer.from('<p>none</p>'));
      await conversationEventLogStore.appendTurnStart(
        canvasAcpNamespace(canvasId),
        threadId,
        createChatSubmission({
          user: {
            content: 'see the page',
            attachments: [{ url: page, source: 'upload' }],
          },
        } as never) as never,
      );

      await sweepWith(
        meanwhile(
          () =>
            space(canvasId)
              .artifacts.put(page, Buffer.from(`<img src="${FILE.orphan}">`))
              .then(() => undefined),
          4,
        ),
      );

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('keeps a file named only in a base64 part of a snapshot page', async () => {
      const snapshot = 'artifact-b64snap0-0000-4000-8000-000000000000.mhtml';
      const html = `<img src="${FILE.orphan}">`;
      await space(canvasId).artifacts.put(
        snapshot,
        Buffer.from(
          [
            'MIME-Version: 1.0',
            'Content-Type: multipart/related; boundary="b"',
            '',
            '--b',
            'Content-Type: text/html; charset=utf-8',
            'Content-Transfer-Encoding: base64',
            '',
            Buffer.from(html).toString('base64'),
            '--b--',
            '',
          ].join('\r\n'),
        ),
      );
      await writeNodes(canvasId, [
        { id: 'node-b64', type: 'web', record: { mhtmlArtifact: snapshot } },
      ]);

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('keeps a file named only by an interrupted turn a later turn folded over', async () => {
      const lost = 'thread-sweep-interrupted';
      const namespace = canvasAcpNamespace(canvasId);
      await conversationThreadStore.upsert(
        namespace,
        lost,
        threadRecord(canvasId, lost),
      );
      // The interrupted turn: events only, never folded.
      await conversationEventLogStore.appendTurnStart(
        namespace,
        lost,
        createChatSubmission({
          user: {
            content: 'this one was interrupted',
            attachments: [{ url: FILE.orphan, source: 'upload' }],
          },
        } as never) as never,
      );
      await conversationEventLogStore.append(namespace, lost, {
        type: 'end',
        data: {},
      });
      // A later turn, folded: its events end at seq 4.
      await conversationEventLogStore.appendTurnStart(
        namespace,
        lost,
        createChatSubmission({ user: { content: 'next' } } as never) as never,
      );
      await conversationEventLogStore.append(namespace, lost, {
        type: 'end',
        data: {},
      });
      await conversationTurnStore.append(namespace, lost, {
        turn: {
          request: createChatSubmission({ user: { content: 'next' } } as never),
          transcript: [],
        },
        seqStart: 3,
        seqEnd: 4,
      } as never);

      await writeNodes(canvasId, [
        {
          id: 'node-interrupted',
          type: 'question',
          data: { threadId: lost },
          record: {},
        },
      ]);

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('keeps a file a skill reference document names', async () => {
      if (!hasWorkspaceSettingDirectory()) return;
      const references = path.join(
        mounted.workspacePath,
        'setting',
        'skills',
        's1',
        'references',
      );
      mkdirSync(references, { recursive: true });
      writeFileSync(path.join(references, 'example.md'), `![](${FILE.orphan})`);

      await sweep(15);

      expect(await names(canvasId, 'artifacts')).toContain(FILE.orphan);
    });

    it('does not delete the images of a set-aside page that is named again', async () => {
      const page = 'artifact-heldpage-0000-4000-8000-000000000000.html';
      const image = png('heldimg0');
      await space(canvasId).artifacts.put(
        page,
        Buffer.from(`<img src="${image}">`),
      );
      await space(canvasId).artifacts.put(image, Buffer.from(image));
      await sweep(15);
      expect(await names(canvasId, 'held')).toEqual(
        expect.arrayContaining([page, image]),
      );
      await writeNodes(canvasId, [
        { id: 'node-page-again', type: 'web', record: { src: page } },
      ]);

      // Past the hold: the page is put back, and its image with it.
      await sweep(4);

      expect(await names(canvasId, 'artifacts')).toEqual(
        expect.arrayContaining([page, image]),
      );
      expect(await names(canvasId, 'held')).not.toContain(image);
    });

    describe('a conversation no node owns', () => {
      const lostThreadId = 'thread-sweep-lost';
      const lostFile = png('lostchat');
      const threadIds = async () =>
        (await conversationThreadStore.list(canvasAcpNamespace(canvasId)))
          .map((record) => record.spec.threadId)
          .sort();

      /** A conversation whose Agent Node was deleted, with a file sent in it. */
      beforeEach(async () => {
        const namespace = canvasAcpNamespace(canvasId);
        await space(canvasId).artifacts.put(lostFile, Buffer.from(lostFile));
        await conversationThreadStore.upsert(
          namespace,
          lostThreadId,
          threadRecord(canvasId, lostThreadId),
        );
        await conversationEventLogStore.appendTurnStart(
          namespace,
          lostThreadId,
          createChatSubmission({
            user: {
              content: 'keep this',
              attachments: [{ url: lostFile, source: 'upload' }],
            },
          } as never) as never,
        );
        await conversationEventLogStore.append(namespace, lostThreadId, {
          type: 'end',
          data: {},
        });
      });

      it('stays, with its file, while it was used recently', async () => {
        const report = await sweep(13);

        expect(report.conversationsRemoved).toBe(0);
        expect(await threadIds()).toEqual([lostThreadId, threadId].sort());
        expect(await space(canvasId).artifacts.head(lostFile)).not.toBeNull();
      });

      it('is removed once unused long enough, and its file is set aside', async () => {
        const report = await sweep(15);

        expect(report.conversationsRemoved).toBe(1);
        // The conversation an Agent Node owns is as old and stays.
        expect(await threadIds()).toEqual([threadId]);
        expect(await names(canvasId, 'held')).toEqual(
          [...UNUSED, lostFile].sort(),
        );
      });

      it.each(['inbox', 'automation', 'paused automation'])(
        'retains history and pending review targeted by %s',
        async (source) => {
          await space(canvasId).changes.append(lostThreadId, [
            {
              id: 'change-retained',
              kind: 'create',
              label: 'Pending review',
              nodeId: 'node-retained',
              revertDeltas: [
                { type: 'DELETE_NODE', node: { id: 'node-retained' } },
              ],
            },
          ]);
          if (source === 'inbox')
            await enqueueArtifactReference('pending', canvasId, lostThreadId);
          else
            await scheduleArtifactReference(
              source === 'automation',
              canvasId,
              lostThreadId,
            );
          const report = await sweep(15);
          expect(report.conversationsRemoved).toBe(0);
          expect(await threadIds()).toContain(lostThreadId);
          expect(await space(canvasId).artifacts.head(lostFile)).not.toBeNull();
          expect(await space(canvasId).changes.read(lostThreadId)).toHaveLength(
            1,
          );
        },
      );

      it.each(['inbox', 'automation'])(
        'rechecks a %s target admitted after stale discovery',
        async (source) => {
          const report = await sweepWith({
            ...CONVERSATIONS,
            remove: async (id, thread, options) => {
              if (source === 'inbox')
                await enqueueArtifactReference('pending', id, thread);
              else await scheduleArtifactReference(false, id, thread);
              return removeStaleConversation(id, thread, options);
            },
          });
          expect(report.conversationsRemoved).toBe(0);
          expect(await threadIds()).toContain(lostThreadId);
          expect(await space(canvasId).artifacts.head(lostFile)).not.toBeNull();
        },
      );

      it('keeps a conversation while admission holds its session-control lease', async () => {
        const release = acquireAgentSessionControl(
          lostThreadId,
          canvasAcpNamespace(canvasId),
        );
        expect(release).not.toBeNull();
        try {
          const report = await sweep(15);
          expect(report.conversationsRemoved).toBe(0);
          expect(await threadIds()).toContain(lostThreadId);
          expect(await space(canvasId).artifacts.head(lostFile)).not.toBeNull();
        } finally {
          release?.();
        }
      });

      it('excludes new admission while the removal lease rechecks retention', async () => {
        let checked = false;
        const report = await sweepWith({
          ...CONVERSATIONS,
          remove: (id, thread, options) =>
            removeStaleConversation(id, thread, {
              ...options,
              stillUnowned: async () => {
                const unowned = await options.stillUnowned();
                const release = acquireAgentSessionControl(
                  thread,
                  canvasAcpNamespace(id),
                );
                try {
                  expect(release).toBeNull();
                  checked = true;
                } finally {
                  release?.();
                }
                return unowned;
              },
            }),
        });
        expect(checked).toBe(true);
        expect(report.conversationsRemoved).toBe(1);
      });

      it('is only reported in report mode', async () => {
        const report = await sweep(15, 'report');

        expect(report.conversationsRemoved).toBe(1);
        expect(await threadIds()).toEqual([lostThreadId, threadId].sort());
        // What only it mentions is reported as it would be set aside.
        expect(report.setAside.count).toBe(UNUSED.length + 1);
        expect(await names(canvasId, 'held')).toEqual([]);
      });

      it('stays when something read after it was found cannot be read', async () => {
        await expect(
          sweepWorkspace(
            {
              ...CONVERSATIONS,
              mentions: async () => {
                throw new Error('conversation store unavailable');
              },
            },
            {
              mode: 'on',
              unusedAgeMs: UNUSED_AGE_MS,
              holdMs: HOLD_MS,
              now: () => Date.now() + 15 * DAY,
            },
          ),
        ).rejects.toThrow('conversation store unavailable');

        expect(await threadIds()).toEqual([lostThreadId, threadId].sort());
      });

      it('stays when it was used after it was found', async () => {
        const report = await sweepWorkspace(
          {
            ...CONVERSATIONS,
            remove: async (id, thread) => {
              await conversationEventLogStore.append(
                canvasAcpNamespace(id),
                thread,
                { type: 'end', data: {} },
              );
              // The event just written is dated now, 15 days before `now`.
              return removeStaleConversation(id, thread, {
                before: Date.now() - DAY,
                stillUnowned: async () => true,
              });
            },
          },
          {
            mode: 'on',
            unusedAgeMs: UNUSED_AGE_MS,
            holdMs: HOLD_MS,
            now: () => Date.now() + 15 * DAY,
          },
        );

        expect(report.conversationsRemoved).toBe(0);
        expect(await threadIds()).toEqual([lostThreadId, threadId].sort());
        // It was left out of the first reading; alive, it is read after all.
        expect(await space(canvasId).artifacts.head(lostFile)).not.toBeNull();
        expect(await names(canvasId, 'held')).toEqual([...UNUSED].sort());
      });

      it('stays, with its file, when a node took it up after it was found', async () => {
        const report = await sweepWorkspace(
          {
            ...CONVERSATIONS,
            remove: async (id, thread, options) => {
              await writeNodes(canvasId, [
                {
                  id: 'node-adopts',
                  type: 'question',
                  data: { threadId: thread },
                  record: {},
                },
              ]);
              return removeStaleConversation(id, thread, options);
            },
          },
          {
            mode: 'on',
            unusedAgeMs: UNUSED_AGE_MS,
            holdMs: HOLD_MS,
            now: () => Date.now() + 15 * DAY,
          },
        );

        expect(report.conversationsRemoved).toBe(0);
        expect(await threadIds()).toEqual([lostThreadId, threadId].sort());
        expect(await space(canvasId).artifacts.head(lostFile)).not.toBeNull();
      });

      it('stays while a turn is running in it', async () => {
        const release = acquireAgentTurn(
          lostThreadId,
          canvasAcpNamespace(canvasId),
        );
        try {
          const report = await sweep(15);

          expect(report.conversationsRemoved).toBe(0);
          expect(await threadIds()).toEqual([lostThreadId, threadId].sort());
          expect(await space(canvasId).artifacts.head(lostFile)).not.toBeNull();
        } finally {
          release?.();
        }
      });

      it('takes its changes waiting for review with it', async () => {
        await space(canvasId).changes.append(lostThreadId, [
          {
            id: 'change-lost',
            kind: 'delete',
            label: 'Deleted: an image',
            nodeId: 'node-lost',
            revertDeltas: [
              {
                type: 'INSERT_NODE',
                node: {
                  id: 'node-lost',
                  type: 'image',
                  position: { x: 0, y: 0 },
                  data: { label: 'Lost', src: lostFile },
                },
              },
            ],
          } as unknown as CanvasChangeRecord,
        ]);

        await sweep(15);

        expect(await space(canvasId).changes.read(lostThreadId)).toEqual([]);
        expect(await space(canvasId).artifacts.head(lostFile)).toBeNull();
      });
    });

    describe('the Space Assistant', () => {
      const queuedFile = png('queued00');
      // The queue is a Server record, which outlives a test's Workspace.
      let requestId = '';
      /** A dispatch whose message names a file the page chose, as a selected image. */
      const dispatch = (
        workspaceId = getWorkspaceHandle()?.workspaceId ?? '',
      ) =>
        dispatchStore.add(
          {
            requestId,
            canvasId,
            turn: {
              content: '',
              canvasContext: {
                selectedNodes: [
                  {
                    id: 'picked',
                    type: 'image',
                    src: `/api/canvas/${canvasId}/artifact/${queuedFile}`,
                  },
                ],
              },
            },
            placement: { x: 0, y: 0 },
            sourceNodeIds: [],
            agentBinding: { kind: 'internal' },
          },
          { workspaceId, owner: null, routerProfileId: null },
        );

      beforeEach(async () => {
        requestId = createId('request');
        await space(canvasId).artifacts.put(
          queuedFile,
          Buffer.from(queuedFile),
        );
      });

      it.runIf(profile.structured.kind === 'disk')(
        'does not create an absent dispatch ledger in report mode',
        async () => {
          vi.stubEnv(
            'HUABU_DATA_DIR',
            path.join(mounted.workspacePath, 'empty-data'),
          );
          try {
            const file = diskSpaceDispatchesPath();
            expect(existsSync(file)).toBe(false);
            await sweep(15, 'report');
            expect(existsSync(file)).toBe(false);
          } finally {
            vi.unstubAllEnvs();
          }
        },
      );

      it.runIf(profile.structured.kind === 'sqlite')(
        'does not create a dispatch table in report mode',
        async () => {
          const db = agentExecutionDatabase();
          if (!(db instanceof DatabaseSync)) throw new Error('Expected SQLite');
          const table = db.prepare(
            "SELECT 1 FROM sqlite_schema WHERE name = 'huabu_space_dispatches'",
          );
          expect(table.get()).toBeUndefined();
          await sweep(15, 'report');
          expect(table.get()).toBeUndefined();
        },
      );

      it('leaves expired dispatches and screenshots intact until a non-report pass', async () => {
        const workspaceId = getWorkspaceHandle()?.workspaceId ?? '';
        const key = { workspaceId, canvasId, requestId };
        const old = Date.now() - 3 * DAY;
        const image = Buffer.from('synthetic screenshot');
        const { record } = await dispatchStore.add(
          {
            canvasId,
            requestId,
            placement: { x: 0, y: 0 },
            sourceNodeIds: [],
            agentBinding: { kind: 'internal' },
            turn: {
              content: 'look',
              groundingVisual: {
                kind: 'visible-canvas',
                dataUrl: `data:image/png;base64,${image.toString('base64')}`,
                viewport: {
                  x: 0,
                  y: 0,
                  width: 800,
                  height: 600,
                  zoom: 1,
                  devicePixelRatio: 1,
                },
                crop: { x: 0, y: 0, width: 100, height: 100 },
                selectedNodeIds: ['n1'],
                strokeSubsets: [{ nodeId: 'n1', strokeIds: ['s1'] }],
              },
            },
          },
          { workspaceId, owner: null, routerProfileId: null },
          old,
        );
        const failed = await dispatchStore.update(
          key,
          { stage: 'failed' },
          old,
        );
        expect(failed?.stage).toBe('failed');
        const blob = record.grounding?.blob ?? '';
        const uploads = space(canvasId).uploads;
        expect(await uploads.read(blob)).toEqual(image);
        await sweep(15, 'report');
        expect(await dispatchStore.get(key)).toEqual(failed);
        expect(await uploads.read(blob)).toEqual(image);
        await sweep(15);
        expect(await dispatchStore.get(key)).toBeUndefined();
        expect(await uploads.head(blob)).toBeNull();
      });

      it('keeps what the dispatch queue and a worker Inbox each name, in one pass', async () => {
        await dispatch();
        await enqueueArtifactReference('pending');

        await sweep(15);

        expect(await names(canvasId, 'artifacts')).toEqual(
          expect.arrayContaining([queuedFile, FILE.orphan]),
        );
        expect(await names(canvasId, 'held')).not.toEqual(
          expect.arrayContaining([queuedFile]),
        );
        expect(await names(canvasId, 'held')).not.toEqual(
          expect.arrayContaining([FILE.orphan]),
        );
      });

      it('keeps a file a message still waiting to be sent names', async () => {
        await dispatch();

        await sweep(15);

        expect(await names(canvasId, 'artifacts')).toContain(queuedFile);
        expect(await names(canvasId, 'held')).not.toContain(queuedFile);
      });

      it('keeps it while the message is decided and delivery is owed', async () => {
        await dispatch();
        await dispatchStore.update(
          {
            workspaceId: getWorkspaceHandle()?.workspaceId ?? '',
            canvasId,
            requestId,
          },
          { stage: 'decided' },
        );

        await sweep(15);

        expect(await names(canvasId, 'artifacts')).toContain(queuedFile);
      });

      it('lets it go once the message is settled, which cuts it down to its words', async () => {
        await dispatch();
        await dispatchStore.update(
          {
            workspaceId: getWorkspaceHandle()?.workspaceId ?? '',
            canvasId,
            requestId,
          },
          { stage: 'done' },
        );

        await sweep(15);

        expect(await names(canvasId, 'held')).toContain(queuedFile);
      });

      it('keeps a file a message that failed to be delivered still names', async () => {
        await dispatch();
        await dispatchStore.update(
          {
            workspaceId: getWorkspaceHandle()?.workspaceId ?? '',
            canvasId,
            requestId,
          },
          { stage: 'failed' },
        );

        await sweep(15);

        expect(await names(canvasId, 'artifacts')).toContain(queuedFile);
      });

      it('does not keep a file for a message of another Workspace', async () => {
        await dispatch('another-workspace');

        await sweep(15);

        expect(await names(canvasId, 'held')).toContain(queuedFile);
      });

      it('keeps a file named by a message queued after the Spaces were read', async () => {
        let queuedLate = false;
        const late = {
          ...CONVERSATIONS,
          mentions: async (
            ...args: Parameters<typeof feedConversationMentions>
          ) => {
            const read = await feedConversationMentions(...args);
            if (!queuedLate) {
              queuedLate = true;
              await dispatch();
            }
            return read;
          },
        };

        await sweepWorkspace(late, {
          mode: 'on',
          unusedAgeMs: UNUSED_AGE_MS,
          holdMs: HOLD_MS,
          now: () => Date.now() + 15 * DAY,
        });

        expect(await names(canvasId, 'artifacts')).toContain(queuedFile);
      });

      describe("a router's conversation", () => {
        const routerThreadId = routerThreadIdFor('0123456789ab');
        const routerFile = png('routerfl');
        const threadIds = async () =>
          (await conversationThreadStore.list(canvasAcpNamespace(canvasId)))
            .map((record) => record.spec.threadId)
            .sort();

        beforeEach(async () => {
          const namespace = canvasAcpNamespace(canvasId);
          await space(canvasId).artifacts.put(
            routerFile,
            Buffer.from(routerFile),
          );
          await conversationThreadStore.upsert(
            namespace,
            routerThreadId,
            threadRecord(canvasId, routerThreadId),
          );
          await conversationEventLogStore.appendTurnStart(
            namespace,
            routerThreadId,
            createChatSubmission({
              user: {
                content: 'route this',
                attachments: [{ url: routerFile, source: 'upload' }],
              },
            } as never) as never,
          );
          await conversationEventLogStore.append(namespace, routerThreadId, {
            type: 'end',
            data: {},
          });
        });

        it('is not removed as a conversation nobody can reach, however old', async () => {
          const report = await sweep(15);

          expect(report.conversationsRemoved).toBe(0);
          expect(await threadIds()).toEqual([routerThreadId, threadId].sort());
        });

        it('is not reported as one that would go, either', async () => {
          const report = await sweep(15, 'report');

          expect(report.conversationsRemoved).toBe(0);
        });

        it('does not keep a file it once carried in use', async () => {
          await sweep(15);

          expect(await names(canvasId, 'held')).toContain(routerFile);
        });
      });
    });
  });
});
