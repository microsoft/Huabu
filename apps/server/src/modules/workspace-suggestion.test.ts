// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ensureWorkspaceManifestOnDisk } from './storage/index.js';
import { suggestWorkspacePath } from './workspace-suggestion.js';

describe('suggested Home folder', () => {
  const roots: string[] = [];

  function home(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'huabu-suggest-home-'));
    roots.push(dir);
    return dir;
  }

  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it('offers Huabu in the home directory without creating it', async () => {
    const dir = home();
    expect(await suggestWorkspacePath(dir)).toBe(path.join(dir, 'Huabu'));
    expect(() => mkdirSync(path.join(dir, 'Huabu'))).not.toThrow();
  });

  it('reuses an empty folder and an existing Home folder', async () => {
    const empty = home();
    mkdirSync(path.join(empty, 'Huabu'));
    expect(await suggestWorkspacePath(empty)).toBe(path.join(empty, 'Huabu'));

    const existing = home();
    mkdirSync(path.join(existing, 'Huabu'));
    ensureWorkspaceManifestOnDisk(path.join(existing, 'Huabu'));
    writeFileSync(path.join(existing, 'Huabu', 'notes.md'), 'kept');
    expect(await suggestWorkspacePath(existing)).toBe(
      path.join(existing, 'Huabu'),
    );
  });

  it("skips a name taken by the person's own files", async () => {
    const dir = home();
    mkdirSync(path.join(dir, 'Huabu'));
    writeFileSync(path.join(dir, 'Huabu', 'photo.png'), '');
    writeFileSync(path.join(dir, 'Huabu 2'), 'a file, not a folder');

    expect(await suggestWorkspacePath(dir)).toBe(path.join(dir, 'Huabu 3'));
  });

  it('suggests nothing, without failing, when the home directory is the root', async () => {
    await expect(suggestWorkspacePath(path.parse(tmpdir()).root)).resolves.toBe(
      null,
    );
  });

  it('suggests nothing without a usable home directory', async () => {
    expect(await suggestWorkspacePath('')).toBeNull();
    expect(await suggestWorkspacePath('relative/home')).toBeNull();
    expect(
      await suggestWorkspacePath(path.join(home(), 'does-not-exist')),
    ).toBeNull();
  });
});
