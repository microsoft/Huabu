// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  EULA_VERSION,
  readEulaAcceptance,
  recordEulaAcceptance,
} from './eula-consent';

const directories: string[] = [];
async function setup() {
  const userData = await mkdtemp(join(tmpdir(), 'huabu-eula-'));
  directories.push(userData);
  return { isPackaged: true, userData };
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
  it('has no gate, and reads nothing, for source-run applications', async () => {
    const options = await setup();
    await mkdir(join(options.userData, 'eula-acceptance.json'));
    expect(await readEulaAcceptance({ ...options, isPackaged: false })).toBe(
      'accepted',
    );
  });
  it('is missing on a new install, and writes nothing by being read', async () => {
    const options = await setup();
    expect(await readEulaAcceptance(options)).toBe('missing');
    await expect(
      readFile(join(options.userData, 'eula-acceptance.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('records a main-owned version and timestamp, and finds them on restart', async () => {
    const options = await setup();
    await recordEulaAcceptance(options.userData);
    const record = JSON.parse(
      await readFile(join(options.userData, 'eula-acceptance.json'), 'utf8'),
    );
    expect(record.eulaVersion).toBe(EULA_VERSION);
    expect(Number.isFinite(Date.parse(record.acceptedAt))).toBe(true);
    expect(await readEulaAcceptance(options)).toBe('accepted');
  });
  it.each([
    JSON.stringify({
      eulaVersion: 'older',
      acceptedAt: new Date().toISOString(),
    }),
    JSON.stringify({ eulaVersion: EULA_VERSION, acceptedAt: 'not-a-date' }),
    '{broken',
  ])(
    'asks again, as an update, for an outdated or invalid record: %s',
    async (saved) => {
      const options = await setup();
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await writeFile(join(options.userData, 'eula-acceptance.json'), saved);
      expect(await readEulaAcceptance(options)).toBe('outdated');
      expect(warning).toHaveBeenCalled();
    },
  );
  it('fails closed on unreadable acceptance state', async () => {
    const options = await setup();
    await mkdir(join(options.userData, 'eula-acceptance.json'));
    await expect(readEulaAcceptance(options)).rejects.toThrow();
  });
  it('does not report success when the accepted record cannot be persisted', async () => {
    const options = await setup();
    await mkdir(join(options.userData, 'eula-acceptance.json.tmp'));
    await expect(recordEulaAcceptance(options.userData)).rejects.toThrow();
    expect(await readEulaAcceptance(options)).toBe('missing');
  });
});
