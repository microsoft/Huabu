// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AgentStep } from './AgentStep';
import { OnboardingDialog } from './OnboardingLayout';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  openSettings: vi.fn(),
  recheck: vi.fn(),
  remoteDesktop: false,
  /** The Server's host when the page is served from another machine. */
  remoteHost: null as string | null,
  /** This computer's own connection, in a desktop app on a remote Server. */
  localAgent: { status: 'disabled' } as { status: string; agentletId?: string },
  copy: vi.fn(async (_text: string) => {}),
  /** What the connected device's catalogue says about each supported Agent. */
  catalogue: [] as Array<{
    id: string;
    displayName: string;
    status: 'ready' | 'adapter-missing' | 'not-found';
    installHint: string;
  }>,
  catalogueTarget: undefined as undefined | { agentletId?: string },
  catalogueEnabled: false,
  state: {
    loaded: true,
    loading: false,
    initStarted: false,
    error: null as Error | null,
    profiles: [] as Array<{ id: string; alias: string; visible?: boolean }>,
    selectableProfileIds: [] as string[],
    connectedDevices: [] as Array<{ agentletId: string; displayName: string }>,
    folderPickerAgentletId: null as string | null,
    init: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../Common/Toast', () => ({ toast: mocks.toast }));
vi.mock('../../hooks/useElectron', () => ({
  getElectronBridge: () =>
    mocks.remoteDesktop
      ? {
          isRemoteServer: true,
          localAgent: {
            getState: async () => mocks.localAgent,
            onState: () => () => {},
          },
        }
      : null,
}));
vi.mock('../../utils/io/clipboard', () => ({
  copyToClipboard: (text: string) => mocks.copy(text),
}));
vi.mock('../../store/acpProfilesStore', () => ({
  useAcpProfilesStore: Object.assign(
    (select: (state: typeof mocks.state) => unknown) => select(mocks.state),
    { getState: () => mocks.state },
  ),
}));
vi.mock('./remoteServer', () => ({
  remoteServerHost: () => mocks.remoteHost,
}));
vi.mock('../../store/settingsUiStore', () => ({
  useSettingsUiStore: (
    select: (state: { open: typeof mocks.openSettings }) => unknown,
  ) => select({ open: mocks.openSettings }),
}));
vi.mock('../Settings/agent-profiles/useDetectedClis', () => ({
  useDetectedClis: (enabled: boolean, target: { agentletId?: string }) => {
    mocks.catalogueEnabled = enabled;
    mocks.catalogueTarget = target;
    return {
      detectedClis: enabled ? mocks.catalogue : [],
      loaded: true,
      error: null,
      recheck: mocks.recheck,
    };
  },
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const onFinish = vi.fn();

const render = () =>
  act(async () =>
    root.render(
      <OnboardingDialog>
        <AgentStep onFinish={onFinish} />
      </OnboardingDialog>,
    ),
  );
/** The step is laid out in the guide's dialog, outside the mounted tree. */
const guide = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (text: string) =>
  [...guide().querySelectorAll<HTMLButtonElement>('button')].find((item) =>
    item.textContent?.includes(text),
  );
const click = async (element: Element | undefined) => {
  expect(element).toBeDefined();
  await act(async () => (element as HTMLElement).click());
};
const rows = () =>
  [...guide().querySelectorAll('li')].map((row) => row.textContent);

const CLAUDE = { id: 'claude-1', alias: 'Claude Agent' };
const CODEX = { id: 'codex-1', alias: 'Codex' };
const COPILOT_MISSING = {
  id: 'copilot',
  displayName: 'GitHub Copilot',
  status: 'not-found' as const,
  installHint: 'npm install -g @github/copilot',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.remoteDesktop = false;
  mocks.catalogue = [];
  Object.assign(mocks.state, {
    loaded: true,
    loading: false,
    error: null,
    profiles: [],
    selectableProfileIds: [],
    connectedDevices: [],
    folderPickerAgentletId: null,
  });
  mocks.localAgent = { status: 'disabled' };
  mocks.remoteHost = null;
  mocks.state.initStarted = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('says it is looking until the first answer arrives', async () => {
  mocks.state.loaded = false;
  await render();
  expect(mocks.state.init).toHaveBeenCalledOnce();
  expect(button('onboarding.detecting')?.disabled).toBe(true);
  // Nothing is claimed about any Agent yet.
  expect(guide().querySelector('ul')).toBeNull();
  expect(guide().textContent).not.toContain('onboarding.noAgentFound');

  // A Server slow to answer about Agents does not hold anyone here.
  await click(button('onboarding.later'));
  expect(onFinish).toHaveBeenCalledExactlyOnceWith('skipped');
});

it('asks again on every visit, so a cached answer is not shown as current', async () => {
  mocks.state.initStarted = true;
  await render();
  expect(mocks.state.init).not.toHaveBeenCalled();
  expect(mocks.state.refresh).toHaveBeenCalledOnce();
});

it('lists the Agents that are ready, and only those', async () => {
  mocks.state.profiles = [
    { ...CLAUDE, alias: 'Claude Agent (studio: darwin arm64)' },
    CODEX,
    { id: 'proxy', alias: 'Files', visible: false },
    { id: 'offline', alias: 'Agent on a device that left' },
  ];
  mocks.state.selectableProfileIds = ['claude-1', 'codex-1', 'proxy'];
  mocks.state.connectedDevices = [
    { agentletId: 'this', displayName: 'studio: darwin arm64' },
  ];
  mocks.state.folderPickerAgentletId = 'this';
  mocks.catalogue = [{ ...COPILOT_MISSING }];
  await render();

  // With Agents ready nothing is asked about the ones that are not.
  expect(mocks.catalogueEnabled).toBe(false);

  // The device a Profile is named after goes without saying here. Hidden Profiles, ones whose device left, and Agents that are not
  // installed are all left out.
  expect(rows()).toEqual([
    'Claude Agentonboarding.agentReady',
    'Codexonboarding.agentReady',
  ]);
  // With an Agent ready the step needs no explaining.
  expect(guide().textContent).not.toContain('onboarding.noAgentFound');
  expect(button('onboarding.later')).toBeUndefined();

  await click(button('onboarding.start'));
  expect(onFinish).toHaveBeenCalledExactlyOnceWith('completed');
});

it('with no Agent ready, lists what this machine could run and copies its install command', async () => {
  mocks.state.connectedDevices = [
    { agentletId: 'other', displayName: 'other' },
    { agentletId: 'this', displayName: 'this' },
  ];
  mocks.state.folderPickerAgentletId = 'this';
  mocks.catalogue = [
    { ...COPILOT_MISSING },
    {
      id: 'claude',
      displayName: 'Claude Agent',
      status: 'ready',
      installHint: '',
    },
  ];
  await render();
  // What is missing is asked of this machine's own device. An Agent that is
  // installed but has no Profile is added in Settings.
  expect(mocks.catalogueTarget).toEqual({ agentletId: 'this' });
  expect(rows()).toEqual([
    'GitHub Copilotsettings.copyInstallHint',
    'Claude Agentonboarding.addAgent',
  ]);
  await click(button('onboarding.addAgent'));
  expect(mocks.openSettings).toHaveBeenCalledExactlyOnceWith('agent');
  await click(button('settings.copyInstallHint'));
  expect(mocks.copy).toHaveBeenCalledExactlyOnceWith(
    'npm install -g @github/copilot',
  );
  expect(mocks.toast).toHaveBeenCalledWith('settings.installHintCopied', {
    tone: 'success',
  });
});

it('with no Agent, explains itself in one line and lets the person go on', async () => {
  await render();
  expect(guide().textContent).toContain('onboarding.noAgentFound');
  // No device is connected, so there is no catalogue to ask for.
  expect(mocks.catalogueEnabled).toBe(false);
  expect(guide().querySelector('ul')).toBeNull();
  expect(button('onboarding.connectThisDevice')).toBeUndefined();

  await click(button('onboarding.detectAgain'));
  expect(mocks.state.refresh).toHaveBeenCalledOnce();
  expect(mocks.recheck).toHaveBeenCalledOnce();

  await click(button('onboarding.later'));
  expect(onFinish).toHaveBeenCalledExactlyOnceWith('skipped');
});

it('does not hold anyone when the Agents could not be read', async () => {
  mocks.state.loaded = false;
  mocks.state.error = new Error('Service unavailable');
  await render();
  expect(button('onboarding.detecting')).toBeUndefined();
  expect(button('onboarding.later')).toBeDefined();
});

it('calls nothing ready on what it knew before a look that failed', async () => {
  mocks.state.profiles = [CLAUDE];
  mocks.state.selectableProfileIds = ['claude-1'];
  mocks.state.error = new Error('Service unavailable');
  await render();
  expect(guide().textContent).not.toContain('onboarding.agentReady');
  expect(button('onboarding.start')).toBeUndefined();
  expect(button('onboarding.detectAgain')).toBeDefined();
  expect(button('onboarding.later')).toBeDefined();
});

it("asks only this computer what it could run, not another person's device", async () => {
  mocks.state.connectedDevices = [
    { agentletId: 'server', displayName: 'server' },
    { agentletId: 'laptop', displayName: 'laptop' },
  ];
  mocks.state.folderPickerAgentletId = 'server';
  mocks.catalogue = [{ ...COPILOT_MISSING }];

  // A desktop app on someone else's Server, before this computer connects.
  mocks.remoteDesktop = true;
  await render();
  expect(mocks.catalogueEnabled).toBe(false);
  expect(guide().querySelector('ul')).toBeNull();

  // A browser on someone else's Server has no device of its own at all.
  mocks.remoteDesktop = false;
  mocks.remoteHost = 'huabu.example.com';
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(mocks.catalogueEnabled).toBe(false);
  mocks.remoteDesktop = true;

  // Once it is connected, its own catalogue is the one shown.
  mocks.localAgent = { status: 'connected', agentletId: 'laptop' };
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(mocks.catalogueEnabled).toBe(true);
  expect(mocks.catalogueTarget).toEqual({ agentletId: 'laptop' });
});

it("offers to connect this computer in a desktop app on someone else's Server", async () => {
  mocks.remoteDesktop = true;
  await render();
  await click(button('onboarding.connectThisDevice'));
  expect(mocks.openSettings).toHaveBeenCalledExactlyOnceWith('agent');
});
