// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { refreshCanvasDirIndex, suggestCanvasDir } from './canvas-dirs.js';
import { resetStorageCache } from './legacy/canvas-store-cache.js';
import { setWorkspacePath } from '../../../workspace.js';

let root: string | undefined;

afterEach(() => {
  resetStorageCache();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe('suggestCanvasDir', () => {
  it('adds a suffix when the name is a folder the Space index does not know', () => {
    root = mkdtempSync(path.join(tmpdir(), 'canvas-dirs-'));
    setWorkspacePath(root);
    mkdirSync(path.join(root, 'setting'));
    refreshCanvasDirIndex();

    expect(suggestCanvasDir('setting', 'canvas-1')).toBe('setting (2)');
    expect(suggestCanvasDir('fresh', 'canvas-1')).toBe('fresh');
  });
});
