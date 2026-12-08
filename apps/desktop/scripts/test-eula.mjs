// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/* global window */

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
  const canonical = await readFile(
    join(desktop, 'packaging', 'EULA.txt'),
    'utf8',
  );
  assert.equal(await page.locator('pre').textContent(), canonical);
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
  await page.getByRole('button', { name: 'I Agree', exact: true }).click();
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
  await page.getByRole('button', { name: 'I Agree', exact: true }).click();
  assert.equal(
    await electron.evaluate(() => globalThis.eulaTest.result()),
    true,
  );
  const renewed = await readFile(recordPath, 'utf8');
  assert.notEqual(renewed, accepted);

  page = await prompt(true);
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
