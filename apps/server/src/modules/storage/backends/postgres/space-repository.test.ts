// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, it, vi } from 'vitest';

import { PostgresSpaceRepository } from './space-repository.js';
import { unitContext } from './unit-test-support.js';
import { spaceRow } from '../sql/test-fixtures.js';
it('rejects non-finite creation clocks without writing', async () => {
  const h = unitContext(() => NaN);
  const spaces = new PostgresSpaceRepository(h.context);
  await expect(
    spaces.create({ canvasId: 'space', title: 'Title' }),
  ).rejects.toThrow(/clock/);
  expect(h.execute).not.toHaveBeenCalled();
});
it('releases deletion admission if the post-lock read fails', async () => {
  const h = unitContext();
  const release = vi.fn();
  vi.spyOn(h.context, 'acquireDelete').mockResolvedValue(release);
  h.get.mockRejectedValueOnce(new Error('read failed'));
  await expect(
    new PostgresSpaceRepository(h.context).beginDelete({ canvasId: 'space' }),
  ).rejects.toThrow('read failed');
  expect(release).toHaveBeenCalledTimes(1);
});
it('closes failed deletion sessions and releases admission exactly once', async () => {
  const h = unitContext();
  const release = vi.fn();
  vi.spyOn(h.context, 'acquireDelete').mockResolvedValue(release);
  h.get.mockResolvedValue(spaceRow());
  const result = await new PostgresSpaceRepository(h.context).beginDelete({
    canvasId: 'space',
  });
  if (!result.ok) throw new Error('Expected session');
  h.execute.mockRejectedValue(new Error('delete failed'));
  await expect(result.session.finish()).rejects.toThrow('delete failed');
  await result.session.abort();
  await expect(result.session.finish()).rejects.toThrow(/closed/);
  expect(release).toHaveBeenCalledTimes(1);
});
