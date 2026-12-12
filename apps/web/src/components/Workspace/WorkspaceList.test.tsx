// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { WorkspaceList } from './WorkspaceList';

import type { WorkspaceDescriptor } from '../../api/workspace';

const mocks = vi.hoisted(() => ({
  state: { renameWorkspace: vi.fn(async () => {}) },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../Common/Toast', () => ({ toast: vi.fn() }));
vi.mock('../../store/workspaceStore', () => ({
  useWorkspaceStore: (select: (state: typeof mocks.state) => unknown) =>
    select(mocks.state),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

const render = (workspaces: WorkspaceDescriptor[]) =>
  act(async () =>
    root.render(<WorkspaceList workspaces={workspaces} onChoose={() => {}} />),
  );
const renameButtons = () =>
  container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label="workspace.renameLabel"]',
  );
const field = () =>
  container.querySelector<HTMLInputElement>(
    'input[aria-label="workspace.renameLabel"]',
  )!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(field(), value);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
const press = (key: string, isComposing = false) =>
  act(async () =>
    field().dispatchEvent(
      new KeyboardEvent('keydown', { key, isComposing, bubbles: true }),
    ),
  );

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('renames only the Workspaces the caller may manage', async () => {
  await render([
    {
      workspaceId: 'mine',
      name: 'Workspace',
      path: null,
      active: true,
      canManage: true,
    },
    {
      workspaceId: 'shared',
      name: 'Shared',
      path: null,
      active: false,
      canManage: false,
    },
  ]);
  expect(renameButtons()).toHaveLength(1);
  await act(async () => renameButtons()[0].click());
  expect(field().value).toBe('Workspace');
  await type('  Default ');
  // Enter and Escape that end an IME composition neither save nor cancel.
  await press('Enter', true);
  await press('Escape', true);
  expect(mocks.state.renameWorkspace).not.toHaveBeenCalled();
  expect(field().isConnected).toBe(true);

  await press('Enter');
  expect(mocks.state.renameWorkspace).toHaveBeenCalledExactlyOnceWith(
    'mine',
    'Default',
  );
  expect(
    container.querySelector('input[aria-label="workspace.renameLabel"]'),
  ).toBeNull();
});

it('returns keyboard focus to Rename when the editor closes', async () => {
  await render([
    { workspaceId: 'a', name: 'A', path: null, active: true, canManage: true },
    { workspaceId: 'b', name: 'B', path: null, active: false, canManage: true },
  ]);
  // Escape on the second row's editor puts focus back on its own Rename.
  await act(async () => renameButtons()[1].click());
  expect(document.activeElement).toBe(field());
  await press('Escape');
  expect(document.activeElement).toBe(renameButtons()[1]);
  // So does a successful save.
  await act(async () => renameButtons()[1].click());
  await type('Renamed');
  await press('Enter');
  expect(mocks.state.renameWorkspace).toHaveBeenCalledExactlyOnceWith(
    'b',
    'Renamed',
  );
  expect(document.activeElement).toBe(renameButtons()[1]);
});
