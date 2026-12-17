// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { automationConfigSchema } from './agent-inbox.js';

const config = {
  schemaVersion: 1,
  name: 'Follow up',
  enabled: true,
  type: 'scheduled-message',
  config: {
    targetThreadId: 'thread-a',
    message: 'Check the PR',
    schedule: {
      kind: 'interval',
      startsAt: '2026-12-16T14:00:00Z',
      everySeconds: 300,
    },
  },
};

describe('Automation contract', () => {
  it('requires a supported version, type-specific config and a bounded interval', () => {
    expect(automationConfigSchema.safeParse(config).success).toBe(true);
    for (const invalid of [
      { ...config, schemaVersion: 2 },
      { ...config, schemaVersion: undefined },
      { ...config, type: 'workflow' },
      {
        ...config,
        config: {
          ...config.config,
          schedule: { ...config.config.schedule, at: '2026-12-16T14:00:00Z' },
        },
      },
      {
        ...config,
        config: {
          ...config.config,
          schedule: { ...config.config.schedule, everySeconds: 59 },
        },
      },
      {
        ...config,
        config: {
          ...config.config,
          schedule: { ...config.config.schedule, everySeconds: 31_536_001 },
        },
      },
    ])
      expect(automationConfigSchema.safeParse(invalid).success).toBe(false);
    expect(
      automationConfigSchema.safeParse({
        ...config,
        config: {
          ...config.config,
          schedule: { ...config.config.schedule, everySeconds: 60 },
        },
      }).success,
    ).toBe(true);
  });
});
