// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useIdentityStore } from '@/store/identityStore';

import { CanvasSettings } from './CanvasSettings';
import { GeneralSettings } from './GeneralSettings';
import { TurnNoticeSettings } from './TurnNoticeSettings';

import type { SupportedLanguage } from '@/i18n';
import type * as SpaceRouteModule from '@/utils/spaceRoute';

const mocks = vi.hoisted(() => ({
  desktop: true,
  eulaAvailable: false,
  openEula: vi.fn(),
  isMobileViewport: false,
  spaceViewPreference: 'auto' as 'auto' | 'canvas' | 'studio',
  spaceViewOptions: [] as Array<{ value: string; label: string }>,
  write: vi.fn(),
  read: vi.fn<(key: string) => string | null>(),
  changeLanguage: vi.fn(),
  toast: vi.fn(),
  selectLanguage: null as
    | null
    | ((language: SupportedLanguage) => Promise<void>),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, string>) =>
      opts?.mode ? `${key}(${opts.mode})` : key,
    i18n: { language: 'en', changeLanguage: mocks.changeLanguage },
  }),
}));
vi.mock('@/i18n', () => ({
  supportedLngs: ['en', 'zh-CN'],
  i18n: { language: 'en', changeLanguage: mocks.changeLanguage },
}));
vi.mock('@/utils/desktopStorage', () => ({
  writeApplicationPreference: mocks.write,
  readApplicationPreference: mocks.read,
  subscribeApplicationPreferences: () => () => {},
}));
vi.mock('@/components/Common/Toast', () => ({ toast: mocks.toast }));
vi.mock('@/components/Common/Select', () => ({
  Select: (props: {
    ariaLabel?: string;
    options?: Array<{ value: string; label: string }>;
    onChange: (language: SupportedLanguage) => Promise<void>;
  }) => {
    if (props.ariaLabel === 'settings.language')
      mocks.selectLanguage = props.onChange;
    if (props.ariaLabel === 'settings.defaultSpaceView')
      mocks.spaceViewOptions = props.options ?? [];
    return null;
  },
}));
vi.mock('@/components/Settings/CanaryRedeploySettings', () => ({
  CanaryRedeploySettings: () => <p>canary</p>,
}));
vi.mock('@/hooks/useAppUpdate', () => ({
  useAppUpdate: () => ({ status: { state: 'idle' }, check: vi.fn() }),
  canCheckForUpdates: () => false,
}));
vi.mock('@/hooks/useElectron', () => ({
  getElectronBridge: () =>
    mocks.desktop
      ? {
          tabs: {},
          ...(mocks.eulaAvailable ? { eula: { open: mocks.openEula } } : {}),
        }
      : null,
}));
vi.mock('@/hooks/useInputMode', () => ({
  useEffectiveInputMode: () => 'mouse',
}));
vi.mock('@/utils/spaceRoute', async (importOriginal) => {
  const actual = await importOriginal<typeof SpaceRouteModule>();
  return {
    ...actual,
    useIsMobileViewport: () => mocks.isMobileViewport,
  };
});
vi.mock('@/store/canvasStore', () => ({
  default: (
    select: (state: {
      minimapEnabled: boolean;
      toggleMinimap: () => void;
    }) => unknown,
  ) => select({ minimapEnabled: false, toggleMinimap: vi.fn() }),
}));
vi.mock('@/store/toolStore', () => ({
  useToolStore: (
    select: (state: {
      inputModePreference: string;
      setInputModePreference: () => void;
      spaceViewPreference: 'auto' | 'canvas' | 'studio';
      setSpaceViewPreference: () => void;
    }) => unknown,
  ) =>
    select({
      inputModePreference: 'auto',
      setInputModePreference: vi.fn(),
      spaceViewPreference: mocks.spaceViewPreference,
      setSpaceViewPreference: vi.fn(),
    }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  mocks.desktop = true;
  mocks.eulaAvailable = false;
  mocks.openEula.mockReset().mockResolvedValue(undefined);
  mocks.isMobileViewport = false;
  mocks.spaceViewPreference = 'auto';
  mocks.spaceViewOptions = [];
  mocks.write.mockReset();
  mocks.read.mockReset().mockReturnValue(null);
  mocks.changeLanguage.mockReset().mockResolvedValue(undefined);
  mocks.toast.mockReset();
  mocks.selectLanguage = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<GeneralSettings />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function selectLanguage(): Promise<void> {
  if (!mocks.selectLanguage)
    throw new Error('Language selector was not rendered');
  await act(async () => mocks.selectLanguage?.('zh-CN'));
}

it('places the read-only agreement action last in desktop General settings', async () => {
  mocks.eulaAvailable = true;
  await act(async () => root.render(<GeneralSettings />));
  const lastRow = container.lastElementChild;
  expect(lastRow?.textContent).toContain('settings.eula');
  const action = lastRow?.querySelector('button');
  expect(action?.textContent).toBe('settings.viewEula');
  await act(async () => action?.click());
  expect(mocks.openEula).toHaveBeenCalledExactlyOnceWith();
  mocks.desktop = false;
  await act(async () => root.render(<GeneralSettings />));
  expect(container.textContent).not.toContain('settings.eula');
});

it('persists an explicit user language choice before changing the local interface', async () => {
  await selectLanguage();
  expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
    'huabu.language',
    'zh-CN',
  );
  expect(mocks.changeLanguage).toHaveBeenCalledExactlyOnceWith('zh-CN');
  expect(mocks.write.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.changeLanguage.mock.invocationCallOrder[0],
  );
});

it('reports persistence failure without applying an uncommitted language change', async () => {
  const error = new Error('Disk full');
  mocks.write.mockImplementationOnce(() => {
    throw error;
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await selectLanguage();
  expect(mocks.changeLanguage).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledWith('Disk full', { tone: 'danger' });
  expect(log).toHaveBeenCalledWith(
    '[settings] Could not change language:',
    error,
  );
});

it('keeps browser language changes on the existing i18next caching path', async () => {
  mocks.desktop = false;
  await selectLanguage();
  expect(mocks.write).not.toHaveBeenCalled();
  expect(mocks.changeLanguage).toHaveBeenCalledExactlyOnceWith('zh-CN');
  expect(mocks.toast).not.toHaveBeenCalled();
});

it('changes browser language in memory when localStorage is unavailable', async () => {
  mocks.desktop = false;
  const blocked = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  const { createInstance } = await import('i18next');
  const { default: LanguageDetector } =
    await import('i18next-browser-languagedetector');
  const browserI18n = createInstance();
  await browserI18n.use(new LanguageDetector()).init({
    lng: 'en',
    resources: { en: { translation: {} }, 'zh-CN': { translation: {} } },
    detection: {
      caches: ['localStorage'],
      lookupLocalStorage: 'huabu.language',
    },
  });
  mocks.changeLanguage.mockImplementation((language: string) =>
    browserI18n.changeLanguage(language),
  );
  await selectLanguage();
  expect(blocked).toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
  expect(browserI18n.language).toBe('zh-CN');
  expect(mocks.toast).not.toHaveBeenCalled();
});

it('still reports browser i18next failures', async () => {
  mocks.desktop = false;
  const error = new Error('Language load failed');
  mocks.changeLanguage.mockRejectedValueOnce(error);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await selectLanguage();
  expect(mocks.toast).toHaveBeenCalledWith(error.message, { tone: 'danger' });
  expect(log).toHaveBeenCalledWith(
    '[settings] Could not change language:',
    error,
  );
});

it.each([
  [{ provider: 'bubble', owner: false }, false],
  [{ provider: 'bubble', owner: true }, true],
  [{ provider: 'local', owner: true }, true],
])(
  'offers Canary redeployment only to whoever manages the deployment (%o)',
  async (caller, shown) => {
    await act(async () =>
      useIdentityStore.setState({
        identity: {
          ...caller,
          principal: { principalId: 'p', kind: 'user' },
          member: true,
        } as never,
      }),
    );
    expect(container.textContent?.includes('canary')).toBe(shown);
    await act(async () => useIdentityStore.setState({ identity: null }));
  },
);

it('turns each kind of Agent notification off and on by itself', async () => {
  expect(container.textContent).not.toContain('settings.notifyTurnDone');
  await act(async () => root.render(<TurnNoticeSettings />));
  expect(container.textContent).not.toContain('settings.showEdgeTags');
  const toggle = (name: string): HTMLElement => {
    const element = container.querySelector<HTMLElement>(
      `[role="switch"][aria-label="${name}"]`,
    );
    if (!element) throw new Error(`Missing switch: ${name}`);
    return element;
  };
  expect(toggle('settings.notifyTurnDone').getAttribute('aria-checked')).toBe(
    'true',
  );
  mocks.read.mockImplementation((key) =>
    key === 'huabu.notifyTurnDone' ? 'false' : null,
  );
  await act(async () => toggle('settings.notifyTurnDone').click());
  expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
    'huabu.notifyTurnDone',
    'false',
  );
  expect(toggle('settings.notifyTurnDone').getAttribute('aria-checked')).toBe(
    'false',
  );
  expect(toggle('settings.notifyNeedsYou').getAttribute('aria-checked')).toBe(
    'true',
  );
  await act(async () => toggle('settings.notifyTurnDone').click());
  expect(mocks.write).toHaveBeenLastCalledWith('huabu.notifyTurnDone', null);
});

it('turns the tags at the canvas edge off and on', async () => {
  expect(container.textContent).not.toContain('settings.showEdgeTags');
  await act(async () => root.render(<CanvasSettings />));
  expect(container.textContent).toContain('settings.showMiniMap');
  expect(container.textContent).toContain('settings.inputMode');
  expect(container.textContent).not.toContain('settings.notifyTurnDone');
  const toggle = () => {
    const element = container.querySelector<HTMLElement>(
      '[role="switch"][aria-label="settings.showEdgeTags"]',
    );
    if (!element) throw new Error('Missing switch: settings.showEdgeTags');
    return element;
  };
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  mocks.read.mockImplementation((key) =>
    key === 'huabu.showEdgeTags' ? 'false' : null,
  );
  await act(async () => toggle().click());
  expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
    'huabu.showEdgeTags',
    'false',
  );
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  mocks.read.mockImplementation(() => null);
  await act(async () => toggle().click());
  expect(mocks.write).toHaveBeenLastCalledWith('huabu.showEdgeTags', null);
  expect(toggle().getAttribute('aria-checked')).toBe('true');
});

it('resolves the Auto space view option label against the viewport regardless of selected preference', async () => {
  mocks.isMobileViewport = true;
  mocks.spaceViewPreference = 'canvas';
  await act(async () => root.render(<CanvasSettings />));
  expect(
    mocks.spaceViewOptions.find((option) => option.value === 'auto')?.label,
  ).toBe('settings.automaticResolved(settings.spaceView_studio)');

  mocks.isMobileViewport = false;
  mocks.spaceViewPreference = 'studio';
  await act(async () => root.render(<CanvasSettings />));
  expect(
    mocks.spaceViewOptions.find((option) => option.value === 'auto')?.label,
  ).toBe('settings.automaticResolved(settings.spaceView_canvas)');
});
