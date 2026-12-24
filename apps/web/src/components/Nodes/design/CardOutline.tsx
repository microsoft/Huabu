// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { nodeBoundaryForAccent } from './nodeBoundary';

/** Match the shell's border box so CSS clamps both corner axes together. */
export function CardOutline({ inset = 0 }: { inset?: number }) {
  return (
    <div
      aria-hidden="true"
      data-card-outline=""
      className="pointer-events-none absolute border-solid"
      style={{
        inset: -inset,
        borderRadius: 'inherit',
        ...nodeBoundaryForAccent('white'),
      }}
    />
  );
}
