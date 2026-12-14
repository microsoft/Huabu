// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { Onboarding } from './Onboarding';

import type { WorkspaceDescriptor } from '../../api/workspace';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  remoteServer: false,
  state: {
    mode: 'free' as 'free' | 'managed' | null,
    isSyncing: false,
    error: null as string | null,
    suggestedPath: '/Users/me/Huabu' as string | null,
    recentWorkspaces: [] as WorkspaceDescriptor[],
    capabilities: null as null | { namedWorkspaces: boolean },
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
    mocks.remoteServer ? { isRemoteServer: true } : null,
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
  Object.assign(mocks.state, {
    mode: 'free',
    isSyncing: false,
    error: null,
    suggestedPath: '/Users/me/Huabu',
    recentWorkspaces: [],
    capabilities: null,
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
  mocks.state.capabilities = { namedWorkspaces: true };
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
  mocks.state.capabilities = { namedWorkspaces: true };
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
