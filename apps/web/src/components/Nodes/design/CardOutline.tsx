// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { NODE_BORDER_WIDTH, nodeBoundaryForAccent } from './nodeBoundary';

/** Clip the outer half of the stroke so one canvas pixel remains inside. */
export function CardOutline({
  radius,
  inset = 0,
}: {
  radius: number;
  inset?: number;
}) {
  return (
    <svg
      aria-hidden="true"
      data-card-outline=""
      className="pointer-events-none absolute overflow-hidden rounded-[inherit]"
      style={{
        left: -inset,
        top: -inset,
        width: `calc(100% + ${2 * inset}px)`,
        height: `calc(100% + ${2 * inset}px)`,
      }}
    >
      <rect
        width="100%"
        height="100%"
        rx={radius}
        ry={radius}
        fill="none"
        stroke={nodeBoundaryForAccent('white').borderColor}
        strokeWidth={2 * NODE_BORDER_WIDTH}
      />
    </svg>
  );
}
