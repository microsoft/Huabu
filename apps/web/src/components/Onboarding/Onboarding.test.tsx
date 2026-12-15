// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { Onboarding } from './Onboarding';
import { useOnboardingStore } from '../../store/onboardingStore';

import type { WorkspaceDescriptor } from '../../api/workspace';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  remoteServer: false,
  desktop: false,
  /** The switch actions used once a Workspace is already open. */
  switcher: {
    busy: false,
    openPath: vi.fn(async (_path: string) => true),
    create: vi.fn(async (_name: string) => true),
    switchTo: vi.fn(async (_workspaceId: string) => true),
  },
  state: {
    mode: 'free' as 'free' | 'managed' | null,
    isReady: false,
    workspacePath: null as string | null,
    isSyncing: false,
    error: null as string | null,
    suggestedPath: '/Users/me/Huabu' as string | null,
    recentWorkspaces: [] as WorkspaceDescriptor[],
    workspaceName: null as string | null,
    capabilities: null as null | {
      namedWorkspaces?: boolean;
      canChangeWorkspace?: boolean;
    },
    init: vi.fn(async () => true),
    selectWorkspace: vi.fn(async (_path: string) => {}),
    createWorkspace: vi.fn(async (_name: string) => {}),
    activateRecentWorkspace: vi.fn(async (_workspaceId: string) => {}),
    renameWorkspace: vi.fn(),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
  }),
}));
vi.mock('../Common/Toast', () => ({ toast: mocks.toast }));
vi.mock('../../hooks/useElectron', () => ({
  getElectronBridge: () =>
    mocks.desktop
      ? { tabs: { context: { role: 'home' } } }
      : mocks.remoteServer
        ? { isRemoteServer: true }
        : null,
}));
vi.mock('./remoteServer', () => ({
  remoteServerHost: () => (mocks.remoteServer ? window.location.host : null),
}));
// The system folder picker, reduced to a button that picks one folder.
vi.mock('../Common/FolderPickerButton', () => ({
  FolderPickerButton: ({
    label,
    onPicked,
  }: {
    label: string;
    onPicked: (path: string) => void;
  }) => (
    <button type="button" onClick={() => onPicked('/Volumes/Drive/Notes')}>
      {label}
    </button>
  ),
}));
vi.mock('../Workspace/useWorkspaceSwitch', () => ({
  useWorkspaceSwitch: () => mocks.switcher,
}));
vi.mock('./LanguageMenu', () => ({
  LanguageMenu: () => <div data-testid="language-menu" />,
}));
vi.mock('./AgentStep', () => ({
  AgentStep: ({
    stepper,
    onFinish,
  }: {
    stepper: React.ReactNode;
    onFinish: (outcome: 'completed' | 'skipped') => void;
  }) => (
    <div data-testid="agent-step">
      {stepper}
      <button type="button" onClick={() => onFinish('skipped')}>
        Later
      </button>
    </div>
  ),
}));
vi.mock('../../utils/desktopStorage', () => ({
  readApplicationPreference: () => null,
  writeApplicationPreference: vi.fn(),
}));
vi.mock('../../store/workspaceStore', () => ({
  useWorkspaceStore: Object.assign(
    (select: (state: typeof mocks.state) => unknown) => select(mocks.state),
    { getState: () => mocks.state },
  ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

const render = () => act(async () => root.render(<Onboarding />));
/** The guide is a dialog, rendered outside the tree it was mounted in. */
const guide = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const field = () => guide().querySelector<HTMLInputElement>('input')!;
const button = (text: string) =>
  [...guide().querySelectorAll<HTMLButtonElement>('button')].find((item) =>
    item.textContent?.includes(text),
  );
const click = async (element: Element | undefined) => {
  expect(element).toBeDefined();
  await act(async () => (element as HTMLElement).click());
};
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(field(), value);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
const alert = () => guide().querySelector('[role="alert"]')?.textContent;
/** An action that fails the way the store's do: it keeps the reason. */
const failWith = (reason: string) => async () => {
  mocks.state.error = reason;
  throw new Error(reason);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.remoteServer = false;
  mocks.desktop = false;
  Object.assign(mocks.state, {
    mode: 'free',
    isReady: false,
    workspacePath: null,
    workspaceName: null,
    isSyncing: false,
    error: null,
    suggestedPath: '/Users/me/Huabu',
    recentWorkspaces: [],
    capabilities: { canChangeWorkspace: true },
  });
  useOnboardingStore.setState({
    phase: 'pending',
    step: 'homeFolder',
    reopened: false,
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it('opens the suggested folder as it stands', async () => {
  await render();
  expect(guide().querySelector('h2')?.textContent).toBe(
    'onboarding.homeFolderTitle',
  );
  expect(field().value).toBe('/Users/me/Huabu');
  // The dialog moves focus to the field once it has opened.
  await act(async () => new Promise((done) => setTimeout(done, 50)));
  expect(document.activeElement).toBe(field());
  // It floats over the app and cannot be dismissed: nothing works without it.
  expect(guide().getAttribute('aria-modal')).toBe('true');
  expect(guide().getAttribute('aria-labelledby')).toBe(
    guide().querySelector('h2')?.id,
  );
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(guide()).toBeTruthy();

  await click(button('onboarding.continue'));
  expect(mocks.state.selectWorkspace).toHaveBeenCalledExactlyOnceWith(
    '/Users/me/Huabu',
  );
});

it('opens a typed folder with Enter, but not while a composition ends', async () => {
  await render();
  await type('  /Users/me/Notes ');
  await act(async () =>
    field().dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
      }),
    ),
  );
  expect(mocks.state.selectWorkspace).not.toHaveBeenCalled();

  await act(async () =>
    field().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  expect(mocks.state.selectWorkspace).toHaveBeenCalledExactlyOnceWith(
    '/Users/me/Notes',
  );
});

it('leaves the field empty, and nothing to continue with, when no folder is suggested', async () => {
  mocks.state.suggestedPath = null;
  await render();
  expect(field().value).toBe('');
  expect(button('onboarding.continue')?.disabled).toBe(true);
});

it('fills in a picked folder without opening it', async () => {
  await render();
  await click(button('onboarding.change'));
  expect(field().value).toBe('/Volumes/Drive/Notes');
  expect(mocks.state.selectWorkspace).not.toHaveBeenCalled();
});

it('says a failure once, under the field, and offers to try again', async () => {
  mocks.state.selectWorkspace.mockImplementation(
    failWith('workspace.pathNotWritable'),
  );
  await render();
  await click(button('onboarding.continue'));

  expect(alert()).toBe('workspace.pathNotWritable');
  expect(mocks.toast).not.toHaveBeenCalled();
  expect(field().value).toBe('/Users/me/Huabu');
  expect(field().getAttribute('aria-invalid')).toBe('true');
  expect(button('onboarding.retry')).toBeDefined();

  // Another folder is a new attempt, not a retry.
  await type('/Users/me/Elsewhere');
  expect(field().getAttribute('aria-invalid')).toBeNull();
  expect(button('onboarding.continue')).toBeDefined();
});

it('keeps the folder that could not be reopened at startup next to its reason', async () => {
  mocks.state.error = 'workspace.pathUnavailable';
  mocks.state.recentWorkspaces = [
    {
      workspaceId: 'last',
      name: 'Drive',
      path: '/Volumes/Drive/Huabu',
      active: false,
    },
  ];
  await render();
  expect(field().value).toBe('/Volumes/Drive/Huabu');
  expect(alert()).toBe('workspace.pathUnavailable');
  expect(button('onboarding.retry')).toBeDefined();
});

it('shows that the folder is being opened and takes no second request', async () => {
  mocks.state.isSyncing = true;
  await render();
  const opening = button('onboarding.opening');
  expect(opening?.disabled).toBe(true);
  expect(field().disabled).toBe(true);
});

it("says whose folders the path names when the Server is another machine's", async () => {
  mocks.remoteServer = true;
  await render();
  expect(guide().textContent).toContain(
    `onboarding.serverPathNote {"host":"${window.location.host}"}`,
  );
});

it('creates a named Workspace from the suggested name', async () => {
  mocks.state.capabilities = {
    namedWorkspaces: true,
    canChangeWorkspace: true,
  };
  await render();
  expect(guide().querySelector('h2')?.textContent).toBe('onboarding.nameTitle');
  expect(field().value).toBe('onboarding.defaultWorkspaceName');
  // A name is typed, never picked.
  expect(button('onboarding.change')).toBeUndefined();
  expect(guide().querySelector('[role="list"]')).toBeNull();

  await type('Research');
  await click(button('onboarding.continue'));
  expect(mocks.state.createWorkspace).toHaveBeenCalledExactlyOnceWith(
    'Research',
  );
  expect(mocks.state.selectWorkspace).not.toHaveBeenCalled();
});

it('opens a Workspace the person can already enter', async () => {
  mocks.state.capabilities = {
    namedWorkspaces: true,
    canChangeWorkspace: true,
  };
  mocks.state.recentWorkspaces = [
    {
      workspaceId: 'team',
      name: 'Team',
      path: null,
      active: false,
      canManage: false,
      role: 'viewer',
      spaceCount: 2,
    },
  ];
  await render();
  const row = guide().querySelector<HTMLButtonElement>(
    '[role="listitem"] button',
  );
  expect(row?.textContent).toContain('Team');
  // Nothing here is the current Workspace yet, and none can be renamed.
  expect(row?.getAttribute('aria-current')).toBeNull();
  expect(guide().querySelector('[aria-label^="workspace.rename"]')).toBeNull();

  await click(row ?? undefined);
  expect(mocks.state.activateRecentWorkspace).toHaveBeenCalledExactlyOnceWith(
    'team',
  );
});

it.each(['managed', null] as const)(
  'offers only to try again where there is nothing to choose (%s)',
  async (mode) => {
    mocks.state.mode = mode;
    mocks.state.error = 'Server unreachable';
    await render();
    expect(guide().querySelector('input')).toBeNull();
    expect(alert()).toBe('Server unreachable');

    await click(button('onboarding.retry'));
    expect(mocks.state.init).toHaveBeenCalledOnce();
  },
);

it('shows the language on the first screen, and no step strip outside the guide', async () => {
  await render();
  expect(guide().querySelector('[data-testid="language-menu"]')).not.toBeNull();
  expect(guide().querySelector('ol')).toBeNull();
});

it('leaves the language to the agreement in the desktop app, which comes first there', async () => {
  mocks.desktop = true;
  await render();
  expect(guide().querySelector('[data-testid="language-menu"]')).toBeNull();
});

it('moves on to the Agents once the Home folder is open, and back from the strip', async () => {
  useOnboardingStore.setState({ phase: 'guide' });
  mocks.state.selectWorkspace.mockImplementation(async () => {
    mocks.state.isReady = true;
    mocks.state.workspacePath = '/Users/me/Huabu';
  });
  await render();
  const steps = () =>
    [
      ...guide().querySelectorAll(
        'ol > li[aria-current], ol > li:not([aria-hidden])',
      ),
    ].map((step) => step.textContent);
  expect(steps()).toEqual(['1workspace.folder', '2onboarding.agentStep']);
  expect(
    guide().querySelector('li[aria-current="step"]')?.textContent,
  ).toContain('workspace.folder');

  await click(button('onboarding.continue'));
  expect(useOnboardingStore.getState().step).toBe('agent');
  await render();
  expect(guide().querySelector('[data-testid="agent-step"]')).not.toBeNull();
  // The language is settled on the first screen only.
  expect(guide().querySelector('[data-testid="language-menu"]')).toBeNull();

  // The finished step is the way back; there is no Back button.
  await click(
    guide().querySelector<HTMLButtonElement>(
      'button[aria-label=\'onboarding.backToStep {"step":"workspace.folder"}\']',
    ) ?? undefined,
  );
  expect(field().value).toBe('/Users/me/Huabu');

  // Going on without changing the folder changes nothing.
  await click(button('onboarding.continue'));
  expect(mocks.state.selectWorkspace).toHaveBeenCalledOnce();
  expect(mocks.switcher.openPath).not.toHaveBeenCalled();
  expect(useOnboardingStore.getState().step).toBe('agent');
});

it('ends the guide from the Agent step and remembers it', async () => {
  useOnboardingStore.setState({ phase: 'guide', step: 'agent' });
  mocks.state.isReady = true;
  await render();
  await click(button('Later'));
  expect(useOnboardingStore.getState().phase).toBe('done');
});

it('opened again from Help, switches only when another folder is chosen, and can be closed', async () => {
  useOnboardingStore.getState().reopen();
  mocks.state.isReady = true;
  mocks.state.workspacePath = '/Users/me/Huabu';
  await render();
  expect(field().value).toBe('/Users/me/Huabu');
  // Close stands where the language was.
  expect(guide().querySelector('[data-testid="language-menu"]')).toBeNull();

  await type('/Users/me/Elsewhere');
  await click(button('onboarding.continue'));
  // An open Workspace is left the way every switch leaves it.
  expect(mocks.switcher.openPath).toHaveBeenCalledExactlyOnceWith(
    '/Users/me/Elsewhere',
  );
  expect(mocks.state.selectWorkspace).not.toHaveBeenCalled();
  expect(useOnboardingStore.getState().step).toBe('agent');

  useOnboardingStore.getState().goTo('homeFolder');
  await render();
  await click(
    guide().querySelector<HTMLButtonElement>(
      'button[aria-label="actions.close"]',
    ) ?? undefined,
  );
  expect(useOnboardingStore.getState().phase).toBe('done');
});

it('follows a folder changed behind it, but not over what is being typed', async () => {
  useOnboardingStore.getState().reopen();
  mocks.state.isReady = true;
  mocks.state.workspacePath = '/Users/me/Huabu';
  await render();
  // Settings, above the dialog, opened another folder.
  mocks.state.workspacePath = '/Users/me/Work';
  await render();
  expect(field().value).toBe('/Users/me/Work');
  await click(button('onboarding.continue'));
  expect(mocks.switcher.openPath).not.toHaveBeenCalled();

  useOnboardingStore.getState().goTo('homeFolder');
  await render();
  await type('/Users/me/Typed');
  mocks.state.workspacePath = '/Users/me/Third';
  await render();
  expect(field().value).toBe('/Users/me/Typed');
});

it('leaves by Escape only where the step may be left', async () => {
  const escape = () =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
  // A first step that has to be taken.
  useOnboardingStore.getState().begin(false);
  await render();
  await escape();
  expect(useOnboardingStore.getState().phase).toBe('guide');
  // The second step can wait.
  mocks.state.isReady = true;
  useOnboardingStore.getState().goTo('agent');
  await render();
  await escape();
  expect(useOnboardingStore.getState().phase).toBe('done');
});

it('stays on the step when a switch away from the open folder fails', async () => {
  useOnboardingStore.getState().reopen();
  mocks.state.isReady = true;
  mocks.state.workspacePath = '/Users/me/Huabu';
  mocks.switcher.openPath.mockResolvedValueOnce(false);
  await render();
  await type('/root/Huabu');
  await click(button('onboarding.continue'));
  expect(useOnboardingStore.getState().step).toBe('homeFolder');
  expect(button('onboarding.retry')).toBeDefined();
});

it('shows a Workspace the Server fixes as it is, and lets the guide go on', async () => {
  useOnboardingStore.getState().reopen();
  Object.assign(mocks.state, {
    mode: 'managed',
    isReady: true,
    workspacePath: null,
    workspaceName: 'Team Home',
    capabilities: { canChangeWorkspace: false },
  });
  await render();
  expect(field().value).toBe('Team Home');
  expect(field().disabled).toBe(true);
  expect(button('onboarding.change')).toBeUndefined();

  await click(button('onboarding.continue'));
  expect(mocks.switcher.openPath).not.toHaveBeenCalled();
  expect(useOnboardingStore.getState().step).toBe('agent');
});
