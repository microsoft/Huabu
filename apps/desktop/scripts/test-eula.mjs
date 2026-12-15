// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/* global window, document, getComputedStyle */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const desktopRequire = createRequire(
  new URL('../package.json', import.meta.url),
);
const webRequire = createRequire(
  new URL('../../web/package.json', import.meta.url),
);
const { _electron } = webRequire('@playwright/test');
const temporary = await mkdtemp(join(tmpdir(), 'huabu-eula-smoke-'));
const userData = join(temporary, 'user-data');
const harness = join(temporary, 'main.cjs');
const consentModule = join(desktop, 'dist', 'eula-consent.js');
const overlayModule = join(desktop, 'dist', 'eula-overlay.js');
// A window standing in for the app underneath the agreement.
const underneath = `data:text/html,${encodeURIComponent(
  '<title>app</title><body style="margin:0"><button id="under">app</button>',
)}`;
await writeFile(
  harness,
  `
const { app, BrowserWindow, WebContentsView } = require('electron');
const { readEulaAcceptance, recordEulaAcceptance } = require(${JSON.stringify(consentModule)});
const { showEula, raiseEula, dismissEula } = require(${JSON.stringify(overlayModule)});
app.setPath('userData', ${JSON.stringify(userData)});
app.setAppPath(${JSON.stringify(desktop)});
app.on('window-all-closed', () => {});
let window;
let outcome;
let declined = 0;
let language = null;
globalThis.eulaTest = {
  async open() {
    window = new BrowserWindow({ width: 1280, height: 800, show: process.env.HUABU_EULA_SHOW === '1' });
    await window.loadURL(${JSON.stringify(underneath)});
  },
  close() { window.close(); },
  acceptance: () => readEulaAcceptance({ isPackaged: true, userData: app.getPath('userData') }),
  // What the app does at startup: ask when the record calls for it, and
  // record an agreement itself.
  ask(mode) {
    declined = 0;
    outcome = showEula(
      window,
      mode,
      { get: () => language, set: (value) => { language = value; } },
      {
        agree: () => recordEulaAcceptance(app.getPath('userData')),
        decline: () => { declined += 1; },
      },
    );
  },
  declined: () => declined,
  // What Close (Cmd+W) does while an agreement is only being read.
  dismiss() { dismissEula(window); },
  // Where the agreement's view sits: last among the window's views means
  // above them all, and its bounds are the whole content area.
  stacking() {
    const { children } = window.contentView;
    const top = children[children.length - 1];
    const { width, height } = window.getContentBounds();
    const bounds = top?.getBounds();
    return {
      top: Boolean(top?.webContents?.getURL().endsWith('/eula.html')),
      covers: Boolean(bounds) && bounds.x === 0 && bounds.y === 0 && bounds.width === width && bounds.height === height,
      views: children.length,
      focused: Boolean(top?.webContents?.isFocused()),
    };
  },
  // What a Tab or preview opening underneath does: add a view, then put the
  // agreement back, as the app's own view management does.
  addViewUnderneath() {
    const view = new WebContentsView();
    window.contentView.addChildView(view);
    raiseEula(window);
    view.webContents.focus();
  },
  outcome: () => outcome,
  language: () => language,
};
`,
);
const environment = { ...process.env };
delete environment.ELECTRON_RUN_AS_NODE;
let electron;
try {
  electron = await _electron.launch({
    executablePath: desktopRequire('electron'),
    args: [harness],
    env: environment,
  });
  electron.context().setDefaultTimeout(15_000);
  const outcome = () => electron.evaluate(() => globalThis.eulaTest.outcome());
  const openApp = async () => {
    const opened = electron.waitForEvent('window');
    await electron.evaluate(() => globalThis.eulaTest.open());
    const page = await opened;
    await page.locator('#under').waitFor();
    return page;
  };
  const ask = async (mode) => {
    const opened = electron.waitForEvent('window');
    await electron.evaluate(
      (_electron, mode) => globalThis.eulaTest.ask(mode),
      mode,
    );
    const page = await opened;
    await page.getByRole('dialog').waitFor();
    return page;
  };
  const recordPath = join(userData, 'eula-acceptance.json');
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.acceptance()),
    'missing',
  );
  await openApp();

  // A new install: the agreement, as a dialog over the app.
  let page = await ask('accept');
  const dialog = await page.getByRole('dialog').boundingBox();
  const viewport = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  assert.equal(dialog.width, 520);
  assert.equal(dialog.height, 400);
  assert.ok(
    Math.abs(dialog.x + dialog.width / 2 - viewport.width / 2) < 1,
    'The dialog must be centred in the window.',
  );
  assert.ok(
    Math.abs(dialog.y + dialog.height / 2 - (36 + (viewport.height - 36) / 2)) <
      1,
    'The dialog must be centred below the title strip.',
  );
  assert.equal(
    await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
    'rgba(0, 0, 0, 0)',
    'The app must show through around the dialog.',
  );
  const canonical = await readFile(
    join(desktop, 'packaging', 'EULA.txt'),
    'utf8',
  );
  assert.deepEqual(
    await page.locator('article > *').allTextContents(),
    canonical.trim().split(/\r?\n\s*\r?\n/),
  );
  assert.deepEqual(
    await page.evaluate(() => ({
      node: typeof window.require,
      generalBridge: typeof window.electronBridge,
    })),
    { node: 'undefined', generalBridge: 'undefined' },
  );
  // It is above every other view and covers the whole window, title strip
  // included, and stays so when a view is added underneath. (Whether native
  // clicks are stopped follows from that; this script cannot press natively,
  // since Playwright's pointer goes straight to a page.)
  const stacking = () =>
    electron.evaluate(() => globalThis.eulaTest.stacking());
  assert.deepEqual(
    { top: (await stacking()).top, covers: (await stacking()).covers },
    { top: true, covers: true },
  );
  await electron.evaluate(() => globalThis.eulaTest.addViewUnderneath());
  const after = await stacking();
  assert.equal(after.views, 2);
  assert.equal(after.top, true, 'A view added later must not end up above.');
  // Escape does not dismiss it.
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 1);
  // The language chosen here is the app's.
  await page.locator('button[aria-haspopup="menu"]').click();
  await page.getByRole('menuitemradio', { name: '简体中文' }).click();
  await page.getByRole('heading', { name: '用户协议', exact: true }).waitFor();
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.language()),
    'zh-CN',
  );
  // Declining asks the app to quit and leaves the dialog where it is, so a
  // quit that does not happen leaves nothing within reach.
  await page.getByRole('button', { name: '不同意并退出', exact: true }).click();
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.declined()),
    1,
  );
  assert.equal((await stacking()).top, true);
  await assert.rejects(readFile(recordPath));

  // Closing the window answers nothing.
  await electron.evaluate(() => globalThis.eulaTest.close());
  assert.equal(await outcome(), 'window-closed');
  await assert.rejects(readFile(recordPath));

  // Agreeing is recorded, and found on the next start.
  await openApp();
  page = await ask('accept');
  await page.getByRole('button', { name: '同意并继续', exact: true }).click();
  assert.equal(await outcome(), 'agree');
  const accepted = await readFile(recordPath, 'utf8');
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.acceptance()),
    'accepted',
  );

  // A changed agreement asks again, saying so, without the language choice.
  await writeFile(
    recordPath,
    JSON.stringify({
      eulaVersion: 'older',
      acceptedAt: new Date().toISOString(),
    }),
  );
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.acceptance()),
    'outdated',
  );
  page = await ask('updated');
  await page
    .getByRole('heading', { name: '用户协议已更新', exact: true })
    .waitFor();
  assert.equal(await page.locator('button[aria-haspopup="menu"]').count(), 0);
  await page.getByRole('button', { name: '同意', exact: true }).click();
  assert.equal(await outcome(), 'agree');
  const renewed = await readFile(recordPath, 'utf8');
  assert.notEqual(renewed, accepted);

  // Close (Cmd+W) leaves an agreement that has to be answered where it is,
  // and closes one that is only being read.
  page = await ask('updated');
  await electron.evaluate(() => globalThis.eulaTest.dismiss());
  assert.equal((await stacking()).top, true);
  await electron.evaluate(() => globalThis.eulaTest.close());
  assert.equal(await outcome(), 'window-closed');
  await openApp();
  await ask('view');
  await electron.evaluate(() => globalThis.eulaTest.dismiss());
  assert.equal(await outcome(), 'close');
  assert.equal(await readFile(recordPath, 'utf8'), renewed);

  // Opened to be read: it only closes, and cannot be answered.
  page = await ask('view');
  const rejected = await page.evaluate(async () => {
    try {
      await window.huabuEula.respond('agree');
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(rejected, true);
  // The page goes with the key press, which Playwright reports as an error.
  await page.keyboard.press('Escape').catch(() => {});
  assert.equal(await outcome(), 'close');
  assert.equal(await readFile(recordPath, 'utf8'), renewed);
  console.log(
    'EULA Electron smoke passed: dialog over the app, full text, isolation, stacking, language, decline, window close, agree, restart, version change, read-only viewer.',
  );
} finally {
  if (electron) await electron.close();
  await rm(temporary, { recursive: true, force: true });
}
