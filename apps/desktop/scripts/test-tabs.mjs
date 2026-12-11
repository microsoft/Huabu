// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/* global window, document, getComputedStyle, DataTransfer, ClipboardEvent, DOMMatrixReadOnly */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import getPort from 'get-port';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const desktopRequire = createRequire(
  new URL('../package.json', import.meta.url),
);
const webRequire = createRequire(
  new URL('../../web/package.json', import.meta.url),
);
const serverRequire = createRequire(
  new URL('../../server/package.json', import.meta.url),
);
const { _electron } = webRequire('@playwright/test');
const temporary = mkdtempSync(join(tmpdir(), 'huabu-desktop-tabs-smoke-'));
const workspace = join(temporary, 'workspace');
const nextWorkspace = join(temporary, 'next-workspace');
mkdirSync(workspace);
mkdirSync(nextWorkspace);
const serverPort = await getPort();
const webPort = await getPort({ exclude: [serverPort] });
const serverOrigin = `http://127.0.0.1:${serverPort}`;
const webOrigin = `http://127.0.0.1:${webPort}`;
const instance = `tabs-smoke-${randomBytes(6).toString('hex')}`;
const environment = {
  ...process.env,
  SERVER_PORT: String(serverPort),
  VITE_PORT: String(webPort),
  VITE_API_PROXY_TARGET: serverOrigin,
  HUABU_DATA_DIR: join(temporary, 'data'),
  HUABU_WORKSPACE: '',
  HUABU_SECRET_KEY: randomBytes(32).toString('base64'),
  HUABU_BASIC_AUTH_USER: '',
  HUABU_BASIC_AUTH_PASS: '',
};
delete environment.ELECTRON_RUN_AS_NODE;
let electron;
let userData;
const children = [];
let logs = '';

function start(script, args, cwd) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      logs = (logs + chunk).slice(-20_000);
    });
  }
  return child;
}

async function waitFor(check, description, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    const failed = children.find((child) => child.exitCode !== null);
    if (failed) throw new Error(`Server exited while ${description}:\n${logs}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out ${description}:\n${logs}`);
}

async function request(path, method = 'GET', body) {
  const response = await fetch(`${serverOrigin}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal(
    response.ok,
    true,
    `${method} ${path}: ${await response.clone().text()}`,
  );
  return response.json();
}

async function launch(remote = false) {
  electron = await _electron.launch({
    executablePath: desktopRequire('electron'),
    args: [
      join(repo, 'apps/desktop'),
      `--user-data-dir=${join(temporary, 'chromium')}`,
      ...(remote ? ['--server', webOrigin] : []),
    ],
    env: {
      ...environment,
      EXTERNAL_SERVER_URL: remote ? '' : serverOrigin,
      WEB_DEV_SERVER_URL: webOrigin,
      HUABU_INSTANCE: instance,
      HUABU_DEVTOOLS: '0',
    },
    timeout: 60_000,
  });
  electron.context().setDefaultTimeout(30_000);
  electron.context().setDefaultNavigationTimeout(30_000);
  electron.process().stderr.on('data', (chunk) => {
    logs = (logs + chunk).slice(-20_000);
  });
  await electron.evaluate(({ dialog }) => {
    globalThis.tabsSmokeUnexpectedErrors = [];
    dialog.showErrorBox = (title, message) => {
      globalThis.tabsSmokeUnexpectedErrors.push({ title, message });
      console.error('[tabs-smoke] Unexpected native error:', title, message);
    };
  });
  const shell = await waitFor(
    () =>
      electron
        .context()
        .pages()
        .find((page) => page.url().includes('/_desktop')),
    'loading desktop Shell',
  );
  await shell.waitForFunction(() => Boolean(window.electronBridge?.tabs));
  if (process.platform === 'win32') {
    await shell.getByRole('tab', { name: /首页|Home/ }).waitFor();
    const chrome = await shell.getByRole('tablist').evaluate((element) => {
      const strip = element.parentElement;
      const style = getComputedStyle(strip);
      const divider = getComputedStyle(strip, '::after');
      const overlay = window.navigator.windowControlsOverlay;
      if (!overlay?.visible)
        throw new Error('Windows title-bar overlay is unavailable');
      return {
        left: element.getBoundingClientRect().left,
        border: style.borderBottomWidth,
        width: strip.getBoundingClientRect().width,
        height: strip.getBoundingClientRect().height,
        overlayBottom: overlay.getTitlebarAreaRect().bottom,
        divider: {
          height: parseFloat(divider.height),
          width: parseFloat(divider.width),
          top: parseFloat(divider.top),
          background: divider.backgroundColor,
          pointerEvents: divider.pointerEvents,
        },
        tabRadius: getComputedStyle(
          element.querySelector('[role="tab"][aria-selected="true"]')
            .parentElement,
        ).borderTopRightRadius,
      };
    });
    assert.equal(
      chrome.left,
      8,
      'Home must keep an 8px inset from the left window edge.',
    );
    assert.equal(
      chrome.tabRadius,
      '8px',
      'The selected Windows tab must have restrained corner rounding.',
    );
    assert.equal(
      chrome.border,
      '0px',
      'The divider must not shrink Tab layout.',
    );
    assert.equal(chrome.divider.height, 1);
    assert.equal(chrome.divider.width, chrome.width);
    assert.equal(chrome.divider.top, chrome.height - 1);
    assert.equal(chrome.divider.pointerEvents, 'none');
    assert.notEqual(chrome.divider.background, 'rgba(0, 0, 0, 0)');
    assert.ok(
      chrome.overlayBottom <= chrome.divider.top,
      'The full-width divider must remain below native caption coverage',
    );
  }
  await electron
    .evaluate(({ app, BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows())
        win.webContents.closeDevTools();
      return app.getPath('userData');
    })
    .then((path) => {
      userData = path;
    });
  await waitFor(async () => {
    const state = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return state.workspaceId ? state : null;
  }, 'initializing Workspace');
  return shell;
}

async function content(canvasId) {
  const page = await waitFor(
    () =>
      electron
        .context()
        .pages()
        .find((entry) => entry.url().includes(`/canvas/${canvasId}`)),
    `loading Space ${canvasId}`,
  );
  await waitFor(
    () =>
      page.evaluate(async (id) => {
        const { default: store } = await import('/src/store/canvasStore.ts');
        return store.getState().canvasId === id && !store.getState().isLoading;
      }, canvasId),
    `hydrating Space ${canvasId}`,
  );
  await page.locator('.react-flow').waitFor({ state: 'visible' });
  console.log(`Hydrated Space ${canvasId}`);
  return page;
}

async function open(shell, canvasId) {
  const result = await shell.evaluate(
    (id) => window.electronBridge.tabs.open({ canvasId: id }),
    canvasId,
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  return content(canvasId);
}

async function closeElectron() {
  if (!electron) return;
  const running = electron;
  electron = undefined;
  let timer;
  try {
    await Promise.race([
      running.close(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error('Electron did not quit after the save barrier')),
          40_000,
        );
      }),
    ]);
  } catch (error) {
    if (running.process().exitCode === null) running.process().kill('SIGKILL');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

try {
  start(
    serverRequire.resolve('tsx/cli'),
    ['src/server.ts'],
    join(repo, 'apps/server'),
  );
  start(
    join(dirname(webRequire.resolve('vite/package.json')), 'bin/vite.js'),
    ['--host', '127.0.0.1', '--strictPort'],
    join(repo, 'apps/web'),
  );
  await waitFor(async () => {
    try {
      return (
        (await fetch(`${serverOrigin}/api/workspace`)).ok &&
        (await fetch(webOrigin)).ok
      );
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return false;
    }
  }, 'starting isolated Server and Vite');
  await request('/workspace', 'PUT', { path: nextWorkspace });
  await request('/workspace', 'PUT', { path: workspace });
  const spaces = await Promise.all(
    ['A', 'B', 'C', 'D', 'E'].map((letter) =>
      request('/canvas', 'POST', { title: `Tabs smoke ${letter}` }),
    ),
  );
  let shell = await launch();
  const home = await waitFor(
    () =>
      electron
        .context()
        .pages()
        .find((page) => page.url().includes('/spaces')),
    'loading Home',
  );
  await home.locator('main h1').waitFor({ state: 'visible' });
  await home.evaluate(() => {
    localStorage.setItem('huabu.language', 'zh-CN');
    localStorage.setItem('huabu.recentConversationAgentProfile.v1', 'huabu');
    localStorage.setItem(
      'huabu-sketch-tools',
      JSON.stringify({
        state: { inputModePreference: 'finger' },
        version: 2,
      }),
    );
  });
  assert.equal(
    (await shell.evaluate(() => window.electronBridge.tabs.reload('home'))).ok,
    true,
  );
  await home.locator('main h1').waitFor({ state: 'visible' });
  await waitFor(
    () =>
      shell.evaluate(async () => {
        const { i18n } = await import('/src/i18n/index.ts');
        return i18n.language === 'zh-CN';
      }),
    'notifying an already loaded Shell after legacy preference migration',
  );
  assert.equal(
    JSON.parse(readFileSync(join(userData, 'desktop-tabs.json'), 'utf8'))
      .preferences['huabu.language'],
    'zh-CN',
    'Migration must persist before legacy storage is cleared',
  );
  assert.deepEqual(
    await home.evaluate(async () => {
      const { useToolStore } = await import('/src/store/toolStore.ts');
      const { getDefaultAgentBinding } =
        await import('/src/store/acpProfilesStore.ts');
      return {
        input: useToolStore.getState().inputModePreference,
        binding: getDefaultAgentBinding(),
        agentReplica: localStorage.getItem(
          'huabu.recentConversationAgentProfile.v1',
        ),
        languageReplica: localStorage.getItem('huabu.language'),
        toolsReplica: localStorage.getItem('huabu-sketch-tools'),
      };
    }),
    {
      input: 'finger',
      binding: { kind: 'internal' },
      agentReplica: null,
      languageReplica: null,
      toolsReplica: null,
    },
  );
  assert.equal(
    await home.locator('header').count(),
    0,
    'Desktop Home must not repeat the standalone brand header',
  );
  const workspaceLabels = await home.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return {
      switcher: i18n.t('workspace.switcher'),
      home: i18n.t('navigation.home'),
      newTab: i18n.t('desktopTabs.newTab'),
      searchSpaces: i18n.t('spaceHierarchy.search'),
    };
  });
  const workspaceTrigger = shell.getByRole('button', {
    name: workspaceLabels.switcher,
    exact: true,
  });
  async function assertTabIconSizes() {
    await shell.getByRole('tab').first().waitFor({ state: 'visible' });
    const chrome = await shell.evaluate(() => {
      const strip = document.querySelector('[role="tablist"]')?.parentElement;
      if (!strip) throw new Error('Tab strip was not rendered');
      const controls = Array.from(strip.querySelectorAll('button')).flatMap(
        (button) => {
          const icon = button.querySelector('svg');
          if (!icon) return [];
          const glyph = icon.getBoundingClientRect();
          const target = button.getBoundingClientRect();
          return [
            {
              label: button.getAttribute('aria-label'),
              width: glyph.width,
              height: glyph.height,
              targetWidth: target.width,
              targetHeight: target.height,
            },
          ];
        },
      );
      const home = document.querySelector('[role="tab"]');
      const icon = home?.querySelector('svg');
      if (!home || !icon) throw new Error('Home icon is missing');
      const segment = home.parentElement.getBoundingClientRect();
      const glyph = icon.getBoundingClientRect();
      return {
        height: strip.getBoundingClientRect().height,
        controls,
        tabs: Array.from(strip.querySelectorAll('[role="tab"]')).map((tab) => {
          const segment = tab.parentElement;
          const style = getComputedStyle(segment);
          const bounds = segment.getBoundingClientRect();
          const stripBounds = strip.getBoundingClientRect();
          return {
            nextActive:
              segment.nextElementSibling
                ?.querySelector('[role="tab"]')
                ?.getAttribute('aria-selected') === 'true',
            separator: getComputedStyle(segment, '::after').display,
            border: style.borderRightColor,
            radii: [
              style.borderTopLeftRadius,
              style.borderTopRightRadius,
              style.borderBottomLeftRadius,
              style.borderBottomRightRadius,
            ],
            corners: segment.querySelectorAll(':scope > span[aria-hidden]')
              .length,
            insetTop: bounds.top - stripBounds.top,
            insetBottom: stripBounds.bottom - bounds.bottom,
          };
        }),
        gap: getComputedStyle(strip.querySelector('[role="tablist"]'))
          .columnGap,
        titles: Array.from(strip.querySelectorAll('[role="tab"]'))
          .filter((tab) => !tab.querySelector('svg'))
          .map((tab) => ({
            size: getComputedStyle(tab).fontSize,
            weight: getComputedStyle(tab).fontWeight,
            lineHeight: getComputedStyle(tab).lineHeight,
          })),
        home: {
          selected: home.getAttribute('aria-selected') === 'true',
          highlighted: home.parentElement.matches(
            ':hover, :has(:focus-visible)',
          ),
          offsetX: glyph.x + glyph.width / 2 - segment.x - segment.width / 2,
          offsetY: glyph.y + glyph.height / 2 - segment.y - segment.height / 2,
          background: getComputedStyle(home.parentElement).backgroundColor,
          stripBackground: getComputedStyle(strip).backgroundColor,
        },
      };
    });
    assert.equal(
      chrome.height,
      36,
      'The title strip must retain its existing height',
    );
    if (process.platform === 'win32') {
      assert.equal(
        chrome.gap,
        '0px',
        'Windows Tabs must form a continuous segmented row',
      );
      for (const tab of chrome.tabs) {
        assert.deepEqual(tab.radii, ['8px', '8px', '4px', '4px']);
        assert.equal(
          tab.corners,
          0,
          'Independent Tabs must not have outward tails',
        );
        assert.equal(tab.insetTop, 4);
        assert.equal(tab.insetBottom, 4, 'Tabs must not join the content area');
        assert.equal(tab.border, 'rgba(0, 0, 0, 0)');
        if (tab.nextActive) assert.equal(tab.separator, 'none');
      }
    }
    assert.ok(
      chrome.controls.length >= 4,
      'The persistent chrome icons must be present',
    );
    assert.ok(
      Math.abs(chrome.home.offsetX) <= 0.5,
      'Home must be horizontally centered within its segment',
    );
    assert.ok(
      Math.abs(chrome.home.offsetY) <= 0.5,
      'Home must be vertically centered within its segment',
    );
    if (chrome.home.selected || chrome.home.highlighted) {
      assert.notEqual(
        chrome.home.background,
        'rgba(0, 0, 0, 0)',
        'Selected Home must have a visible active surface',
      );
      assert.notEqual(
        chrome.home.background,
        chrome.home.stripBackground,
        'Selected Home must be distinguishable from the strip',
      );
    } else {
      assert.ok(
        chrome.home.background === 'rgba(0, 0, 0, 0)' ||
          chrome.home.background === chrome.home.stripBackground,
        'Inactive Home must retain the window-control gutter background',
      );
    }
    for (const control of chrome.controls) {
      const iconSize = 16;
      assert.equal(control.width, iconSize, `${control.label} icon width`);
      assert.equal(control.height, iconSize, `${control.label} icon height`);
      assert.ok(
        control.targetWidth >= 28 && control.targetHeight >= 28,
        `${control.label} must have at least a 28px click target: ${JSON.stringify(control)}`,
      );
    }
    for (const title of chrome.titles) {
      assert.deepEqual(
        title,
        { size: '13px', weight: '400', lineHeight: '20px' },
        'Tab titles must use 13px regular text without changing the strip or icon sizing',
      );
    }
  }
  await assertTabIconSizes();
  assert.equal(
    await shell.evaluate(() => {
      const strip = document.querySelector('[role="tablist"]');
      return (
        strip.nextElementSibling.getBoundingClientRect().left -
        strip.getBoundingClientRect().right
      );
    }),
    4,
    'New-Tab controls must have a 4px gap from the Tab border',
  );
  if (process.env.HUABU_TABS_SCREENSHOT) {
    await shell.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(
        /\.png$/,
        '-home-strip.png',
      ),
      clip: { x: 0, y: 0, width: 800, height: 36 },
    });
  }
  const addControl = shell.getByRole('button', {
    name: workspaceLabels.newTab,
    exact: true,
  });
  await addControl.hover();
  await shell.waitForTimeout(200);
  const addGeometry = await addControl.evaluate((button) => {
    const target = button.getBoundingClientRect();
    const glyph = button.querySelector('svg').getBoundingClientRect();
    const background = getComputedStyle(button, '::before');
    const strip = button.parentElement.parentElement.getBoundingClientRect();
    return {
      targetWidth: target.width,
      targetHeight: target.height,
      glyphWidth: glyph.width,
      glyphHeight: glyph.height,
      backgroundWidth: parseFloat(background.width),
      backgroundHeight: parseFloat(background.height),
      topGap: target.top + parseFloat(background.top) - strip.top,
      bottomGap: strip.bottom - target.bottom + parseFloat(background.bottom),
      leftGap:
        target.left +
        parseFloat(background.left) -
        document.querySelector('[role="tablist"]').getBoundingClientRect()
          .right,
      backgroundColor: background.backgroundColor,
      buttonBackground: getComputedStyle(button).backgroundColor,
    };
  });
  assert.equal(addGeometry.targetWidth, 28);
  assert.equal(addGeometry.targetHeight, 28);
  assert.equal(addGeometry.glyphWidth, 16);
  assert.equal(addGeometry.glyphHeight, 16);
  assert.equal(addGeometry.backgroundWidth, 24);
  assert.equal(addGeometry.backgroundHeight, 24);
  assert.equal(addGeometry.leftGap, 6);
  assert.ok(Math.abs(addGeometry.topGap - 6) <= 0.5);
  assert.ok(Math.abs(addGeometry.bottomGap - 6) <= 0.5);
  assert.notEqual(addGeometry.backgroundColor, 'rgba(0, 0, 0, 0)');
  assert.equal(addGeometry.buttonBackground, 'rgba(0, 0, 0, 0)');
  if (process.env.HUABU_TABS_SCREENSHOT) {
    await shell.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(
        /\.png$/,
        '-plus-hover.png',
      ),
      clip: { x: 0, y: 0, width: 800, height: 36 },
    });
  }
  await workspaceTrigger.hover();
  await home.waitForTimeout(350);
  assert.equal(
    await home.getByRole('tooltip').count(),
    0,
    'Workspace hover must not show the old path/count tooltip',
  );
  await workspaceTrigger.press('ArrowDown');
  const workspaceMenu = home.getByRole('menu', {
    name: workspaceLabels.switcher,
    exact: true,
  });
  await workspaceMenu.waitFor({ state: 'visible' });
  assert.equal(await workspaceMenu.locator('[aria-current="true"]').count(), 1);
  const menuPresentation = await workspaceMenu.evaluate((menu) => {
    const bounds = menu.parentElement.getBoundingClientRect();
    const path = menu.querySelector('[aria-current="true"] span.text-xs');
    if (!path) throw new Error('Current Workspace path is missing');
    return {
      width: bounds.width,
      left: bounds.left,
      right: bounds.right,
      viewportWidth: window.innerWidth,
      pathClipped:
        path.scrollWidth > path.clientWidth &&
        getComputedStyle(path).textOverflow === 'ellipsis',
      itemFocused: document.activeElement?.getAttribute('role') === 'menuitem',
    };
  });
  assert.ok(
    menuPresentation.width <= 321,
    'Workspace menu must stay within its 320px width',
  );
  assert.ok(
    menuPresentation.left >= 0 &&
      menuPresentation.right <= menuPresentation.viewportWidth,
    'Workspace menu must stay inside the viewport',
  );
  assert.ok(
    menuPresentation.pathClipped,
    'Long Workspace paths must truncate within the panel',
  );
  assert.ok(
    menuPresentation.itemFocused,
    'Opening by keyboard must focus a menu item',
  );
  if (process.env.HUABU_TABS_SCREENSHOT) {
    await home.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(
        /\.png$/,
        '-workspace-menu.png',
      ),
    });
  }
  await workspaceMenu.press('Escape');
  await workspaceMenu.waitFor({ state: 'hidden' });
  await waitFor(
    () =>
      shell.evaluate(
        (label) => document.activeElement?.getAttribute('aria-label') === label,
        workspaceLabels.switcher,
      ),
    'restoring Workspace trigger focus after Escape',
  );
  const settingsLabels = await home.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return { open: i18n.t('settings.open'), title: i18n.t('settings.title') };
  });
  assert.equal(
    await home
      .getByRole('button', { name: settingsLabels.open, exact: true })
      .count(),
    0,
  );
  assert.equal(
    await shell
      .getByRole('button', { name: settingsLabels.open, exact: true })
      .count(),
    1,
  );
  const workspacePosition = await workspaceTrigger.evaluate(
    (button, settingsLabel) => {
      const strip = button.parentElement;
      const settings = button.previousElementSibling;
      if (!strip || !settings)
        throw new Error('Workspace action has no Settings neighbor');
      return {
        afterSettings: settings.getAttribute('aria-label') === settingsLabel,
        gap:
          button.getBoundingClientRect().left -
          settings.getBoundingClientRect().right,
        right: button.getBoundingClientRect().right,
        expectedRight:
          strip.getBoundingClientRect().right -
          parseFloat(getComputedStyle(strip).paddingRight),
        captionGap:
          window.innerWidth - 138 - button.getBoundingClientRect().right,
      };
    },
    settingsLabels.open,
  );
  assert.ok(
    workspacePosition.afterSettings &&
      workspacePosition.gap >= 0 &&
      workspacePosition.gap <= 8,
    'Workspace must appear immediately to the right of Settings',
  );
  assert.ok(
    Math.abs(workspacePosition.right - workspacePosition.expectedRight) <= 1,
    'Workspace must be the rightmost application action',
  );
  if (process.platform === 'win32') {
    assert.equal(
      workspacePosition.gap,
      4,
      'Settings and Workspace must have a 4px gap',
    );
    assert.equal(
      workspacePosition.captionGap,
      8,
      'Application actions must stay 8px clear of native captions',
    );
  }
  async function openSettingsFromShell(page) {
    await shell
      .getByRole('button', { name: settingsLabels.open, exact: true })
      .click();
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    await page.evaluate(async () => {
      const { useSettingsUiStore } =
        await import('/src/store/settingsUiStore.ts');
      if (!useSettingsUiStore.getState().isOpen)
        throw new Error('Settings did not open in the active content page');
      useSettingsUiStore.getState().close();
    });
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  }
  await openSettingsFromShell(home);
  const newTabButton = shell.getByRole('button', {
    name: workspaceLabels.newTab,
    exact: true,
  });
  await newTabButton.click();
  await home
    .getByRole('searchbox', { name: workspaceLabels.searchSpaces })
    .waitFor();
  const sharedListContent = await home.locator('main').innerHTML();
  await shell
    .getByRole('tab', { name: workspaceLabels.home, exact: true })
    .click();
  await shell
    .getByRole('tab', {
      name: workspaceLabels.home,
      exact: true,
      selected: true,
    })
    .waitFor();
  await assertTabIconSizes();
  assert.equal(
    await home.locator('main').innerHTML(),
    sharedListContent,
    'Home and the blank Tab must render the same Space list and actions',
  );
  await newTabButton.click();
  await newTabButton.click();
  assert.equal(
    await shell
      .getByRole('tab', { name: workspaceLabels.newTab, exact: true })
      .count(),
    1,
    'Repeated plus clicks must retain a single blank Tab',
  );
  assert.equal(
    await electron.evaluate(
      ({ webContents }) =>
        webContents.getAllWebContents().filter((entry) => {
          const path = new URL(entry.getURL() || 'about:blank').pathname;
          return path === '/spaces';
        }).length,
    ),
    1,
    'The blank picker must reuse Home rather than launch another renderer',
  );
  if (process.platform === 'darwin') {
    assert.deepEqual(
      await electron.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((win) => win.webContents.getURL().includes('/_desktop'))
          .getWindowButtonPosition(),
      ),
      { x: 12, y: 10 },
      'Native window controls must fit inside the 36px strip, above content views',
    );
  }
  if (process.env.HUABU_TABS_SCREENSHOT) {
    await home.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(/\.png$/, '-new-tab.png'),
    });
  }
  const createLabel = await home.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return i18n.t('actions.newCanvas');
  });
  await home.getByRole('button', { name: createLabel, exact: true }).click();
  const createdTab = await waitFor(async () => {
    const snapshot = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return snapshot.tabs.find(
      (tab) =>
        tab.id === snapshot.activeId &&
        tab.canvasId &&
        !spaces.some((space) => space.canvasId === tab.canvasId),
    );
  }, 'opening a Space created from retained Home');
  const createdPage = await content(createdTab.canvasId);
  assert.equal(
    (
      await shell.evaluate(() => window.electronBridge.tabs.getState())
    ).tabs.some((tab) => tab.id === 'new-tab'),
    false,
    'Creating a Space must replace the blank Tab',
  );
  await shell.evaluate(() =>
    window.electronBridge.tabs.open({ canvasId: null }),
  );
  await home
    .locator(`a[href="/canvas/${createdTab.canvasId}"]`)
    .waitFor({ state: 'visible' });
  const deletionLabels = await home.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return {
      remove: i18n.t('canvasList.deleteCanvas'),
      confirm: i18n.t('spaceHierarchy.deleteCount', { count: 1 }),
      cancel: i18n.t('actions.cancel'),
      failure: i18n.t('spaceHierarchy.deletionErrors.agentRunning'),
    };
  });
  const createdCard = home
    .locator(`a[href="/canvas/${createdTab.canvasId}"]`)
    .locator('..');
  await createdCard.locator('button[aria-haspopup="menu"]').click();
  await home
    .getByRole('menuitem', { name: deletionLabels.remove, exact: true })
    .click();
  await home.getByRole('dialog').waitFor({ state: 'visible' });
  const deletionFailure = 'Deletion failed in smoke test';
  const deleteRoute = `**/api/canvas/${createdTab.canvasId}/delete-tree`;
  await home.route(deleteRoute, (route) =>
    route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        message: deletionFailure,
        code: 'SPACE_AGENT_RUNNING',
      }),
    }),
  );
  await home
    .getByRole('dialog')
    .getByRole('button', { name: deletionLabels.confirm, exact: true })
    .click();
  await home
    .getByRole('dialog')
    .getByRole('alert')
    .getByText(deletionLabels.failure, { exact: true })
    .waitFor({ state: 'visible' });
  assert.equal(
    await home.getByText(deletionLabels.failure, { exact: true }).count(),
    1,
    'Deletion errors must appear only in the dialog, not a duplicate toast',
  );
  await home.unroute(deleteRoute);
  await home
    .getByRole('dialog')
    .getByRole('button', { name: deletionLabels.cancel, exact: true })
    .click();
  assert.ok(
    (
      await shell.evaluate(() => window.electronBridge.tabs.getState())
    ).tabs.some((tab) => tab.id === createdTab.id),
    'Cancelling deletion must keep the open Space Tab',
  );
  await request(`/canvas/${createdTab.canvasId}`);
  await shell.evaluate(
    (id) => window.electronBridge.tabs.activate(id),
    createdTab.id,
  );
  let releaseUpload;
  const uploadGate = new Promise((resolve) => {
    releaseUpload = resolve;
  });
  let observeUpload;
  const uploadStarted = new Promise((resolve) => {
    observeUpload = resolve;
  });
  await createdPage.route('**/artifact/html', async (route) => {
    observeUpload();
    await uploadGate;
    await route.continue();
  });
  await createdPage.evaluate(() => {
    const files = new DataTransfer();
    files.items.add(
      new File(
        [
          '<!doctype html><html><head><title>Saved upload</title></head><body>Local upload before reload</body></html>',
        ],
        'tabs-close-upload.html',
        { type: 'text/html' },
      ),
    );
    document.querySelector('.react-flow').dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: files,
      }),
    );
  });
  await uploadStarted;
  const closeLabels = await createdPage.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return {
      saving: i18n.t('app.savingCanvas'),
    };
  });
  const previousDocument = await createdPage.evaluate(
    () => performance.timeOrigin,
  );
  const reloading = shell.evaluate(
    (id) => window.electronBridge.tabs.reload(id),
    createdTab.id,
  );
  const closeDialog = createdPage.locator(
    'dialog[data-desktop-close-controls]',
  );
  await closeDialog.waitFor({ state: 'visible' });
  assert.deepEqual(
    (await closeDialog.innerText())
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean),
    [closeLabels.saving],
    'Save progress must show only the saving message',
  );
  assert.equal(await closeDialog.getByRole('button').count(), 0);
  assert.equal(
    await closeDialog.locator('[data-loading-brand] svg').count(),
    1,
  );
  await createdPage.keyboard.press('Escape');
  assert.equal(await closeDialog.isVisible(), true);
  assert.equal(await createdPage.evaluate(() => document.body.inert), true);
  try {
    await closeDialog.waitFor({ state: 'visible' });
    const wasDark = await createdPage.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    );
    try {
      for (const dark of [false, true]) {
        await createdPage.evaluate(
          (value) => document.documentElement.classList.toggle('dark', value),
          dark,
        );
        await closeDialog.evaluate((element) => {
          for (const animation of element.getAnimations({ subtree: true })) {
            if (animation.effect?.getComputedTiming().iterations !== Infinity)
              animation.finish();
          }
        });
        const minimumContrast = await closeDialog.evaluate((element) => {
          const context = document.createElement('canvas').getContext('2d');
          const surface = getComputedStyle(element).backgroundColor;
          const luminance = (color) => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = surface;
            context.fillRect(0, 0, 1, 1);
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map(
              (channel) => {
                const value = channel / 255;
                return value <= 0.04045
                  ? value / 12.92
                  : ((value + 0.055) / 1.055) ** 2.4;
              },
            );
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          return Math.min(
            ...[
              ...element.querySelectorAll('h2, p, div[role="status"], button'),
            ].map((text) => {
              const style = getComputedStyle(text);
              const foreground = luminance(style.color);
              const background = luminance(style.backgroundColor);
              return (
                (Math.max(foreground, background) + 0.05) /
                (Math.min(foreground, background) + 0.05)
              );
            }),
          );
        });
        assert.ok(
          minimumContrast >= 4.5,
          `Close progress text must meet 4.5:1 contrast (dark=${dark}, actual=${minimumContrast})`,
        );
        if (process.env.HUABU_TABS_SCREENSHOT) {
          await createdPage.screenshot({
            path: process.env.HUABU_TABS_SCREENSHOT.replace(
              /\.png$/,
              dark ? '-closing-dark.png' : '-closing.png',
            ),
            animations: 'disabled',
          });
        }
      }
    } finally {
      await createdPage.evaluate(
        (value) => document.documentElement.classList.toggle('dark', value),
        wasDark,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 16_000));
    assert.equal(createdPage.isClosed(), false);
    assert.equal(
      (await shell.evaluate(() => window.electronBridge.tabs.getState())).busy,
      true,
      'A responsive upload must remain pending beyond the old 15-second timeout',
    );
  } finally {
    releaseUpload();
  }
  assert.equal((await reloading).ok, true);
  await waitFor(async () => {
    const snapshot = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return (
      snapshot.tabs.find((tab) => tab.id === createdTab.id)?.loading === false
    );
  }, 'waiting for the reloaded renderer to become ready');
  await content(createdTab.canvasId);
  assert.notEqual(
    await createdPage.evaluate(() => performance.timeOrigin),
    previousDocument,
    'Reload must create a new document, not merely retain the old in-memory node',
  );
  assert.equal(
    await createdPage.evaluate(async () => {
      const { default: store } = await import('/src/store/canvasStore.ts');
      return store
        .getState()
        .nodes.some((node) => node.type === 'web' && node.data.src);
    }),
    true,
    'Reload must retain the node inserted by the pending upload',
  );
  await createdPage.unroute('**/artifact/html');
  console.log(
    'Pending upload waited beyond 15s and persisted before reload without dismissing progress',
  );
  await createdPage.evaluate(async () => {
    const { default: store, saveCanvasForSubmission } =
      await import('/src/store/canvasStore.ts');
    store.getState().addNode({
      id: 'tabs-smoke-close-text',
      nodeType: 'text',
      data: { content: 'Initial text' },
      placementPoint: { x: 100, y: 100 },
    });
    for (const side of ['left', 'right']) {
      store.getState().addNode({
        id: `tabs-smoke-close-note-${side}`,
        nodeType: 'note',
        data: { content: `# Initial ${side}` },
        placementPoint: { x: 300, y: side === 'left' ? 100 : 400 },
      });
    }
    await saveCanvasForSubmission(store.getState().canvasId);
    const { openPreviewNode } =
      await import('/src/store/previewWorkspace/actions.ts');
    const { usePreviewWorkspaceStore } =
      await import('/src/store/previewWorkspace/store.ts');
    openPreviewNode('tabs-smoke-close-note-left', {
      transient: false,
      focusEditor: false,
    });
    usePreviewWorkspaceStore.getState().splitGroup();
    openPreviewNode('tabs-smoke-close-note-right', {
      transient: false,
      focusEditor: false,
    });
    for (const side of ['left', 'right']) {
      store.getState().updateNodeData(`tabs-smoke-close-note-${side}`, {
        content: `# Settled ${side} on outer close`,
      });
    }
    store.setState({ pendingInlineEditNodeId: 'tabs-smoke-close-text' });
  });
  const textEditor = createdPage.locator(
    '.react-flow__node[data-id="tabs-smoke-close-text"] textarea',
  );
  await textEditor.fill('Settled text before immediate close');
  // Closing the tab leaves the Text editor: the page says so on a content
  // save, which must reach the server before the renderer is destroyed.
  let releaseEndedSave;
  const endedSaveGate = new Promise((resolve) => {
    releaseEndedSave = resolve;
  });
  let observeEndedSave;
  const endedSaveStarted = new Promise((resolve) => {
    observeEndedSave = resolve;
  });
  await createdPage.route(
    '**/nodes/tabs-smoke-close-text/content',
    async (route) => {
      const request = route.request();
      if (
        request.method() !== 'PUT' ||
        request.postDataJSON()?.editingEnded !== true
      )
        return route.continue();
      observeEndedSave();
      await endedSaveGate;
      await route.continue();
    },
  );
  const closeTextTab = shell.evaluate(
    (id) => window.electronBridge.tabs.close(id),
    createdTab.id,
  );
  try {
    await Promise.race([
      endedSaveStarted,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('Close did not send the editing-ended save')),
          10_000,
        ),
      ),
    ]);
    assert.equal(
      createdPage.isClosed(),
      false,
      'The editing-ended save must finish before renderer destruction',
    );
  } finally {
    releaseEndedSave();
  }
  assert.equal(
    (await closeTextTab).ok,
    true,
    'The Space created from Home must save and close normally',
  );
  const settledText = await request(
    `/canvas/${createdTab.canvasId}/nodes/tabs-smoke-close-text/content`,
  );
  assert.equal(settledText.content, 'Settled text before immediate close');
  // The server derives the titles once the saves have landed, with no page
  // left open to ask for them.
  const labelOf = async (nodeId) =>
    (await request(`/canvas/${createdTab.canvasId}/nodes/${nodeId}/content`))
      .label;
  await waitFor(
    async () =>
      (await labelOf('tabs-smoke-close-text')) ===
      'Settled text before immediate close',
    'the server to title the Text node after its tab closed',
  );
  for (const side of ['left', 'right']) {
    const note = await request(
      `/canvas/${createdTab.canvasId}/nodes/tabs-smoke-close-note-${side}/content`,
    );
    assert.equal(note.content, `# Settled ${side} on outer close`);
    await waitFor(
      async () =>
        (await labelOf(`tabs-smoke-close-note-${side}`)) ===
        `Settled ${side} on outer close`,
      `the server to title the ${side} Note after its tab closed`,
    );
  }
  const deletionParent = await request('/canvas', 'POST', {
    title: 'Deletion parent',
  });
  await request(`/canvas/${createdTab.canvasId}/parent`, 'PATCH', {
    parentSpaceId: deletionParent.canvasId,
    expectedParentSpaceId: null,
  });
  await home.evaluate(
    (canvasId) => window.electronBridge.tabs.open({ canvasId }),
    createdTab.canvasId,
  );
  const deletingPage = await content(createdTab.canvasId);
  const containerPage = await open(shell, deletionParent.canvasId);
  await waitFor(
    async () =>
      containerPage.evaluate(async (canvasId) => {
        const { useWorkspaceStore } =
          await import('/src/store/workspaceStore.ts');
        return useWorkspaceStore.getState().spaceSummaries[canvasId]
          ?.parentEntryNodeId;
      }, createdTab.canvasId),
    'loading the child Space entry',
  );
  await containerPage.evaluate(async (canvasId) => {
    const { default: store } = await import('/src/store/canvasStore.ts');
    const { useWorkspaceStore } = await import('/src/store/workspaceStore.ts');
    const entry =
      useWorkspaceStore.getState().spaceSummaries[canvasId].parentEntryNodeId;
    store
      .getState()
      .dispatchUiIntent({ type: 'DELETE_NODES', nodeIds: [entry] });
  }, createdTab.canvasId);
  const deleteDialog = containerPage.getByRole('dialog');
  await deleteDialog.waitFor({ state: 'visible' });
  let releaseDelete;
  const deletionGate = new Promise((resolve) => {
    releaseDelete = resolve;
  });
  await containerPage.route('**/delete-tree', async (route) => {
    await deletionGate;
    await route.continue();
  });
  await deleteDialog
    .getByRole('button', { name: deletionLabels.confirm, exact: true })
    .click();
  await waitFor(
    async () => deletingPage.evaluate(() => document.body.inert),
    'freezing the child while its parent owns deletion',
  );
  assert.equal(await containerPage.evaluate(() => document.body.inert), false);
  assert.equal(await deleteDialog.getByRole('status').count(), 1);
  assert.match(await deleteDialog.ariaSnapshot(), /status/);
  assert.equal(
    await containerPage
      .locator('dialog[data-desktop-close-controls][open]')
      .count(),
    0,
  );
  releaseDelete();
  await waitFor(async () => {
    const state = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return (
      !state.busy &&
      state.tabs.some(
        (tab) =>
          tab.id === state.activeId && tab.canvasId === deletionParent.canvasId,
      )
    );
  }, 'remaining in the parent after deleting its child');
  assert.equal(
    deletingPage.isClosed(),
    true,
    'Deleting an open child must close its Tab automatically',
  );
  assert.equal(
    (await fetch(`${serverOrigin}/api/canvas/${createdTab.canvasId}`)).status,
    404,
    'An open Space must be deletable without returning to Home',
  );
  await content(deletionParent.canvasId);
  const deletionState = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  assert.equal(
    deletionState.tabs.filter((tab) => tab.canvasId === deletionParent.canvasId)
      .length,
    1,
  );
  assert.equal(
    (
      await shell.evaluate(
        (id) => window.electronBridge.tabs.close(id),
        deletionState.activeId,
      )
    ).ok,
    true,
  );
  await home.route(/\/api\/canvas(?:\?.*)?$/, (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'List unavailable' }),
    }),
  );
  await shell.evaluate(() =>
    window.electronBridge.tabs.open({ canvasId: null }),
  );
  await home
    .locator(`a[href="/canvas/${createdTab.canvasId}"]`)
    .waitFor({ state: 'detached' });
  await home.unroute(/\/api\/canvas(?:\?.*)?$/);
  const parentDeletionPreview = await request(
    `/canvas/${deletionParent.canvasId}/deletion-preview`,
  );
  await request(`/canvas/${deletionParent.canvasId}/delete-tree`, 'POST', {
    token: parentDeletionPreview.token,
  });
  if (process.env.HUABU_TABS_SCREENSHOT) {
    await home.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(/\.png$/, '-home.png'),
    });
  }
  const navigationParent = await request('/canvas', 'POST', {
    title: 'Navigation parent',
  });
  const navigationChild = await request('/canvas', 'POST', {
    title: 'Navigation child',
  });
  await request(`/canvas/${navigationParent.canvasId}/execute`, 'POST', {
    edits: [
      {
        type: 'CREATE_NODES',
        nodes: [
          {
            id: 'tabs-smoke-space-shortcut',
            nodeType: 'spacePreview',
            data: { targetCanvasId: navigationChild.canvasId },
            position: { x: 80, y: 140 },
          },
        ],
      },
    ].map((command) => ({ commands: [command] })),
    originator: { tabId: 'tabs-smoke' },
  });
  const parentPage = await open(shell, navigationParent.canvasId);
  const parentSnapshot = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  const navigationLabels = await parentPage.evaluate(async () => {
    const { default: canvas } = await import('/src/store/canvasStore.ts');
    const { i18n } = await import('/src/i18n/index.ts');
    canvas.getState().selectNodes(['tabs-smoke-space-shortcut']);
    return {
      open: i18n.t('spacePreview.openSpace'),
      more: i18n.t('toolbar.more'),
      currentTab: i18n.t('spacePreview.openInCurrentTab'),
    };
  });
  await parentPage
    .getByRole('button', { name: navigationLabels.open, exact: true })
    .click();
  const childPage = await content(navigationChild.canvasId);
  const openedSnapshot = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  assert.notEqual(openedSnapshot.activeId, parentSnapshot.activeId);
  assert.equal(openedSnapshot.tabs.length, parentSnapshot.tabs.length + 1);
  assert.equal(
    parentPage.isClosed(),
    false,
    'Ordinary navigation must retain the source',
  );
  assert.ok(childPage.url().endsWith(`/canvas/${navigationChild.canvasId}`));
  assert.equal(
    (
      await shell.evaluate(
        (id) => window.electronBridge.tabs.close(id),
        openedSnapshot.activeId,
      )
    ).ok,
    true,
  );
  await open(shell, navigationParent.canvasId);
  await parentPage
    .getByRole('button', { name: navigationLabels.more, exact: true })
    .click();
  const currentTabItem = parentPage.getByRole('menuitem', {
    name: navigationLabels.currentTab,
    exact: true,
  });
  await currentTabItem.waitFor({ state: 'visible' });
  if (process.env.HUABU_TABS_SCREENSHOT) {
    await parentPage.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(
        /\.png$/,
        '-open-current-tab.png',
      ),
    });
  }
  await currentTabItem.click();
  await content(navigationChild.canvasId);
  await waitFor(
    () => parentPage.isClosed(),
    'disposing the explicitly replaced source renderer',
  );
  const replacedSnapshot = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  assert.equal(
    replacedSnapshot.activeId,
    parentSnapshot.activeId,
    'Explicit current-Tab navigation must keep the same Tab',
  );
  assert.equal(replacedSnapshot.tabs.length, parentSnapshot.tabs.length);
  const reopenedParent = await open(shell, navigationParent.canvasId);
  const withParent = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  const existingResult = await reopenedParent.evaluate(
    (canvasId) => window.electronBridge.tabs.open({ canvasId }),
    navigationChild.canvasId,
  );
  assert.equal(existingResult.ok, true);
  assert.equal(
    reopenedParent.isClosed(),
    false,
    'An already-open destination must retain the source',
  );
  const selectedChild = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  assert.equal(selectedChild.activeId, replacedSnapshot.activeId);
  assert.equal(selectedChild.tabs.length, withParent.tabs.length);
  const childTab = shell.getByRole('tab', {
    name: 'Navigation child',
    exact: true,
  });
  const parentTab = shell.getByRole('tab', {
    name: 'Navigation parent',
    exact: true,
  });
  if (process.platform === 'win32') {
    await parentTab.click();
    await waitFor(
      async () => (await parentTab.getAttribute('aria-selected')) === 'true',
      'selecting the trailing Tab for background-divider checks',
    );
    const homeSegment = shell
      .getByRole('tab', { name: workspaceLabels.home, exact: true })
      .locator('..');
    const nextBackground = homeSegment.locator('xpath=following-sibling::*[1]');
    for (const hovered of [homeSegment, nextBackground]) {
      await hovered.hover();
      assert.deepEqual(
        await homeSegment.evaluate((segment) => {
          const separator = getComputedStyle(segment, '::after');
          return {
            display: separator.display,
            width: separator.width,
            height: separator.height,
          };
        }),
        { display: 'block', width: '1px', height: '16px' },
        'Hovering either side must preserve the short divider between background Tabs',
      );
    }
    await childTab.click();
    await waitFor(
      async () => (await childTab.getAttribute('aria-selected')) === 'true',
      'restoring the selected Tab before drag checks',
    );
  }
  const childBounds = await childTab.boundingBox();
  const parentBounds = await parentTab.boundingBox();
  assert.ok(childBounds && parentBounds);
  const dragStartX = childBounds.x + childBounds.width / 2;
  const dragY = childBounds.y + childBounds.height / 2;
  const dragEndX = parentBounds.x + parentBounds.width / 2;
  await shell.mouse.move(dragStartX, dragY);
  await shell.mouse.down();
  await shell.mouse.move(dragStartX + 6, dragY);
  const dragOverlay = shell.getByTestId('desktop-tab-drag-overlay');
  await dragOverlay.waitFor({ state: 'visible' });
  if (process.platform === 'win32') {
    assert.equal(
      await dragOverlay.evaluate(
        (element) => getComputedStyle(element).borderRadius,
      ),
      '8px 8px 4px 4px',
      'Dragging must preserve the Tab corner geometry',
    );
  }
  await shell.mouse.move(dragEndX, dragY, { steps: 12 });
  await waitFor(
    async () =>
      parentTab.evaluate((button) => {
        const style = getComputedStyle(button.parentElement);
        return (
          style.transform !== 'none' &&
          new DOMMatrixReadOnly(style.transform).m41 < -10 &&
          style.transitionProperty.includes('transform')
        );
      }),
    'animating the neighbouring desktop Tab during pointer movement',
  );
  const sourceSegment = await childTab.locator('..').boundingBox();
  const overlayBounds = await dragOverlay.boundingBox();
  assert.ok(sourceSegment && overlayBounds);
  assert.ok(
    Math.abs(overlayBounds.y - childBounds.y) <= 1,
    'Drag overlay must stay in the title strip',
  );
  assert.ok(
    Math.abs(overlayBounds.width - sourceSegment.width) <= 1,
    'Drag overlay must retain the full Tab width',
  );
  assert.equal(
    await childTab
      .locator('..')
      .evaluate((segment) => getComputedStyle(segment).opacity),
    '0',
  );
  assert.equal(
    (await shell.evaluate(() => window.electronBridge.tabs.getState()))
      .activeId,
    selectedChild.activeId,
  );
  if (process.env.HUABU_TABS_SCREENSHOT) {
    await shell.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(
        /\.png$/,
        '-tab-drag.png',
      ),
      clip: { x: 0, y: 0, width: 800, height: 36 },
    });
  }
  await shell.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(
    await parentTab.evaluate(
      (button) => getComputedStyle(button.parentElement).transitionProperty,
    ),
    'none',
    'Reduced motion must disable neighbour animation',
  );
  await shell.emulateMedia({ reducedMotion: 'no-preference' });
  await shell.evaluate(() => {
    window.tabsSmokeDropFrames = new Promise((resolve) => {
      document.addEventListener(
        'pointerup',
        () => {
          const frames = [];
          const sample = () => {
            frames.push({
              overlay: !!document.querySelector(
                '[data-testid="desktop-tab-drag-overlay"]',
              ),
              tabs: Array.from(
                document.querySelectorAll('[data-desktop-tab-id]'),
              ).map((segment) => {
                const style = getComputedStyle(segment);
                const close = segment.querySelector('button:not([role="tab"])');
                return {
                  opacity: style.opacity,
                  offset:
                    style.transform === 'none'
                      ? 0
                      : new DOMMatrixReadOnly(style.transform).m41,
                  close: close
                    ? {
                        opacity: getComputedStyle(close).opacity,
                        expectedVisible:
                          segment.matches(':hover, :has(:focus-visible)') ||
                          window.matchMedia('(hover: none)').matches,
                      }
                    : null,
                };
              }),
            });
            if (frames.length < 18) window.requestAnimationFrame(sample);
            else resolve(frames);
          };
          window.requestAnimationFrame(sample);
        },
        { once: true },
      );
    });
  });
  await shell.mouse.up();
  const dropFrames = await shell.evaluate(() => window.tabsSmokeDropFrames);
  for (const frame of dropFrames) {
    assert.equal(frame.overlay, false, 'Release must remove the drag overlay');
    for (const tab of frame.tabs) {
      assert.equal(tab.opacity, '1', 'Release must restore Tab visibility');
      assert.ok(
        Math.abs(tab.offset) < 0.5,
        'Release must not leave a sliding Tab ghost',
      );
      if (tab.close) {
        assert.equal(
          tab.close.opacity,
          tab.close.expectedVisible ? '1' : '0',
          'Release must neither dim hovered close controls nor flash background ones',
        );
      }
    }
  }
  console.log(
    'Verified 18 drag-release frames without overlay, opacity, or transform ghosts',
  );
  await dragOverlay.waitFor({ state: 'detached' });
  await waitFor(async () => {
    const snapshot = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return snapshot.tabs.at(-1).canvasId === navigationChild.canvasId;
  }, 'persisting dragged Tab order');
  const reordered = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  const cancelBounds = await childTab.boundingBox();
  assert.ok(cancelBounds);
  await shell.mouse.move(cancelBounds.x + 30, dragY);
  await shell.mouse.down();
  await shell.mouse.move(cancelBounds.x + 10, dragY);
  await dragOverlay.waitFor({ state: 'visible' });
  await shell.keyboard.press('Escape');
  await shell.mouse.up();
  await dragOverlay.waitFor({ state: 'detached' });
  assert.deepEqual(
    (
      await shell.evaluate(() => window.electronBridge.tabs.getState())
    ).tabs.map((tab) => tab.id),
    reordered.tabs.map((tab) => tab.id),
    'Escape must cancel desktop Tab reordering',
  );
  await shell
    .getByRole('tab', { name: 'Navigation child', exact: true })
    .press('Alt+Shift+ArrowLeft');
  await waitFor(async () => {
    const snapshot = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return snapshot.tabs.at(-1).canvasId === navigationParent.canvasId;
  }, 'reordering Tabs with the keyboard');
  assert.equal(
    (
      await shell.evaluate(
        (id) => window.electronBridge.tabs.close(id),
        selectedChild.activeId,
      )
    ).ok,
    true,
  );
  assert.equal(
    (await shell.evaluate(() => window.electronBridge.tabs.getState()))
      .activeId,
    withParent.activeId,
    'Closing a Tab must select its right neighbour',
  );
  assert.equal(
    (
      await shell.evaluate(
        (id) => window.electronBridge.tabs.close(id),
        withParent.activeId,
      )
    ).ok,
    true,
  );
  await home.locator(`a[href="/canvas/${spaces[0].canvasId}"]`).click();
  const a = await content(spaces[0].canvasId);
  await assertTabIconSizes();
  if (process.platform === 'win32') {
    const backgroundSegment = shell
      .getByRole('tab', { selected: true })
      .locator('..')
      .locator('xpath=preceding-sibling::*[1]');
    const bounds = await backgroundSegment.boundingBox();
    await backgroundSegment.hover();
    const wasDark = await shell.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    );
    try {
      for (const dark of [false, true]) {
        await shell.evaluate(
          (value) => document.documentElement.classList.toggle('dark', value),
          dark,
        );
        const highlight = await backgroundSegment.evaluate((segment) => {
          const style = getComputedStyle(segment);
          const selected = document.querySelector(
            '[role="tab"][aria-selected="true"]',
          ).parentElement;
          const strip = segment.closest('[role="tablist"]').parentElement;
          const context = document.createElement('canvas').getContext('2d');
          if (!context) throw new Error('Cannot sample Tab background colors');
          const sample = (color) => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = getComputedStyle(strip).backgroundColor;
            context.fillRect(0, 0, 1, 1);
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
          };
          const hoveredColor = sample(style.backgroundColor);
          const selectedColor = sample(
            getComputedStyle(selected).backgroundColor,
          );
          return {
            colorDifference:
              selectedColor.reduce(
                (sum, channel, index) =>
                  sum + Math.abs(channel - hoveredColor[index]),
                0,
              ) / 3,
            radius: style.borderRadius,
            insetLayer: getComputedStyle(segment, '::before').content,
            corners: segment.querySelectorAll(':scope > span[aria-hidden]')
              .length,
            gap:
              selected.getBoundingClientRect().left -
              segment.getBoundingClientRect().right,
            selected: segment
              .querySelector('[role="tab"]')
              .getAttribute('aria-selected'),
          };
        });
        assert.ok(
          highlight.colorDifference >= 6,
          `Hover and selection must remain distinct (dark=${dark}, RGB difference=${highlight.colorDifference})`,
        );
        assert.equal(highlight.radius, '8px 8px 4px 4px');
        assert.equal(highlight.insetLayer, 'none');
        assert.equal(highlight.corners, 0);
        assert.equal(
          highlight.gap,
          0,
          'Hover must preserve the segmented Tab layout',
        );
        assert.equal(
          highlight.selected,
          'false',
          'Hover must not activate a Tab',
        );
      }
    } finally {
      await shell.evaluate(
        (value) => document.documentElement.classList.toggle('dark', value),
        wasDark,
      );
    }
    assert.deepEqual(
      await backgroundSegment.boundingBox(),
      bounds,
      'Hover must not change Tab geometry',
    );
  }
  const activeSegment = shell
    .getByRole('tab', { name: 'Tabs smoke A', exact: true })
    .locator('..');
  const closeControl = activeSegment.locator('button').last();
  const disabledCloseOpacity = (button) => {
    const disabled = button.disabled;
    button.disabled = true;
    const opacity = getComputedStyle(button).opacity;
    button.disabled = disabled;
    return opacity;
  };
  await shell.evaluate(() => document.activeElement?.blur());
  await shell.mouse.move(790, 35);
  await waitFor(
    () =>
      closeControl.evaluate(
        (button) => getComputedStyle(button).opacity === '0',
      ),
    'hiding Tab close controls outside hover and keyboard focus',
  );
  assert.equal(
    await closeControl.evaluate(disabledCloseOpacity),
    '0',
    'Disabling a hidden close control must not reveal it at half opacity',
  );
  const restingWidth = await activeSegment.evaluate(
    (segment) => segment.getBoundingClientRect().width,
  );
  await activeSegment.hover();
  assert.equal(
    await closeControl.evaluate((button) => getComputedStyle(button).opacity),
    '1',
  );
  assert.equal(
    await closeControl.evaluate(disabledCloseOpacity),
    '1',
    'Pending operations must preserve hovered close controls at full opacity',
  );
  assert.equal(
    await activeSegment.evaluate(
      (segment) => segment.getBoundingClientRect().width,
    ),
    restingWidth,
    'Revealing the close control must not move the Tab title',
  );
  if (process.platform === 'win32') {
    assert.equal(
      await activeSegment.evaluate(
        (segment) => getComputedStyle(segment, '::before').content,
      ),
      'none',
      'The selected Tab must not acquire an inset hover layer',
    );
    await closeControl.hover();
    await waitFor(
      () =>
        closeControl.evaluate(
          (button) =>
            getComputedStyle(button, '::before').backgroundColor !==
            'rgba(0, 0, 0, 0)',
        ),
      'showing independent close-button hover feedback',
    );
    assert.deepEqual(
      await closeControl.evaluate((button) => {
        const target = button.getBoundingClientRect();
        const style = getComputedStyle(button, '::before');
        return {
          width:
            target.width - parseFloat(style.left) - parseFloat(style.right),
          height:
            target.height - parseFloat(style.top) - parseFloat(style.bottom),
        };
      }),
      { width: 20, height: 20 },
      'Close hover feedback must stay inset within its preserved 28px target',
    );
  }
  if (process.env.HUABU_TABS_SCREENSHOT) {
    await shell.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(
        /\.png$/,
        '-close-hover.png',
      ),
      clip: { x: 0, y: 0, width: 800, height: 36 },
    });
  }
  await shell.mouse.move(790, 35);
  await shell.getByRole('tab', { name: 'Tabs smoke A', exact: true }).focus();
  await shell.keyboard.press('Tab');
  assert.equal(
    await closeControl.evaluate(
      (button) =>
        document.activeElement === button &&
        getComputedStyle(button).opacity === '1',
    ),
    true,
    'Keyboard focus must reveal the close control',
  );
  await shell.evaluate(() => document.activeElement?.blur());
  await openSettingsFromShell(a);
  const beforeBlank = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  const blankSpaceCount = beforeBlank.tabs.length;
  await newTabButton.click();
  const searchSpaces = home.getByRole('searchbox', {
    name: workspaceLabels.searchSpaces,
  });
  await searchSpaces.fill('Tabs smoke B');
  await home.locator(`a[href="/canvas/${spaces[1].canvasId}"]`).waitFor();
  assert.equal(
    await home.locator(`a[href="/canvas/${spaces[0].canvasId}"]`).count(),
    0,
  );
  await searchSpaces.fill('');
  await openSettingsFromShell(home);
  await home.locator(`a[href="/canvas/${spaces[0].canvasId}"]`).click();
  await waitFor(async () => {
    const snapshot = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return (
      snapshot.activeId === beforeBlank.activeId &&
      snapshot.tabs.length === blankSpaceCount &&
      !snapshot.tabs.some((tab) => tab.id === 'new-tab')
    );
  }, 'activating an existing Space and removing its blank picker');
  async function nativeTabShortcut(page, keyCode) {
    await electron.evaluate(
      ({ webContents }, { url, keyCode, modifier }) => {
        const contents = webContents
          .getAllWebContents()
          .find((entry) => entry.getURL() === url);
        if (!contents) throw new Error('Shortcut target is unavailable');
        contents.focus();
        contents.sendInputEvent({
          type: 'keyDown',
          keyCode,
          modifiers: [modifier],
        });
        contents.sendInputEvent({
          type: 'keyUp',
          keyCode,
          modifiers: [modifier],
        });
      },
      {
        url: page.url(),
        keyCode,
        modifier: process.platform === 'darwin' ? 'meta' : 'control',
      },
    );
  }
  await nativeTabShortcut(a, 'T');
  await searchSpaces.waitFor({ state: 'visible' });
  await nativeTabShortcut(home, 'W');
  await waitFor(
    async () =>
      (await shell.evaluate(() => window.electronBridge.tabs.getState()))
        .activeId === beforeBlank.activeId,
    'closing the blank Tab back to the previous Space',
  );
  assert.equal(
    await workspaceTrigger.count(),
    1,
    'Workspace action must remain available in a Space',
  );
  await shell
    .getByRole('tab', { name: workspaceLabels.home, exact: true })
    .click();
  await workspaceTrigger.waitFor({ state: 'visible' });
  assert.equal(
    await workspaceMenu.count(),
    0,
    'Home navigation must not open a Workspace menu',
  );
  await shell.getByRole('tab', { name: 'Tabs smoke A', exact: true }).click();
  await workspaceTrigger.click();
  await workspaceMenu.waitFor({ state: 'visible' });
  assert.equal(
    (await shell.evaluate(() => window.electronBridge.tabs.getState()))
      .activeId,
    'home',
  );
  await shell.getByRole('tab', { name: 'Tabs smoke A', exact: true }).click();
  await workspaceMenu.waitFor({ state: 'hidden' });
  a.on('console', (message) => {
    if (message.type() === 'error')
      logs = (logs + `\n[Space A] ${message.text()}`).slice(-20_000);
  });
  const authored = await a.evaluate(async () => {
    const { default: canvas } = await import('/src/store/canvasStore.ts');
    const { useChatStore } = await import('/src/store/chatStore.ts');
    canvas.getState().addNode({
      id: 'tabs-smoke-note',
      nodeType: 'note',
      data: { label: 'Smoke Note', content: '# Smoke Note\nInitial content' },
      placementPoint: { x: 100, y: 100 },
    });
    useChatStore.getState().setDraft('tabs-smoke-chat', 'Space A unsent draft');
    canvas.getState().selectNodes(['tabs-smoke-note']);
    const instance = canvas.getState().rfInstance;
    if (!instance) throw new Error('Canvas viewport is not initialized');
    await instance.setViewport({ x: 120, y: 80, zoom: 0.8 });
    return {
      ids: canvas.getState().nodes.map((node) => node.id),
      canvasId: canvas.getState().canvasId,
      isLoading: canvas.getState().isLoading,
      viewport: instance.getViewport(),
    };
  });
  assert.ok(authored.ids.includes('tabs-smoke-note'), JSON.stringify(authored));
  assert.equal(authored.isLoading, false, JSON.stringify(authored));
  const b = await open(shell, spaces[1].canvasId);
  await waitFor(
    () =>
      a.evaluate(async () => {
        const { useDesktopTabStore } =
          await import('/src/store/desktopTabStore.ts');
        return !useDesktopTabStore.getState().isActive;
      }),
    'marking retained Space A inactive while Space B is selected',
  );
  await b.evaluate(async () => {
    const { useChatStore } = await import('/src/store/chatStore.ts');
    useChatStore
      .getState()
      .setDraft('tabs-smoke-chat', 'Space B independent draft');
  });
  const beforeSwitch = performance.now();
  await open(shell, spaces[0].canvasId);
  const switchMs = performance.now() - beforeSwitch;
  await waitFor(
    () =>
      a.evaluate(async () => {
        const { useDesktopTabStore } =
          await import('/src/store/desktopTabStore.ts');
        return useDesktopTabStore.getState().isActive;
      }),
    'reactivating retained Space A for result acknowledgement',
  );
  const retained = await a.evaluate(async () => {
    const { default: canvas } = await import('/src/store/canvasStore.ts');
    const { useChatStore, selectThreadDraft } =
      await import('/src/store/chatStore.ts');
    return {
      draft: selectThreadDraft(useChatStore.getState(), 'tabs-smoke-chat'),
      canvasId: canvas.getState().canvasId,
      ids: canvas.getState().nodes.map((node) => node.id),
      selected: canvas
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
      canUndo: canvas.getState().canUndo,
      viewport: canvas.getState().rfInstance?.getViewport(),
    };
  });
  assert.equal(retained.draft, 'Space A unsent draft');
  assert.equal(retained.canvasId, spaces[0].canvasId);
  assert.ok(retained.ids.includes('tabs-smoke-note'), JSON.stringify(retained));
  assert.deepEqual(retained.selected, ['tabs-smoke-note']);
  assert.equal(retained.canUndo, true);
  assert.deepEqual(retained.viewport, authored.viewport);
  const history = await a.evaluate(async () => {
    const { default: canvas, saveCanvasForSubmission } =
      await import('/src/store/canvasStore.ts');
    const canvasId = canvas.getState().canvasId;
    await saveCanvasForSubmission(canvasId);
    await canvas.getState().undo();
    await saveCanvasForSubmission(canvasId);
    const afterUndo = canvas.getState().nodes.map((node) => node.id);
    await canvas.getState().redo();
    await saveCanvasForSubmission(canvasId);
    return {
      afterUndo,
      afterRedo: canvas.getState().nodes.map((node) => node.id),
    };
  });
  assert.equal(history.afterUndo.includes('tabs-smoke-note'), false);
  assert.equal(history.afterRedo.includes('tabs-smoke-note'), true);
  assert.equal(
    await b.evaluate(async () => {
      const { useChatStore, selectThreadDraft } =
        await import('/src/store/chatStore.ts');
      return selectThreadDraft(useChatStore.getState(), 'tabs-smoke-chat');
    }),
    'Space B independent draft',
  );
  await a.evaluate(async () => {
    const { useChatPreferencesStore } =
      await import('/src/store/chatPreferencesStore.ts');
    useChatPreferencesStore.getState().setRecentTurnCount(7);
  });
  await waitFor(
    () =>
      b.evaluate(async () => {
        const { useChatPreferencesStore } =
          await import('/src/store/chatPreferencesStore.ts');
        return useChatPreferencesStore.getState().recentTurnCount === 7;
      }),
    'synchronizing preferences across partitions',
  );
  assert.deepEqual(
    await b.evaluate(async () => {
      const { getDefaultAgentBinding } =
        await import('/src/store/acpProfilesStore.ts');
      return getDefaultAgentBinding();
    }),
    { kind: 'internal' },
    'Fresh Space partitions must retain the migrated Built-In Agent selection',
  );
  await a.evaluate(async () => {
    const { useAcpProfilesStore } =
      await import('/src/store/acpProfilesStore.ts');
    useAcpProfilesStore
      .getState()
      .rememberConversationAgent('tabs-smoke-profile');
  });
  await waitFor(
    () =>
      b.evaluate(async () => {
        const { useAcpProfilesStore } =
          await import('/src/store/acpProfilesStore.ts');
        return (
          useAcpProfilesStore.getState().recentConversationProfileId ===
          'tabs-smoke-profile'
        );
      }),
    'synchronizing the recent conversational Agent across Space partitions',
  );
  await a.evaluate(async () => {
    const { rememberConversationAgentBinding } =
      await import('/src/store/acpProfilesStore.ts');
    rememberConversationAgentBinding({ kind: 'internal' });
  });
  await waitFor(
    () =>
      b.evaluate(async () => {
        const { getDefaultAgentBinding } =
          await import('/src/store/acpProfilesStore.ts');
        return getDefaultAgentBinding().kind === 'internal';
      }),
    'restoring the explicit Built-In Agent choice across partitions',
  );
  await b.evaluate(async () => {
    const { useToolStore } = await import('/src/store/toolStore.ts');
    useToolStore.getState().observePen();
  });
  await b.evaluate(async () => {
    const { useToolStore } = await import('/src/store/toolStore.ts');
    useToolStore.getState().setPendingNodeType('note');
  });
  await a.evaluate(async () => {
    const { useToolStore } = await import('/src/store/toolStore.ts');
    useToolStore.getState().chooseCanvasTool('pan', false);
  });
  await waitFor(
    () =>
      b.evaluate(async () => {
        const { useToolStore } = await import('/src/store/toolStore.ts');
        return useToolStore.getState().mouseToolPreference === 'pan';
      }),
    'synchronizing mouse Canvas preference across partitions',
  );
  assert.deepEqual(
    await b.evaluate(async () => {
      const { useToolStore } = await import('/src/store/toolStore.ts');
      return {
        pending: useToolStore.getState().pendingNodeType,
        replica: localStorage.getItem('huabu-sketch-tools'),
      };
    }),
    { pending: 'note', replica: null },
    'Preference invalidation must not interrupt a sibling placement or create a replica',
  );
  await b.evaluate(async () => {
    const { useToolStore } = await import('/src/store/toolStore.ts');
    const tools = useToolStore.getState();
    tools.finishPendingNodeType(tools.toolIntent);
  });
  await electron.evaluate(({ ipcMain }, canvasId) => {
    globalThis.tabsSmokeLegacyReads = 0;
    globalThis.tabsSmokeToolReads = 0;
    globalThis.tabsSmokeLegacyReadListener = () => {
      globalThis.tabsSmokeLegacyReads++;
    };
    globalThis.tabsSmokeToolReadListener = (event, key) => {
      if (
        key === 'huabu-sketch-tools' &&
        event.sender.getURL().includes(`/canvas/${canvasId}`)
      )
        globalThis.tabsSmokeToolReads++;
    };
    ipcMain.on('tabs:storage-snapshot', globalThis.tabsSmokeLegacyReadListener);
    ipcMain.on('tabs:get-preference', globalThis.tabsSmokeToolReadListener);
  }, spaces[1].canvasId);
  try {
    await b.evaluate(async () => {
      const { useToolStore } = await import('/src/store/toolStore.ts');
      for (let stroke = 0; stroke < 100; stroke++) {
        useToolStore.getState().observePen();
      }
    });
    assert.deepEqual(
      await electron.evaluate(() => ({
        legacy: globalThis.tabsSmokeLegacyReads,
        tools: globalThis.tabsSmokeToolReads,
      })),
      { legacy: 0, tools: 0 },
      'Repeated known pen input must not perform synchronous preference IPC',
    );
    await b.evaluate(async () => {
      const { useToolStore } = await import('/src/store/toolStore.ts');
      const next =
        useToolStore.getState().inputModePreference === 'pen'
          ? 'finger'
          : 'pen';
      useToolStore.getState().setInputModePreference(next);
    });
    assert.deepEqual(
      await electron.evaluate(() => ({
        legacy: globalThis.tabsSmokeLegacyReads,
        tools: globalThis.tabsSmokeToolReads,
      })),
      { legacy: 0, tools: 1 },
      'A preference edit must read one key rather than the full legacy snapshot',
    );
  } finally {
    await electron.evaluate(({ ipcMain }) => {
      ipcMain.removeListener(
        'tabs:storage-snapshot',
        globalThis.tabsSmokeLegacyReadListener,
      );
      ipcMain.removeListener(
        'tabs:get-preference',
        globalThis.tabsSmokeToolReadListener,
      );
    });
  }
  await electron.evaluate(({ app, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((window) =>
      window.webContents.getURL().includes('/_desktop'),
    );
    app.focus({ steal: true });
    win.show();
    win.focus();
    win.webContents.focus();
  });
  const nativeFocusAvailable = await electron.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getFocusedWindow() !== null,
  );
  if (!nativeFocusAvailable)
    console.log(
      'Native focus assertions skipped: the test environment did not activate the fixture window.',
    );
  await shell.getByRole('tab', { name: 'Tabs smoke A', exact: true }).focus();
  for (const [key, label] of [
    ['End', 'Tabs smoke B'],
    ['ArrowLeft', 'Tabs smoke A'],
    ['Home', workspaceLabels.home],
    ['ArrowRight', 'Tabs smoke A'],
  ]) {
    await shell.keyboard.press(key);
    await waitFor(
      () =>
        shell
          .getByRole('tab', { name: label, exact: true })
          .evaluate(
            (button) =>
              button.getAttribute('aria-selected') === 'true' &&
              document.activeElement === button,
          ),
      `keeping keyboard focus after ${key}`,
    );
    if (nativeFocusAvailable)
      await waitFor(
        () =>
          electron.evaluate(({ BrowserWindow, webContents }) =>
            BrowserWindow.getAllWindows().some(
              (win) =>
                win.webContents.getURL().includes('/_desktop') &&
                win.webContents === webContents.getFocusedWebContents(),
            ),
          ),
        `retaining native Shell focus after ${key}`,
      );
  }
  await shell.getByRole('tab', { name: 'Tabs smoke A', exact: true }).click();
  if (process.platform === 'darwin' && nativeFocusAvailable) {
    await electron.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().includes('/_desktop'))
        .webContents.focus();
    });
    await waitFor(
      () =>
        electron.evaluate(({ webContents }) =>
          webContents.getFocusedWebContents()?.getURL().includes('/_desktop'),
        ),
      'focusing Shell before invoking the native Settings menu',
    );
    const beforeMenu = await electron.evaluate(
      ({ BrowserWindow, webContents, Menu }) => {
        const win = BrowserWindow.getAllWindows().find((window) =>
          window.webContents.getURL().includes('/_desktop'),
        );
        const settings = Menu.getApplicationMenu()
          ?.items.flatMap((item) => item.submenu?.items ?? [])
          .find((item) => item.accelerator === 'CmdOrCtrl+,');
        if (!win || !settings) throw new Error('Missing native Settings menu');
        win.webContents.focus();
        const before = webContents.getFocusedWebContents()?.getURL();
        settings.click(settings, win, {});
        return before;
      },
    );
    await a.getByRole('dialog').waitFor({ state: 'visible' });
    assert.equal(beforeMenu?.includes('/_desktop'), true);
    assert.equal(
      await electron.evaluate(
        ({ webContents }, canvasId) =>
          webContents
            .getFocusedWebContents()
            ?.getURL()
            .includes(`/canvas/${canvasId}`),
        spaces[0].canvasId,
      ),
      true,
      'Native Settings must focus content before receiving keyboard input',
    );
    await a.keyboard.press('Escape');
    await a.getByRole('dialog').waitFor({ state: 'hidden' });
    console.log('Native Settings menu transferred focus from Shell to content');
  }
  const languageLabel = await a.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return i18n.t('settings.language');
  });
  const generalLabel = await a.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return i18n.t('settings.general');
  });
  await shell
    .getByRole('button', { name: settingsLabels.open, exact: true })
    .click();
  await a.getByRole('dialog').waitFor({ state: 'visible' });
  if (nativeFocusAvailable) {
    assert.equal(
      await electron.evaluate(({ webContents }, canvasId) => {
        return (
          webContents
            .getFocusedWebContents()
            ?.getURL()
            .includes(`/canvas/${canvasId}`) ?? false
        );
      }, spaces[0].canvasId),
      true,
      'Opening Settings must transfer native focus before any content click',
    );
    await a.keyboard.press('Escape');
    await a.getByRole('dialog').waitFor({ state: 'hidden' });
    await shell
      .getByRole('button', { name: settingsLabels.open, exact: true })
      .click();
    await a.getByRole('dialog').waitFor({ state: 'visible' });
  }
  await a.getByRole('button', { name: generalLabel, exact: true }).click();
  await a.getByRole('button', { name: languageLabel, exact: true }).click();
  await a.getByRole('option', { name: 'English', exact: true }).click();
  await a.evaluate(async () => {
    const { useSettingsUiStore } =
      await import('/src/store/settingsUiStore.ts');
    useSettingsUiStore.getState().close();
  });
  for (const page of [b, shell]) {
    await waitFor(
      () =>
        page.evaluate(async () => {
          const { i18n } = await import('/src/i18n/index.ts');
          return i18n.language === 'en';
        }),
      'synchronizing language into background content and Shell',
    );
  }
  await electron.evaluate(({ ipcMain }) => {
    globalThis.tabsSmokePreferenceWrites = [];
    globalThis.tabsSmokePreferenceListener = (_event, key, value) => {
      if (key === 'huabu.language' || key === 'huabu:world-enabled')
        globalThis.tabsSmokePreferenceWrites.push({ key, value });
    };
    ipcMain.on('tabs:set-preference', globalThis.tabsSmokePreferenceListener);
  });
  await b.evaluate(() => {
    globalThis.tabsSmokePreferenceNotifications = 0;
    globalThis.tabsSmokeUnsubscribePreferences =
      window.electronBridge.tabs.onPreference(() => {
        globalThis.tabsSmokePreferenceNotifications++;
      });
  });
  try {
    await a.evaluate(async () => {
      const { useWorkspaceStore } =
        await import('/src/store/workspaceStore.ts');
      const { writeApplicationPreference } =
        await import('/src/utils/desktopStorage.ts');
      useWorkspaceStore.getState().setWorldEnabled(true);
      useWorkspaceStore.getState().setWorldEnabled(false);
      writeApplicationPreference('huabu.language', 'zh-CN');
      writeApplicationPreference('huabu.language', 'en');
    });
    await waitFor(
      () => b.evaluate(() => globalThis.tabsSmokePreferenceNotifications >= 4),
      'applying queued preference notifications',
    );
    assert.deepEqual(
      await electron.evaluate(() => globalThis.tabsSmokePreferenceWrites),
      [
        { key: 'huabu:world-enabled', value: 'true' },
        { key: 'huabu:world-enabled', value: 'false' },
        { key: 'huabu.language', value: 'zh-CN' },
        { key: 'huabu.language', value: 'en' },
      ],
      'Incoming notifications must not write preferences back to main',
    );
    assert.deepEqual(
      await b.evaluate(async () => {
        const { i18n } = await import('/src/i18n/index.ts');
        const { useWorkspaceStore } =
          await import('/src/store/workspaceStore.ts');
        return {
          world: useWorkspaceStore.getState().worldEnabled,
          language: i18n.language,
        };
      }),
      { world: false, language: 'en' },
    );
    await b.evaluate(async () => {
      const { writeApplicationPreference } =
        await import('/src/utils/desktopStorage.ts');
      writeApplicationPreference('huabu.language', 'en');
    });
    await electron.evaluate(({ webContents }, canvasId) => {
      const target = webContents
        .getAllWebContents()
        .find((contents) => contents.getURL().includes(`/canvas/${canvasId}`));
      if (!target) throw new Error('Missing preference recipient');
      target.send('tabs:preference', {
        key: 'huabu.language',
        value: 'zh-CN',
      });
    }, spaces[1].canvasId);
    await waitFor(
      () => b.evaluate(() => globalThis.tabsSmokePreferenceNotifications >= 5),
      'processing a stale notification after a successful local write',
    );
    assert.deepEqual(
      await b.evaluate(async () => {
        const { i18n } = await import('/src/i18n/index.ts');
        const { readApplicationPreference } =
          await import('/src/utils/desktopStorage.ts');
        return {
          stored: readApplicationPreference('huabu.language'),
          replica: localStorage.getItem('huabu.language'),
          language: i18n.language,
        };
      }),
      { stored: 'en', replica: null, language: 'en' },
      'A stale notification must reread main instead of reverting the local preference',
    );
    for (const page of [a, b, shell]) {
      assert.deepEqual(
        await page.evaluate(() =>
          [
            'huabu.language',
            'huabu-sketch-tools',
            'huabu-chat-preferences',
            'huabu.recentConversationAgentProfile.v1',
            'huabu:world-enabled',
            'huabu.minimapEnabled',
          ].filter((key) => localStorage.getItem(key) !== null),
        ),
        [],
        'Desktop preference synchronization must not create localStorage replicas',
      );
    }
    assert.deepEqual(
      await b.evaluate(() => {
        const tabs = window.electronBridge.tabs;
        const snapshot = tabs.getPreference('huabu-sketch-tools');
        if (!snapshot.ok) throw new Error(snapshot.error);
        const before = snapshot.value;
        const result = tabs.setPreference(
          'huabu-sketch-tools',
          JSON.stringify({ state: { inputModePreference: 'pen' }, version: 3 }),
          'stale snapshot',
        );
        const after = tabs.getPreference('huabu-sketch-tools');
        if (!after.ok) throw new Error(after.error);
        return {
          rejected: !result.ok,
          unchanged: after.value === before,
        };
      }),
      { rejected: true, unchanged: true },
      'The native IPC boundary must reject conflicting preference replacements',
    );
    const blockedPreferencePath = join(userData, 'desktop-tabs.json.tmp');
    mkdirSync(blockedPreferencePath);
    try {
      assert.deepEqual(
        await b.evaluate(async () => {
          const { useChatPreferencesStore } =
            await import('/src/store/chatPreferencesStore.ts');
          const { useToolStore } = await import('/src/store/toolStore.ts');
          const { default: canvas } = await import('/src/store/canvasStore.ts');
          const { useAcpProfilesStore } =
            await import('/src/store/acpProfilesStore.ts');
          const actions = [
            () => useChatPreferencesStore.getState().setRecentTurnCount(9),
            () =>
              useToolStore
                .getState()
                .setInputModePreference(
                  useToolStore.getState().inputModePreference === 'mouse'
                    ? 'finger'
                    : 'mouse',
                ),
            () => canvas.getState().toggleMinimap(),
            () =>
              useAcpProfilesStore
                .getState()
                .rememberConversationAgent('failed-profile'),
          ];
          const before = [
            useChatPreferencesStore.getState().recentTurnCount,
            useToolStore.getState().inputModePreference,
            canvas.getState().minimapEnabled,
            useAcpProfilesStore.getState().recentConversationProfileId,
          ];
          const rejected = actions.map((action) => {
            try {
              action();
              return false;
            } catch (error) {
              if (!(error instanceof Error)) throw error;
              return true;
            }
          });
          return {
            rejected,
            unchanged:
              JSON.stringify(before) ===
              JSON.stringify([
                useChatPreferencesStore.getState().recentTurnCount,
                useToolStore.getState().inputModePreference,
                canvas.getState().minimapEnabled,
                useAcpProfilesStore.getState().recentConversationProfileId,
              ]),
          };
        }),
        { rejected: [true, true, true, true], unchanged: true },
        'Real main-process persistence failures must not change renderer preferences',
      );
    } finally {
      rmdirSync(blockedPreferencePath);
    }
    assert.equal(
      await electron.evaluate(
        () => globalThis.tabsSmokePreferenceWrites.length,
      ),
      5,
      'Refreshing a stale notification must not echo another write',
    );
  } finally {
    await electron.evaluate(({ ipcMain }) => {
      ipcMain.removeListener(
        'tabs:set-preference',
        globalThis.tabsSmokePreferenceListener,
      );
      delete globalThis.tabsSmokePreferenceListener;
      delete globalThis.tabsSmokePreferenceWrites;
    });
    await b.evaluate(() => {
      globalThis.tabsSmokeUnsubscribePreferences();
      delete globalThis.tabsSmokePreferenceNotifications;
      delete globalThis.tabsSmokeUnsubscribePreferences;
    });
  }
  let state = await shell.evaluate(() => window.electronBridge.tabs.getState());
  assert.equal(
    state.tabs.length,
    3,
    'Opening the same Space must not create another Tab',
  );
  const aId = state.tabs.find((tab) => tab.canvasId === spaces[0].canvasId).id;
  const bId = state.tabs.find((tab) => tab.canvasId === spaces[1].canvasId).id;
  await shell.getByRole('tab', { name: 'Tabs smoke B', exact: true }).click();
  const dismissLabel = await b.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return i18n.t('actions.dismiss');
  });
  const oldFeedback = b.getByRole('status').getByRole('button', {
    name: dismissLabel,
    exact: true,
  });
  while (await oldFeedback.count()) await oldFeedback.first().click();
  const titleRoute = '**/agent/threads/tabs-smoke-title/title**';
  let releaseTitle;
  let titleStarted = false;
  let titleRetry = false;
  const titleGate = new Promise((resolve) => {
    releaseTitle = resolve;
  });
  await b.route(titleRoute, async (route) => {
    if (route.request().method() !== 'PUT') {
      await route.continue();
      return;
    }
    titleStarted = true;
    if (!titleRetry) {
      await titleGate;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Delayed title write failed' }),
      });
    } else {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ title: 'Delayed title', source: 'user' }),
      });
    }
  });
  await electron.evaluate(({ dialog }) => {
    const original = dialog.showMessageBox;
    globalThis.tabsSmokeRestoreDiscardDialog = () => {
      dialog.showMessageBox = original;
    };
    globalThis.tabsSmokeDiscardPrompts = [];
    dialog.showMessageBox = async (_win, options) => {
      globalThis.tabsSmokeDiscardPrompts.push(options);
      return { response: 0, checkboxChecked: false };
    };
  });
  let titleClose;
  try {
    await b.evaluate(async () => {
      const { renameConversationTitle } =
        await import('/src/store/conversationTitleStore.ts');
      const { default: canvas } = await import('/src/store/canvasStore.ts');
      const { usePreviewWorkspaceStore } =
        await import('/src/store/previewWorkspace/store.ts');
      const preview = usePreviewWorkspaceStore.getState();
      const tabId = preview.openPreviewTarget({
        kind: 'chat',
        canvasId: canvas.getState().canvasId,
        threadId: 'tabs-smoke-title',
      });
      globalThis.tabsSmokeTitleRename = renameConversationTitle(
        canvas.getState().canvasId,
        'tabs-smoke-title',
        'Delayed title',
        false,
      ).then(
        () => null,
        (error) => error.message,
      );
      preview.closeTab(tabId);
      if (usePreviewWorkspaceStore.getState().workspace.tabs[tabId])
        throw new Error('Inner Chat should remain closable during title write');
    });
    await waitFor(() => titleStarted, 'holding a conversation title write');
    let titleCloseSettled = false;
    titleClose = shell
      .evaluate((id) => window.electronBridge.tabs.close(id), bId)
      .then((result) => {
        titleCloseSettled = true;
        return result;
      });
    await b
      .locator('dialog[data-desktop-close-controls]')
      .waitFor({ state: 'visible' });
    assert.equal(
      titleCloseSettled,
      false,
      'A pending title rename must hold the native close barrier',
    );
    assert.equal(b.isClosed(), false);
    releaseTitle();
    const titleRefused = await titleClose;
    assert.equal(titleRefused.ok, false);
    assert.match(titleRefused.error, /Delayed title write failed/);
    assert.equal(
      b.isClosed(),
      false,
      'A title failure must keep its renderer available for explicit retry',
    );
    await b.waitForFunction(() => !document.body.inert);
    assert.equal(
      (await shell.evaluate((id) => window.electronBridge.tabs.reload(id), bId))
        .ok,
      false,
      'Reload must also reject the unresolved title failure',
    );
    assert.deepEqual(
      await electron.evaluate(() =>
        globalThis.tabsSmokeDiscardPrompts.map(
          ({ buttons, defaultId, cancelId }) => ({
            buttons,
            defaultId,
            cancelId,
          }),
        ),
      ),
      [
        {
          buttons: ['Cancel', 'Close without saving'],
          defaultId: 0,
          cancelId: 0,
        },
        {
          buttons: ['Cancel', 'Reload without saving'],
          defaultId: 0,
          cancelId: 0,
        },
      ],
      'Close and reload must offer explicit discard with Cancel as the default',
    );
    await shell.getByRole('tab', { name: 'Tabs smoke B', exact: true }).click();
    const retryTitleLabel = await b.evaluate(async () => {
      const { i18n } = await import('/src/i18n/index.ts');
      return i18n.t('chat.retryTitleSave');
    });
    const titleFeedback = b.getByRole('status').filter({
      hasText: 'Delayed title write failed',
    });
    if (process.env.HUABU_TABS_SCREENSHOT) {
      await titleFeedback
        .last()
        .getByRole('button', {
          name: retryTitleLabel,
          exact: true,
        })
        .waitFor({ state: 'visible' });
      await waitFor(
        () =>
          titleFeedback
            .last()
            .evaluate((element) => getComputedStyle(element).opacity === '1'),
        'title recovery feedback animation',
      );
      await b.screenshot({
        path: process.env.HUABU_TABS_SCREENSHOT.replace(
          /\.png$/,
          '-title-retry.png',
        ),
      });
    }
    await titleFeedback
      .last()
      .getByRole('button', { name: retryTitleLabel, exact: true })
      .click();
    await waitFor(
      async () =>
        b.evaluate(async () => {
          const { useConversationTitleStore, conversationTitleKey } =
            await import('/src/store/conversationTitleStore.ts');
          const { default: canvas } = await import('/src/store/canvasStore.ts');
          const entry =
            useConversationTitleStore.getState().entries[
              conversationTitleKey(
                canvas.getState().canvasId,
                'tabs-smoke-title',
              )
            ];
          return !entry.renaming && !!entry.failedTitle;
        }),
      'failed title retry retaining recovery',
    );
    await titleFeedback
      .last()
      .getByRole('button', { name: retryTitleLabel, exact: true })
      .waitFor();
    titleRetry = true;
    await titleFeedback
      .last()
      .getByRole('button', { name: retryTitleLabel, exact: true })
      .click();
    await waitFor(
      async () =>
        b.evaluate(async () => {
          const { useConversationTitleStore, conversationTitleKey } =
            await import('/src/store/conversationTitleStore.ts');
          const { default: canvas } = await import('/src/store/canvasStore.ts');
          return !useConversationTitleStore.getState().entries[
            conversationTitleKey(canvas.getState().canvasId, 'tabs-smoke-title')
          ]?.error;
        }),
      'successful title retry from desktop save-error UI',
    );
    assert.deepEqual(
      await b.evaluate(async () => {
        const {
          conversationTitleKey,
          useConversationTitleStore,
          drainConversationTitleWrites,
        } = await import('/src/store/conversationTitleStore.ts');
        const { default: canvas } = await import('/src/store/canvasStore.ts');
        const canvasId = canvas.getState().canvasId;
        await drainConversationTitleWrites();
        const { usePreviewWorkspaceStore } =
          await import('/src/store/previewWorkspace/store.ts');
        if (
          Object.values(
            usePreviewWorkspaceStore.getState().workspace.tabs,
          ).some(
            (tab) =>
              tab.target.kind === 'chat' &&
              tab.target.threadId === 'tabs-smoke-title',
          )
        )
          throw new Error('Title recovery must not reopen the closed Chat');
        const entry =
          useConversationTitleStore.getState().entries[
            conversationTitleKey(canvasId, 'tabs-smoke-title')
          ];
        await globalThis.tabsSmokeTitleRename;
        delete globalThis.tabsSmokeTitleRename;
        return { title: entry.value.title, error: entry.error ?? null };
      }),
      { title: 'Delayed title', error: null },
    );
    console.log(
      'Closed Chat title failure retained desktop retry access and recovered after another failed retry',
    );
    await shell.getByRole('tab', { name: 'Tabs smoke A', exact: true }).click();
  } finally {
    releaseTitle();
    await titleClose;
    if (!b.isClosed()) await b.unroute(titleRoute);
  }
  await shell.getByRole('tab', { name: 'Tabs smoke B', exact: true }).click();
  try {
    const localFailure = await b.evaluate(async () => {
      const { renameConversationTitle } =
        await import('/src/store/conversationTitleStore.ts');
      const { default: canvas } = await import('/src/store/canvasStore.ts');
      const original = localStorage.setItem;
      globalThis.tabsSmokeRestoreTitleStorage = () => {
        localStorage.setItem = original;
      };
      localStorage.setItem = function (key, value) {
        if (key.startsWith('huabu.conversationTitleDrafts'))
          throw new DOMException('Draft quota exceeded', 'QuotaExceededError');
        return original.call(this, key, value);
      };
      try {
        await renameConversationTitle(
          canvas.getState().canvasId,
          'quota-draft',
          'Latest local intent',
          true,
        );
        return null;
      } catch (error) {
        return error.message;
      }
    });
    assert.equal(localFailure, 'Draft quota exceeded');
    const refused = await shell.evaluate(
      (id) => window.electronBridge.tabs.close(id),
      bId,
    );
    assert.equal(refused.ok, false);
    assert.match(refused.error, /Draft quota exceeded/);
    assert.equal(b.isClosed(), false);
    assert.match(
      await electron.evaluate(
        () => globalThis.tabsSmokeDiscardPrompts.at(-1).detail,
      ),
      /Draft quota exceeded/,
      'The discard warning must explain the local persistence failure',
    );
    await b.evaluate(() => globalThis.tabsSmokeRestoreTitleStorage());
    const retryLabel = await b.evaluate(async () => {
      const { i18n } = await import('/src/i18n/index.ts');
      return i18n.t('chat.retryTitleSave');
    });
    await b
      .getByRole('status')
      .filter({ hasText: 'Draft quota exceeded' })
      .last()
      .getByRole('button', { name: retryLabel, exact: true })
      .click();
    await waitFor(
      () =>
        b.evaluate(async () => {
          const { desktopStorageKey } =
            await import('/src/utils/desktopStorage.ts');
          const { default: canvas } = await import('/src/store/canvasStore.ts');
          const record = JSON.parse(
            localStorage.getItem(
              desktopStorageKey('huabu.conversationTitleDrafts'),
            ) ?? '{}',
          );
          return (
            record.state?.pending?.[
              JSON.stringify([canvas.getState().canvasId, 'quota-draft'])
            ] === 'Latest local intent'
          );
        }),
      'persisting latest title intent after quota recovery',
    );
    await b.evaluate(async () => {
      const { drainConversationTitleWrites } =
        await import('/src/store/conversationTitleStore.ts');
      await drainConversationTitleWrites();
    });
    console.log(
      'Local title persistence failure refused close and recovered through the save-error action',
    );
  } finally {
    if (!b.isClosed())
      await b.evaluate(() => {
        globalThis.tabsSmokeRestoreTitleStorage?.();
        delete globalThis.tabsSmokeRestoreTitleStorage;
      });
    await shell.getByRole('tab', { name: 'Tabs smoke A', exact: true }).click();
  }
  // A change the Server keeps refusing is unsaved work: the Tab stays open,
  // and so does the app when it is asked to quit below.
  await a.route('**/api/canvas/*/execute', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Injected send failure' }),
    }),
  );
  await a.evaluate(async () => {
    const { default: store } = await import('/src/store/canvasStore.ts');
    store.getState().addNode({
      id: 'tabs-smoke-unsent-text',
      nodeType: 'text',
      data: { content: 'Not sent yet' },
      placementPoint: { x: 520, y: 520 },
    });
  });
  const refused = await shell.evaluate(
    (id) => window.electronBridge.tabs.close(id),
    aId,
  );
  assert.equal(
    refused.ok,
    false,
    'Changes that cannot be sent must keep the Tab open',
  );
  assert.match(refused.error, /could not be sent/);
  assert.equal(a.isClosed(), false);
  await electron.evaluate(() => {
    globalThis.tabsSmokeRestoreDiscardDialog();
    delete globalThis.tabsSmokeRestoreDiscardDialog;
    delete globalThis.tabsSmokeDiscardPrompts;
  });
  await b.evaluate(async () => {
    const { default: canvas, saveCanvasForSubmission } =
      await import('/src/store/canvasStore.ts');
    canvas.getState().addNode({
      id: 'tabs-smoke-quit-note',
      nodeType: 'note',
      data: { label: 'Quit barrier', content: 'Before quit' },
      placementPoint: { x: 200, y: 200 },
    });
    await saveCanvasForSubmission(canvas.getState().canvasId);
  });
  for (const firstAction of ['quit', 'close']) {
    const expectedContent = `Saved before ${firstAction}`;
    let releaseQuitSave;
    let quitSaveStarted = false;
    const quitSaveGate = new Promise((resolve) => {
      releaseQuitSave = resolve;
    });
    await b.route('**/nodes/tabs-smoke-quit-note/content', async (route) => {
      if (route.request().method() === 'PUT') {
        quitSaveStarted = true;
        await quitSaveGate;
      }
      await route.continue();
    });
    await b.evaluate(async (content) => {
      const { default: canvas } = await import('/src/store/canvasStore.ts');
      canvas.getState().updateNodeData('tabs-smoke-quit-note', { content });
    }, expectedContent);
    await electron.evaluate(({ dialog }) => {
      globalThis.tabsSmokeShowErrorBox = dialog.showErrorBox;
      globalThis.tabsSmokeQuitErrors = [];
      dialog.showErrorBox = (title, message) =>
        globalThis.tabsSmokeQuitErrors.push({ title, message });
    });
    try {
      assert.equal(
        await electron.evaluate(({ app, BrowserWindow }, action) => {
          const event = {
            prevented: false,
            preventDefault() {
              this.prevented = true;
            },
          };
          if (action === 'quit') app.emit('before-quit', event);
          else {
            const win = BrowserWindow.getAllWindows().find((entry) =>
              entry.webContents.getURL().includes('/_desktop'),
            );
            win.emit('close', event);
          }
          return event.prevented;
        }, firstAction),
        true,
        `Initial ${firstAction} must wait for saves`,
      );
      await waitFor(() => quitSaveStarted, 'holding a save during quit');
      const repeated = await electron.evaluate(({ app, BrowserWindow }) => {
        const quit = {
          prevented: false,
          preventDefault() {
            this.prevented = true;
          },
        };
        const close = {
          prevented: false,
          preventDefault() {
            this.prevented = true;
          },
        };
        app.emit('before-quit', quit);
        const win = BrowserWindow.getAllWindows().find((entry) =>
          entry.webContents.getURL().includes('/_desktop'),
        );
        win.emit('close', close);
        return {
          quitPrevented: quit.prevented,
          closePrevented: close.prevented,
        };
      });
      assert.deepEqual(repeated, { quitPrevented: true, closePrevented: true });
      assert.equal(a.isClosed(), false);
      assert.equal(b.isClosed(), false);
      const beforeDelete = await a.evaluate(async () => {
        const { default: canvas } = await import('/src/store/canvasStore.ts');
        return canvas.getState().nodes.map((node) => node.id);
      });
      await a.keyboard.press('Delete');
      const frozen = await a.evaluate(async () => {
        const { default: canvas } = await import('/src/store/canvasStore.ts');
        let clicked = false;
        const portalButton = document.createElement('button');
        portalButton.addEventListener('click', () => {
          clicked = true;
        });
        document.body.appendChild(portalButton);
        portalButton.click();
        portalButton.remove();
        return {
          inert: document.body.inert,
          clicked,
          ids: canvas.getState().nodes.map((node) => node.id),
        };
      });
      assert.deepEqual(frozen, {
        inert: true,
        clicked: false,
        ids: beforeDelete,
      });
    } finally {
      releaseQuitSave();
      await waitFor(
        () =>
          electron.evaluate(() => globalThis.tabsSmokeQuitErrors.length > 0),
        'rejecting quit without destroying pages after a failed save',
      );
      await electron.evaluate(({ dialog }) => {
        dialog.showErrorBox = globalThis.tabsSmokeShowErrorBox;
        delete globalThis.tabsSmokeShowErrorBox;
        delete globalThis.tabsSmokeQuitErrors;
      });
      await b.unroute('**/nodes/tabs-smoke-quit-note/content');
    }
    await waitFor(
      () => a.evaluate(() => !document.body.inert),
      'resuming input after quit was rejected',
    );
    assert.equal(
      (
        await request(
          `/canvas/${spaces[1].canvasId}/nodes/tabs-smoke-quit-note/content`,
        )
      ).content,
      expectedContent,
    );
    console.log(
      `Repeated quit/window close retained the save barrier (${firstAction} first)`,
    );
  }
  let releaseSave;
  const saveGate = new Promise((resolve) => {
    releaseSave = resolve;
  });
  await a.route('**/nodes/tabs-smoke-note/content', async (route) => {
    if (route.request().method() === 'PUT') await saveGate;
    await route.continue();
  });
  // The Server accepts the change again. A queue that gave up while it was
  // refused stays stopped until it is told to resend, as the user would.
  await a.unroute('**/api/canvas/*/execute');
  await a.evaluate(async () => {
    const { resendUnsavedCanvasEdits } =
      await import('/src/store/canvasStore.ts');
    await resendUnsavedCanvasEdits();
  });
  await a.evaluate(async () => {
    const { default: store } = await import('/src/store/canvasStore.ts');
    store.getState().updateNodeData('tabs-smoke-note', {
      content: '# Smoke Note\nSaved on close',
    });
  });
  const closing = shell.evaluate(
    (id) => window.electronBridge.tabs.close(id),
    aId,
  );
  let savingPresentation;
  try {
    const overlay = a.locator('dialog[data-desktop-close-controls]');
    await overlay.waitFor({ state: 'visible' });
    await electron.evaluate(({ app, dialog }) => {
      globalThis.tabsSmokeShowErrorBox = dialog.showErrorBox;
      globalThis.tabsSmokeQuitErrors = [];
      dialog.showErrorBox = (title, message) =>
        globalThis.tabsSmokeQuitErrors.push({ title, message });
      app.emit('before-quit', { preventDefault() {} });
    });
    try {
      await waitFor(
        () =>
          electron.evaluate(() => globalThis.tabsSmokeQuitErrors.length > 0),
        'rejecting quit while a Tab close owns the save barrier',
      );
      assert.equal(
        (await shell.evaluate(() => window.electronBridge.tabs.getState()))
          .busy,
        true,
        'A rejected quit must not release a Tab close save barrier',
      );
      assert.equal(
        await a.evaluate(() => document.body.inert),
        true,
        'A rejected quit must not unfreeze the Tab being saved',
      );
    } finally {
      await electron.evaluate(({ dialog }) => {
        dialog.showErrorBox = globalThis.tabsSmokeShowErrorBox;
        delete globalThis.tabsSmokeShowErrorBox;
        delete globalThis.tabsSmokeQuitErrors;
      });
    }
    savingPresentation = await overlay.evaluate((element) => {
      const context = document.createElement('canvas').getContext('2d');
      if (!context) throw new Error('Cannot measure saving overlay opacity');
      context.fillStyle = getComputedStyle(element).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      const bounds = element.getBoundingClientRect();
      return {
        alpha: context.getImageData(0, 0, 1, 1).data[3],
        coversPage:
          bounds.left === 0 &&
          bounds.top === 0 &&
          bounds.width === window.innerWidth &&
          bounds.height === window.innerHeight,
      };
    });
  } finally {
    releaseSave();
  }
  const closed = await closing;
  assert.equal(
    savingPresentation.alpha,
    255,
    'Saving must fully cover underlying loading text',
  );
  assert.equal(
    savingPresentation.coversPage,
    true,
    'Saving must cover the entire content page',
  );
  assert.equal(closed.ok, true, JSON.stringify(closed));
  console.log('Close save acknowledged');
  const saved = await request(
    `/canvas/${spaces[0].canvasId}/nodes/tabs-smoke-note/content`,
  );
  assert.equal(saved.content, '# Smoke Note\nSaved on close');
  const reopened = await open(shell, spaces[0].canvasId);
  assert.equal(
    await reopened.evaluate(async () => {
      const { default: store } = await import('/src/store/canvasStore.ts');
      return store
        .getState()
        .nodes.some((node) => node.id === 'tabs-smoke-note');
    }),
    true,
  );
  for (const space of spaces.slice(2)) await open(shell, space.canvasId);
  state = await shell.evaluate(() => window.electronBridge.tabs.getState());
  assert.equal(state.tabs.length, 6);
  const metrics = await electron.evaluate(({ app }) =>
    app.getAppMetrics().map((metric) => ({
      type: metric.type,
      workingSetKB: metric.memory.workingSetSize,
    })),
  );
  if (process.env.HUABU_TABS_SCREENSHOT) {
    const active = await content(spaces[4].canvasId);
    await active.screenshot({
      path: process.env.HUABU_TABS_SCREENSHOT.replace(/\.png$/, '-content.png'),
    });
    const png = await electron.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((entry) =>
        entry.webContents.getURL().includes('/_desktop'),
      );
      return Array.from((await win.capturePage()).toPNG());
    });
    writeFileSync(process.env.HUABU_TABS_SCREENSHOT, Buffer.from(png));
  }
  assert.deepEqual(
    await electron.evaluate(() => globalThis.tabsSmokeUnexpectedErrors),
    [],
    'Unexpected native errors before restart must fail the smoke test',
  );
  await closeElectron();
  shell = await launch();
  const restored = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  assert.deepEqual(
    restored.tabs.filter((tab) => tab.canvasId).map((tab) => tab.title),
    state.tabs.filter((tab) => tab.canvasId).map((tab) => tab.title),
    'All restored Tabs must retain their names before lazy pages are opened',
  );
  assert.deepEqual(
    restored.tabs.map((tab) => tab.canvasId),
    state.tabs.map((tab) => tab.canvasId),
  );
  assert.equal(
    restored.tabs.find((tab) => tab.id === restored.activeId).canvasId,
    spaces[4].canvasId,
  );
  const restoredSpace = await content(spaces[4].canvasId);
  assert.deepEqual(
    await restoredSpace.evaluate(async () => {
      const { useChatPreferencesStore } =
        await import('/src/store/chatPreferencesStore.ts');
      const { i18n } = await import('/src/i18n/index.ts');
      const { getDefaultAgentBinding } =
        await import('/src/store/acpProfilesStore.ts');
      const { useToolStore } = await import('/src/store/toolStore.ts');
      return {
        recentTurnCount: useChatPreferencesStore.getState().recentTurnCount,
        mouseTool: useToolStore.getState().mouseToolPreference,
        binding: getDefaultAgentBinding(),
        language: i18n.language,
        replica: localStorage.getItem('huabu-chat-preferences'),
      };
    }),
    {
      recentTurnCount: 7,
      mouseTool: 'pan',
      binding: { kind: 'internal' },
      language: 'en',
      replica: null,
    },
    'Restart must hydrate in-memory preferences from main, without renderer replicas',
  );
  const loaded = await electron.evaluate(
    ({ webContents }) =>
      webContents
        .getAllWebContents()
        .filter((entry) => entry.getURL().includes('/canvas/')).length,
  );
  assert.equal(loaded, 1, 'Restoration must load only the active Space');
  await closeElectron();
  const legacySessionPath = join(userData, 'desktop-tabs.json');
  const legacySessions = JSON.parse(readFileSync(legacySessionPath, 'utf8'));
  for (const session of Object.values(legacySessions)) {
    if (
      session &&
      typeof session === 'object' &&
      Array.isArray(session.canvasIds)
    )
      delete session.titles;
  }
  writeFileSync(legacySessionPath, JSON.stringify(legacySessions));
  shell = await launch();
  await waitFor(async () => {
    const snapshot = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return (
      JSON.stringify(
        snapshot.tabs.filter((tab) => tab.canvasId).map((tab) => tab.title),
      ) ===
      JSON.stringify(
        state.tabs.filter((tab) => tab.canvasId).map((tab) => tab.title),
      )
    );
  }, 'recovering all legacy Tab names from Home without opening lazy Spaces');
  assert.equal(
    await electron.evaluate(
      ({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((entry) => entry.getURL().includes('/canvas/')).length,
    ),
    1,
    'Legacy title recovery must retain lazy Space loading',
  );
  await shell.evaluate(() =>
    window.electronBridge.tabs.open({ canvasId: null }),
  );
  const restoredHome = await waitFor(
    () =>
      electron
        .context()
        .pages()
        .find((page) => page.url().includes('/spaces')),
    'returning to Home',
  );
  const restoredSwitcherLabel = await restoredHome.evaluate(async () => {
    const { i18n } = await import('/src/i18n/index.ts');
    return i18n.t('workspace.switcher');
  });
  await shell
    .getByRole('button', { name: restoredSwitcherLabel, exact: true })
    .click();
  await restoredHome.locator('a[role="menuitem"][href="/setup"]').click();
  await restoredHome.waitForURL('**/setup');
  await restoredHome
    .locator('input[type="text"]')
    .waitFor({ state: 'visible' });
  const beforeSelection = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  assert.equal(
    beforeSelection.workspaceId,
    restored.workspaceId,
    'Opening the Home switch page must not activate another Workspace',
  );
  assert.deepEqual(
    beforeSelection.tabs.map((tab) => tab.canvasId),
    restored.tabs.map((tab) => tab.canvasId),
    'Opening the Home switch page must retain the existing Space Tabs',
  );
  await shell
    .getByRole('button', { name: restoredSwitcherLabel, exact: true })
    .click();
  await restoredHome
    .getByRole('menuitem')
    .filter({ hasText: nextWorkspace })
    .click();
  const switched = await waitFor(async () => {
    const state = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return state.workspaceId &&
      state.workspaceId !== restored.workspaceId &&
      !state.busy
      ? state
      : null;
  }, 'switching Workspace through the dropdown');
  assert.equal(
    switched.tabs.length,
    1,
    'Workspace activation must remove old Space pages',
  );
  assert.notEqual(switched.workspaceId, restored.workspaceId);
  await restoredHome.waitForURL('**/spaces');
  assert.deepEqual(
    await electron.evaluate(() => globalThis.tabsSmokeUnexpectedErrors),
    [],
    'Unexpected native errors must fail the smoke test rather than block it',
  );
  const shutdownSpace = await request('/canvas', 'POST', {
    title: 'Shutdown recovery',
  });
  await open(shell, shutdownSpace.canvasId);
  const transition = await restoredHome.evaluate(() =>
    window.electronBridge.tabs.beginWorkspaceChange(),
  );
  assert.equal(transition.ok, true);
  assert.equal(
    (await shell.evaluate(() => window.electronBridge.tabs.getState())).busy,
    true,
  );
  await electron.evaluate(({ webContents }) => {
    const home = webContents
      .getAllWebContents()
      .find((contents) => contents.getURL().endsWith('/spaces'));
    if (!home) throw new Error('Missing Home transition owner');
    home.forcefullyCrashRenderer();
  });
  await waitFor(async () => {
    const state = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return !state.busy && state.tabs.find((tab) => tab.id === 'home')?.error;
  }, 'releasing the abandoned Workspace transition');
  const abandoned = await shell.evaluate(() =>
    window.electronBridge.tabs.getState(),
  );
  assert.equal(abandoned.workspaceId, null);
  assert.deepEqual(
    abandoned.tabs.map((tab) => tab.canvasId),
    [null],
  );
  assert.equal(
    (
      await electron.evaluate(() =>
        globalThis.tabsSmokeUnexpectedErrors.splice(0),
      )
    ).length,
    1,
  );
  const reloaded = await shell.evaluate(() =>
    window.electronBridge.tabs.reload('home'),
  );
  assert.equal(reloaded.ok, true);
  await waitFor(async () => {
    const state = await shell.evaluate(() =>
      window.electronBridge.tabs.getState(),
    );
    return (
      !state.busy &&
      state.workspaceId === switched.workspaceId &&
      state.tabs.some((tab) => tab.canvasId === shutdownSpace.canvasId)
    );
  }, 'confirming Server identity and restoring saved Tabs after Home recovery');
  console.log(
    'Home recovered an abandoned Workspace transition without guessing identity',
  );
  let healthy = await open(shell, shutdownSpace.canvasId);
  await healthy.evaluate(async () => {
    const { writeApplicationPreference } =
      await import('/src/utils/desktopStorage.ts');
    writeApplicationPreference('huabu.minimapEnabled', 'true');
  });
  const closingPreferenceSpace = await shell.evaluate(async (canvasId) => {
    const state = await window.electronBridge.tabs.getState();
    const tab = state.tabs.find((entry) => entry.canvasId === canvasId);
    if (!tab) throw new Error('Missing preference test Space');
    return window.electronBridge.tabs.close(tab.id);
  }, shutdownSpace.canvasId);
  assert.equal(closingPreferenceSpace.ok, true);
  await electron.evaluate(async ({ webContents }) => {
    const home = webContents
      .getAllWebContents()
      .find((contents) => contents.getURL().endsWith('/spaces'));
    if (!home) throw new Error('Missing recovered Home renderer');
    await home.executeJavaScript(`import('/src/utils/desktopStorage.ts').then(
      ({ writeApplicationPreference }) => writeApplicationPreference('huabu.minimapEnabled', null)
    )`);
  });
  healthy = await open(shell, shutdownSpace.canvasId);
  assert.deepEqual(
    await healthy.evaluate(async () => {
      const { default: canvas } = await import('/src/store/canvasStore.ts');
      const { readApplicationPreference } =
        await import('/src/utils/desktopStorage.ts');
      return {
        stored: readApplicationPreference('huabu.minimapEnabled'),
        enabled: canvas.getState().minimapEnabled,
        replica: localStorage.getItem('huabu.minimapEnabled'),
      };
    }),
    { stored: null, enabled: false, replica: null },
    'Reopening a closed partition must use main defaults for deleted preferences',
  );
  await healthy.evaluate(async () => {
    const { default: canvas } = await import('/src/store/canvasStore.ts');
    canvas.getState().addNode({
      id: 'tabs-smoke-shutdown-note',
      nodeType: 'note',
      data: {
        label: 'Shutdown recovery',
        content: 'Saved despite Home failure',
      },
      placementPoint: { x: 100, y: 100 },
    });
  });
  await electron.evaluate(({ webContents }) => {
    const home = webContents
      .getAllWebContents()
      .find((contents) => contents.getURL().endsWith('/spaces'));
    if (!home) throw new Error('Missing Home renderer');
    home.forcefullyCrashRenderer();
  });
  await waitFor(
    async () =>
      (
        await shell.evaluate(() => window.electronBridge.tabs.getState())
      ).tabs.find((tab) => tab.id === 'home')?.error,
    'detecting failed Home',
  );
  assert.equal(
    (
      await electron.evaluate(() =>
        globalThis.tabsSmokeUnexpectedErrors.splice(0),
      )
    ).length,
    1,
    'The intentional Home crash must produce one native failure notification',
  );
  await electron.evaluate(({ app, dialog }) => {
    globalThis.tabsSmokeShutdownDialog = null;
    dialog.showMessageBox = async (_win, options) => {
      globalThis.tabsSmokeShutdownDialog = options;
      return { response: 0, checkboxChecked: false };
    };
    app.emit('before-quit', { preventDefault() {} });
  });
  await waitFor(
    async () =>
      (await electron.evaluate(() => globalThis.tabsSmokeShutdownDialog)) &&
      !(await shell.evaluate(() => window.electronBridge.tabs.getState())).busy,
    'cancelling unavailable-Home shutdown',
  );
  await waitFor(
    () => healthy.evaluate(() => !document.body.inert),
    'resuming the healthy Space',
  );
  assert.equal(healthy.isClosed(), false);
  assert.equal(
    (
      await request(
        `/canvas/${shutdownSpace.canvasId}/nodes/tabs-smoke-shutdown-note/content`,
      )
    ).content,
    'Saved despite Home failure',
  );
  assert.deepEqual(
    await electron.evaluate(() => globalThis.tabsSmokeUnexpectedErrors),
    [],
  );
  await electron.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({
      response: 1,
      checkboxChecked: false,
    });
  });
  await closeElectron();
  console.log(
    'Unavailable Home shutdown was cancelled safely, then explicitly confirmed',
  );
  shell = await launch(true);
  const remoteHome = await waitFor(
    () =>
      electron
        .context()
        .pages()
        .find((page) => page.url().endsWith('/spaces')),
    'loading remote desktop Home',
  );
  await remoteHome.waitForFunction(() =>
    Boolean(window.electronBridge?.localAgent),
  );
  await waitFor(
    () =>
      remoteHome.evaluate(async () => {
        const state = await window.electronBridge.localAgent.getState();
        if (state.error) throw new Error(state.error);
        return Boolean(state.device);
      }),
    'reading local device identity from retained Home',
  );
  const remoteSpace = await open(shell, shutdownSpace.canvasId);
  assert.equal(
    await remoteSpace.evaluate(
      async () => (await window.electronBridge.localAgent.getState()).enabled,
    ),
    false,
    'Space Settings must have access to local Agent state',
  );
  await remoteHome.evaluate(() => {
    globalThis.tabsSmokeDeviceStates = [];
    window.electronBridge.localAgent.onState((state) =>
      globalThis.tabsSmokeDeviceStates.push(state.status),
    );
  });
  await remoteSpace.evaluate(async () => {
    globalThis.tabsSmokeDeviceStates = [];
    window.electronBridge.localAgent.onState((state) =>
      globalThis.tabsSmokeDeviceStates.push(state.status),
    );
    await window.electronBridge.localAgent.setEnabled(false);
  });
  for (const page of [remoteHome, remoteSpace]) {
    await page.waitForFunction(() =>
      globalThis.tabsSmokeDeviceStates.includes('disabled'),
    );
  }
  await closeElectron();
  console.log(
    'Remote local-Agent controls and state broadcast work from Home and Space',
  );
  console.log(
    JSON.stringify(
      {
        result: 'passed',
        spaces: 5,
        warmSwitchMs: Math.round(switchMs),
        metrics,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error('Desktop Tabs smoke failed:', error);
  console.error(logs);
  throw error;
} finally {
  try {
    await closeElectron();
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill('SIGTERM');
    }
    await Promise.all(
      children.map((child) =>
        child.exitCode === null
          ? new Promise((resolve) => child.once('exit', resolve))
          : Promise.resolve(),
      ),
    );
    rmSync(temporary, { recursive: true, force: true });
    if (userData && userData.includes(instance))
      rmSync(userData, { recursive: true, force: true });
  }
}
