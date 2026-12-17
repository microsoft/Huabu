// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { InboxStore } from './inbox-store.js';
import { getStructuredStore } from '../storage/index.js';
import {
  mountTestWorkspace,
  PRODUCT_STORAGE_PROFILES,
} from '../storage/testing.js';

import type { PersistedInvocation } from './inbox-store.js';
import type { MountedTestStorage } from '../storage/testing.js';
import type { Automation } from '@huabu/shared';

let mounted: MountedTestStorage | undefined;
afterEach(async () => {
  await mounted?.close();
  mounted = undefined;
});

function payload(id: string): PersistedInvocation {
  return {
    schemaVersion: 1,
    principalId: null,
    requestId: id,
    canvasId: 'canvas-inbox',
    threadId: 'thread-a',
    mode: 'operate',
    content: id,
    envelope: {
      user: { text: id, attachments: [] },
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
  };
}

for (const profile of PRODUCT_STORAGE_PROFILES) {
  describe(`Inbox tables (${profile.structured.kind}/${profile.blobs.kind})`, () => {
    async function setup() {
      mounted = await mountTestWorkspace(profile, 'inbox-tables-');
      await getStructuredStore()
        .spaces()
        .create({ canvasId: 'canvas-inbox', title: 'Inbox' });
      return new InboxStore();
    }

    it('persists concurrent FIFO submissions, rejects identity reuse, and claims each message once', async () => {
      const store = await setup();
      await Promise.all(
        ['a', 'b', 'c'].map((id) =>
          store.enqueue('canvas-inbox', id, payload(id), 'chat'),
        ),
      );
      expect(
        (await store.snapshot('canvas-inbox', 'thread-a')).messages.map(
          (m) => m.id,
        ),
      ).toEqual(['a', 'b', 'c']);
      expect(
        await store.enqueue('canvas-inbox', 'a', payload('a'), 'chat'),
      ).toBe(false);
      await expect(
        store.enqueue('canvas-inbox', 'a', payload('different'), 'chat'),
      ).rejects.toThrow('identity');
      const [first, second] = await Promise.all([
        store.head('canvas-inbox', 'thread-a'),
        store.head('canvas-inbox', 'thread-a'),
      ]);
      expect(first?.id).toBe('a');
      expect(second).toBeNull();
      await mounted!.reopen();
      await store.recover('canvas-inbox');
      const recovered = await store.snapshot('canvas-inbox', 'thread-a');
      expect(recovered.messages.map((m) => m.status)).toEqual([
        'uncertain',
        'pending',
        'pending',
      ]);
      expect(await store.head('canvas-inbox', 'thread-a')).toBeNull();
      await store.cancel('canvas-inbox', 'thread-a', 'a');
      expect((await store.head('canvas-inbox', 'thread-a'))?.id).toBe('b');
    });

    it('keeps pause durable and makes steer claim exclusive with ordinary dispatch', async () => {
      const store = await setup();
      await store.enqueue('canvas-inbox', 'a', payload('a'), 'rfs');
      await store.enqueue('canvas-inbox', 'b', payload('b'), 'chat');
      await store.pause('canvas-inbox', 'thread-a', true);
      await mounted!.reopen();
      expect(await store.head('canvas-inbox', 'thread-a')).toBeNull();
      await store.promote('canvas-inbox', 'thread-a', 'b');
      await expect(
        store.promote('canvas-inbox', 'thread-a', 'b'),
      ).rejects.toThrow('already');
      await expect(
        store.cancel('canvas-inbox', 'thread-a', 'b'),
      ).rejects.toThrow('waiting');
      await store.state('canvas-inbox', 'b', 'pending');
      await store.pause('canvas-inbox', 'thread-a', false);
      expect((await store.head('canvas-inbox', 'thread-a'))?.id).toBe('b');
    });

    it('does not resurrect a cancelled automation or overwrite an edit during delivery', async () => {
      const store = await setup();
      const automation: Automation = {
        schemaVersion: 1,
        id: randomUUID(),
        name: 'Follow up',
        type: 'scheduled-message',
        enabled: true,
        config: {
          targetThreadId: 'thread-a',
          message: 'Continue',
          schedule: { kind: 'once', at: '2026-12-16T14:00:00Z' },
        },
        nextRunAt: 1,
        deliveries: 0,
        lastError: null,
      };
      await store.saveAutomation('canvas-inbox', automation, null);
      const edited = { ...automation, enabled: false };
      await store.saveAutomation('canvas-inbox', edited, null);
      await store.finishAutomation('canvas-inbox', automation, {
        ...automation,
        deliveries: 1,
      });
      expect((await store.automations('canvas-inbox'))[0]?.automation).toEqual(
        edited,
      );
      await store.deleteAutomation('canvas-inbox', automation.id);
      await store.finishAutomation('canvas-inbox', edited, {
        ...edited,
        deliveries: 1,
      });
      expect(await store.automations('canvas-inbox')).toEqual([]);
    });

    it('enforces the Space automation limit inside concurrent writes while allowing updates', async () => {
      const store = await setup();
      const automation: Automation = {
        schemaVersion: 1,
        id: randomUUID(),
        name: 'Scheduled',
        type: 'scheduled-message',
        enabled: true,
        config: {
          targetThreadId: 'thread-a',
          message: 'Continue',
          schedule: { kind: 'once', at: '2027-01-01T00:00:00Z' },
        },
        nextRunAt: 1,
        deliveries: 0,
        lastError: null,
      };
      const results = await Promise.allSettled(
        Array.from({ length: 101 }, () =>
          store.saveAutomation(
            'canvas-inbox',
            { ...automation, id: randomUUID() },
            null,
          ),
        ),
      );
      expect(
        results.filter((result) => result.status === 'fulfilled'),
      ).toHaveLength(100);
      expect(
        results.filter((result) => result.status === 'rejected'),
      ).toHaveLength(1);
      const saved = (await store.automations('canvas-inbox'))[0]!.automation;
      await store.saveAutomation(
        'canvas-inbox',
        { ...saved, name: 'Updated' },
        null,
      );
      expect(await store.automations('canvas-inbox')).toHaveLength(100);
    });

    it('invalidates conditional snapshots for all visible queue transitions', async () => {
      const store = await setup();
      let revision = (await store.snapshot('canvas-inbox', 'thread-a'))
        .revision;
      const changed = async () => {
        const snapshot = await store.snapshot(
          'canvas-inbox',
          'thread-a',
          revision,
        );
        expect(snapshot).not.toBeNull();
        revision = snapshot!.revision;
        expect(
          await store.snapshot('canvas-inbox', 'thread-a', revision),
        ).toBeNull();
      };
      await store.enqueue('canvas-inbox', 'a', payload('a'), 'chat');
      await changed();
      await store.pause('canvas-inbox', 'thread-a', true);
      await changed();
      await store.pause('canvas-inbox', 'thread-a', false);
      await changed();
      await store.head('canvas-inbox', 'thread-a');
      await changed();
      await store.recover('canvas-inbox');
      await changed();
      await store.state('canvas-inbox', 'a', 'pending');
      await changed();
      await store.promote('canvas-inbox', 'thread-a', 'a');
      await changed();
      await store.state('canvas-inbox', 'a', 'pending');
      await changed();
      await store.cancel('canvas-inbox', 'thread-a', 'a');
      await changed();
      await store.state('canvas-inbox', 'a', 'pending');
      expect((await store.get('canvas-inbox', 'thread-a', 'a'))?.status).toBe(
        'cancelled',
      );
      expect(
        await store.snapshot('canvas-inbox', 'thread-a', revision),
      ).toBeNull();
    });
  });
}
