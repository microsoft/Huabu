// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentProfileRegistry,
  FileAgentProfileRegistryStore,
} from '@agenetes/agent-profile';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerHarnessProfileDiscovery } from './harness-profile-discovery.js';
import { AgentDefaultsService } from '../agent-defaults.js';

import type {
  AgentProfile,
  CreateAgentProfileInput,
} from '@agenetes/agent-profile';
import type { HarnessDiscoveryResult } from '@agentlet/protocol';

const observation: HarnessDiscoveryResult = {
  harnesses: [
    {
      id: 'copilot',
      displayName: 'GitHub Copilot',
      installHint: 'Install Copilot',
      status: 'ready',
      capabilities: {
        autoApprove: false,
        customLaunchCommand: false,
      },
      workingDirPath: '/home/user/.agentlet/workspace/copilot',
    },
  ],
};

const deviceNames = vi.hoisted(() => ({
  saved: {} as Record<string, string>,
  readFor: [] as Array<string | null>,
}));
vi.mock('./device-names.js', () => ({
  getDeviceNamesOf: async (principalId: string | null) => {
    deviceNames.readFor.push(principalId);
    return deviceNames.saved;
  },
}));

type Event = { agentletId: string; status: 'connected' | 'disconnected' };
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(initialMachines = ['machine-a']) {
  let listener: (event: Event) => void = () => {};
  let nextId = 0;
  const profiles: AgentProfile[] = [];
  const registry = {
    listProfiles: async () => profiles,
    patchProfile: vi.fn(
      async (
        id: string,
        input: { alias?: string; expectedRevision?: number },
      ) => {
        const profile = profiles.find((entry) => entry.id === id)!;
        if (input.alias !== undefined) profile.alias = input.alias;
        profile.revision = (profile.revision ?? 0) + 1;
        return profile;
      },
    ),
    createProfile: vi.fn(
      async (input: CreateAgentProfileInput): Promise<AgentProfile> => {
        const profile: AgentProfile = {
          id: `profile-${++nextId}`,
          alias: input.alias,
          agentletId: input.agentletId,
          visible: input.visible,
          workingDirPath: input.workingDirPath,
          launch:
            input.launchKind === 'acp-command'
              ? { kind: 'acp-command', command: input.command }
              : {
                  kind: 'acp-harness',
                  harnessId: input.harnessId,
                  options: input.options,
                },
          metadata: input.metadata,
          customData: input.customData,
        };
        profiles.push(profile);
        return profile;
      },
    ),
  };
  const gateway = {
    getAgentlets: () =>
      initialMachines.map((agentletId) => ({
        agentletId,
        agentletProfile: {
          machine: {
            hostname: agentletId,
            platform: 'linux',
            arch: 'x64',
          },
        },
      })),
    onAgentletsChanged: (handler: (event: Event) => void) => {
      listener = handler;
      return vi.fn();
    },
    discoverHarnesses: vi.fn(
      async (): Promise<HarnessDiscoveryResult> => observation,
    ),
  };
  const log = { info: vi.fn(), warn: vi.fn() };
  const start = () =>
    registerHarnessProfileDiscovery({
      gateway,
      getRegistry: () => registry,
      log,
    });
  return {
    start,
    profiles,
    registry,
    gateway,
    log,
    emit: (event: Event) => listener(event),
  };
}

describe('automatic ordinary Profile provisioning', () => {
  it('provisions Pi only after both prerequisites are ready and preserves its Profile on reconnect', async () => {
    const context = setup();
    const pi = {
      ...observation.harnesses[0]!,
      id: 'pi',
      displayName: 'Pi',
      installHint: 'Install native Pi and one pi-acp adapter',
      workingDirPath: '/home/user/.agentlet/workspace/pi',
    };
    context.gateway.discoverHarnesses.mockResolvedValue({
      harnesses: [
        {
          ...pi,
          status: 'not-found',
          workingDirPath: undefined,
          diagnostics: [
            { code: 'native_runtime_missing', message: 'pi is not on PATH' },
          ],
        },
      ],
    });
    const dispose = context.start();
    await flush();
    expect(context.registry.createProfile).not.toHaveBeenCalled();
    context.gateway.discoverHarnesses.mockResolvedValue({
      harnesses: [
        { ...pi, status: 'adapter-missing', workingDirPath: undefined },
      ],
    });
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.registry.createProfile).not.toHaveBeenCalled();
    context.gateway.discoverHarnesses.mockResolvedValue({ harnesses: [pi] });
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.profiles[0]).toMatchObject({
      alias: 'Pi (machine-a: linux x64)',
      workingDirPath: pi.workingDirPath,
      launch: { kind: 'acp-harness', harnessId: 'pi', options: undefined },
      customData: {
        discoveredAgent: {
          harnessId: 'pi',
          agentletId: 'machine-a',
          version: 1,
        },
      },
    });
    context.profiles[0]!.alias = 'My Pi';
    context.emit({ agentletId: 'machine-a', status: 'disconnected' });
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.registry.createProfile).toHaveBeenCalledOnce();
    expect(context.profiles[0]!.alias).toBe('My Pi');
    dispose();
  });

  describe('device names', () => {
    afterEach(() => {
      deviceNames.saved = {};
      deviceNames.readFor = [];
    });

    it('reads the names of the person the device belongs to', async () => {
      const context = setup();
      deviceNames.readFor = [];
      const getAgentlets = context.gateway.getAgentlets;
      context.gateway.getAgentlets = () =>
        getAgentlets().map((agentlet) => ({
          ...agentlet,
          metadata: { principalId: 'member-1' },
        }));
      const dispose = context.start();
      await flush();
      expect(deviceNames.readFor).toEqual(['member-1']);
      dispose();
    });

    it('names a new Profile after the device name its owner saved', async () => {
      const context = setup();
      deviceNames.saved = { 'machine-a': 'Studio' };
      const dispose = context.start();
      await flush();
      expect(context.profiles[0]!.alias).toBe('GitHub Copilot (Studio)');
      dispose();
    });

    it('renames the device inside an automatic alias made before the device was renamed, and leaves an edited alias', async () => {
      const context = setup(['machine-a']);
      const dispose = context.start();
      await flush();
      const [auto] = context.profiles;
      expect(auto!.alias).toBe('GitHub Copilot (machine-a: linux x64)');
      deviceNames.saved = { 'machine-a': 'Studio' };
      context.emit({ agentletId: 'machine-a', status: 'connected' });
      await flush();
      expect(context.profiles).toHaveLength(1);
      expect(auto!.alias).toBe('GitHub Copilot (Studio)');

      auto!.alias = 'My Copilot';
      deviceNames.saved = { 'machine-a': 'Other' };
      context.emit({ agentletId: 'machine-a', status: 'connected' });
      await flush();
      expect(auto!.alias).toBe('My Copilot');
      dispose();
    });
  });

  it('creates the filesystem proxy as a hidden Profile', async () => {
    const context = setup();
    context.gateway.discoverHarnesses.mockResolvedValue({
      harnesses: observation.harnesses.map((harness) => ({
        ...harness,
        id: 'proxy',
        displayName: 'Filesystem Proxy',
      })),
    });
    const dispose = context.start();
    await flush();
    expect(context.profiles[0]).toMatchObject({
      visible: false,
      launch: { kind: 'acp-harness', harnessId: 'proxy' },
    });
    dispose();
  });

  it('never automatically provisions the manual Custom wrapper', async () => {
    const context = setup();
    context.gateway.discoverHarnesses.mockResolvedValue({
      harnesses: observation.harnesses.map((harness) => ({
        ...harness,
        id: 'custom',
        workingDirPath: '/custom',
      })),
    });
    const dispose = context.start();
    await flush();
    expect(context.registry.createProfile).not.toHaveBeenCalled();
    dispose();
  });

  it('creates a persisted typed Profile with the daemon workspace and no auto-approval option', async () => {
    const context = setup();
    const dispose = context.start();
    await flush();
    expect(context.gateway.discoverHarnesses).toHaveBeenCalledWith(
      'machine-a',
      {
        prepareWorkspaces: true,
      },
    );
    expect(context.profiles[0]).toMatchObject({
      alias: 'GitHub Copilot (machine-a: linux x64)',
      agentletId: 'machine-a',
      workingDirPath: '/home/user/.agentlet/workspace/copilot',
      launch: {
        kind: 'acp-harness',
        harnessId: 'copilot',
        options: undefined,
      },
      customData: {
        discoveredAgent: {
          version: 1,
          agentletId: 'machine-a',
          harnessId: 'copilot',
        },
      },
    });
    dispose();
  });

  it('deduplicates repeated reports and preserves customized Profiles', async () => {
    const context = setup();
    const dispose = context.start();
    await flush();
    context.profiles[0]!.alias = 'My helper';
    context.profiles[0]!.customData!.preference = 'kept';
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.registry.createProfile).toHaveBeenCalledTimes(1);
    expect(context.profiles[0]).toMatchObject({
      id: 'profile-1',
      alias: 'My helper',
      customData: { preference: 'kept' },
    });
    dispose();
  });

  it('uses structured harness configuration for ready definitions', async () => {
    const context = setup();
    context.gateway.discoverHarnesses.mockResolvedValue({
      harnesses: observation.harnesses.map((harness) => ({
        ...harness,
      })),
    });
    const dispose = context.start();
    await flush();
    expect(context.profiles[0]?.launch).toEqual({
      kind: 'acp-harness',
      harnessId: 'copilot',
      options: undefined,
    });
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.registry.createProfile).toHaveBeenCalledOnce();
    dispose();
  });

  it.each([true, false] as const)(
    'leaves auto-approval off whether or not the definition supports it (%s)',
    async (autoApprove) => {
      const context = setup();
      context.gateway.discoverHarnesses.mockResolvedValue({
        harnesses: observation.harnesses.map((harness) => ({
          ...harness,
          capabilities: {
            autoApprove,
            customLaunchCommand: false,
          },
        })),
      });
      const dispose = context.start();
      await flush();
      expect(context.profiles[0]?.launch).toEqual({
        kind: 'acp-harness',
        harnessId: 'copilot',
        options: undefined,
      });
      dispose();
    },
  );

  it.each([
    { kind: 'acp-harness', harnessId: 'copilot' },
    {
      kind: 'acp-harness',
      harnessId: 'copilot',
      options: { autoApprove: false },
    },
  ] satisfies AgentProfile['launch'][])(
    'preserves existing automatic launch settings on reconnect: %j',
    async (launch) => {
      const context = setup();
      const existing: AgentProfile = {
        id: 'existing',
        alias: 'My Agent',
        agentletId: 'machine-a',
        workingDirPath: '/my/work',
        launch,
        customData: {
          discoveredAgent: {
            version: 1,
            agentletId: 'machine-a',
            harnessId: 'copilot',
          },
        },
      };
      context.profiles.push(existing);
      const original = structuredClone(existing);
      context.gateway.discoverHarnesses.mockResolvedValue({
        harnesses: observation.harnesses.map((harness) => ({
          ...harness,
          capabilities: {
            autoApprove: true,
            customLaunchCommand: false,
          },
        })),
      });
      const dispose = context.start();
      await flush();
      context.emit({ agentletId: 'machine-a', status: 'connected' });
      await flush();
      expect(context.registry.createProfile).not.toHaveBeenCalled();
      expect(context.profiles).toEqual([original]);
      dispose();
    },
  );

  it('creates one typed successor without changing the legacy Profile, default, or execution snapshot', async () => {
    const storageDir = mkdtempSync(join(tmpdir(), 'huabu-discovery-typed-'));
    const context = setup();
    let dispose: (() => void) | undefined;
    try {
      const registry = await createAgentProfileRegistry({
        store: new FileAgentProfileRegistryStore(storageDir),
      });
      const legacy = await registry.createProfile({
        launchKind: 'acp-command',
        alias: 'GitHub Copilot (machine-a: linux x64)',
        agentletId: 'machine-a',
        workingDirPath: '/custom/work',
        command: 'copilot --acp --model old-model',
        metadata: { cliId: 'copilot' },
        customData: {
          discoveredAgent: {
            version: 1,
            agentletId: 'machine-a',
            harnessId: 'copilot',
          },
          preference: 'preserved',
        },
      });
      const snapshot = await registry.snapshotProfile(legacy.id);
      const savedDefaults = {
        profileId: legacy.id,
        functionalModel: 'saved-model',
      };
      const write = vi.fn(async () => {});
      const defaults = new AgentDefaultsService({
        read: async () => savedDefaults,
        write,
        initialize: async () => savedDefaults,
      });
      context.gateway.discoverHarnesses.mockResolvedValue({
        harnesses: observation.harnesses.map((harness) => ({
          ...harness,
          capabilities: {
            autoApprove: true,
            customLaunchCommand: false,
          },
        })),
      });
      const start = (current: typeof registry) =>
        registerHarnessProfileDiscovery({
          gateway: context.gateway,
          getRegistry: () => current,
          log: context.log,
          onProfilesDiscovered: (profiles) =>
            defaults.initializeAgentDefaults(profiles),
        });
      dispose = start(registry);
      await flush();
      expect(context.log.warn).not.toHaveBeenCalled();
      expect(await registry.listProfiles()).toHaveLength(2);
      const typed = (await registry.listProfiles()).find(
        (profile) => profile.launch.kind === 'acp-harness',
      );
      expect(typed).toMatchObject({
        alias: 'GitHub Copilot (machine-a: linux x64) [copilot]',
        workingDirPath: observation.harnesses[0].workingDirPath,
        launch: { kind: 'acp-harness', harnessId: 'copilot' },
        customData: { discoveredAgent: legacy.customData?.discoveredAgent },
      });
      expect(typed?.launch).not.toHaveProperty('options.autoApprove', true);
      expect(typed?.id).not.toBe(legacy.id);
      expect(await registry.getProfile(legacy.id)).toEqual(legacy);
      expect(await registry.snapshotProfile(legacy.id)).toEqual(snapshot);
      if (!typed || typed.launch.kind !== 'acp-harness') {
        throw new Error('Expected a typed Profile');
      }
      await registry.patchProfile(typed.id, {
        alias: legacy.alias,
        launch: { ...typed.launch, options: { autoApprove: true } },
      });
      context.emit({ agentletId: 'machine-a', status: 'connected' });
      context.emit({ agentletId: 'machine-a', status: 'connected' });
      await flush();
      expect(await registry.listProfiles()).toHaveLength(2);
      const beforeRestart = await registry.listProfiles();
      dispose();
      const restored = await createAgentProfileRegistry({
        store: new FileAgentProfileRegistryStore(storageDir),
      });
      dispose = start(restored);
      await flush();
      expect(await restored.listProfiles()).toEqual(beforeRestart);
      expect(await defaults.getAgentDefaults()).toEqual(savedDefaults);
      expect(write).not.toHaveBeenCalled();
    } finally {
      dispose?.();
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('does not create a duplicate on repeated ready discovery', async () => {
    const context = setup();
    context.gateway.discoverHarnesses.mockResolvedValueOnce({
      harnesses: observation.harnesses.map((harness) => ({
        ...harness,
      })),
    });
    const dispose = context.start();
    await flush();
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.registry.createProfile).toHaveBeenCalledOnce();
    expect(context.profiles[0].launch.kind).toBe('acp-harness');
    dispose();
  });

  it('allows manual duplicates and isolates different machines', async () => {
    const context = setup(['machine-a', 'machine-b']);
    context.profiles.push({
      id: 'manual',
      alias: 'My project',
      agentletId: 'machine-a',
      workingDirPath: '/my/project',
      launch: { kind: 'acp-command', command: 'copilot --acp' },
      metadata: { cliId: 'copilot' },
    });
    const dispose = context.start();
    await flush();
    expect(context.profiles).toHaveLength(3);
    expect(context.profiles[0]!.workingDirPath).toBe('/my/project');
    expect(
      context.profiles.slice(1).map((profile) => profile.agentletId),
    ).toEqual(['machine-a', 'machine-b']);
    dispose();
  });

  it('deduplicates against the durable registry after a host restart', async () => {
    const storageDir = mkdtempSync(join(tmpdir(), 'huabu-discovery-'));
    const context = setup();
    let dispose: (() => void) | undefined;
    try {
      const registry = await createAgentProfileRegistry({
        store: new FileAgentProfileRegistryStore(storageDir),
      });
      dispose = registerHarnessProfileDiscovery({
        gateway: context.gateway,
        getRegistry: () => registry,
        log: context.log,
      });
      await flush();
      const original = (await registry.listProfiles())[0]!;
      await registry.patchProfile(original.id, { alias: 'Kept after restart' });
      dispose();

      const restored = await createAgentProfileRegistry({
        store: new FileAgentProfileRegistryStore(storageDir),
      });
      dispose = registerHarnessProfileDiscovery({
        gateway: context.gateway,
        getRegistry: () => restored,
        log: context.log,
      });
      await flush();
      expect(await restored.listProfiles()).toHaveLength(1);
      expect((await restored.listProfiles())[0]).toMatchObject({
        id: original.id,
        alias: 'Kept after restart',
      });
    } finally {
      dispose?.();
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('persists the default and preserves an explicit opt-in after restart', async () => {
    const storageDir = mkdtempSync(join(tmpdir(), 'huabu-discovery-approval-'));
    const context = setup();
    context.gateway.discoverHarnesses.mockResolvedValue({
      harnesses: observation.harnesses.map((harness) => ({
        ...harness,
        capabilities: {
          autoApprove: true,
          customLaunchCommand: false,
        },
      })),
    });
    let dispose: (() => void) | undefined;
    try {
      const registry = await createAgentProfileRegistry({
        store: new FileAgentProfileRegistryStore(storageDir),
      });
      dispose = registerHarnessProfileDiscovery({
        gateway: context.gateway,
        getRegistry: () => registry,
        log: context.log,
      });
      await flush();
      const profile = (await registry.listProfiles())[0];
      if (!profile)
        throw new Error('Expected an automatically discovered Profile');
      expect(profile.launch).toEqual({
        kind: 'acp-harness',
        harnessId: 'copilot',
      });
      await expect(
        (
          await createAgentProfileRegistry({
            store: new FileAgentProfileRegistryStore(storageDir),
          })
        ).getProfile(profile.id),
      ).resolves.toEqual(profile);
      const edited = await registry.patchProfile(profile.id, {
        expectedRevision: profile.revision ?? 0,
        launch: {
          kind: 'acp-harness',
          harnessId: 'copilot',
          options: { autoApprove: true },
        },
      });
      expect(profile.launch).not.toHaveProperty('options');
      dispose();
      const restored = await createAgentProfileRegistry({
        store: new FileAgentProfileRegistryStore(storageDir),
      });
      dispose = registerHarnessProfileDiscovery({
        gateway: context.gateway,
        getRegistry: () => restored,
        log: context.log,
      });
      await flush();
      expect(await restored.listProfiles()).toEqual([edited]);
      expect((await restored.getProfile(profile.id))?.launch).toMatchObject({
        options: { autoApprove: true },
      });
    } finally {
      dispose?.();
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('surfaces a persistence failure and retries on the next discovery', async () => {
    const context = setup();
    context.registry.createProfile.mockImplementationOnce(() => {
      throw new Error('Disk write failed');
    });
    const dispose = context.start();
    await flush();
    expect(context.profiles).toEqual([]);
    expect(context.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ message: 'Disk write failed' }),
      }),
      '[acp] harness discovery failed',
    );
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.profiles).toHaveLength(1);
    dispose();
  });

  it('permits recreation on discovery after ordinary deletion', async () => {
    const context = setup();
    const dispose = context.start();
    await flush();
    context.profiles.splice(0, 1);
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.profiles).toHaveLength(1);
    expect(context.profiles[0]!.id).toBe('profile-2');
    dispose();
  });

  it.each(['disconnect', 'dispose', 'reconnect'] as const)(
    'rejects old completions after %s',
    async (action) => {
      const context = setup();
      let resolveOld!: (result: HarnessDiscoveryResult) => void;
      context.gateway.discoverHarnesses.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      );
      const dispose = context.start();
      if (action === 'dispose') dispose();
      else
        context.emit({
          agentletId: 'machine-a',
          status: action === 'disconnect' ? 'disconnected' : 'connected',
        });
      await flush();
      const count = context.registry.createProfile.mock.calls.length;
      resolveOld({
        harnesses: observation.harnesses.map((harness) => ({
          ...harness,
          id: 'stale',
        })),
      });
      await flush();
      expect(context.registry.createProfile).toHaveBeenCalledTimes(count);
      expect(
        context.profiles.some((profile) => profile.metadata?.cliId === 'stale'),
      ).toBe(false);
      dispose();
    },
  );

  it('reports transport failure and retains existing Profiles', async () => {
    const context = setup();
    const dispose = context.start();
    await flush();
    context.gateway.discoverHarnesses.mockRejectedValueOnce(
      new Error('unsupported'),
    );
    context.emit({ agentletId: 'machine-a', status: 'connected' });
    await flush();
    expect(context.profiles).toHaveLength(1);
    expect(context.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        agentletId: 'machine-a',
        err: expect.any(Error),
      }),
      '[acp] harness discovery failed',
    );
    dispose();
  });

  it('does not create missing harnesses or Profiles without usable workspaces', async () => {
    const context = setup();
    context.gateway.discoverHarnesses.mockResolvedValueOnce({
      harnesses: [
        { ...observation.harnesses[0]!, status: 'not-found' },
        {
          ...observation.harnesses[0]!,
          workingDirPath: undefined,
          diagnostics: [
            { code: 'workspace_failed', message: 'Permission denied' },
          ],
        },
      ],
    });
    const dispose = context.start();
    await flush();
    expect(context.profiles).toEqual([]);
    expect(context.log.warn).toHaveBeenCalled();
    dispose();
  });
});
