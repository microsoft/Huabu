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
    launch?: { kind: 'acp-command'; command: string };
  }>,
  connectedIds: [] as string[],
  machines: {} as Record<string, { hostname?: string; platform?: string }>,
  savedNames: {} as Record<string, string>,
}));

vi.mock('./acp/device-names.js', () => ({
  getDeviceNames: async () => host.savedNames,
}));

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

afterEach(() => {
  host.profiles = [];
  host.connectedIds = [];
  host.machines = {};
  host.savedNames = {};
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
});
