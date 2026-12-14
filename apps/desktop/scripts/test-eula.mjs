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
// A window standing in for the app: one button underneath the agreement,
// counting the clicks that reach it.
const underneath = `data:text/html,${encodeURIComponent(
  '<title>app</title><body style="margin:0"><button id="under" style="position:fixed;inset:36px 0 0 0;width:100%" onclick="window.clicks=(window.clicks||0)+1">app</button>',
)}`;
await writeFile(
  harness,
  `
const { app, BrowserWindow } = require('electron');
const { readEulaAcceptance, recordEulaAcceptance } = require(${JSON.stringify(consentModule)});
const { showEula } = require(${JSON.stringify(overlayModule)});
app.setPath('userData', ${JSON.stringify(userData)});
app.setAppPath(${JSON.stringify(desktop)});
app.on('window-all-closed', () => {});
let window;
let outcome;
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
    outcome = showEula(window, mode, { get: () => language, set: (value) => { language = value; } })
      .then(async (result) => {
        if (result === 'agree') await recordEulaAcceptance(app.getPath('userData'));
        return result;
      });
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
  const clicks = (app) => app.evaluate(() => window.clicks ?? 0);
  // A real pointer press on the window, wherever it lands.
  const press = async (app, x, y) => {
    await app.mouse.click(x, y);
    await app.waitForTimeout(100);
  };

  const recordPath = join(userData, 'eula-acceptance.json');
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.acceptance()),
    'missing',
  );
  let app = await openApp();
  await press(app, 100, 700);
  assert.equal(await clicks(app), 1, 'The stand-in app must take clicks.');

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
  // Nothing underneath can be reached, beside the dialog or on the strip.
  await press(app, 100, 700);
  await press(app, 640, 18);
  assert.equal(
    await clicks(app),
    1,
    'The app must be out of reach while the agreement waits.',
  );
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
  await page.getByRole('button', { name: '不同意并退出', exact: true }).click();
  assert.equal(await outcome(), 'decline');
  await assert.rejects(readFile(recordPath));
  await press(app, 100, 700);
  assert.equal(await clicks(app), 2, 'The app is back once it is gone.');

  // Closing the window answers nothing.
  page = await ask('accept');
  await electron.evaluate(() => globalThis.eulaTest.close());
  assert.equal(await outcome(), 'window-closed');
  await assert.rejects(readFile(recordPath));

  // Agreeing is recorded, and found on the next start.
  app = await openApp();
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
  await page.keyboard.press('Escape');
  assert.equal(await outcome(), 'close');
  assert.equal(await readFile(recordPath, 'utf8'), renewed);
  console.log(
    'EULA Electron smoke passed: dialog over the app, full text, isolation, app out of reach, language, decline, window close, agree, restart, version change, read-only viewer.',
  );
} finally {
  if (electron) await electron.close();
  await rm(temporary, { recursive: true, force: true });
}
