// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { InboxStore } from './inbox-store.js';
import { safeJoin } from '../../utils/fs.js';
import { withCanvasMutex } from '../canvas/write-coordinator.js';
import { getStructuredStore, space } from '../storage/index.js';
import {
  mountTestWorkspace,
  PRODUCT_STORAGE_PROFILES,
} from '../storage/testing.js';

import type { PersistedInvocation } from './inbox-store.js';
import type { MountedTestStorage } from '../storage/testing.js';
import type { Automation } from '@huabu/shared';

let mounted: MountedTestStorage | undefined;
afterEach(async () => {
  vi.useRealTimers();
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

    it.each([true, false])(
      'fences an older pause control even when a newer control keeps paused=%s',
      async (paused) => {
        const store = await setup();
        await store.pause('canvas-inbox', 'thread-a', paused);
        const before = await store.snapshot('canvas-inbox', 'thread-a');
        const older = store.beginPauseControl('canvas-inbox', 'thread-a');
        try {
          await store.pause('canvas-inbox', 'thread-a', paused);
          await older.pause(!paused);
          const after = await store.snapshot('canvas-inbox', 'thread-a');
          expect(after.paused).toBe(paused);
          expect(after.revision).toBe(before.revision);
        } finally {
          older.release();
        }
      },
    );

    it('keeps pause control ordering local to its target conversation', async () => {
      const store = await setup();
      await store.pause('canvas-inbox', 'thread-a', true);
      const control = store.beginPauseControl('canvas-inbox', 'thread-a');
      try {
        await store.pause('canvas-inbox', 'other-thread', true);
        await control.pause(false);
        expect((await store.snapshot('canvas-inbox', 'thread-a')).paused).toBe(
          false,
        );
        expect(
          (await store.snapshot('canvas-inbox', 'other-thread')).paused,
        ).toBe(true);
      } finally {
        control.release();
      }
    });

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
      expect(
        await store.enqueue(
          'canvas-inbox',
          'a',
          {
            ...payload('a'),
            request: { content: 'a', noWait: true, resumeInbox: false },
          },
          'chat',
        ),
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

    it.each(['accepted', 'completed', 'cancelled'])(
      'retains a long-paused request identity for a day after it becomes %s',
      async (status) => {
        const store = await setup();
        vi.useFakeTimers({ toFake: ['Date'] });
        const admittedAt = new Date('2026-12-01T00:00:00Z');
        vi.setSystemTime(admittedAt);
        await store.enqueue('canvas-inbox', 'old', payload('old'), 'chat');
        await store.pause('canvas-inbox', 'thread-a', true);
        vi.setSystemTime(admittedAt.getTime() + 2 * 86_400_000);
        if (status === 'cancelled')
          await store.cancel('canvas-inbox', 'thread-a', 'old');
        else await store.state('canvas-inbox', 'old', status);
        await store.enqueue('canvas-inbox', 'new', payload('new'), 'chat');
        expect(
          (await store.get('canvas-inbox', 'thread-a', 'old'))?.createdAt,
        ).toBe(admittedAt.getTime());
        expect(
          await store.enqueue('canvas-inbox', 'old', payload('old'), 'chat'),
        ).toBe(false);
        vi.setSystemTime(admittedAt.getTime() + 3 * 86_400_000 + 1);
        await store.enqueue('canvas-inbox', 'prune', payload('prune'), 'chat');
        expect(await store.get('canvas-inbox', 'thread-a', 'old')).toBeNull();
      },
    );

    it('hands accepted input roots to History, retains the conversation, and recovers legacy delivery without replay', async () => {
      const store = await setup();
      await store.enqueue(
        'canvas-inbox',
        'delivered',
        payload('delivered'),
        'chat',
      );
      await store.state('canvas-inbox', 'delivered', 'completed');
      await store.recover('canvas-inbox');
      expect(
        (await store.get('canvas-inbox', 'thread-a', 'delivered'))?.status,
      ).toBe('accepted');
      expect(await store.head('canvas-inbox', 'thread-a')).toBeNull();
      expect(await store.hasExecutionState('canvas-inbox', 'thread-a')).toBe(
        false,
      );
      expect(await store.retainedPayloads('canvas-inbox')).toEqual([
        { threadId: 'thread-a' },
      ]);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 86_400_001);
      expect(
        await store.get('canvas-inbox', 'thread-a', 'delivered'),
      ).not.toBeNull();
      expect(await store.retainedPayloads('canvas-inbox')).toEqual([]);
    });

    it.skipIf(profile.structured.kind === 'postgres')(
      'upgrades existing terminal identities without expiring them at their old admission time',
      async () => {
        const store = await setup();
        vi.useFakeTimers({ toFake: ['Date'] });
        const admittedAt = Date.parse('2026-12-01T00:00:00Z');
        vi.setSystemTime(admittedAt);
        await store.enqueue('canvas-inbox', 'old', payload('old'), 'chat');
        await store.state('canvas-inbox', 'old', 'completed');
        const substrate = await space('canvas-inbox').extension(
          'huabu.agentexecution',
        );
        if (!substrate || substrate.kind === 'postgres')
          throw new Error('Expected a SQLite test substrate');
        const db =
          substrate.kind === 'disk'
            ? new DatabaseSync(safeJoin(substrate.directory, 'state.sqlite'))
            : substrate.database;
        try {
          db.exec('ALTER TABLE agent_inbox_messages DROP COLUMN terminal_at');
        } finally {
          if (substrate.kind === 'disk') db.close();
        }
        await mounted!.reopen();
        vi.setSystemTime(admittedAt + 2 * 86_400_000);
        await store.enqueue('canvas-inbox', 'new', payload('new'), 'chat');
        expect(
          await store.enqueue('canvas-inbox', 'old', payload('old'), 'chat'),
        ).toBe(false);
        vi.setSystemTime(admittedAt + 3 * 86_400_000 + 1);
        await store.enqueue('canvas-inbox', 'prune', payload('prune'), 'chat');
        expect(await store.get('canvas-inbox', 'thread-a', 'old')).toBeNull();
      },
    );

    it('preserves a concurrent pause while recording delivery and never resurrects cancellation', async () => {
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
      const saved = await store.saveAutomation(
        'canvas-inbox',
        automation,
        null,
      );
      const edited = await store.saveAutomation(
        'canvas-inbox',
        { ...saved, enabled: false },
        null,
      );
      await store.finishAutomation('canvas-inbox', saved, {
        ...saved,
        enabled: false,
        nextRunAt: null,
        deliveries: 1,
      });
      expect((await store.automations('canvas-inbox'))[0]?.automation).toEqual({
        ...edited,
        deliveries: 1,
        nextRunAt: null,
      });
      await store.deleteAutomation('canvas-inbox', automation.id);
      await store.finishAutomation('canvas-inbox', edited, {
        ...edited,
        deliveries: 1,
      });
      expect(await store.automations('canvas-inbox')).toEqual([]);
    });

    it.each(['update', 'control'])(
      'refuses a stale %s deleted while its write waited for the Canvas mutex',
      async (operation) => {
        const store = await setup();
        const input = {
          schemaVersion: 1,
          id: randomUUID(),
          name: 'Cancelled',
          type: 'scheduled-message',
          enabled: true,
          config: {
            targetThreadId: 'thread-a',
            message: 'Continue',
            schedule: { kind: 'once', at: '2027-01-01T00:00:00Z' },
          },
        } as const;
        await store.saveAutomation('canvas-inbox', input, null);
        let saving!: Promise<Automation>;
        await withCanvasMutex('canvas-inbox', async () => {
          saving =
            operation === 'update'
              ? store.saveAutomation('canvas-inbox', input, null, true)
              : store.setAutomationEnabled(
                  'canvas-inbox',
                  'thread-a',
                  input.id,
                  true,
                  null,
                );
          await store.deleteAutomation('canvas-inbox', input.id);
        });
        await expect(saving).rejects.toMatchObject({ statusCode: 404 });
        expect(await store.automations('canvas-inbox')).toEqual([]);
      },
    );

    it.each([
      { once: false, enabled: false },
      { once: false, enabled: true },
      { once: true, enabled: true },
    ])(
      'applies enabled=$enabled to current delivery state after its write waits (one-shot: $once)',
      async ({ once, enabled }) => {
        const store = await setup();
        const startsAt = '2027-01-01T00:00:00Z';
        const saved = await store.saveAutomation(
          'canvas-inbox',
          {
            schemaVersion: 1,
            id: randomUUID(),
            name: 'Scheduled',
            type: 'scheduled-message',
            enabled: !enabled,
            config: {
              targetThreadId: 'thread-a',
              message: 'Continue',
              schedule: once
                ? { kind: 'once', at: startsAt }
                : {
                    kind: 'interval',
                    startsAt,
                    everySeconds: 300,
                  },
            },
          },
          null,
        );
        const delivered: Automation = {
          ...saved,
          enabled: once ? false : saved.enabled,
          nextRunAt: once ? null : Date.parse(startsAt) + 300_000,
          deliveries: 1,
        };
        let controlling!: Promise<Automation>;
        await withCanvasMutex('canvas-inbox', async () => {
          controlling = store.setAutomationEnabled(
            'canvas-inbox',
            'thread-a',
            saved.id,
            enabled,
            null,
          );
          await store.finishAutomation('canvas-inbox', saved, delivered);
        });
        if (once) {
          await expect(controlling).rejects.toMatchObject({ statusCode: 409 });
          expect(
            (await store.automations('canvas-inbox'))[0]?.automation,
          ).toEqual(delivered);
        } else {
          expect(await controlling).toEqual({ ...delivered, enabled });
        }
      },
    );

    it('saves Automation references under the Canvas mutex and preserves progress across a stale config edit', async () => {
      const store = await setup();
      const input = {
        schemaVersion: 1,
        id: randomUUID(),
        name: 'Scheduled',
        type: 'scheduled-message',
        enabled: true,
        config: {
          targetThreadId: 'thread-a',
          message: 'Continue',
          schedule: {
            kind: 'interval',
            startsAt: '2026-12-16T14:00:00Z',
            everySeconds: 300,
          },
        },
      } as const;
      let saving!: Promise<Automation>;
      await withCanvasMutex('canvas-inbox', async () => {
        saving = store.saveAutomation('canvas-inbox', input, null);
        expect(await store.automations('canvas-inbox')).toEqual([]);
      });
      const saved = await saving;
      const delivered = {
        ...saved,
        deliveries: 1,
        nextRunAt: saved.nextRunAt! + 300_000,
      };
      await store.finishAutomation('canvas-inbox', saved, delivered);
      const edited = await store.saveAutomation(
        'canvas-inbox',
        { ...saved, config: { ...saved.config, message: 'Edited' } },
        null,
      );
      expect(edited).toMatchObject({
        config: { message: 'Edited' },
        nextRunAt: delivered.nextRunAt,
        deliveries: 1,
      });
    });

    it.each([false, true])(
      'preserves occurrence progress across repeated anchor edits (legacy metadata: %s)',
      async (legacy) => {
        const store = await setup();
        const config = {
          schemaVersion: 1,
          id: randomUUID(),
          type: 'scheduled-message',
          name: 'Interval',
          enabled: true,
          config: {
            targetThreadId: 'thread-a',
            message: 'Continue',
            schedule: {
              kind: 'interval',
              startsAt: '2026-12-16T14:00:00Z',
              everySeconds: 300,
            },
          },
        } as const;
        const saved = await store.saveAutomation('canvas-inbox', config, null);
        const at = Date.parse('2026-12-16T14:10:00Z');
        await store.finishAutomation('canvas-inbox', saved, {
          ...saved,
          deliveries: 1,
          nextRunAt: at + 300_000,
          ...(!legacy ? { lastRunAt: at } : {}),
        });
        const shifted = await store.saveAutomation(
          'canvas-inbox',
          {
            ...config,
            config: {
              ...config.config,
              schedule: {
                kind: 'interval',
                startsAt: '2026-12-16T14:01:00Z',
                everySeconds: 600,
              },
            },
          },
          null,
        );
        expect(shifted).toMatchObject({
          lastRunAt: at,
          nextRunAt: at + 60_000,
        });
        if (!mounted) throw new Error('Missing test Workspace');
        await mounted.reopen();
        const restored = await store.saveAutomation(
          'canvas-inbox',
          config,
          null,
        );
        expect(restored).toMatchObject({
          lastRunAt: at,
          nextRunAt: at + 300_000,
          deliveries: 1,
        });
      },
    );

    it('records an in-flight occurrence across a concurrent schedule replacement', async () => {
      const store = await setup();
      const config = {
        schemaVersion: 1,
        id: randomUUID(),
        type: 'scheduled-message',
        name: 'Interval',
        enabled: true,
        config: {
          targetThreadId: 'thread-a',
          message: 'Continue',
          schedule: {
            kind: 'interval',
            startsAt: '2026-12-16T14:00:00Z',
            everySeconds: 300,
          },
        },
      } as const;
      const saved = await store.saveAutomation('canvas-inbox', config, null);
      await store.saveAutomation(
        'canvas-inbox',
        {
          ...config,
          config: {
            ...config.config,
            message: 'Edited',
            schedule: { ...config.config.schedule, everySeconds: 600 },
          },
        },
        null,
      );
      const at = Date.parse('2026-12-16T14:10:00Z');
      await store.finishAutomation('canvas-inbox', saved, {
        ...saved,
        deliveries: 1,
        lastRunAt: at,
        nextRunAt: at + 300_000,
      });
      expect(
        (await store.automations('canvas-inbox'))[0]?.automation,
      ).toMatchObject({
        config: { message: 'Edited', schedule: { everySeconds: 600 } },
        deliveries: 1,
        lastRunAt: at,
        nextRunAt: at + 600_000,
        enabled: true,
      });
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
