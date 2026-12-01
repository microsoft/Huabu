// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createId } from '@huabu/shared';

import { sweepWorkspace, type SweepOptions } from './sweep.js';
import {
  conversationEventLogStore,
  conversationThreadStore,
  conversationTurnStore,
} from '../../agent/agenetes/conversation-stores.js';
import { createChatSubmission } from '../../agent/agenetes/handle.js';
import { feedConversationMentions } from '../../agent/conversation/artifact-mentions.js';
import {
  findStaleConversations,
  removeStaleConversation,
} from '../../agent/conversation/stale-conversations.js';
import { acquireAgentTurn } from '../../agent/turn-lease.js';
import {
  SPACE_MEMORY_BLOB_NAME,
  createSpace,
  space,
} from '../../storage/index.js';
import {
  forEachProductProfile,
  mountTestWorkspace,
  type MountedTestStorage,
} from '../../storage/testing.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';

import type { ThreadRecord } from '@agenetes/agenetes';
import type { CanvasChangeRecord } from '@huabu/shared/canvas-engine';

const DAY = 24 * 60 * 60 * 1000;
const CONVERSATIONS = {
  mentions: feedConversationMentions,
  stale: findStaleConversations,
  remove: removeStaleConversation,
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

    it('leaves a set-aside file where it is, for a person to move back', async () => {
      await sweep(15);
      await writeNodes(canvasId, [
        { id: 'node-again', type: 'image', record: { src: FILE.orphan } },
      ]);

      // A day after the files were set aside.
      const report = await sweep(1);

      expect(report.waiting.count).toBe(UNUSED.length);
      expect(await names(canvasId, 'held')).toEqual([...UNUSED].sort());
      expect(await names(canvasId, 'artifacts')).toEqual(
        [...USED, FOREIGN].sort(),
      );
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
  });
});
