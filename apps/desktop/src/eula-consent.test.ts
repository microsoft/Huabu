// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { EULA_VERSION, requireEulaAcceptance } from './eula-consent';

const directories: string[] = [];
async function setup() {
  const userData = await mkdtemp(join(tmpdir(), 'huabu-eula-'));
  directories.push(userData);
  return {
    isPackaged: true,
    userData,
    requestAcceptance: vi.fn(async () => true),
  };
}
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
});

describe('packaged EULA acceptance', () => {
  it('skips consent and disk writes for source-run applications', async () => {
    const options = await setup();
    expect(await requireEulaAcceptance({ ...options, isPackaged: false })).toBe(
      true,
    );
    expect(options.requestAcceptance).not.toHaveBeenCalled();
    await expect(
      readFile(join(options.userData, 'eula-acceptance.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('persists main-owned version and timestamp only after explicit acceptance and reuses them on restart', async () => {
    const options = await setup();
    expect(await requireEulaAcceptance(options)).toBe(true);
    const record = JSON.parse(
      await readFile(join(options.userData, 'eula-acceptance.json'), 'utf8'),
    );
    expect(record.eulaVersion).toBe(EULA_VERSION);
    expect(Number.isFinite(Date.parse(record.acceptedAt))).toBe(true);
    expect(await requireEulaAcceptance(options)).toBe(true);
    expect(options.requestAcceptance).toHaveBeenCalledTimes(1);
  });
  it('does not save acceptance on decline or window close', async () => {
    const options = await setup();
    options.requestAcceptance.mockResolvedValue(false);
    expect(await requireEulaAcceptance(options)).toBe(false);
    await expect(
      readFile(join(options.userData, 'eula-acceptance.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it.each([
    JSON.stringify({
      eulaVersion: 'older',
      acceptedAt: new Date().toISOString(),
    }),
    JSON.stringify({ eulaVersion: EULA_VERSION, acceptedAt: 'not-a-date' }),
    '{broken',
  ])(
    'requires renewed consent for an outdated or invalid record: %s',
    async (saved) => {
      const options = await setup();
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await writeFile(join(options.userData, 'eula-acceptance.json'), saved);
      expect(await requireEulaAcceptance(options)).toBe(true);
      expect(options.requestAcceptance).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalled();
    },
  );
  it('fails closed on unreadable acceptance state', async () => {
    const options = await setup();
    await mkdir(join(options.userData, 'eula-acceptance.json'));
    await expect(requireEulaAcceptance(options)).rejects.toThrow();
    expect(options.requestAcceptance).not.toHaveBeenCalled();
  });
  it('does not report success when the accepted record cannot be persisted', async () => {
    const options = await setup();
    await mkdir(join(options.userData, 'eula-acceptance.json.tmp'));
    await expect(requireEulaAcceptance(options)).rejects.toThrow();
    await expect(
      readFile(join(options.userData, 'eula-acceptance.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
