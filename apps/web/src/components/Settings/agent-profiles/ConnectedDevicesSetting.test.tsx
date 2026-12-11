// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toast } from '@/components/Common/Toast';
import {
  getElectronBridge,
  type ElectronLocalAgentState,
} from '@/hooks/useElectron';
import { useDeviceEnrollmentStore } from '@/store/deviceEnrollmentStore';

import { ConnectedDevicesSetting } from './ConnectedDevicesSetting';

import type { ConnectedAgentletDevice } from '@/api/acp';
import type {
  AgentletDevice,
  AgentProfileView,
  EnrollmentList,
} from '@huabu/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useElectron', () => ({ getElectronBridge: vi.fn() }));
vi.mock('@/components/Common/Toast', () => ({ toast: vi.fn() }));
const enrollmentApi = vi.hoisted(() => ({
  listDeviceEnrollments: vi.fn(
    async (): Promise<EnrollmentList | null> => null,
  ),
  revokeDeviceEnrollment: vi.fn(async () => undefined),
}));
vi.mock('@/api/acp', () => enrollmentApi);
const refresh = vi.hoisted(() => vi.fn(async () => undefined));
const renameDevice = vi.hoisted(() => vi.fn(async () => undefined));
let connectedDevices: ConnectedAgentletDevice[] = [];
let knownDevices: AgentletDevice[] = [];
let folderPickerAgentletId: string | null = null;
vi.mock('@/store/acpProfilesStore', () => ({
  useAcpProfilesStore: (
    selector: (state: {
      refresh: typeof refresh;
      connectedDevices: ConnectedAgentletDevice[];
      knownDevices: AgentletDevice[];
      folderPickerAgentletId: string | null;
      renameDevice: typeof renameDevice;
    }) => unknown,
  ) =>
    selector({
      refresh,
      connectedDevices,
      knownDevices,
      folderPickerAgentletId,
      renameDevice,
    }),
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let onState: ((state: ElectronLocalAgentState) => void) | undefined;
const initial: ElectronLocalAgentState = {
  enabled: false,
  status: 'disabled',
  error: null,
};
const api = {
  getState: vi.fn(async () => initial),
  setEnabled: vi.fn(
    async (): Promise<ElectronLocalAgentState> => ({
      enabled: true,
      status: 'connecting',
      error: null,
    }),
  ),
  onState: vi.fn((callback: (state: ElectronLocalAgentState) => void) => {
    onState = callback;
    return vi.fn();
  }),
};

beforeEach(() => {
  vi.clearAllMocks();
  enrollmentApi.listDeviceEnrollments.mockResolvedValue(null);
  useDeviceEnrollmentStore.setState({
    available: undefined,
    devices: new Map(),
    loading: false,
    error: null,
  });
  renameDevice.mockReset().mockResolvedValue(undefined);
  connectedDevices = [];
  knownDevices = [];
  folderPickerAgentletId = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.mocked(getElectronBridge).mockReturnValue({
    isElectron: true,
    isRemoteServer: true,
    platform: 'darwin',
    titleBarHeight: 36,
    versions: { node: '', chrome: '', electron: '' },
    localAgent: api,
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('connected device settings', () => {
  it.each([
    [true, 'cancel'],
    [true, 'disconnect'],
    [true, 'error'],
    [false, 'cancel'],
    [false, 'disconnect'],
    [false, 'error'],
  ] as const)(
    'restores focus after Disconnect (identity=%s, outcome=%s)',
    async (withIdentity, outcome) => {
      const current: ElectronLocalAgentState = {
        enabled: true,
        status: 'connected',
        error: null,
        ...(withIdentity ? { agentletId: 'this-device' } : {}),
      };
      await act(async () => root.render(<ConnectedDevicesSetting />));
      await act(async () => onState?.(current));
      let finish!: () => void;
      api.setEnabled.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              outcome === 'error'
                ? reject(new Error('Disconnect failed'))
                : resolve(
                    outcome === 'cancel'
                      ? current
                      : { ...current, enabled: false, status: 'disabled' },
                  );
          }),
      );
      await openDeviceMenu();
      const item =
        document.querySelector<HTMLButtonElement>('[role="menuitem"]');
      expect(item).toBeTruthy();
      act(() => item?.focus());
      await act(async () => item?.click());
      expect(document.querySelector('[role="menu"]')).toBeNull();
      await act(async () => finish());
      await act(
        async () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
      const target =
        !withIdentity && outcome === 'disconnect'
          ? [...container.querySelectorAll('button')].find(
              (button) => button.textContent === 'settings.localAgentConnect',
            )
          : container.querySelector('[aria-label="settings.deviceActions"]');
      expect(target).toBeTruthy();
      expect(document.activeElement).toBe(target);
      if (outcome === 'error')
        expect(container.querySelector('[role="alert"]')?.textContent).toBe(
          'Disconnect failed',
        );
    },
  );

  async function openDeviceMenu(element: ParentNode = container) {
    const trigger = element.querySelector<HTMLButtonElement>(
      '[aria-label="settings.deviceActions"]',
    );
    if (trigger?.getAttribute('aria-expanded') !== 'true')
      await act(async () => trigger?.click());
    return document.querySelector('[role="menu"]');
  }

  it('does not steal focus while a legacy Disconnect finishes', async () => {
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await act(async () =>
      onState?.({ enabled: true, status: 'connected', error: null }),
    );
    let finish!: () => void;
    api.setEnabled.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(initial);
        }),
    );
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    try {
      await disconnectLocal();
      act(() => outside.focus());
      await act(async () => finish());
      await act(
        async () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  async function disconnectLocal(element: ParentNode = container) {
    const menu = await openDeviceMenu(element);
    const button = [
      ...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    ].find((item) => item.textContent === 'settings.localAgentDisconnect');
    expect(button).toBeTruthy();
    await act(async () => button?.click());
  }
  async function editDeviceName() {
    vi.mocked(getElectronBridge).mockReturnValue(null);
    connectedDevices = [
      {
        agentletId: 'device-id',
        displayName: 'Office PC',
        version: '1.0.0',
        connectedAt: '2026-01-01T00:00:00.000Z',
        profileCount: 2,
      },
    ];
    await act(async () => root.render(<ConnectedDevicesSetting />));
    expect(document.activeElement).not.toBe(container.querySelector('button'));
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="settings.deviceActions"]',
        )
        ?.click(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((button) => button.textContent === 'settings.renameDevice')
        ?.click(),
    );
    const input = container.querySelector('input');
    if (!input) throw new Error('Missing device name input');
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Office PC');
    return input;
  }

  function typeName(input: HTMLInputElement, value: string) {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      if (!setter) throw new Error('Missing native input setter');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('renames by exact identity on Enter and restores focus', async () => {
    const input = await editDeviceName();
    typeName(input, '  Work PC  ');
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(renameDevice).toHaveBeenCalledExactlyOnceWith(
      'device-id',
      'Work PC',
    );
    expect(container.querySelector('input')).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'settings.deviceActions',
    );
  });

  it('rejects blank names and cancels with Escape without saving', async () => {
    const input = await editDeviceName();
    typeName(input, ' ');
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'settings.deviceNameInvalid',
    );
    expect(renameDevice).not.toHaveBeenCalled();
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('Office PC');
  });

  it('retains failed drafts and allows retry without duplicate in-flight saves', async () => {
    const input = await editDeviceName();
    typeName(input, 'Work PC');
    renameDevice.mockRejectedValueOnce(new Error('Device disconnected'));
    const saveButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'actions.save',
    );
    if (!saveButton) throw new Error('Missing Save button');
    await act(async () => {
      saveButton.click();
      saveButton.click();
    });
    expect(renameDevice).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('Work PC');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Device disconnected',
    );
    await act(async () => saveButton.click());
    expect(renameDevice).toHaveBeenCalledTimes(2);
    expect(container.querySelector('input')).toBeNull();
  });

  it('does not expose local actions in a browser', async () => {
    vi.mocked(getElectronBridge).mockReturnValue(null);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    expect(container.textContent).toBe('settings.noConnectedDevices');
    expect(container.querySelector('button')).toBeNull();
    expect(api.getState).not.toHaveBeenCalled();
  });

  it('shows a compact device connection row without explanatory copy', async () => {
    await act(async () => root.render(<ConnectedDevicesSetting />));
    expect(container.textContent).toContain('settings.localAgentTitle');
    expect(container.textContent).not.toContain(
      'settings.localAgentDescription',
    );
    expect(container.querySelector('.setting-row')?.classList).not.toContain(
      'flex-col',
    );
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('button')?.textContent).toBe(
      'settings.localAgentConnect',
    );
  });

  it('shows the actual device name with ID and version directly in its menu before connecting', async () => {
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await act(async () =>
      onState?.({
        enabled: false,
        status: 'disabled',
        error: null,
        device: {
          agentletId: 'this-device',
          displayName: 'My computer: darwin arm64',
          version: '2.3.4',
        },
      }),
    );
    const row = container.querySelector('.setting-row');
    expect(row?.textContent).toContain('My computer: darwin arm64');
    expect(row?.textContent).toContain('settings.localAgentThisDevice');
    expect(row?.textContent).not.toContain('this-device');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[aria-label="settings.deviceActions"]',
        )
        ?.click(),
    );
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(
      'this-device',
    );
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(
      '2.3.4',
    );
    expect(row?.textContent).toContain('settings.localAgentConnect');
    expect(api.setEnabled).not.toHaveBeenCalled();
  });

  it.each([undefined, '1.2.3'])(
    'fills missing local metadata without replacing the saved name or known version (%s)',
    async (version) => {
      knownDevices = [
        { agentletId: 'this-device', displayName: 'Saved Mac name', version },
      ];
      await act(async () =>
        root.render(<ConnectedDevicesSetting onAdd={vi.fn()} />),
      );
      await act(async () =>
        onState?.({
          enabled: false,
          status: 'disabled',
          error: null,
          device: {
            agentletId: 'this-device',
            displayName: 'Runtime name',
            version: '2.3.4',
          },
        }),
      );
      const card = container.querySelector('[data-device-id="this-device"]');
      expect(card?.textContent).toContain('Saved Mac name');
      expect(card?.textContent).not.toContain('Runtime name');
      expect(card?.textContent).toContain('settings.localAgentConnect');
      expect(card?.querySelector('[data-editor-trigger]')).toBeNull();
      const menu = await openDeviceMenu();
      expect(menu?.textContent).toContain(version ?? '2.3.4');
      expect(menu?.textContent).not.toContain('settings.renameDevice');
      expect(api.setEnabled).not.toHaveBeenCalled();
      expect(renameDevice).not.toHaveBeenCalled();
      expect(knownDevices[0].version).toBe(version);
    },
  );

  it('connects without a token input and updates independently from Settings actions', async () => {
    await act(async () => root.render(<ConnectedDevicesSetting />));
    expect(container.querySelector('input')).toBeNull();
    await act(async () => container.querySelector('button')?.click());
    expect(api.setEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(container.textContent).toContain('settings.localAgentConnecting');
    await act(async () =>
      onState?.({ enabled: true, status: 'connected', error: null }),
    );
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).not.toContain(
      'settings.localAgentDisconnect',
    );
    await disconnectLocal();
    expect(api.setEnabled).toHaveBeenLastCalledWith(false);
  });

  it('shows authorization failure with reconnect and disconnect controls', async () => {
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await act(async () =>
      onState?.({
        enabled: true,
        status: 'authorization-required',
        error: 'Authorization rejected',
      }),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Authorization rejected',
    );
    expect(container.textContent).toContain('settings.localAgentReconnect');
    expect((await openDeviceMenu())?.textContent).toContain(
      'settings.localAgentDisconnect',
    );
  });

  it('surfaces IPC failures and leaves the action available for retry', async () => {
    api.setEnabled.mockRejectedValueOnce(new Error('Connection unavailable'));
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await act(async () => container.querySelector('button')?.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Connection unavailable',
    );
    expect(container.querySelector('button')?.disabled).toBe(false);
  });

  it('shows stopping status and disables disconnect while local tasks are stopping', async () => {
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await act(async () =>
      onState?.({
        enabled: true,
        status: 'stopping',
        error: null,
        agentletId: 'local',
      }),
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'settings.localAgentStopping',
    );
    const menu = await openDeviceMenu();
    const disconnect = [
      ...(menu?.querySelectorAll<HTMLButtonElement>('button') ?? []),
    ].find((button) => button.textContent === 'settings.localAgentDisconnect');
    expect(disconnect?.disabled).toBe(true);
    expect(api.setEnabled).not.toHaveBeenCalled();
  });

  it('merges desktop controls into the exact device row, not a matching hostname', async () => {
    const device: ConnectedAgentletDevice = {
      agentletId: 'this-device',
      displayName: 'My computer: darwin arm64',
      hostname: 'My computer',
      platform: 'darwin',
      arch: 'arm64',
      version: '1.0.0',
      connectedAt: '2026-01-01T00:00:00.000Z',
      profileCount: 2,
    };
    connectedDevices = [{ ...device, agentletId: 'another-device' }, device];
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await act(async () =>
      onState?.({
        enabled: true,
        status: 'connected',
        error: null,
        agentletId: 'this-device',
      }),
    );
    const rows = container.querySelectorAll('.setting-row');
    expect(rows).toHaveLength(2);
    expect(container.textContent).not.toContain('settings.localAgentTitle');
    expect(
      rows[0].closest('[data-device-id]')?.getAttribute('data-device-id'),
    ).toBe('this-device');
    expect(rows[0].textContent).toContain('settings.localAgentThisDevice');
    expect(rows[1].textContent).not.toContain('settings.localAgentThisDevice');
    expect(connectedDevices[0].agentletId).toBe('another-device');
    expect(rows[0].querySelector('p + p')).toBeNull();
    expect(
      rows[0].querySelector('.setting-row-control')?.textContent,
    ).not.toContain('1.0.0');
    expect(rows[0].querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).not.toContain(
      'settings.localAgentDisconnect',
    );
    expect(rows[1].querySelector('button[aria-expanded]')).not.toBeNull();
    await disconnectLocal(rows[0]);
    expect(api.setEnabled).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('keeps reconnect controls available when the device disappears from the server list', async () => {
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await act(async () =>
      onState?.({
        enabled: true,
        status: 'reconnecting',
        agentletId: 'this-device',
        error: null,
      }),
    );
    expect(container.querySelectorAll('.setting-row')).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'settings.localAgentReconnecting',
    );
    expect((await openDeviceMenu())?.textContent).toContain(
      'settings.localAgentDisconnect',
    );
  });

  it('shows server devices in a browser without desktop connection controls', async () => {
    vi.mocked(getElectronBridge).mockReturnValue(null);
    connectedDevices = [
      {
        agentletId: 'server-device',
        displayName: 'Server: linux x64',
        version: '1.0.0',
        connectedAt: '2026-01-01T00:00:00.000Z',
        profileCount: 1,
      },
    ];
    await act(async () => root.render(<ConnectedDevicesSetting />));
    expect(container.querySelectorAll('.setting-row')).toHaveLength(1);
    expect(container.textContent).toContain('Server: linux x64');
    expect(
      container.querySelector('button')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(api.setEnabled).not.toHaveBeenCalled();
  });

  it('keeps local Profiles and collapse state in the same card across disconnect and reconnect', async () => {
    const device = {
      agentletId: 'this-device',
      displayName: 'Saved Mac name',
      version: '1.0',
      connectedAt: '2026-01-01T00:00:00.000Z',
      profileCount: 1,
    };
    const profiles: AgentProfileView[] = [
      {
        id: 'local-profile',
        alias: 'Local reviewer',
        agentletId: device.agentletId,
        workingDirPath: '/work',
        launch: { kind: 'acp-command', command: 'review' },
      },
    ];
    connectedDevices = [device];
    knownDevices = [device];
    await act(async () =>
      root.render(
        <ConnectedDevicesSetting
          profiles={profiles}
          renderProfile={(profile) => (
            <span key={profile.id}>{profile.alias}</span>
          )}
          onAdd={vi.fn()}
        />,
      ),
    );
    await act(async () =>
      onState?.({
        enabled: true,
        status: 'connected',
        error: null,
        agentletId: device.agentletId,
      }),
    );
    const card = container.querySelector('[data-device-id="this-device"]');
    const fold = card?.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    );
    await act(async () => fold?.click());
    connectedDevices = [];
    await act(async () =>
      onState?.({
        enabled: false,
        status: 'disabled',
        error: null,
        device: { ...device, displayName: 'Runtime name' },
      }),
    );
    expect(container.querySelector('[data-device-id="this-device"]')).toBe(
      card,
    );
    expect(card?.textContent).toContain('Saved Mac name');
    expect(card?.textContent).toContain('Local reviewer');
    expect(card?.querySelector('[role="status"]')).toBeNull();
    expect(fold?.getAttribute('aria-expanded')).toBe('false');
    expect(card?.querySelector('[data-editor-trigger]')).toBeNull();
    const connect = [...(card?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'settings.localAgentConnect',
    );
    expect(connect).toBeTruthy();
    await act(async () => connect?.click());
    expect(api.setEnabled).toHaveBeenLastCalledWith(true);
    connectedDevices = [device];
    await act(async () =>
      onState?.({
        enabled: true,
        status: 'connected',
        error: null,
        agentletId: device.agentletId,
      }),
    );
    expect(fold?.getAttribute('aria-expanded')).toBe('false');
    expect(
      card?.querySelector('[data-editor-trigger="create:this-device"]'),
    ).not.toBeNull();
    expect(card?.textContent).not.toContain('settings.localAgentConnect');
  });

  it('shows known offline devices and unresolved targets without remote connection actions', async () => {
    vi.mocked(getElectronBridge).mockReturnValue(null);
    knownDevices = [
      {
        agentletId: 'office',
        hostname: 'desktop',
        displayName: 'Office PC',
        version: '2.0',
      },
      { agentletId: 'empty', displayName: 'Empty device' },
    ];
    const profiles: AgentProfileView[] = [
      {
        id: 'a',
        alias: 'Reviewer',
        agentletId: 'desktop',
        workingDirPath: '/work',
        launch: { kind: 'acp-command', command: 'review' },
      },
      {
        id: 'b',
        alias: 'Unknown',
        agentletId: 'lost',
        workingDirPath: '/work',
        launch: { kind: 'acp-command', command: 'review' },
      },
    ];
    await act(async () =>
      root.render(
        <ConnectedDevicesSetting
          profiles={profiles}
          renderProfile={(profile) => (
            <span key={profile.id}>{profile.alias}</span>
          )}
          onAdd={vi.fn()}
        />,
      ),
    );
    const office = container.querySelector('[data-device-id="office"]');
    expect(office?.textContent).toContain('Reviewer');
    expect(office?.querySelector('[role="status"]')?.textContent).toBe(
      'settings.localAgentDisabled',
    );
    expect(
      container.querySelector('[data-device-id="lost"]')?.textContent,
    ).toContain('Unknown');
    expect(container.querySelector('[data-device-id="empty"]')).not.toBeNull();
    expect(container.querySelector('[data-editor-trigger]')).toBeNull();
    expect(container.textContent).not.toContain('settings.localAgentConnect');
    const menu = await openDeviceMenu();
    expect(menu?.textContent).not.toContain('settings.renameDevice');
    expect(menu?.textContent).not.toContain('settings.localAgentDisconnect');
    expect(menu?.textContent).toContain('office');
    expect(api.getState).not.toHaveBeenCalled();
  });

  it('keeps the desktop-managed device local while it starts offline in local-server Electron', async () => {
    vi.mocked(getElectronBridge).mockReturnValue({
      isElectron: true,
      isRemoteServer: false,
      platform: 'linux',
      titleBarHeight: 36,
      versions: { node: '', chrome: '', electron: '' },
    });
    const local = { agentletId: 'this-device', displayName: 'Saved name' };
    knownDevices = [local, { agentletId: 'office', displayName: 'Office PC' }];
    folderPickerAgentletId = local.agentletId;
    const onReconnect = vi.fn();
    await act(async () =>
      root.render(<ConnectedDevicesSetting onReconnect={onReconnect} />),
    );
    const rows = container.querySelectorAll('[data-device-id]');
    expect(rows[0].getAttribute('data-device-id')).toBe('this-device');
    expect(rows[0].textContent).toContain('settings.localAgentThisDevice');
    expect(rows[0].querySelector('[role="status"]')?.textContent).toBe(
      'settings.localAgentDisabled',
    );
    // The desktop supervisor restarts its own device; only other devices
    // offer the manual Reconnect steps.
    expect((await openDeviceMenu(rows[0]))?.textContent).not.toContain(
      'settings.localAgentReconnect',
    );
    await act(async () =>
      rows[0]
        .querySelector<HTMLButtonElement>(
          '[aria-label="settings.deviceActions"]',
        )
        ?.click(),
    );
    expect((await openDeviceMenu(rows[1]))?.textContent).toContain(
      'settings.localAgentReconnect',
    );
  });

  it('retains the connected state when native disconnect confirmation is cancelled', async () => {
    api.setEnabled.mockResolvedValueOnce({
      enabled: true,
      status: 'connected',
      error: null,
      agentletId: 'this-device',
    });
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await act(async () =>
      onState?.({
        enabled: true,
        status: 'connected',
        error: null,
        agentletId: 'this-device',
      }),
    );
    await disconnectLocal();
    expect(container.textContent).not.toContain('settings.localAgentConnect');
    expect((await openDeviceMenu())?.textContent).toContain(
      'settings.localAgentDisconnect',
    );
  });

  it('keeps the connect-this-device entry first before and after connecting', async () => {
    connectedDevices = [
      {
        agentletId: 'server-device',
        displayName: 'Server: linux x64',
        version: '1.0.0',
        connectedAt: '2026-01-01T00:00:00.000Z',
        profileCount: 1,
      },
    ];
    await act(async () => root.render(<ConnectedDevicesSetting />));
    const rows = container.querySelectorAll('.setting-row');
    expect(rows).toHaveLength(2);
    expect(rows[1].textContent).toContain('Server: linux x64');
    expect(rows[1].querySelector('button')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(rows[0].textContent).toContain('settings.localAgentTitle');
    expect(rows[0].querySelector('button')?.textContent).toBe(
      'settings.localAgentConnect',
    );
    expect(container.querySelector('[role="status"]')).toBeNull();
    connectedDevices = [
      ...connectedDevices,
      {
        agentletId: 'this-device',
        displayName: 'My computer',
        version: '1.0.0',
        connectedAt: '2026-01-01T00:00:00.000Z',
        profileCount: 2,
      },
    ];
    await act(async () =>
      onState?.({
        enabled: true,
        status: 'connected',
        error: null,
        agentletId: 'this-device',
      }),
    );
    const connectedRows = container.querySelectorAll('.setting-row');
    expect(connectedRows).toHaveLength(2);
    expect(connectedRows[0].textContent).toContain('My computer');
    expect(connectedRows[0].textContent).toContain(
      'settings.localAgentThisDevice',
    );
    expect((await openDeviceMenu(connectedRows[0]))?.textContent).toContain(
      'settings.localAgentDisconnect',
    );
    expect(connectedRows[1].textContent).toContain('Server: linux x64');
  });
});

describe('enrolled devices', () => {
  const entry = (
    agentletId: string,
    enrollmentId: string,
    state: { active: boolean; revokedAt: string | null },
  ) => ({
    agentletId,
    enrollmentId,
    createdAt: '2026-12-08T10:00:00.000Z',
    ...state,
  });
  const ids = {
    old: '11111111-1111-4111-8111-111111111111',
    current: '22222222-2222-4222-8222-222222222222',
    reset: '33333333-3333-4333-8333-333333333333',
    replacement: '44444444-4444-4444-8444-444444444444',
  };
  const revoked = { active: false, revokedAt: '2026-12-08T10:05:00.000Z' };
  const active = { active: true, revokedAt: null };

  beforeEach(() => {
    vi.mocked(getElectronBridge).mockReturnValue(null);
    vi.mocked(toast).mockClear();
  });

  function row(agentletId: string) {
    return container.querySelector<HTMLElement>(
      `[data-device-id="${agentletId}"]`,
    );
  }
  async function menuItems(agentletId: string) {
    const trigger = row(agentletId)?.querySelector<HTMLButtonElement>(
      '[aria-label="settings.deviceActions"]',
    );
    await act(async () => trigger?.click());
    return [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ];
  }
  async function chooseRevoke(agentletId: string) {
    const revoke = (await menuItems(agentletId)).find(
      (item) => item.textContent === 'settings.revokeDeviceAccess',
    );
    expect(revoke).toBeTruthy();
    await act(async () => revoke?.click());
    // The menu closes once Revoke access is chosen; the row stays on screen.
    expect(document.querySelector('[role="menu"]')).toBeNull();
    return document.querySelector('[role="dialog"]');
  }
  async function confirm() {
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((item) => item.textContent === 'settings.revokeDeviceAccess');
    await act(async () => button?.click());
  }
  const frame = () =>
    act(
      async () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );

  it('refreshes enrollment after connecting or replacing a connection while Settings stays open', async () => {
    const device = {
      agentletId: 'lab',
      displayName: 'Lab',
      version: '1',
      connectedAt: '2026-12-08T10:00:00.000Z',
      profileCount: 0,
    };
    let resolveFirst!: (list: EnrollmentList) => void;
    const first = new Promise<EnrollmentList>((resolve) => {
      resolveFirst = resolve;
    });
    enrollmentApi.listDeviceEnrollments
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce([entry('lab', ids.replacement, active)]);
    const render = () =>
      act(async () => root.render(<ConnectedDevicesSetting />));
    await render();
    connectedDevices = [device];
    await render();
    expect((await menuItems('lab')).map((item) => item.textContent)).toContain(
      'settings.revokeDeviceAccess',
    );
    await act(async () => resolveFirst([]));
    expect(
      useDeviceEnrollmentStore.getState().devices.get('lab')
        ?.activeEnrollmentId,
    ).toBe(ids.current);
    connectedDevices = [{ ...device, displayName: 'Renamed' }];
    await render();
    expect(enrollmentApi.listDeviceEnrollments).toHaveBeenCalledTimes(2);
    connectedDevices = [{ ...device, connectedAt: '2026-12-08T10:05:00.000Z' }];
    await render();
    expect(
      useDeviceEnrollmentStore.getState().devices.get('lab')
        ?.activeEnrollmentId,
    ).toBe(ids.replacement);
    expect(enrollmentApi.listDeviceEnrollments).toHaveBeenCalledTimes(3);
  });

  it('keeps the confirmed revocation when an older list finishes and accepts a later re-enrollment', async () => {
    const store = useDeviceEnrollmentStore.getState();
    let resolveOlder!: (list: EnrollmentList) => void;
    const older = new Promise<EnrollmentList>((resolve) => {
      resolveOlder = resolve;
    });
    const current = entry('lab', ids.current, active);
    enrollmentApi.listDeviceEnrollments
      .mockReturnValueOnce(older)
      .mockResolvedValueOnce([current])
      .mockResolvedValueOnce([entry('lab', ids.current, revoked)]);
    const delayed = store.load();
    expect(await store.revoke('lab', ids.current)).toEqual({
      outcome: 'revoked',
    });
    resolveOlder([current]);
    await delayed;
    expect(useDeviceEnrollmentStore.getState().devices.get('lab')?.status).toBe(
      'revoked',
    );
    enrollmentApi.listDeviceEnrollments.mockRejectedValueOnce(
      new Error('offline'),
    );
    await store.load();
    expect(useDeviceEnrollmentStore.getState().error).toBe('offline');
    enrollmentApi.listDeviceEnrollments.mockResolvedValueOnce([
      entry('lab', ids.replacement, active),
    ]);
    await store.load();
    expect(
      useDeviceEnrollmentStore.getState().devices.get('lab')
        ?.activeEnrollmentId,
    ).toBe(ids.replacement);
    expect(useDeviceEnrollmentStore.getState().error).toBeNull();
  });

  it('lists an offline device with no Profile and reports revocation only once a recheck confirms it', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([
        entry('lab', ids.old, revoked),
        entry('lab', ids.current, active),
      ])
      // Recheck before deleting, then after.
      .mockResolvedValueOnce([
        entry('lab', ids.old, revoked),
        entry('lab', ids.current, active),
      ])
      .mockResolvedValueOnce([
        entry('lab', ids.old, revoked),
        entry('lab', ids.current, revoked),
      ]);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    expect(row('lab')?.textContent).toContain('lab');
    expect(row('lab')?.textContent).toContain('settings.localAgentDisabled');
    const dialog = await chooseRevoke('lab');
    expect(dialog?.textContent).toContain('settings.revokeDeviceAccessConfirm');
    expect(enrollmentApi.revokeDeviceEnrollment).not.toHaveBeenCalled();
    await confirm();
    expect(
      enrollmentApi.revokeDeviceEnrollment,
    ).toHaveBeenCalledExactlyOnceWith(ids.current);
    expect(toast).toHaveBeenCalledWith('settings.revokeDeviceAccessDone', {
      tone: 'success',
    });
    expect(refresh).toHaveBeenCalledWith({ background: true });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(row('lab')?.textContent).toContain('settings.deviceAccessRevoked');
    await frame();
    // Focus returns to that device's actions.
    expect(document.activeElement?.getAttribute('data-device-actions')).toBe(
      'lab',
    );
  });

  it('asks again when the device enrolled again while the confirmation was open', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce([
        entry('lab', ids.current, revoked),
        entry('lab', ids.replacement, active),
      ])
      .mockResolvedValueOnce([
        entry('lab', ids.current, revoked),
        entry('lab', ids.replacement, active),
      ])
      .mockResolvedValueOnce([
        entry('lab', ids.current, revoked),
        entry('lab', ids.replacement, revoked),
      ]);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    await confirm();
    // Nothing deleted yet; the owner sees the replacement and decides.
    expect(enrollmentApi.revokeDeviceEnrollment).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'settings.revokeDeviceReplacedConfirm',
    );
    await confirm();
    expect(
      enrollmentApi.revokeDeviceEnrollment,
    ).toHaveBeenCalledExactlyOnceWith(ids.replacement);
    expect(toast).toHaveBeenCalledWith('settings.revokeDeviceAccessDone', {
      tone: 'success',
    });
  });

  it('does not claim success when nothing was active any more', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce([entry('lab', ids.current, revoked)]);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    await confirm();
    expect(enrollmentApi.revokeDeviceEnrollment).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('settings.revokeDeviceAccessInactive', {
      tone: 'info',
    });
  });

  it('reports an unconfirmed result when the list cannot be read after revoking', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockRejectedValueOnce(new Error('Service unavailable'));
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    await confirm();
    expect(enrollmentApi.revokeDeviceEnrollment).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(
      'settings.revokeDeviceAccessUnverified',
      { tone: 'warning' },
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'settings.enrolledDevicesLoadFailed',
    );
  });

  it('revokes nothing when the current state cannot be checked, and keeps the confirmation open', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockRejectedValueOnce(new Error('Service unavailable'));
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    await confirm();
    expect(enrollmentApi.revokeDeviceEnrollment).not.toHaveBeenCalled();
    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toBe('settings.revokeDeviceAccessCheckFailed');
  });

  it('treats a missing list before revoking as unavailable and sends nothing', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce(null);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    await confirm();
    expect(enrollmentApi.revokeDeviceEnrollment).not.toHaveBeenCalled();
    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toBe('settings.revokeDeviceAccessCheckFailed');
  });

  it('does not report success when the list is missing after revoking', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce(null);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    await confirm();
    expect(enrollmentApi.revokeDeviceEnrollment).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(
      'settings.revokeDeviceAccessUnverified',
      { tone: 'warning' },
    );
    expect(toast).not.toHaveBeenCalledWith(
      'settings.revokeDeviceAccessDone',
      expect.anything(),
    );
  });

  it.each([
    [
      'confirms a revocation whose acknowledgement was lost',
      [entry('lab', ids.current, revoked)],
      'settings.revokeDeviceAccessDone',
      'success',
    ],
    [
      'reports an unconfirmed result when the recheck after a lost acknowledgement is unavailable',
      null,
      'settings.revokeDeviceAccessUnverified',
      'warning',
    ],
  ] as const)('%s', async (_name, recheck, message, tone) => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce(recheck as EnrollmentList | null);
    enrollmentApi.revokeDeviceEnrollment.mockRejectedValueOnce(
      new TypeError('Failed to fetch'),
    );
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    await confirm();
    expect(enrollmentApi.revokeDeviceEnrollment).toHaveBeenCalledOnce();
    expect(enrollmentApi.listDeviceEnrollments).toHaveBeenCalledTimes(3);
    expect(toast).toHaveBeenCalledWith(message, { tone });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps the confirmation open when a failed revocation left the device active', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce([entry('lab', ids.current, active)])
      .mockResolvedValueOnce([entry('lab', ids.current, active)]);
    enrollmentApi.revokeDeviceEnrollment.mockRejectedValueOnce(
      new Error('Service unavailable'),
    );
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    await confirm();
    expect(toast).not.toHaveBeenCalled();
    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toBe('settings.revokeDeviceAccessUnchanged');
  });

  it('shows a failed list load with a retry, then the enrolled devices', async () => {
    enrollmentApi.listDeviceEnrollments
      .mockRejectedValueOnce(new Error('Service unavailable'))
      .mockResolvedValueOnce([entry('lab', ids.current, active)]);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('settings.enrolledDevicesLoadFailed');
    expect(row('lab')).toBeNull();
    const retry = [...(alert?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'settings.agentletEnrollmentRetry',
    );
    await act(async () => retry?.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(row('lab')).not.toBeNull();
  });

  it('returns focus to the device actions after Cancel', async () => {
    enrollmentApi.listDeviceEnrollments.mockResolvedValueOnce([
      entry('lab', ids.current, active),
    ]);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    await chooseRevoke('lab');
    const cancel = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((item) => item.textContent === 'actions.cancel');
    await act(async () => cancel?.click());
    await frame();
    expect(document.activeElement?.getAttribute('data-device-actions')).toBe(
      'lab',
    );
  });

  it('marks a reset-invalidated device for re-enrollment without offering revoke', async () => {
    knownDevices = [{ agentletId: 'desk', displayName: 'Desk PC' }];
    enrollmentApi.listDeviceEnrollments.mockResolvedValue([
      entry('desk', ids.reset, { active: false, revokedAt: null }),
    ]);
    await act(async () => root.render(<ConnectedDevicesSetting />));
    expect(row('desk')?.textContent).toContain(
      'settings.deviceReenrollmentNeeded',
    );
    expect(
      (await menuItems('desk')).some(
        (item) => item.textContent === 'settings.revokeDeviceAccess',
      ),
    ).toBe(false);
  });
});
