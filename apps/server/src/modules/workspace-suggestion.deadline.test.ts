// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { tmpdir } from 'node:os';

const probes = vi.hoisted(() => ({ access: 0 }));

// A home directory on a drive that never answers.
vi.mock('node:fs/promises', () => ({
  access: () => {
    probes.access += 1;
    return new Promise(() => {});
  },
  readdir: () => new Promise(() => {}),
  stat: () => new Promise(() => {}),
}));

import { suggestWorkspacePath } from './workspace-suggestion.js';

it('suggests nothing rather than wait for a home directory that does not answer', async () => {
  await expect(suggestWorkspacePath(tmpdir(), 20)).resolves.toBeNull();
  // A second request waits on the probe already running; it starts no more
  // filesystem calls against the drive.
  await expect(suggestWorkspacePath(tmpdir(), 20)).resolves.toBeNull();
  expect(probes.access).toBe(1);
});
