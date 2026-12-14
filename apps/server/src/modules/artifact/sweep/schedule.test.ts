// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createId } from '@huabu/shared';

import {
  artifactSweepMode,
  artifactSweepSettings,
  startArtifactSweep,
  sweepEveryWorkspace,
} from './schedule.js';
import { createSpace, space } from '../../storage/index.js';
import {
  forEachProductProfile,
  mountTestWorkspace,
  type MountedTestStorage,
} from '../../storage/testing.js';

const MINUTE = 60 * 1000;
const NOTHING_STALE = {
  stamps: async () => new Map<string, string>(),
  stale: async () => ({ threads: new Map<string, string>(), undated: 0 }),
  remove: async () => false,
};
const DAY = 24 * 60 * MINUTE;

describe('artifactSweepSettings', () => {
  it('is cautious unless told otherwise', () => {
    expect(artifactSweepSettings({})).toEqual({
      unusedAgeMs: 30 * DAY,
      holdMs: null,
      removeConversations: false,
    });
  });

  it('reads the days and the switch from the environment', () => {
    expect(
      artifactSweepSettings({
        HUABU_ARTIFACT_SWEEP_MIN_AGE_DAYS: '45',
        HUABU_ARTIFACT_SWEEP_DELETE_AFTER_DAYS: '30',
        HUABU_ARTIFACT_SWEEP_CONVERSATIONS: 'ON',
      }),
    ).toEqual({
      unusedAgeMs: 45 * DAY,
      holdMs: 30 * DAY,
      removeConversations: true,
    });
  });

  it('ignores what is not a positive number of days', () => {
    expect(
      artifactSweepSettings({
        HUABU_ARTIFACT_SWEEP_MIN_AGE_DAYS: '0',
        HUABU_ARTIFACT_SWEEP_DELETE_AFTER_DAYS: 'soon',
      }),
    ).toMatchObject({ unusedAgeMs: 30 * DAY, holdMs: null });
  });
});

describe('artifactSweepMode', () => {
  it('stays off when nothing is set', () => {
    expect(artifactSweepMode({})).toBe('off');
    expect(artifactSweepMode({ HUABU_ARTIFACT_SWEEP: '' })).toBe('off');
  });

  it('stays off for a value it does not know', () => {
    for (const value of ['true', '1', 'yes', 'false', 'dry-run'])
      expect(artifactSweepMode({ HUABU_ARTIFACT_SWEEP: value })).toBe('off');
  });

  it('reads on, report and off, whatever their case', () => {
    expect(artifactSweepMode({ HUABU_ARTIFACT_SWEEP: 'on' })).toBe('on');
    expect(artifactSweepMode({ HUABU_ARTIFACT_SWEEP: ' Report ' })).toBe(
      'report',
    );
    expect(artifactSweepMode({ HUABU_ARTIFACT_SWEEP: 'OFF' })).toBe('off');
  });
});

forEachProductProfile((profile, label) => {
  describe(`artifact sweep schedule (${label})`, () => {
    let mounted: MountedTestStorage;
    let canvasId: string;

    beforeEach(async () => {
      mounted = await mountTestWorkspace(profile, 'artifact-sweep-schedule-');
      canvasId = createId('canvas');
      const created = await createSpace(canvasId, 'Scheduled');
      if (!created.ok) throw new Error('Space creation failed');
      await space(canvasId).artifacts.put(
        'artifact-unused.png',
        Buffer.from('x'),
      );
    });

    afterEach(async () => {
      vi.useRealTimers();
      await mounted?.close();
    });

    it('sweeps the Workspace the Server holds', async () => {
      const reports = await sweepEveryWorkspace(
        { mentions: async () => new Map<string, string>(), ...NOTHING_STALE },
        {
          mode: 'report',
          unusedAgeMs: 0,
          holdMs: 0,
          removeConversations: true,
          // A file's time can be a fraction of a millisecond ahead of the clock.
          now: () => Date.now() + 1000,
        },
      );

      expect(reports).toHaveLength(1);
      expect(reports[0]?.setAside.count).toBe(1);
    });

    it('runs a minute after start, then daily, until the Server closes', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
      const app = fastify();
      let passes = 0;
      const pass = () =>
        vi.waitFor(() => expect(passes).toBeGreaterThan(0), { timeout: 5000 });
      startArtifactSweep(
        app,
        {
          mentions: async (id) => {
            // Asked once per pass for the conversations of no Space.
            if (id === '') passes += 1;
            return new Map<string, string>();
          },
          ...NOTHING_STALE,
        },
        'report',
      );
      await app.ready();

      await vi.advanceTimersByTimeAsync(MINUTE - 1);
      expect(passes).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await pass();
      expect(passes).toBe(1);

      await vi.advanceTimersByTimeAsync(DAY);
      await vi.waitFor(() => expect(passes).toBe(2), { timeout: 5000 });

      await app.close();
      await vi.advanceTimersByTimeAsync(2 * DAY);
      expect(passes).toBe(2);
    });

    it('does nothing when switched off', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
      const app = fastify();
      let asked = 0;
      startArtifactSweep(
        app,
        {
          mentions: async () => {
            asked += 1;
            return new Map<string, string>();
          },
          ...NOTHING_STALE,
        },
        'off',
      );
      await app.ready();

      await vi.advanceTimersByTimeAsync(2 * DAY);

      expect(asked).toBe(0);
      await app.close();
    });
  });
});
