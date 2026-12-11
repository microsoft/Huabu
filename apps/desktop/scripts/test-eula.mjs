// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/* global window, getComputedStyle */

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
const windowModule = join(desktop, 'dist', 'eula-window.js');
await writeFile(
  harness,
  `
const { app } = require('electron');
const { requireEulaAcceptance } = require(${JSON.stringify(consentModule)});
const { showEula } = require(${JSON.stringify(windowModule)});
app.setPath('userData', ${JSON.stringify(userData)});
app.setAppPath(${JSON.stringify(desktop)});
app.on('window-all-closed', () => {});
let result;
globalThis.eulaTest = {
  request() {
    result = requireEulaAcceptance({
      isPackaged: true, userData: app.getPath('userData'),
      requestAcceptance: () => showEula(true)
    });
  },
  view() { result = showEula(false); },
  result() { return result; }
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
  const prompt = async (viewer = false) => {
    const opened = electron.waitForEvent('window');
    await electron.evaluate((_electron, viewer) => {
      if (viewer) globalThis.eulaTest.view();
      else globalThis.eulaTest.request();
    }, viewer);
    const page = await opened;
    await page
      .getByRole('heading', { name: 'Huabu End-User License Agreement' })
      .waitFor();
    return page;
  };
  let page = await prompt();
  const dialog = await page.getByRole('dialog').boundingBox();
  const viewport = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  assert.ok(Math.abs(dialog.x) < 1, 'The agreement must reach the left edge.');
  assert.ok(
    Math.abs(dialog.x + dialog.width - viewport.width) < 1,
    'The agreement must reach the right edge.',
  );
  assert.ok(
    Math.abs(dialog.y + dialog.height - viewport.height) < 1,
    'The agreement must reach the bottom edge.',
  );
  if (process.platform === 'win32') {
    const chrome = await page.locator('header').boundingBox();
    const overlayHeight = await page.evaluate(
      () => window.navigator.windowControlsOverlay.getTitlebarAreaRect().height,
    );
    assert.ok(chrome.height > 0);
    assert.equal(chrome.height, overlayHeight);
    assert.ok(Math.abs(dialog.y - chrome.y - chrome.height) < 1);
    const rail = await page.locator('aside').boundingBox();
    const railCaption = await page.locator('header > div').boundingBox();
    assert.equal(railCaption.x, rail.x);
    assert.equal(railCaption.width, rail.width);
    assert.equal(railCaption.y + railCaption.height, rail.y);
    assert.deepEqual(
      await page.locator('header > div, aside').evaluateAll((elements) =>
        elements.map((element) => {
          const style = getComputedStyle(element);
          return {
            background: style.backgroundColor,
            border: style.borderRightColor,
            borderWidth: style.borderRightWidth,
          };
        }),
      ),
      Array(2).fill(
        await page.locator('aside').evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            background: style.backgroundColor,
            border: style.borderRightColor,
            borderWidth: style.borderRightWidth,
          };
        }),
      ),
    );
    assert.equal(
      await page
        .locator('header')
        .evaluate((element) => getComputedStyle(element).webkitAppRegion),
      'drag',
    );
  } else {
    assert.ok(Math.abs(dialog.y) < 1, 'The agreement must reach the top edge.');
  }
  const canonical = await readFile(
    join(desktop, 'packaging', 'EULA.txt'),
    'utf8',
  );
  const displayedParagraphs = await page
    .getByRole('region', { name: 'Full license agreement' })
    .locator('article > *')
    .allTextContents();
  assert.deepEqual(
    displayedParagraphs,
    canonical.trim().split(/\r?\n\s*\r?\n/),
  );
  const isolated = await page.evaluate(() => ({
    node: typeof window.require,
    generalBridge: typeof window.electronBridge,
  }));
  assert.deepEqual(isolated, { node: 'undefined', generalBridge: 'undefined' });
  await page.getByRole('button', { name: 'Decline', exact: true }).click();
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.result()),
    false,
  );
  await assert.rejects(readFile(join(userData, 'eula-acceptance.json')));

  page = await prompt();
  await page.close();
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.result()),
    false,
  );

  page = await prompt();
  await page.getByRole('button', { name: 'Agree', exact: true }).click();
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.result()),
    true,
  );
  const recordPath = join(userData, 'eula-acceptance.json');
  const accepted = await readFile(recordPath, 'utf8');
  await electron.evaluate(() => globalThis.eulaTest.request());
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.result()),
    true,
  );
  assert.equal(
    electron.windows().filter((window) => !window.isClosed()).length,
    0,
  );

  await writeFile(
    recordPath,
    JSON.stringify({
      eulaVersion: 'older',
      acceptedAt: new Date().toISOString(),
    }),
  );
  page = await prompt();
  await page.getByRole('button', { name: 'Agree', exact: true }).click();
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.result()),
    true,
  );
  const renewed = await readFile(recordPath, 'utf8');
  assert.notEqual(renewed, accepted);

  page = await prompt(true);
  const closeGaps = await page
    .getByRole('button', { name: 'Close', exact: true })
    .evaluate((button) => {
      const footer = button.closest('footer');
      const style = getComputedStyle(footer);
      const outer = footer.getBoundingClientRect();
      const inner = button.getBoundingClientRect();
      return {
        right: outer.right - parseFloat(style.paddingRight) - inner.right,
        bottom: outer.bottom - parseFloat(style.paddingBottom) - inner.bottom,
      };
    });
  assert.ok(
    Math.abs(closeGaps.right) < 1,
    'Close must align to the right inset.',
  );
  assert.ok(
    Math.abs(closeGaps.bottom) < 1,
    'Close must align to the bottom inset.',
  );
  const rejected = await page.evaluate(async () => {
    try {
      await window.huabuEula.respond('agree');
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(rejected, true);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await electron.evaluate(() => globalThis.eulaTest.result());
  assert.equal(await readFile(recordPath, 'utf8'), renewed);
  console.log(
    'EULA Electron smoke passed: full text, isolation, decline, close, agree, restart, version change, read-only viewer.',
  );
} finally {
  if (electron) await electron.close();
  await rm(temporary, { recursive: true, force: true });
}
