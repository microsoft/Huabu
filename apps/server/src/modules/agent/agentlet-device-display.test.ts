// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  formatAgentletDeviceDisplayName,
  renameDeviceInAutomaticAlias,
} from './agentlet-device-display.js';

describe('formatAgentletDeviceDisplayName', () => {
  it('combines hostname and environment without exposing device identity', () => {
    expect(
      formatAgentletDeviceDisplayName({
        hostname: 'huabu',
        platform: 'linux',
        arch: 'x64',
      }),
    ).toBe('huabu: linux x64');
  });

  it('omits missing metadata and retains a non-identity fallback', () => {
    expect(formatAgentletDeviceDisplayName({ hostname: 'huabu' })).toBe(
      'huabu',
    );
    expect(
      formatAgentletDeviceDisplayName({ platform: 'linux', arch: 'arm64' }),
    ).toBe('Agentlet: linux arm64');
    expect(formatAgentletDeviceDisplayName()).toBe('Agentlet');
  });
});

describe('renameDeviceInAutomaticAlias', () => {
  const rename = (alias: string) =>
    renameDeviceInAutomaticAlias(alias, ['studio: darwin arm64'], 'Studio');

  it('replaces the device part, keeping the Agent name and a harness tag', () => {
    expect(rename('Codex (studio: darwin arm64)')).toBe('Codex (Studio)');
    expect(rename('Codex (studio: darwin arm64) [codex]')).toBe(
      'Codex (Studio) [codex]',
    );
  });

  it('tries each previous name', () => {
    expect(
      renameDeviceInAutomaticAlias('Codex (old)', ['x', 'old'], 'New'),
    ).toBe('Codex (New)');
  });

  it.each([
    'Codex',
    'My Codex',
    '(studio: darwin arm64)',
    'Codex (studio: darwin arm64) review',
    'Codex (another: darwin arm64)',
  ])('leaves %j alone', (alias) => {
    expect(rename(alias)).toBeUndefined();
  });

  it('does nothing when the name is unchanged', () => {
    expect(
      renameDeviceInAutomaticAlias('Codex (Studio)', ['Studio'], 'Studio'),
    ).toBeUndefined();
  });
});
