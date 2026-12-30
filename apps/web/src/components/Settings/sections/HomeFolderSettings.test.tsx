// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createMemoryRouter,
  Outlet,
  RouterProvider,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeFolderSettings } from './HomeFolderSettings';
import { ApiError } from '../../../api/_client';
import { useSettingsUiStore } from '../../../store/settingsUiStore';
import {
  useWorkspaceLabel,
  useWorkspaceStore,
} from '../../../store/workspaceStore';
import { SpaceNavigationGuard } from '../../Space/SpaceNavigationGuard';
import {
  OPEN_HOME_FOLDER_SETTINGS,
  useForwardedHomeFolderSettings,
  useOpenHomeFolderSettings,
} from '../../Workspace/useOpenHomeFolderSettings';
import { useWorkspaceSwitchRoute } from '../../Workspace/useWorkspaceSwitch';
import { WorkspaceLanding } from '../../Workspace/WorkspaceLanding';

import type {
  WorkspaceDescriptor,
  WorkspaceInfo,
} from '../../../api/workspace';
import type { HistoryAction, HistorySettings } from '@huabu/shared';

/**
 * Settings' Home folder page and its entry points, over the real Workspace
 * store, the real Space navigation guard and the real `/` landing. Only the
 * network (`api/workspace`), the toast surface, the canvas save queues and
 * the desktop bridge are replaced.
 */

const server = vi.hoisted(() => ({
  /** Every Workspace the caller may enter, as the list route answers. */
  workspaces: [] as Array<Omit<WorkspaceDescriptor, 'active'>>,
  current: '',
  calls: [] as string[],
  /** The route the app showed when each activation reached the Server. */
  pathsAtActivation: [] as string[],
  /** The route the app shows now, as `Probe` last saw it. */
  path: '',
  /** Makes the next create request fail, as a Server error would. */
  failCreate: false,
  /** Makes activation requests switch the Workspace but lose the answer. */
  loseActivateAnswer: false,
  /** Makes list requests fail. */
  failList: false,
  /** Whether Workspaces are named (each person's own) or folders. */
  named: true,
  /** The `ApiErrorBody.code` the next folder activation fails with. */
  failPath: null as string | null,
  /** Whether the system folder picker can browse the Server's folders. */
  nativePicker: false,
  /** What the system folder picker answers next. */
  picked: null as string | null,
  /** The Server advertises a picker it then cannot open. */
  noPicker: false,
}));
const mocks = vi.hoisted(() => ({
  maintenance: vi.fn(
    async (action?: HistoryAction): Promise<HistorySettings> => ({
      revision: 'current',
      mode: action?.action === 'delete' ? 'delete' : 'archive',
      directory: null,
      enabled: false,
      time: '03:00',
      zone: 'UTC',
      running: false,
      last: null,
    }),
  ),
  canvasId: 'open-space',
  toast: vi.fn((_message: string, _options?: unknown) => 'toast-id'),
  /** `savedBeforeLeaving`: everything the page owes the Server, saved. */
  saved: vi.fn(async () => true),
  /** The Space navigation guard's own drain as the person leaves a Space. */
  drain: vi.fn(async (_canvasId?: string | null) => {}),
  bridge: null as null | {
    tabs: {
      context: { role: string };
      open?: (target: unknown) => Promise<unknown>;
      beginWorkspaceChange?: () => Promise<unknown>;
      endWorkspaceChange?: () => Promise<unknown>;
      workspaceReady?: (workspaceId: string) => Promise<unknown>;
    };
  },
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
  }),
}));
vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
  },
}));
// The guard's saving overlay animates with lottie, which jsdom cannot draw.
vi.mock('@/components/Common/Loading', () => ({ Loading: () => null }));
vi.mock('../../Common/Toast', () => ({
  toast: mocks.toast,
  dismissToast: vi.fn(),
}));
vi.mock('../../../store/canvasStore', () => ({
  default: { getState: () => ({ canvasId: mocks.canvasId }) },
  savedBeforeLeaving: mocks.saved,
  drainPendingSaves: mocks.drain,
  discardPendingSaves: vi.fn(async () => {}),
}));
vi.mock('../../../hooks/useElectron', () => ({
  getElectronBridge: () => mocks.bridge,
  requireDesktopTabSuccess: () => {},
}));
vi.mock('../../../api/workspace', () => {
  const describe = () =>
    server.workspaces.map((workspace) => ({
      ...workspace,
      active: workspace.workspaceId === server.current,
    }));
  const info = (): WorkspaceInfo => {
    const current = server.workspaces.find(
      (workspace) => workspace.workspaceId === server.current,
    );
    return {
      mode: 'free',
      configured: true,
      workspaceId: server.current,
      path: current?.path ?? null,
      name: current?.name ?? null,
      capabilities: {
        canChangeWorkspace: true,
        nativePicker: server.nativePicker,
        namedWorkspaces: server.named,
        folderWorkspaces: false,
      },
    };
  };
  return {
    conversationMaintenance: mocks.maintenance,
    listWorkspaces: vi.fn(async () => {
      if (server.failList) throw new Error('List unavailable');
      return describe();
    }),
    getWorkspaceInfo: vi.fn(async () => info()),
    pickFolder: vi.fn(async () =>
      server.noPicker
        ? { ok: false, reason: 'no-picker' }
        : server.picked === null
          ? { ok: false, reason: 'cancelled' }
          : { ok: true, path: server.picked },
    ),
    activateWorkspace: vi.fn(async (workspaceId: string) => {
      server.calls.push(`activate ${workspaceId}`);
      server.pathsAtActivation.push(server.path);
      server.current = workspaceId;
      if (server.loseActivateAnswer) throw new Error('Answer lost');
      return describe().find((w) => w.workspaceId === workspaceId);
    }),
    createNamedWorkspace: vi.fn(async (name: string) => {
      server.calls.push(`create ${name}`);
      if (server.failCreate) throw new Error('Service unavailable');
      const created = {
        workspaceId: `new-${server.workspaces.length}`,
        name,
        path: null,
        canManage: true,
        role: 'owner' as const,
        spaceCount: 0,
      };
      server.workspaces.push(created);
      return { ...created, active: false };
    }),
    renameWorkspace: vi.fn(async (workspaceId: string, name: string) => {
      server.calls.push(`rename ${workspaceId} ${name}`);
      const workspace = server.workspaces.find(
        (w) => w.workspaceId === workspaceId,
      )!;
      workspace.name = name;
      return { ...workspace, active: workspaceId === server.current };
    }),
    openFolderWorkspace: vi.fn(),
    putWorkspacePath: vi.fn(async (path: string) => {
      server.calls.push(`open ${path}`);
      if (server.failPath)
        throw new ApiError(
          400,
          {
            message: `EACCES: permission denied, mkdir '${path}'`,
            code: server.failPath,
          },
          'Failed to update Home path',
        );
      const opened = { workspaceId: `folder-${path}`, name: 'Opened', path };
      server.workspaces.push(opened);
      server.current = opened.workspaceId;
      return info();
    }),
    removeWorkspace: vi.fn(async (workspaceId: string) => {
      server.calls.push(`remove ${workspaceId}`);
      server.workspaces = server.workspaces.filter(
        (workspace) => workspace.workspaceId !== workspaceId,
      );
    }),
  };
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const DEFAULT = {
  workspaceId: 'default',
  name: 'Default',
  path: null,
  canManage: false,
  role: 'editor' as const,
  spaceCount: 3,
};
const LAB = {
  workspaceId: 'lab',
  name: 'Research lab',
  path: null,
  canManage: true,
  role: 'owner' as const,
  spaceCount: 14,
};

let root: Root;
let container: HTMLDivElement;
let path = '';

function Probe() {
  path = useLocation().pathname;
  server.path = path;
  return null;
}
/** Opens a Space the way a link in the app would. */
function OpenSpace() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate('/canvas/space-in-lab')}>
      Open a Space
    </button>
  );
}
function Header() {
  return <span data-testid="label">{useWorkspaceLabel() ?? ''}</span>;
}
function MenuItem() {
  const open = useOpenHomeFolderSettings();
  return (
    <button type="button" onClick={open}>
      Open Home folder settings
    </button>
  );
}
/** What `GlobalModals` does for the page at the router root. */
function SettingsHost() {
  useWorkspaceSwitchRoute();
  useForwardedHomeFolderSettings();
  const open = useSettingsUiStore((s) => s.isOpen);
  return open ? (
    <div data-testid="settings">
      <HomeFolderSettings />
    </div>
  ) : null;
}

async function mount(
  entry: string | { pathname: string; state: unknown } = '/spaces',
) {
  const named = server.named;
  const current = server.workspaces.find(
    (workspace) => workspace.workspaceId === server.current,
  );
  useWorkspaceStore.setState({
    mode: 'free',
    capabilities: {
      canChangeWorkspace: true,
      nativePicker: server.nativePicker,
      namedWorkspaces: named,
      folderWorkspaces: false,
    },
    workspaceId: server.current,
    workspaceName: current?.name ?? null,
    workspacePath: current?.path ?? null,
    canvasCount: named ? null : 12,
    recentWorkspaces: server.workspaces.map((workspace) => ({
      ...workspace,
      active: workspace.workspaceId === server.current,
    })),
    isReady: true,
    isSyncing: false,
    error: null,
  });
  await act(async () =>
    root.render(
      // A data router, as in the app, so the real Space navigation guard can
      // hold a departure from a Space.
      <RouterProvider
        router={createMemoryRouter(
          [
            {
              path: '/',
              element: (
                <>
                  <Header />
                  <MenuItem />
                  <OpenSpace />
                  <SettingsHost />
                  <SpaceNavigationGuard />
                  <Probe />
                  <Outlet />
                </>
              ),
              children: [
                // The app's own landing: World when it is on, else Spaces.
                { index: true, element: <WorkspaceLanding /> },
                { path: '*', element: null },
              ],
            },
          ],
          { initialEntries: [entry] },
        )}
      />,
    ),
  );
}

const label = () =>
  document.querySelector('[data-testid="label"]')?.textContent;
const settings = () => document.querySelector('[data-testid="settings"]');
const buttonNamed = (text: string | RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
    typeof text === 'string'
      ? button.textContent?.trim() === text ||
        button.getAttribute('aria-label') === text
      : text.test(button.textContent ?? ''),
  );
const dialog = () => document.querySelector('[role="dialog"]');
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
};
const type = async (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
/** Open the page, as any entry point does. */
const open = () => click(buttonNamed('Open Home folder settings'));
/** Ask to switch to a named Workspace's row, then confirm. */
const row = (name: RegExp) =>
  [
    ...settings()!.querySelectorAll<HTMLButtonElement>(
      '[role="listitem"] button',
    ),
  ].find((button) => name.test(button.textContent ?? ''));
const confirm = () => click(buttonNamed('workspace.saveAndSwitch'));
const switchTo = async (name: RegExp) => {
  await click(row(name));
  await confirm();
};
const failure = () => settings()?.querySelector('[role="alert"]')?.textContent;
const nameField = () =>
  settings()!.querySelector<HTMLInputElement>(
    'input[aria-label="workspace.newWorkspace"]',
  )!;

beforeEach(() => {
  server.workspaces = [structuredClone(DEFAULT), structuredClone(LAB)];
  server.current = 'default';
  server.calls = [];
  server.pathsAtActivation = [];
  server.failCreate = false;
  server.loseActivateAnswer = false;
  server.failList = false;
  server.named = true;
  server.failPath = null;
  server.nativePicker = false;
  server.picked = null;
  server.noPicker = false;
  mocks.canvasId = 'open-space';
  mocks.bridge = null;
  vi.clearAllMocks();
  useSettingsUiStore.getState().close();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('named Workspaces', () => {
  it('lists each Workspace with role and Space count, and marks the current one', async () => {
    await mount();
    await open();
    const rows = [...settings()!.querySelectorAll('[role="listitem"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Default');
    expect(rows[0].textContent).toContain('people.role.editor');
    expect(rows[0].textContent).toContain('canvasList.canvasCount {"count":3}');
    expect(rows[0].textContent).toContain('workspace.current');
    expect(rows[1].textContent).toContain('people.role.owner');
    // Rename is offered only where the caller may manage the Workspace.
    expect(
      rows[0].querySelector('[aria-label^="workspace.renameLabel"]'),
    ).toBeNull();
    expect(
      rows[1].querySelector('[aria-label^="workspace.renameLabel"]'),
    ).not.toBeNull();
  });

  it("keeps another person's Workspace out until an administrator asks for it", async () => {
    server.workspaces.push({
      workspaceId: 'theirs',
      name: 'Someone else',
      path: null,
      canManage: true,
      role: 'owner',
      adminAccessOnly: true,
      spaceCount: 2,
    });
    await mount();
    await open();
    expect(settings()!.textContent).not.toContain('Someone else');

    await click(document.querySelector('[role="switch"]'));
    expect(row(/Someone else/)).toBeTruthy();
  });

  it("offers no switch for other people's Workspaces when there are none", async () => {
    await mount();
    await open();
    expect(document.querySelector('[role="switch"]')).toBeNull();
  });

  it('asks once before switching, and Cancel changes nothing', async () => {
    await mount();
    await open();
    await click(row(/Research lab/));
    expect(dialog()?.textContent).toContain(
      'workspace.switchConfirmTitle {"workspace":"Research lab"}',
    );
    expect(dialog()?.textContent).toContain('workspace.switchConfirm');
    expect(server.calls).toEqual([]);

    await click(buttonNamed('actions.cancel'));
    expect(dialog()).toBeNull();
    expect(server.calls).toEqual([]);
    expect(settings()).not.toBeNull();
    expect(label()).toBe('Default');
  });

  it('does nothing when the current Workspace is chosen', async () => {
    await mount();
    await open();
    await click(row(/Default/));
    expect(dialog()).toBeNull();
    expect(server.calls).toEqual([]);
  });

  it('switches, closes Settings, names the new Workspace and offers the way back', async () => {
    await mount();
    await open();
    await switchTo(/Research lab/);

    expect(server.calls).toEqual(['activate lab']);
    expect(label()).toBe('Research lab');
    expect(useWorkspaceStore.getState().workspaceId).toBe('lab');
    expect(settings()).toBeNull();
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    const [message, options] = mocks.toast.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(message).toBe(
      'workspace.switchedCount {"workspace":"Research lab","count":14}',
    );
    expect(options.action.label).toBe(
      'workspace.backTo {"workspace":"Default"}',
    );

    await act(async () => options.action.onClick());
    expect(server.calls).toEqual(['activate lab', 'activate default']);
    expect(label()).toBe('Default');
  });

  it('saves and leaves a Space opened after the switch before going back from the toast', async () => {
    await mount();
    await open();
    await switchTo(/Research lab/);
    const [, options] = mocks.toast.mock.calls[0] as [
      string,
      { action: { onClick: () => void } },
    ];
    // Settings, which made the toast, is closed; the person opens a Space in
    // the new Workspace before pressing Back.
    await click(buttonNamed('Open a Space'));
    expect(path).toBe('/canvas/space-in-lab');
    expect(mocks.drain).not.toHaveBeenCalled();

    await act(async () => options.action.onClick());
    expect(mocks.saved).toHaveBeenCalledTimes(2);
    // The guard drained the Space on the way out, before activation.
    expect(mocks.drain).toHaveBeenCalledTimes(1);
    expect(path).toBe('/spaces');
    expect(server.calls).toEqual(['activate lab', 'activate default']);
    expect(server.pathsAtActivation).toEqual(['/spaces', '/spaces']);
  });

  it('renames a Workspace in place', async () => {
    await mount();
    await open();
    await click(
      document.querySelector(
        '[aria-label=\'workspace.renameLabel {"workspace":"Research lab"}\']',
      ),
    );
    const field = settings()!.querySelector<HTMLInputElement>(
      'input[aria-label^="workspace.renameLabel"]',
    )!;
    await type(field, 'Lab notes');
    await click(buttonNamed('workspace.renameSave'));
    expect(server.calls).toEqual(['rename lab Lab notes']);
    expect(row(/Lab notes/)).toBeTruthy();
  });

  it('counts a switch the Server made as done when its answer is lost', async () => {
    server.loseActivateAnswer = true;
    await mount();
    await open();
    await switchTo(/Research lab/);
    expect(label()).toBe('Research lab');
    expect(useWorkspaceStore.getState().error).toBeNull();
    expect(mocks.toast.mock.calls[0][0]).toBe(
      'workspace.switchedCount {"workspace":"Research lab","count":14}',
    );
  });

  it('saves an open Space and leaves it before switching', async () => {
    await mount('/canvas/space-in-default');
    await open();
    await switchTo(/Research lab/);
    expect(mocks.saved).toHaveBeenCalledTimes(1);
    expect(mocks.drain).toHaveBeenCalledWith('open-space');
    expect(path).toBe('/spaces');
    expect(server.calls).toEqual(['activate lab']);
    // The Workspace changed only once the guard had let the Space go.
    expect(server.pathsAtActivation).toEqual(['/spaces']);
    expect(label()).toBe('Research lab');
  });

  it('drains and leaves unbound /studio before switching, even without a loaded Space', async () => {
    await mount('/studio');
    await open();
    await switchTo(/Research lab/);
    expect(mocks.saved).toHaveBeenCalledTimes(1);
    expect(mocks.drain).toHaveBeenCalledWith('open-space');
    expect(server.pathsAtActivation).toEqual(['/spaces']);
    expect(path).toBe('/spaces');
    expect(label()).toBe('Research lab');

    // Also leaves unbound /studio cleanly when no primary Space is retained.
    mocks.canvasId = '';
    server.calls = [];
    server.pathsAtActivation = [];
    await mount('/studio');
    await open();
    await switchTo(/Default/);
    expect(mocks.drain).toHaveBeenCalledTimes(1);
    expect(server.pathsAtActivation).toEqual(['/spaces']);
    expect(path).toBe('/spaces');
    expect(label()).toBe('Default');
  });

  it('stays in the Space, unswitched, when a late save fails and the person stays', async () => {
    mocks.drain.mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount('/canvas/space-in-default');
    await open();
    await switchTo(/Research lab/);
    // The guard asks; nothing has been activated meanwhile, and the page
    // offers no second switch.
    expect(dialog()?.textContent).toContain('app.unsavedChangesTitle');
    expect(server.calls).toEqual([]);
    expect(row(/Research lab/)?.disabled).toBe(true);

    await click(buttonNamed('app.stayInSpace'));
    expect(path).toBe('/canvas/space-in-default');
    expect(server.calls).toEqual([]);
    expect(label()).toBe('Default');
    expect(row(/Research lab/)?.disabled).toBe(false);
  });

  it('settles pending work with input frozen before switching from the Spaces page', async () => {
    const inertDuringSave: boolean[] = [];
    mocks.saved.mockImplementationOnce(async () => {
      inertDuringSave.push(document.body.inert);
      return true;
    });
    await mount();
    await open();
    await switchTo(/Research lab/);
    expect(inertDuringSave).toEqual([true]);
    expect(document.body.inert).toBe(false);
    expect(mocks.drain).not.toHaveBeenCalled();
    expect(server.calls).toEqual(['activate lab']);
  });

  it('makes one switch at a time while an open Space is still saving', async () => {
    let saved: () => void = () => {};
    mocks.saved.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (saved = () => resolve(true))),
    );
    await mount('/canvas/space-in-default');
    await open();
    await switchTo(/Research lab/);

    // Nothing can be chosen until the first switch ends.
    const lab = row(/Research lab/)!;
    expect(lab.disabled).toBe(true);
    await act(async () => lab.click());
    expect(dialog()).toBeNull();

    await act(async () => saved());
    expect(mocks.saved).toHaveBeenCalledTimes(1);
    expect(server.calls).toEqual(['activate lab']);
  });

  it('stays put and says why, here, when the open Space cannot be saved', async () => {
    mocks.saved.mockResolvedValueOnce(false);
    await mount('/canvas/space-in-default');
    await open();
    await switchTo(/Research lab/);
    expect(server.calls).toEqual([]);
    expect(path).toBe('/canvas/space-in-default');
    expect(settings()).not.toBeNull();
    expect(failure()).toBe('workspace.unsavedBeforeSwitch');
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('says a failure as a toast when Settings was closed meanwhile', async () => {
    let saved: (ok: boolean) => void = () => {};
    mocks.saved.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (saved = resolve)),
    );
    await mount('/canvas/space-in-default');
    await open();
    await switchTo(/Research lab/);
    await act(async () => useSettingsUiStore.getState().close());
    expect(settings()).toBeNull();

    await act(async () => saved(false));
    expect(server.calls).toEqual([]);
    expect(mocks.toast).toHaveBeenCalledWith('workspace.unsavedBeforeSwitch', {
      tone: 'danger',
    });
  });

  it('creates a Workspace and switches to it', async () => {
    await mount();
    await open();
    await type(nameField(), 'Side project');
    await click(buttonNamed('workspace.create'));
    expect(server.calls).toEqual([]);
    await confirm();
    expect(server.calls).toEqual(['create Side project', 'activate new-2']);
    expect(label()).toBe('Side project');
    expect(settings()).toBeNull();
    expect(mocks.toast.mock.calls[0][0]).toBe(
      'workspace.switchedCount {"workspace":"Side project","count":0}',
    );
  });

  it('keeps the page and the typed name when creating fails', async () => {
    server.failCreate = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount();
    await open();
    await type(nameField(), 'Side project');
    await click(buttonNamed('workspace.create'));
    await confirm();
    expect(server.calls).toEqual(['create Side project']);
    expect(failure()).toBe('Service unavailable');
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(nameField().value).toBe('Side project');

    // Retrying from the kept name works, and takes the failure down.
    server.failCreate = false;
    await click(buttonNamed('workspace.create'));
    expect(failure()).toBeUndefined();
    await confirm();
    expect(server.calls).toEqual([
      'create Side project',
      'create Side project',
      'activate new-2',
    ]);
    expect(settings()).toBeNull();
    expect(label()).toBe('Side project');
  });

  it('finishes a create that landed even when the list then fails to load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mount();
    await open();
    await type(nameField(), 'Side project');
    server.failList = true;
    await click(buttonNamed('workspace.create'));
    await confirm();
    expect(server.calls).toEqual(['create Side project', 'activate new-2']);
    expect(settings()).toBeNull();
    expect(label()).toBe('Side project');
    expect(useWorkspaceStore.getState().error).toBeNull();
    expect(mocks.toast.mock.calls[0][1]).toMatchObject({ tone: 'success' });

    // The kept list marks the new Workspace current, so the one left is a
    // row that switches back rather than a dead one.
    await open();
    const current = [
      ...settings()!.querySelectorAll('[role="listitem"]'),
    ].filter((item) => item.querySelector('[aria-current="true"]'));
    expect(current.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Side project'),
    ]);
    await switchTo(/Default/);
    expect(server.calls.at(-1)).toBe('activate default');
    expect(label()).toBe('Default');
  });

  it('shows names alone on a server without roles or Space counts', async () => {
    server.workspaces = [DEFAULT, LAB].map(
      ({ role: _role, spaceCount: _count, ...rest }) => rest,
    );
    await mount();
    await open();
    const rows = [...settings()!.querySelectorAll('[role="listitem"]')];
    expect(rows[0].textContent).not.toContain('people.role');
    expect(rows[0].textContent).not.toContain('canvasCount');
    // Who owns a new Workspace is only said where there are roles.
    expect(settings()!.textContent).not.toContain('workspace.createHint');
    await switchTo(/Research lab/);
    expect(mocks.toast.mock.calls[0][0]).toBe(
      'workspace.switched {"workspace":"Research lab"}',
    );
  });
});

describe('folder Workspaces', () => {
  const HOME = { workspaceId: 'home', name: 'Huabu', path: '/Users/me/Huabu' };
  const WORK = { workspaceId: 'work', name: 'Work', path: '/Users/me/Work' };
  const pathField = () =>
    settings()!.querySelector<HTMLInputElement>(
      'input[aria-label="workspace.openOther"]',
    )!;

  beforeEach(() => {
    server.named = false;
    server.workspaces = [structuredClone(HOME), structuredClone(WORK)];
    server.current = 'home';
  });

  it('requires explicit confirmation before enabling cleanup without an archive', async () => {
    server.nativePicker = true;
    await mount();
    await open();
    expect(buttonNamed('settings.history.run')?.disabled).toBe(true);
    const remove = settings()?.querySelectorAll('input[type=radio]')[1];
    await click(remove);
    expect(dialog()?.textContent).toContain('settings.history.confirm');
    await click(buttonNamed('actions.cancel'));
    expect(buttonNamed('settings.history.run')?.disabled).toBe(true);
    await click(remove);
    await click(buttonNamed('settings.history.accept'));
    expect(mocks.maintenance).toHaveBeenCalledWith({
      action: 'delete',
      confirmed: true,
      revision: 'current',
    });
    expect(buttonNamed('settings.history.run')?.disabled).toBe(false);
  });

  const policy = {
    conversations: true,
    attachments: false,
    conversationDays: 0,
    attachmentDays: 7,
    retentionDays: null,
  };
  const initial: HistorySettings = {
    revision: 'r1',
    mode: 'archive',
    directory: '/archive',
    enabled: false,
    time: '03:00',
    zone: 'UTC',
    running: false,
    last: null,
    policy,
  };
  const days = (key: string) => {
    const input = settings()?.querySelector<HTMLInputElement>(
      `input[aria-label="settings.history.${key}"]`,
    );
    if (!input) throw new Error(`Missing ${key} input`);
    return input;
  };
  const dialogButton = (key: string) =>
    [...document.querySelectorAll('[role=dialog] button')].find(
      (button) => button.textContent === key,
    );

  it('names both selected items when confirming permanent deletion', async () => {
    mocks.maintenance.mockResolvedValueOnce({
      ...initial,
      policy: { ...policy, attachments: true },
    });
    await mount();
    await open();
    await click(settings()?.querySelectorAll('input[type=radio]')[2]);
    expect(dialog()?.textContent).toContain(
      'settings.history.conversations · settings.history.attachments',
    );
    expect(mocks.maintenance).toHaveBeenCalledTimes(1);
    await click(dialogButton('settings.history.accept'));
    expect(mocks.maintenance).toHaveBeenCalledWith({
      action: 'delete',
      confirmed: true,
      attachments: true,
      revision: initial.revision,
    });
  });

  it('keeps conversation maintenance available when attachments are not on Disk', async () => {
    mocks.maintenance.mockResolvedValueOnce({
      ...initial,
      attachmentsAvailable: false,
    });
    await mount();
    await open();
    expect(settings()?.querySelectorAll('input[type=checkbox]')).toHaveLength(
      1,
    );
    expect(settings()?.textContent).not.toContain(
      'settings.history.attachmentDays',
    );
    await type(days('conversationDays'), '1');
    await click(buttonNamed('settings.history.apply'));
    expect(mocks.maintenance).toHaveBeenCalledWith({
      action: 'configure',
      revision: 'r1',
      policy: { ...policy, conversationDays: 1 },
    });
  });

  it('validates independent ages and confirms replacing the environment sweep', async () => {
    mocks.maintenance.mockResolvedValueOnce({
      ...initial,
      legacySweep: 'report',
    });
    await mount();
    await open();
    const [conversations, attachments] = document.querySelectorAll(
      '[data-testid=settings] input[type=checkbox]',
    );
    await click(conversations);
    expect(buttonNamed('settings.history.adopt')?.disabled).toBe(true);
    await click(attachments);
    await type(days('attachmentDays'), '0');
    expect(buttonNamed('settings.history.adopt')?.disabled).toBe(true);
    await type(days('attachmentDays'), '3650');
    await type(days('conversationDays'), '0.5');
    expect(buttonNamed('settings.history.adopt')?.disabled).toBe(true);
    await type(days('conversationDays'), '0');
    expect(buttonNamed('settings.history.scan')?.disabled).toBe(true);
    await click(buttonNamed('settings.history.adopt'));
    expect(dialog()?.textContent).toContain('settings.history.legacy');
    expect(mocks.maintenance).toHaveBeenCalledTimes(1);
    await click(dialogButton('settings.history.adopt'));
    expect(mocks.maintenance).toHaveBeenCalledWith({
      action: 'configure',
      revision: 'r1',
      confirmed: true,
      policy: {
        ...policy,
        conversations: false,
        attachments: true,
        attachmentDays: 3650,
      },
    });
  });

  it('confirms the chosen archive lifetime and never applies it on cancel', async () => {
    mocks.maintenance.mockResolvedValueOnce(initial);
    await mount();
    await open();
    await click(settings()?.querySelectorAll('input[type=radio]')[1]);
    expect(days('retentionDays').value).toBe('30');
    await type(days('retentionDays'), '3651');
    expect(buttonNamed('settings.history.apply')?.disabled).toBe(true);
    await type(days('retentionDays'), '14');
    await click(buttonNamed('settings.history.apply'));
    expect(dialog()?.textContent).toContain(
      'settings.history.confirmExpiry {"days":14}',
    );
    await click(dialogButton('actions.cancel'));
    expect(mocks.maintenance).toHaveBeenCalledTimes(1);
    await click(buttonNamed('settings.history.apply'));
    await click(buttonNamed('settings.history.acceptExpiry'));
    expect(mocks.maintenance).toHaveBeenCalledWith({
      action: 'configure',
      revision: 'r1',
      confirmed: true,
      policy: { ...policy, retentionDays: 14 },
    });
  });

  it('distinguishes a scan from a run and reports bytes by item and stage', async () => {
    const conversations = { completed: 1, skipped: 0, failed: 0, bytes: 123 };
    mocks.maintenance
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({
        ...initial,
        last: {
          ...conversations,
          mode: 'archive',
          at: 123,
          preview: true,
          conversations,
          attachments: { ...conversations, bytes: 234 },
          restored: { count: 1, bytes: 345 },
          expired: { count: 1, bytes: 456 },
        },
      })
      .mockResolvedValueOnce({ ...initial, running: true, stage: 'expiry' });
    await mount();
    await open();
    await click(buttonNamed('settings.history.scan'));
    expect(mocks.maintenance).toHaveBeenCalledWith({
      action: 'scan',
      revision: 'r1',
    });
    const report = settings()?.querySelector('[role=status]')?.textContent;
    expect(report).toContain('settings.history.preview');
    expect(report).toMatch(
      /history.conversations.*123.*history.attachments.*234.*history.restored.*345.*history.expired.*456/,
    );
    await click(buttonNamed('settings.history.run'));
    expect(mocks.maintenance).toHaveBeenCalledWith({
      action: 'run',
      revision: 'r1',
    });
    expect(settings()?.textContent).toContain('settings.history.expiry');
    expect(buttonNamed('settings.history.scan')?.disabled).toBe(true);
  });

  it('shows the current folder and the ones used before', async () => {
    await mount();
    await open();
    const text = settings()!.textContent;
    expect(text).toContain('/Users/me/Huabu');
    expect(text).toContain('canvasList.canvasCount {"count":12}');
    expect(text).toContain('/Users/me/Work');
    // The current folder is not offered as one to switch to.
    expect(
      buttonNamed('workspace.switchTo {"workspace":"Huabu"}'),
    ).toBeUndefined();
  });

  it('switches to an earlier folder after confirming', async () => {
    await mount();
    await open();
    await click(buttonNamed('workspace.switchTo {"workspace":"Work"}'));
    expect(server.calls).toEqual([]);
    await confirm();
    expect(server.calls).toEqual(['activate work']);
    expect(settings()).toBeNull();
    expect(label()).toBe('Work');
  });

  it('forgets an earlier folder without switching', async () => {
    await mount();
    await open();
    await click(
      buttonNamed('workspace.removeRecentNamed {"workspace":"Work"}'),
    );
    expect(server.calls).toEqual(['remove work']);
    expect(settings()!.textContent).not.toContain('/Users/me/Work');
    expect(label()).toBe('Huabu');
  });

  it('opens any other folder by its path, saving the open Space first', async () => {
    await mount('/canvas/space-in-home');
    await open();
    await type(pathField(), '  /Volumes/Drive/Huabu ');
    await click(buttonNamed('workspace.openFolderButton'));
    expect(dialog()?.textContent).toContain(
      'workspace.switchConfirmTitle {"workspace":"/Volumes/Drive/Huabu"}',
    );
    await confirm();
    expect(mocks.saved).toHaveBeenCalledTimes(1);
    expect(mocks.drain).toHaveBeenCalledWith('open-space');
    expect(server.calls).toEqual(['open /Volumes/Drive/Huabu']);
    expect(path).toBe('/spaces');
    expect(settings()).toBeNull();
    expect(label()).toBe('Opened');
  });

  it('offers Change beside the current folder, and no path field, where the system picker can browse', async () => {
    server.nativePicker = true;
    server.picked = '/Volumes/Drive/Huabu';
    await mount('/canvas/space-in-home');
    await open();
    expect(pathField()).toBeNull();
    expect(buttonNamed('workspace.openFolderButton')).toBeUndefined();
    await click(buttonNamed('onboarding.change'));
    // A picked folder is asked about like any other switch, not opened at once.
    expect(server.calls).toEqual([]);
    expect(dialog()?.textContent).toContain(
      'workspace.switchConfirmTitle {"workspace":"/Volumes/Drive/Huabu"}',
    );
    await confirm();
    expect(server.calls).toEqual(['open /Volumes/Drive/Huabu']);
    expect(settings()).toBeNull();
    expect(label()).toBe('Opened');
  });

  it('changes nothing when the picker is dismissed', async () => {
    server.nativePicker = true;
    await mount();
    await open();
    await click(buttonNamed('onboarding.change'));
    expect(buttonNamed('workspace.saveAndSwitch')).toBeUndefined();
    expect(server.calls).toEqual([]);
    expect(label()).toBe('Huabu');
  });

  it('falls back to a typed path when the picker it was promised cannot open', async () => {
    server.nativePicker = true;
    server.noPicker = true;
    await mount();
    await open();
    expect(pathField()).toBeNull();
    await click(buttonNamed('onboarding.change'));
    expect(settings()!.querySelector('[role="alert"]')?.textContent).toBe(
      'settings.folderPickerUnavailable',
    );
    expect(buttonNamed('onboarding.change')).toBeUndefined();
    await type(pathField(), '/Volumes/Drive/Huabu');
    await click(buttonNamed('workspace.openFolderButton'));
    await confirm();
    expect(server.calls).toEqual(['open /Volumes/Drive/Huabu']);
  });

  it('takes a typed path, and offers no Change, where the picker cannot browse the Server', async () => {
    await mount();
    await open();
    expect(buttonNamed('onboarding.change')).toBeUndefined();
    expect(pathField()).toBeTruthy();
    // The field and its button stand alone: no card around them.
    expect(pathField().closest('.border.rounded-lg')).toBeNull();
  });

  it('says in its own words why a folder could not be opened, and stays put', async () => {
    server.failPath = 'WORKSPACE_PATH_NOT_WRITABLE';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount();
    await open();
    await type(pathField(), '/root/Huabu');
    await click(buttonNamed('workspace.openFolderButton'));
    await confirm();
    expect(failure()).toBe('workspace.pathNotWritable');
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(pathField().value).toBe('/root/Huabu');
    expect(label()).toBe('Huabu');
    expect(useWorkspaceStore.getState().isReady).toBe(true);
  });

  it('names closing the Space tabs where the desktop app has them', async () => {
    mocks.bridge = {
      tabs: {
        context: { role: 'home' },
        beginWorkspaceChange: async () => ({ ok: true }),
        endWorkspaceChange: async () => ({ ok: true }),
        workspaceReady: async () => ({ ok: true }),
      },
    };
    await mount();
    await open();
    await click(buttonNamed('workspace.switchTo {"workspace":"Work"}'));
    expect(dialog()?.textContent).toContain('workspace.switchConfirmTabs');
  });
});

describe('entry points', () => {
  it('opens Settings on the Home folder page', async () => {
    await mount();
    await open();
    expect(useSettingsUiStore.getState()).toMatchObject({
      isOpen: true,
      requestedTab: 'workspace',
    });
  });

  it('asks Home to open it from a desktop Space tab', async () => {
    const opened: unknown[] = [];
    mocks.bridge = {
      tabs: {
        context: { role: 'space' },
        open: async (target) => {
          opened.push(target);
          return { ok: true };
        },
      },
    };
    await mount('/canvas/space-in-default');
    await open();
    expect(settings()).toBeNull();
    expect(opened).toEqual([
      { canvasId: null, state: { [OPEN_HOME_FOLDER_SETTINGS]: true } },
    ]);
  });

  it('opens it on Home when a Space tab forwards the request', async () => {
    await mount({
      pathname: '/spaces',
      state: { [OPEN_HOME_FOLDER_SETTINGS]: true },
    });
    expect(settings()).not.toBeNull();
    expect(useSettingsUiStore.getState().requestedTab).toBe('workspace');
  });
});
