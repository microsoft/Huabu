// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { Admission } from './admission.js';

describe('Admission', () => {
  it('never runs more than the limit at once and runs everything', async () => {
    const admission = new Admission(3);
    let active = 0;
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        admission.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
          return i;
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(results).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it('frees the slot when a task fails', async () => {
    const admission = new Admission(1);
    await expect(
      admission.run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(admission.run(async () => 'next')).resolves.toBe('next');
  });
});
