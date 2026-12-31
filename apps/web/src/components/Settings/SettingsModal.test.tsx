// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SettingsModal } from './SettingsModal';
import { useIdentityStore } from '../../store/identityStore';

import type { ExternalAgentsNavigation } from './agent-profiles/ExternalAgentsSettings';
import type { SettingsTabId } from '../../store/settingsUiStore';
import type { Root } from 'react-dom/client';

type RequestedTab = SettingsTabId | null;

const mocks = vi.hoisted(() => ({
  init: vi.fn(),
  load: vi.fn(),
  clear: vi.fn(),
  llmInit: vi.fn(),
  profileId: 'external',
  requestedTab: null as RequestedTab,
  capabilities: null as null | {
    canChangeWorkspace: boolean;
    namedWorkspaces?: boolean;
    conversationMaintenance?: boolean;
  },
  desktopRole: null as null | 'home' | 'space',
  workspaceReady: true,
  workspacePath: null as string | null,
  mode: 'free' as 'free' | 'managed',
  openHomeFolderSettings: vi.fn(),
  maintenance: vi.fn(async () => ({
    revision: 'r1',
    mode: 'archive',
    directory: '/home/owner/.huabu/archive',
    enabled: false,
    time: '03:00',
    zone: 'UTC',
    running: false,
    last: {
      at: 1,
      mode: 'archive',
      completed: 0,
      skipped: 0,
      failed: 1,
      bytes: 0,
      failureReason: 'archiveLink',
    },
  })),
}));

vi.mock('../../api/workspace', () => ({
  conversationMaintenance: mocks.maintenance,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/store/acpProfilesStore', () => ({
  useAcpProfilesStore: (
    selector: (state: {
      init: typeof mocks.init;
      agentDefaults: { profileId: string };
    }) => unknown,
  ) =>
    selector({
      init: mocks.init,
      agentDefaults: { profileId: mocks.profileId },
    }),
}));
vi.mock('@/store/llmStore', () => ({
  useLLMStore: (selector: (state: { init: typeof mocks.init }) => unknown) =>
    selector({ init: mocks.llmInit }),
}));
vi.mock('@/store/deploymentReadinessStore', () => ({
  useDeploymentReadinessStore: (
    selector: (state: { load: typeof mocks.load }) => unknown,
  ) => selector({ load: mocks.load }),
}));
vi.mock('@/store/settingsUiStore', () => ({
  useSettingsUiStore: (
    selector: (state: {
      requestedTab: RequestedTab;
      clearRequestedTab: typeof mocks.clear;
    }) => unknown,
  ) =>
    selector({
      requestedTab: mocks.requestedTab,
      clearRequestedTab: mocks.clear,
    }),
}));
vi.mock('../../store/workspaceStore', () => ({
  useWorkspaceStore: (
    selector: (state: {
      capabilities: typeof mocks.capabilities;
      isReady: boolean;
      workspacePath: string | null;
      mode: typeof mocks.mode;
    }) => unknown,
  ) =>
    selector({
      capabilities: mocks.capabilities,
      isReady: mocks.workspaceReady,
      workspacePath: mocks.workspacePath,
      mode: mocks.mode,
    }),
}));
vi.mock('../../hooks/useElectron', () => ({
  getElectronBridge: () =>
    mocks.desktopRole
      ? { tabs: { context: { role: mocks.desktopRole } } }
      : undefined,
}));
vi.mock('../Workspace/useOpenHomeFolderSettings', () => ({
  useOpenHomeFolderSettings: () => mocks.openHomeFolderSettings,
}));
vi.mock('./sections/HomeFolderSettings', () => ({
  HomeFolderSettings: () => <div data-testid="home-folder-settings" />,
}));
vi.mock('./agent-profiles/AgentDefaultsSettings', () => ({
  AgentDefaultsSettings: () => (
    <section>
      <h4>settings.agentDefaultsTitle</h4>
      <div data-testid="agent-defaults" />
    </section>
  ),
}));
vi.mock('./agent-profiles/ExternalAgentsSettings', () => ({
  ExternalAgentsSettings: ({
    onNavigationChange,
  }: {
    onNavigationChange: (navigation: ExternalAgentsNavigation | null) => void;
  }) => {
    const trigger = useRef<HTMLButtonElement>(null);
    return (
      <div data-testid="profile-management">
        <button
          ref={trigger}
          onClick={() =>
            onNavigationChange({
              title: 'settings.addDevice',
              onBack: () => {
                onNavigationChange(null);
                trigger.current?.focus();
              },
            })
          }
        >
          settings.addDevice
        </button>
      </div>
    );
  },
}));
vi.mock('./DeploymentReadinessNotice', () => ({
  DeploymentReadinessNotice: () => null,
}));
vi.mock('./sections/AgentBehaviorSettings', () => ({
  AgentBehaviorSettings: () => <div data-testid="agent-behavior" />,
}));
vi.mock('./sections/ExternalAgentRuntimeSettings', () => ({
  ExternalAgentRuntimeSettings: () => <div data-testid="agent-runtime" />,
}));
vi.mock('./sections/GeneralSettings', () => ({
  GeneralSettings: () => <div data-testid="general-settings" />,
}));
vi.mock('./sections/CanvasSettings', () => ({
  CanvasSettings: () => <div data-testid="canvas-settings" />,
}));
vi.mock('./sections/LLMSettings', () => ({
  LLMSettings: () => <div data-testid="built-in-settings" />,
}));
vi.mock('./sections/ServicesSettings', () => ({
  ServicesSettings: () => <div data-testid="services-settings" />,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  useIdentityStore.setState({ identity: null });
  vi.clearAllMocks();
  mocks.clear.mockImplementation(() => {
    mocks.requestedTab = null;
  });
  mocks.profileId = 'external';
  mocks.requestedTab = null;
  mocks.capabilities = null;
  mocks.desktopRole = null;
  mocks.workspaceReady = true;
  mocks.workspacePath = null;
  mocks.mode = 'free';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

it.each([null, 'agent', 'people'] as const)(
  'gives members private agent controls and excludes People (requested: %s)',
  async (requestedTab) => {
    useIdentityStore.setState({
      identity: {
        provider: 'bubble',
        principal: { principalId: 'carol', kind: 'user' },
        member: true,
        owner: false,
      },
    });
    mocks.requestedTab = requestedTab;
    await act(async () =>
      root.render(<SettingsModal isOpen onClose={() => {}} />),
    );
    expect(
      container.querySelector(
        requestedTab === 'people'
          ? '[data-testid="agent-defaults"]'
          : '[data-testid="profile-management"]',
      ),
    ).not.toBeNull();
    expect(container.textContent).toContain('settings.devicesAndAgents');
    expect(container.textContent).not.toContain('settings.people');
    expect(mocks.init).toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.llmInit).not.toHaveBeenCalled();
  },
);

it.each([
  ['unknown', null],
  [
    'the local owner',
    {
      provider: 'local' as const,
      principal: { principalId: 'local', kind: 'user' as const },
      member: true,
      owner: true,
    },
  ],
  [
    'a local caller who is not the owner',
    {
      provider: 'local' as const,
      principal: { principalId: 'lan', kind: 'user' as const },
      member: true,
      owner: false,
    },
  ],
])(
  'loads deployment readiness outside Bubble when the caller is %s',
  async (_caller, identity) => {
    useIdentityStore.setState({ identity });
    await renderModal();
    expect(mocks.load).toHaveBeenCalledOnce();
  },
);

it('retains the Devices and Agents tab when the caller becomes a member', async () => {
  await renderModal();
  expect(
    container.querySelector('[data-testid="profile-management"]'),
  ).not.toBeNull();
  vi.clearAllMocks();
  await act(async () => {
    useIdentityStore.setState({
      identity: {
        provider: 'bubble',
        principal: { principalId: 'carol', kind: 'user' },
        member: true,
        owner: false,
      },
    });
  });
  expect(
    container.querySelector('[data-testid="profile-management"]'),
  ).not.toBeNull();
  expect(
    findTab('settings.devicesAndAgents').getAttribute('aria-current'),
  ).toBe('page');
  expect(mocks.llmInit).not.toHaveBeenCalled();
  expect(mocks.init).not.toHaveBeenCalled();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function renderModal(isOpen = true) {
  await act(async () => {
    root.render(<SettingsModal isOpen={isOpen} onClose={vi.fn()} />);
  });
}

function findTab(label: string): HTMLButtonElement {
  const tab = [...container.querySelectorAll('nav button')].find(
    (button) => button.textContent === label,
  );
  expect(tab).toBeDefined();
  return tab as HTMLButtonElement;
}

function findButton(label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find(
    (candidate) =>
      candidate.textContent === label ||
      candidate.getAttribute('aria-label') === label,
  );
  if (!button) throw new Error(`Button not found: ${label}`);
  return button;
}

describe('Settings information architecture', () => {
  it('keeps the unfocusable backdrop clickable while background controls are inert', async () => {
    const background = document.createElement('button');
    document.body.append(background);
    const onClose = vi.fn();
    try {
      await act(async () =>
        root.render(<SettingsModal isOpen onClose={onClose} />),
      );
      const backdrop = container.querySelector<HTMLElement>(
        '[role="presentation"]',
      );
      expect(backdrop).not.toBeNull();
      await vi.waitFor(() => expect(background.inert).toBe(true));
      expect(backdrop?.closest('[inert]')).toBeNull();
      expect(backdrop?.tabIndex).toBe(-1);
      expect(backdrop?.getAttribute('tabindex')).toBeNull();
      await act(async () => backdrop?.click());
      expect(onClose).toHaveBeenCalledOnce();
      await renderModal(false);
      expect(background.inert).toBe(false);
    } finally {
      background.remove();
    }
  });

  it('cycles modal boundary focus and restores its opener on close', async () => {
    // happy-dom 15 reports -1 for a native button without an explicit
    // tabindex; browsers report 0. Keep real Floating UI/tabbable behavior
    // while correcting only that DOM-environment default in this fixture.
    const buttonTabIndex = vi
      .spyOn(HTMLButtonElement.prototype, 'tabIndex', 'get')
      .mockImplementation(function (this: HTMLButtonElement) {
        return Number(this.getAttribute('tabindex') ?? 0);
      });
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    try {
      await renderModal();
      const guards = container.querySelectorAll<HTMLElement>(
        '[data-floating-ui-focus-guard]',
      );
      expect(guards).toHaveLength(2);
      await vi.waitFor(() =>
        expect(document.activeElement).toBe(
          container.querySelector('header h3'),
        ),
      );

      // Native Tab/Shift+Tab reaches these modal boundary guards in the
      // browser; happy-dom cannot perform sequential keyboard traversal.
      await act(async () => guards[1].focus());
      await vi.waitFor(() =>
        expect(document.activeElement).toBe(
          findTab('settings.devicesAndAgents'),
        ),
      );
      await act(async () => guards[0].focus());
      await vi.waitFor(() =>
        expect(document.activeElement).toBe(findButton('settings.addDevice')),
      );
      expect(document.activeElement).not.toBe(opener);

      await renderModal(false);
      await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    } finally {
      buttonTabIndex.mockRestore();
      opener.remove();
    }
  });

  it('keeps navigation and version above the scrollable form on narrow screens', async () => {
    await renderModal();
    const dialog = container.querySelector('[role="dialog"]');
    const navigation = dialog?.querySelector('nav');
    expect(dialog?.classList.contains('flex-col')).toBe(true);
    expect(dialog?.classList.contains('sm:flex-row')).toBe(true);
    expect(navigation?.classList.contains('grid-cols-2')).toBe(true);
    expect(navigation?.classList.contains('sm:w-48')).toBe(true);
    expect(navigation?.querySelector('span.select-text')).not.toBeNull();
    expect(
      container
        .querySelector('header')
        ?.parentElement?.classList.contains('min-h-0'),
    ).toBe(true);
  });

  it('shows the whole build version, wrapping only between its parts', async () => {
    await renderModal();
    const version = container.querySelector('nav span.select-text');
    // `<wbr>` adds no text, so selecting and copying yields the version.
    expect(version?.textContent).toBe(`v${__APP_VERSION__}`);
    expect((version?.querySelectorAll('wbr').length ?? 0) > 0).toBe(
      /[-+]/.test(__APP_VERSION__),
    );
  });

  it('vertically centers both titles on matching header centerlines', async () => {
    await renderModal();
    const title = container.querySelector('nav h2');
    expect(title?.classList.contains('h-7')).toBe(true);
    expect(title?.classList.contains('items-center')).toBe(true);
    expect(container.querySelector('nav')?.classList.contains('py-3')).toBe(
      true,
    );
    const header = container.querySelector('header');
    expect(header?.classList.contains('h-[52px]')).toBe(true);
    expect(header?.classList.contains('items-center')).toBe(true);
  });

  it('starts content below the header with responsive side padding', async () => {
    await renderModal();
    for (const label of [
      'settings.devicesAndAgents',
      'settings.agentSettings',
      'settings.services',
      'settings.general',
    ]) {
      await act(async () => findTab(label).click());
      const content = container.querySelector('header')?.nextElementSibling;
      expect(content?.classList.contains('overflow-y-auto')).toBe(true);
      expect(content?.classList.contains('pt-0')).toBe(true);
      expect(content?.classList.contains('pb-4')).toBe(true);
      expect(content?.classList.contains('px-4')).toBe(true);
      expect(content?.classList.contains('sm:px-5')).toBe(true);
      expect(content?.classList.contains('py-4')).toBe(false);
    }
  });

  it('uses a subtle 16px close icon inside a 28px target and preserves dismissal', async () => {
    const onClose = vi.fn();
    await act(async () =>
      root.render(<SettingsModal isOpen onClose={onClose} />),
    );
    const close = container.querySelector<HTMLButtonElement>(
      '[aria-label="actions.close"]',
    );
    expect(close?.classList.contains('h-7')).toBe(true);
    expect(close?.classList.contains('w-7')).toBe(true);
    expect(close?.classList.contains('text-fg-subtle')).toBe(true);
    expect(close?.querySelector('svg')?.getAttribute('width')).toBe('16');
    if (!close) throw new Error('Missing close action');
    await act(async () => close.click());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the content header free of a bottom divider across settings pages', async () => {
    await renderModal();
    for (const label of [
      'settings.devicesAndAgents',
      'settings.agentSettings',
      'settings.services',
      'settings.general',
    ]) {
      await act(async () => findTab(label).click());
      expect(
        container.querySelector('header')?.classList.contains('border-b'),
      ).toBe(false);
    }
  });

  it('uses text-only navigation with rounded full-row selection and preserves tab order', async () => {
    await renderModal();
    const tabs = [...container.querySelectorAll('nav button')];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'settings.devicesAndAgents',
      'settings.agentSettings',
      'settings.services',
      'settings.canvasSettings',
      'settings.general',
    ]);
    for (const tab of tabs) {
      expect(tab.querySelector('svg')).toBeNull();
      expect(tab.classList.contains('rounded-md')).toBe(true);
      expect(tab.classList.contains('min-h-8')).toBe(true);
      expect(tab.classList.contains('text-[13px]')).toBe(true);
      expect(tab.classList.contains('px-2')).toBe(true);
      expect(tab.classList.contains('py-0')).toBe(true);
      expect(tab.classList.contains('border-l-2')).toBe(false);
    }
    expect(
      findTab('settings.devicesAndAgents').classList.contains(
        'bg-sidebar-selected',
      ),
    ).toBe(true);
    expect(
      findTab('settings.devicesAndAgents').classList.contains(
        'enabled:hover:bg-sidebar-selected',
      ),
    ).toBe(true);
    expect(
      container.querySelector('nav')?.classList.contains('bg-sidebar'),
    ).toBe(true);
    expect(container.querySelector('nav')?.classList.contains('gap-0.5')).toBe(
      true,
    );
    await act(async () => findTab('settings.general').click());
    expect(findTab('settings.general').getAttribute('aria-current')).toBe(
      'page',
    );
    expect(
      findTab('settings.general').classList.contains('bg-sidebar-selected'),
    ).toBe(true);
    expect(
      findTab('settings.devicesAndAgents').classList.contains(
        'bg-sidebar-selected',
      ),
    ).toBe(false);
    expect(container.querySelector('nav')?.textContent).toContain('v');
  });

  it('uses the visible window chrome height for the backdrop inset', async () => {
    await renderModal();

    const overlay =
      container.querySelector<HTMLElement>('[role="dialog"]')?.parentElement;
    expect(
      overlay?.classList.contains('top-[var(--window-chrome-height,0px)]'),
    ).toBe(true);
  });

  it('separates device management from Agent preferences and keeps advanced groups collapsed', async () => {
    await renderModal();

    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="profile-management"]'),
    ).not.toBeNull();
    await act(async () => findTab('settings.agentSettings').click());
    expect(container.textContent).toContain('settings.notifyTurnDone');
    expect(container.textContent).toContain('settings.notifyNeedsYou');
    expect(
      container.querySelector('[data-testid="profile-management"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="agent-behavior"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="agent-runtime"]')).toBeNull();
    expect(
      [...container.querySelectorAll('h4, button[aria-expanded]')].map(
        (heading) => heading.textContent,
      ),
    ).toEqual([
      'settings.agentDefaultsTitle',
      'settings.agentBehavior',
      'settings.externalAgentRuntime',
      'settings.builtInPi',
    ]);
    expect(
      container.querySelector('[data-testid="built-in-settings"]'),
    ).toBeNull();
    const defaults = container.querySelector('[data-testid="agent-defaults"]');
    if (!defaults) throw new Error('Expected Utility Agent settings');
    expect(mocks.init).toHaveBeenCalled();
    expect(mocks.llmInit).not.toHaveBeenCalled();
    expect(findButton('settings.builtInPi').getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(
      container.querySelector('[aria-label="settings.builtInPiConfigure"]'),
    ).toBeNull();

    const behaviorHeading = findButton('settings.agentBehavior');
    expect(behaviorHeading.getAttribute('aria-expanded')).toBe('false');
    await act(async () => behaviorHeading.click());
    expect(behaviorHeading.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      findButton('settings.externalAgentRuntime').click();
    });
    const behavior = container.querySelector('[data-testid="agent-behavior"]');
    const runtime = container.querySelector('[data-testid="agent-runtime"]');
    if (!behavior || !runtime) {
      throw new Error('Expected behavior and runtime controls');
    }
    expect(
      defaults.compareDocumentPosition(behavior) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      behavior.compareDocumentPosition(runtime) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await act(async () => behaviorHeading.click());
    expect(behaviorHeading.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="agent-behavior"]')).toBe(
      behavior,
    );
    expect(behavior.parentElement?.hidden).toBe(true);
    expect(container.querySelector('[data-testid="agent-runtime"]')).toBe(
      runtime,
    );
    await act(async () => behaviorHeading.click());
    expect(container.querySelector('[data-testid="agent-behavior"]')).toBe(
      behavior,
    );
    expect(behavior.parentElement?.hidden).toBe(false);
  });

  it('keeps Huabu-managed services separate from Agent configuration', async () => {
    await renderModal();

    await act(async () => {
      findTab('settings.services').click();
    });

    expect(container.textContent).toContain('settings.servicesDescription');
    expect(
      container
        .querySelector('[data-testid="service-sections"]')
        ?.classList.contains('gap-3'),
    ).toBe(true);
    expect(
      container.querySelector('[data-testid="services-settings"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="profile-management"]'),
    ).toBeNull();
    expect(mocks.llmInit).not.toHaveBeenCalled();
  });

  it('uses the shared focused-view header for adding a device without stealing return focus', async () => {
    await renderModal();
    const trigger = findButton('settings.addDevice');
    await act(async () => trigger.click());
    expect(container.querySelector('header h3')?.textContent).toBe(
      'settings.addDevice',
    );
    expect(document.activeElement).toBe(container.querySelector('header h3'));
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="agent-behavior"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain(
      'settings.builtInPiConfiguration',
    );

    const back = container.querySelector<HTMLButtonElement>(
      '[aria-label="settings.backToAgents"]',
    );
    if (!back) throw new Error('Missing shared Back control');
    await act(async () => back.click());
    expect(document.activeElement).toBe(trigger);
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).toBeNull();
    expect(container.querySelector('header h3')?.textContent).toBe(
      'settings.devicesAndAgents',
    );
  });

  it('leaves only non-Agent preferences in General', async () => {
    await renderModal();

    await act(async () => {
      findTab('settings.general').click();
    });

    expect(
      container.querySelector('[data-testid="general-settings"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="agent-behavior"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="agent-runtime"]')).toBeNull();
    expect(container.querySelector('[data-testid="ocr-settings"]')).toBeNull();
    expect(container.textContent).not.toContain('settings.notifyTurnDone');
  });
});

describe('Built-In Pi placement', () => {
  it('opens Built-In configuration only on demand even when it is the Utility Agent', async () => {
    mocks.profileId = 'huabu';
    await renderModal();
    await act(async () => findTab('settings.agentSettings').click());

    expect(
      container.querySelector('[data-testid="built-in-settings"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="profile-management"]'),
    ).toBeNull();
    expect(mocks.llmInit).not.toHaveBeenCalled();
    await act(async () => findButton('settings.builtInPi').click());
    await act(async () => {
      findButton('settings.builtInPiConfigure').click();
    });
    expect(
      container.querySelector('[data-testid="built-in-settings"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).toBeNull();
    expect(mocks.llmInit).toHaveBeenCalled();
    expect(document.activeElement).toBe(container.querySelector('header h3'));
    const back = container.querySelector<HTMLButtonElement>(
      '[title="settings.backToAgents"], [aria-label="settings.backToAgents"]',
    );
    if (!back) throw new Error('Expected back to Agents control');
    await act(async () => back.click());
    expect(
      container.querySelector('[data-testid="built-in-settings"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(container.querySelector('header h3'));
  });

  it('preserves the focused Built-In repair visit without changing the default', async () => {
    mocks.requestedTab = 'builtIn';
    await renderModal();

    expect(
      container.querySelector('[data-testid="built-in-settings"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="profile-management"]'),
    ).toBeNull();
    expect(mocks.init).not.toHaveBeenCalled();

    mocks.requestedTab = null;
    await renderModal(false);
    await renderModal();

    expect(
      container.querySelector('[data-testid="built-in-settings"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="profile-management"]'),
    ).toBeNull();
  });
});

describe('the Home folder page', () => {
  const tab = (label: string) =>
    Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent === label);
  const open = () =>
    act(async () => root.render(<SettingsModal isOpen onClose={() => {}} />));

  it('shows managed Disk maintenance in General without Workspace switching', async () => {
    mocks.mode = 'managed';
    mocks.capabilities = {
      canChangeWorkspace: false,
      conversationMaintenance: true,
    };
    useIdentityStore.setState({
      identity: {
        provider: 'local',
        principal: { principalId: 'local', kind: 'user' },
        member: true,
        owner: true,
      },
    });
    mocks.requestedTab = 'workspace';
    await open();
    expect(findTab('settings.general').getAttribute('aria-current')).toBe(
      'page',
    );
    expect(
      container.querySelector('[data-testid="home-folder-settings"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('settings.manageHome');
    expect(container.textContent).toContain('settings.history.title');
    expect(container.textContent).toContain('settings.history.automatic');
    expect(container.textContent).toContain('settings.history.archiveLink');
    expect(container.querySelector('input[type=text]')).toBeNull();
  });

  it('loads local folder maintenance only for a ready owner in General', async () => {
    mocks.capabilities = { canChangeWorkspace: true };
    mocks.workspacePath = '/home/owner/work';
    mocks.requestedTab = 'general';
    await open();
    expect(mocks.maintenance).not.toHaveBeenCalled();
    mocks.workspaceReady = false;
    await act(async () =>
      useIdentityStore.setState({
        identity: {
          provider: 'local',
          principal: { principalId: 'local', kind: 'user' },
          member: true,
          owner: true,
        },
      }),
    );
    expect(mocks.maintenance).not.toHaveBeenCalled();
    mocks.workspaceReady = true;
    await open();
    expect(mocks.maintenance).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(mocks.workspacePath);
    await act(async () => findButton('settings.manageHome').click());
    expect(container.textContent).not.toContain('settings.history.title');
    expect(
      container.querySelector('[data-testid="home-folder-settings"]'),
    ).not.toBeNull();
  });

  it('is offered only where the caller may change the Workspace', async () => {
    await open();
    expect(tab('settings.homeFolder')).toBeUndefined();
    expect(tab('settings.workspaces')).toBeUndefined();

    // A request for it then falls back to a page that exists.
    mocks.requestedTab = 'workspace';
    await open();
    expect(
      container.querySelector('[data-testid="home-folder-settings"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="agent-defaults"]'),
    ).not.toBeNull();
  });

  it('opens on request, named for what a Workspace is on this Server', async () => {
    mocks.capabilities = { canChangeWorkspace: true };
    mocks.requestedTab = 'workspace';
    await open();
    expect(tab('settings.homeFolder')).toBeUndefined();
    expect(container.querySelector('header h3')?.textContent).toBe(
      'settings.homeFolder',
    );
    expect(tab('settings.general')?.getAttribute('aria-current')).toBe('page');
    expect(
      container.querySelector('[data-testid="home-folder-settings"]'),
    ).not.toBeNull();

    mocks.capabilities = { canChangeWorkspace: true, namedWorkspaces: true };
    await open();
    expect(tab('settings.homeFolder')).toBeUndefined();
    expect(tab('settings.workspaces')).toBeUndefined();
    expect(container.querySelector('header h3')?.textContent).toBe(
      'settings.workspaces',
    );
    await act(async () => findButton('workspace.back').click());
    expect(container.querySelector('header h3')?.textContent).toBe(
      'settings.general',
    );
    expect(container.textContent).toContain('settings.manageHome');
  });

  it('hands over to Home from a desktop Space tab instead of opening there', async () => {
    mocks.capabilities = { canChangeWorkspace: true };
    mocks.desktopRole = 'space';
    await open();
    await act(async () => findTab('settings.general').click());
    await act(async () => findButton('settings.manageHome').click());
    expect(mocks.openHomeFolderSettings).toHaveBeenCalledOnce();
    expect(
      container.querySelector('[data-testid="home-folder-settings"]'),
    ).toBeNull();
  });
});

describe('before any Home folder is open', () => {
  const tab = (label: string) =>
    Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent === label);

  it('asks for a Home folder instead of loading what a Workspace keeps', async () => {
    mocks.workspaceReady = false;
    mocks.capabilities = { canChangeWorkspace: true };
    await act(async () =>
      root.render(<SettingsModal isOpen onClose={() => {}} />),
    );
    expect(container.textContent).toContain('settings.needsHomeFolder');
    expect(
      container.querySelector('[data-testid="profile-management"]'),
    ).toBeNull();
    // Nothing is asked of a Server that would only refuse.
    expect(mocks.init).not.toHaveBeenCalled();

    for (const [label, testId] of [
      ['settings.agentSettings', 'agent-defaults'],
      ['settings.services', 'services-settings'],
    ]) {
      await act(async () => tab(label)?.click());
      expect(container.textContent).toContain('settings.needsHomeFolder');
      expect(container.querySelector(`[data-testid="${testId}"]`)).toBeNull();
    }
    expect(mocks.init).not.toHaveBeenCalled();

    // What needs no Workspace stays usable.
    await act(async () => findTab('settings.canvasSettings').click());
    expect(container.textContent).not.toContain('settings.needsHomeFolder');
    expect(
      container.querySelector('[data-testid="canvas-settings"]'),
    ).not.toBeNull();
    await act(async () => tab('settings.general')?.click());
    expect(container.textContent).not.toContain('settings.needsHomeFolder');
    expect(
      container.querySelector('[data-testid="general-settings"]'),
    ).not.toBeNull();
    await act(async () => findButton('settings.manageHome').click());
    expect(
      container.querySelector('[data-testid="home-folder-settings"]'),
    ).not.toBeNull();
  });
});
