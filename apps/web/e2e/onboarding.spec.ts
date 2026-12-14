// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test, type Page } from '@playwright/test';

import en from '../src/i18n/resources/en/common.json' with { type: 'json' };

/**
 * The first-run guide, shown in place of the app on a new install. The
 * suite's backend always has a Workspace and finds whatever Agents the
 * machine running it has, so the Workspace and Agent endpoints are answered
 * here; everything after the guide runs against the real backend.
 *
 * Every folder named here exists only in these answers. Nothing is opened on
 * the machine running the suite.
 */

const SUGGESTED = '/tmp/huabu-e2e-guide/Huabu';
const capabilities = { canChangeWorkspace: true, nativePicker: false };
const unconfigured = {
  mode: 'free',
  configured: false,
  workspaceId: null,
  path: null,
  name: null,
  suggestedPath: SUGGESTED,
  capabilities,
};
const configured = (path: string) => ({
  mode: 'free',
  configured: true,
  workspaceId: '11111111-1111-4111-8111-111111111111',
  path,
  name: 'Huabu',
  capabilities,
});

/** Answer the Workspace endpoints as a Server with no Workspace would. */
async function withoutWorkspace(page: Page) {
  const server = {
    opened: null as string | null,
    /** The `code` the next attempt to open a folder fails with. */
    failWith: null as string | null,
    attempts: [] as string[],
    /** The names of the Agents that are ready. */
    agents: [] as string[],
  };
  await page.route('**/api/workspace', async (route) => {
    if (route.request().method() !== 'PUT')
      return route.fulfill({
        json: server.opened ? configured(server.opened) : unconfigured,
      });
    const { path } = route.request().postDataJSON() as { path: string };
    server.attempts.push(path);
    if (server.failWith)
      return route.fulfill({
        status: 400,
        json: {
          message: `EACCES: permission denied, mkdir '${path}'`,
          code: server.failWith,
        },
      });
    server.opened = path;
    return route.fulfill({ json: configured(path) });
  });
  await page.route('**/api/workspaces', (route) =>
    route.fulfill({
      json: server.opened
        ? [
            {
              workspaceId: configured(server.opened).workspaceId,
              name: 'Huabu',
              path: server.opened,
              active: true,
            },
          ]
        : [],
    }),
  );
  // Which Agents the Server can reach; none unless a test says otherwise.
  await page.route('**/api/acp/profiles', (route) =>
    route.fulfill({
      json: {
        profiles: server.agents.map((alias, index) => ({
          id: `agent-${index}`,
          alias,
        })),
        selectableProfileIds: server.agents.map((_, index) => `agent-${index}`),
        connectedDevices: [],
        agentlet: null,
      },
    }),
  );
  return server;
}

test('the first launch asks where to keep the work, then shows the Agents', async ({
  page,
}, testInfo) => {
  const server = await withoutWorkspace(page);
  server.agents = ['Claude Agent', 'Codex'];
  await page.goto('/');

  await expect(
    page.getByRole('heading', { name: en.onboarding.homeFolderTitle }),
  ).toBeVisible();
  // The guide is a dialog over the app, and what lies behind it is out of reach.
  await expect(
    page.getByRole('dialog', { name: en.onboarding.homeFolderTitle }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: en.canvasList.title, exact: true }),
  ).toHaveCount(0);
  const folder = page.getByRole('textbox', { name: en.workspace.folder });
  await expect(folder).toHaveValue(SUGGESTED);
  await expect(folder).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('step-1.png') });

  await page
    .getByRole('button', { name: en.onboarding.continue, exact: true })
    .click();
  expect(server.attempts).toEqual([SUGGESTED]);

  // The second step lists what is ready; it is not a choice.
  await expect(
    page.getByRole('heading', { name: en.onboarding.agentTitle }),
  ).toBeVisible();
  const agents = page.getByRole('list', { name: en.onboarding.agentTitle });
  await expect(agents.getByRole('listitem')).toHaveText([
    new RegExp(`Claude Agent.*${en.onboarding.agentReady}`),
    new RegExp(`Codex.*${en.onboarding.agentReady}`),
  ]);
  await page.screenshot({ path: testInfo.outputPath('step-2.png') });

  // The finished step is the way back, with the folder as it was left.
  await page
    .getByRole('button', {
      name: en.onboarding.backToStep.replace('{{step}}', en.workspace.folder),
    })
    .click();
  await expect(folder).toHaveValue(SUGGESTED);
  await page
    .getByRole('button', { name: en.onboarding.continue, exact: true })
    .click();
  expect(server.attempts).toEqual([SUGGESTED]);

  await page
    .getByRole('button', { name: en.onboarding.start, exact: true })
    .click();
  await expect(page).toHaveURL(/\/spaces$/);
  await expect(
    page.getByRole('heading', { name: en.canvasList.title, exact: true }),
  ).toBeVisible();

  // Gone through once, the guide does not come back on the next launch.
  await page.reload();
  await expect(
    page.getByRole('heading', { name: en.canvasList.title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: en.onboarding.homeFolderTitle }),
  ).toHaveCount(0);
});

test('with no Agent the second step can be left for later, and Help opens the guide again', async ({
  page,
}, testInfo) => {
  await withoutWorkspace(page);
  await page.goto('/');
  await page
    .getByRole('button', { name: en.onboarding.continue, exact: true })
    .click();
  await expect(page.getByText(en.onboarding.noAgentFound)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('step-2-none.png') });
  await page
    .getByRole('button', { name: en.onboarding.later, exact: true })
    .click();
  await expect(page).toHaveURL(/\/spaces$/);

  await page.getByRole('button', { name: en.navigation.appMenu }).click();
  await page
    .getByRole('menuitem', { name: en.onboarding.reopen, exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: en.onboarding.homeFolderTitle }),
  ).toBeVisible();
  // Opened again it can simply be closed.
  await page.getByRole('button', { name: en.actions.close }).click();
  await expect(
    page.getByRole('heading', { name: en.canvasList.title, exact: true }),
  ).toBeVisible();
});

test('someone who used Huabu before the guide existed never sees it', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/spaces$/);
  await expect(
    page.getByRole('heading', { name: en.canvasList.title, exact: true }),
  ).toBeVisible();
});

test('the language can be changed on the first screen', async ({ page }) => {
  await withoutWorkspace(page);
  await page.goto('/');
  await page.getByRole('button', { name: en.settings.language }).click();
  await page.getByRole('menuitemradio', { name: '简体中文' }).click();
  await expect(page.getByRole('dialog').getByRole('heading')).not.toHaveText(
    en.onboarding.homeFolderTitle,
  );
  await page.reload();
  await expect(page.getByRole('dialog').getByRole('heading')).not.toHaveText(
    en.onboarding.homeFolderTitle,
  );
});

test('a folder that cannot be opened is explained once, and what was typed stays', async ({
  page,
}, testInfo) => {
  const server = await withoutWorkspace(page);
  server.failWith = 'WORKSPACE_PATH_NOT_WRITABLE';
  await page.goto('/');
  const folder = page.getByRole('textbox', { name: en.workspace.folder });
  await folder.fill('/tmp/huabu-e2e-guide/locked');
  await folder.press('Enter');

  // The reason is the app's own, said under the field and nowhere else.
  await expect(page.getByRole('alert')).toHaveText(
    en.workspace.pathNotWritable,
  );
  await expect(page.getByText(en.workspace.pathNotWritable)).toHaveCount(1);
  await expect(page.getByText(/EACCES/)).toHaveCount(0);
  await expect(folder).toHaveValue('/tmp/huabu-e2e-guide/locked');
  await expect(folder).toHaveAttribute('aria-invalid', 'true');
  await page.screenshot({ path: testInfo.outputPath('step-1-failed.png') });

  // The same folder can be tried again; another one is a fresh attempt.
  const retry = page.getByRole('button', {
    name: en.onboarding.retry,
    exact: true,
  });
  await expect(retry).toBeVisible();
  await folder.fill('/tmp/huabu-e2e-guide/Notes');
  await expect(retry).toHaveCount(0);
  server.failWith = null;
  await page
    .getByRole('button', { name: en.onboarding.continue, exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: en.onboarding.agentTitle }),
  ).toBeVisible();
  expect(server.attempts).toEqual([
    '/tmp/huabu-e2e-guide/locked',
    '/tmp/huabu-e2e-guide/Notes',
  ]);
});

test('the removed folder chooser page opens the guide, then the Space list', async ({
  page,
}) => {
  await withoutWorkspace(page);
  await page.goto('/setup');
  await expect(
    page.getByRole('heading', { name: en.onboarding.homeFolderTitle }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: en.onboarding.continue, exact: true })
    .click();
  await page
    .getByRole('button', { name: en.onboarding.later, exact: true })
    .click();
  await expect(page).toHaveURL(/\/spaces$/);
});
