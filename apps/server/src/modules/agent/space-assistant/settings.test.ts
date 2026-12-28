// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  available: [] as Array<{ id: string; alias: string }>,
  profiles: {} as Record<string, unknown>,
}));

vi.mock('@agenetes/agentlet-host', () => ({
  getAgentProfileRegistry: () => ({
    getProfile: async (id: string) => mocks.profiles[id] ?? null,
  }),
}));
vi.mock('../selectable-agent-profile.js', () => ({
  listAvailableAgentProfiles: async () => mocks.available,
}));
vi.mock('../../storage/index.js', () => ({ getServerRecords: () => ({}) }));
vi.mock('../../identity/personal-settings.js', () => ({
  settingsRecordKey: () => ({}),
}));

import { resolveRouterProfileId } from './settings.js';

const harness = (harnessId: string) => ({
  launch: { kind: 'acp-harness', harnessId },
});

describe('resolveRouterProfileId', () => {
  it('is the Profile the person chose', async () => {
    expect(
      await resolveRouterProfileId({ enabled: true, routerProfileId: 'mine' }),
    ).toBe('mine');
  });

  it('picks a connected Claude Profile by how it is launched, not by its name', async () => {
    mocks.available = [
      { id: 'huabu', alias: 'Built-In Pi' },
      // Not Claude, whatever it is called.
      { id: 'copilot-1', alias: 'Claude experiments' },
      // Claude, renamed.
      { id: 'claude-1', alias: 'Research' },
    ];
    mocks.profiles = {
      'copilot-1': harness('copilot'),
      'claude-1': harness('claude'),
    };
    expect(await resolveRouterProfileId({ enabled: true })).toBe('claude-1');
  });

  it('knows a Claude command Profile by the CLI it names', async () => {
    mocks.available = [{ id: 'cmd', alias: 'Anything' }];
    mocks.profiles = {
      cmd: {
        launch: { kind: 'acp-command', command: 'x' },
        metadata: { cliId: 'claude' },
      },
    };
    expect(await resolveRouterProfileId({ enabled: true })).toBe('cmd');
  });

  it('is null when no connected Profile is Claude', async () => {
    mocks.available = [{ id: 'copilot-1', alias: 'Claude experiments' }];
    mocks.profiles = { 'copilot-1': harness('copilot') };
    expect(await resolveRouterProfileId({ enabled: true })).toBeNull();
  });
});
