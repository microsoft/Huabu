// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { automationConfigSchema, automationSchema } from './agent-inbox.js';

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
  it('accepts legacy resources and a server-owned occurrence watermark, but not client configuration metadata', () => {
    const resource = {
      ...config,
      id: 'a7d604e7-9c2c-4c79-888f-d3258af6870d',
      nextRunAt: 1797429900000,
      deliveries: 1,
      lastError: null,
    };
    expect(automationSchema.safeParse(resource).success).toBe(true);
    expect(
      automationSchema.parse({ ...resource, lastRunAt: 1797429600000 })
        .lastRunAt,
    ).toBe(1797429600000);
    expect(
      automationSchema.safeParse({ ...resource, lastRunAt: 'invalid' }).success,
    ).toBe(false);
    expect(
      automationConfigSchema.safeParse({ ...config, lastRunAt: 1797429600000 })
        .success,
    ).toBe(false);
  });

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
