// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  profiles: [] as Array<{
    id: string;
    alias: string;
    agentletId: string;
    visible?: boolean;
    workingDirPath?: string;
    customData?: Record<string, unknown>;
    launch?:
      | { kind: 'acp-command'; command: string }
      | { kind: 'acp-harness'; harnessId: string };
  }>,
  connectedIds: [] as string[],
  machines: {} as Record<string, { hostname?: string; platform?: string }>,
  savedNames: {} as Record<string, string>,
  observations: {} as Record<string, Record<string, unknown>>,
  discover: vi.fn(),
}));

vi.mock('./acp/device-names.js', () => ({
  getDeviceNames: async () => host.savedNames,
}));

vi.mock('./acp/profile-capabilities.js', async (importOriginal) => {
  const actual = await importOriginal<typeof profileCapabilitiesModule>();
  return {
    ...actual,
    readProfileObservation: (profile: { id: string }) =>
      host.observations[profile.id] ?? null,
    discoverProfileCapabilities: (...args: unknown[]) => host.discover(...args),
  };
});

vi.mock('@agenetes/agentlet-host', () => ({
  getAgentletGateway: () => ({
    getAgentlets: () =>
      host.connectedIds.map((agentletId) => ({
        agentletId,
        agentletProfile: { machine: host.machines[agentletId] },
      })),
  }),
  getAgentProfileRegistry: () => ({
    getProfile: async (profileId: string) =>
      host.profiles.find((profile) => profile.id === profileId),
    listProfiles: async () => host.profiles,
  }),
  resolveConnectedAgentletId: (target: string) => {
    if (host.connectedIds.includes(target)) return target;
    const matches = host.connectedIds.filter(
      (agentletId) => `${agentletId}-host` === target,
    );
    return matches.length === 1 ? matches[0] : undefined;
  },
}));

import {
  listAvailableAgentProfiles,
  requireAvailableAgentProfile,
} from './selectable-agent-profile.js';

import type * as profileCapabilitiesModule from './acp/profile-capabilities.js';

afterEach(() => {
  host.profiles = [];
  host.connectedIds = [];
  host.machines = {};
  host.savedNames = {};
  host.observations = {};
  host.discover.mockReset();
});

describe('listAvailableAgentProfiles', () => {
  it('does not offer or invoke a hidden connected Profile as an ordinary Agent', async () => {
    host.profiles = [
      { id: 'proxy', alias: 'Proxy', agentletId: 'device', visible: false },
    ];
    host.connectedIds = ['device'];
    expect(await listAvailableAgentProfiles()).toEqual([
      { id: 'huabu', alias: 'Built-In Pi' },
    ]);
    await expect(requireAvailableAgentProfile('proxy')).rejects.toThrow(
      expect.objectContaining({ code: 'profile_not_selectable' }),
    );
  });
  it('prepends Huabu and projects available Profile identities', async () => {
    const selectable = [
      { id: 'profile-a', alias: 'Researcher', customData: { icon: 'search' } },
      { id: 'profile-b', alias: 'Builder' },
    ];

    expect(
      await listAvailableAgentProfiles({
        listSelectableProfiles: async () => selectable,
      }),
    ).toEqual([
      { id: 'huabu', alias: 'Built-In Pi' },
      { id: 'profile-a', alias: 'Researcher', default: true },
      { id: 'profile-b', alias: 'Builder' },
    ]);
  });

  it('keeps the Huabu Profile available while the registry is unavailable', async () => {
    expect(await listAvailableAgentProfiles(null)).toEqual([
      { id: 'huabu', alias: 'Built-In Pi' },
    ]);
  });

  it('projects only Profiles on currently connected Agentlets by default', async () => {
    host.profiles = [
      { id: 'online', alias: 'Online', agentletId: 'device-a' },
      { id: 'offline', alias: 'Offline', agentletId: 'device-b' },
    ];
    host.connectedIds = ['device-a'];

    expect(await listAvailableAgentProfiles()).toEqual([
      { id: 'huabu', alias: 'Built-In Pi' },
      { id: 'online', alias: 'Online', default: true },
    ]);
  });

  it('projects a hostname-era Profile when exactly one device reports that hostname', async () => {
    host.profiles = [
      { id: 'legacy', alias: 'Legacy', agentletId: 'device-a-host' },
    ];
    host.connectedIds = ['device-a'];

    expect(await listAvailableAgentProfiles()).toEqual([
      { id: 'huabu', alias: 'Built-In Pi' },
      { id: 'legacy', alias: 'Legacy', default: true },
    ]);
  });

  it('says where each Profile runs and what it is for, never how it launches', async () => {
    host.profiles = [
      {
        id: 'repo',
        alias: 'Claude',
        agentletId: 'device-a',
        workingDirPath: '/Users/me/Huabu',
        customData: { icon: 'x', description: '  Huabu repo,\n code changes ' },
        launch: { kind: 'acp-command', command: 'claude --token secret' },
      },
      { id: 'plain', alias: 'Codex', agentletId: 'device-b-host' },
    ];
    host.connectedIds = ['device-a', 'device-b'];
    host.machines = {
      'device-a': { hostname: 'macbook', platform: 'darwin' },
      'device-b': { hostname: 'mini', platform: 'darwin' },
    };
    host.savedNames = { 'device-b': 'Mac mini' };

    const profiles = await listAvailableAgentProfiles();

    expect(profiles).toEqual([
      { id: 'huabu', alias: 'Built-In Pi' },
      {
        id: 'repo',
        alias: 'Claude',
        default: true,
        device: 'macbook: darwin',
        workingDirPath: '/Users/me/Huabu',
        description: 'Huabu repo, code changes',
      },
      { id: 'plain', alias: 'Codex', device: 'Mac mini' },
    ]);
    expect(JSON.stringify(profiles)).not.toContain('secret');
  });

  it('marks the Profile the asking Agent runs as', async () => {
    host.profiles = [
      { id: 'a', alias: 'A', agentletId: 'device-a' },
      { id: 'b', alias: 'B', agentletId: 'device-a' },
    ];
    host.connectedIds = ['device-a'];

    expect(
      (await listAvailableAgentProfiles(undefined, { selfProfileId: 'b' })).map(
        ({ id, self }) => [id, self],
      ),
    ).toEqual([
      ['huabu', undefined],
      ['a', undefined],
      ['b', true],
    ]);
    expect(
      (await listAvailableAgentProfiles(null, { selfProfileId: 'huabu' }))[0],
    ).toEqual({ id: 'huabu', alias: 'Built-In Pi', self: true });
  });

  it('accepts the Huabu Profile without an external registry', async () => {
    await expect(
      requireAvailableAgentProfile('huabu', null),
    ).resolves.toBeUndefined();
  });

  it('projects warm model and thoughtLevel catalogues and probes on discover', async () => {
    host.profiles = [
      {
        id: 'copilot-dev',
        alias: 'Copilot CLI',
        agentletId: 'device-a',
        launch: { kind: 'acp-harness', harnessId: 'copilot' },
        customData: {
          sessionPreferences: { model: 'gpt-5.4', thoughtLevel: 'high' },
        },
      },
      {
        id: 'cold-claude',
        alias: 'Claude CLI',
        agentletId: 'device-a',
        launch: { kind: 'acp-harness', harnessId: 'claude' },
      },
    ];
    host.connectedIds = ['device-a'];
    host.observations = {
      'copilot-dev': {
        metaUpdatedAt: 10,
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'claude-sonnet-4.6',
            options: [
              { value: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6' },
              { value: 'gpt-5.4', name: 'GPT-5.4' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'medium',
            options: [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    };
    host.discover.mockImplementation(async (profileId: string) => {
      if (profileId === 'cold-claude') {
        return {
          source: 'profile',
          availableCommands: [],
          commandsUpdatedAt: 1,
          sessionMeta: {
            availableModes: [],
            currentModeId: null,
            availableModels: [
              { modelId: 'claude-opus-4.6', name: 'Claude Opus 4.6' },
            ],
            currentModelId: 'claude-opus-4.6',
            configOptions: [
              {
                id: 'thought_level',
                category: 'thought_level',
                currentValue: 'high',
                options: [{ value: 'high', name: 'High' }],
              },
            ],
            selections: {
              model: 'claude-opus-4.6',
              thought_level: 'high',
            },
            sessionInfo: null,
            usage: null,
            updatedAt: 1,
          },
        };
      }
      throw new Error('probe timed out');
    });

    const warmOnly = await listAvailableAgentProfiles();
    expect(host.discover).not.toHaveBeenCalled();
    expect(warmOnly[1]).toMatchObject({
      id: 'copilot-dev',
      models: [
        { id: 'claude-sonnet-4.6', label: 'Claude Sonnet 4.6' },
        { id: 'gpt-5.4', label: 'GPT-5.4' },
      ],
      defaultModel: 'gpt-5.4',
      thoughtLevels: [
        { id: 'medium', label: 'Medium' },
        { id: 'high', label: 'High' },
      ],
      defaultThoughtLevel: 'high',
    });
    expect(warmOnly[2]).toEqual({
      id: 'cold-claude',
      alias: 'Claude CLI',
    });

    const discovered = await listAvailableAgentProfiles(undefined, {
      discover: true,
    });
    expect(host.discover).toHaveBeenCalledTimes(2);
    // Warm profile falls back cleanly when live probe throws; cold profile populates from live probe.
    expect(discovered[1]?.defaultModel).toBe('gpt-5.4');
    expect(discovered[2]).toMatchObject({
      id: 'cold-claude',
      models: [{ id: 'claude-opus-4.6', label: 'Claude Opus 4.6' }],
      defaultModel: 'claude-opus-4.6',
      thoughtLevels: [{ id: 'high', label: 'High' }],
      defaultThoughtLevel: 'high',
    });
  });
});
