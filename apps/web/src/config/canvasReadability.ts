// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** Minimum screen sizes in CSS pixels, not stored canvas dimensions. */
export interface CanvasReadability {
  readonly frameTitle: number;
  readonly title: number;
  readonly heading: number;
  readonly body: number;
  readonly metadata: number;
}

export const readabilityPresets = {
  compact: { frameTitle: 13, title: 12, heading: 11, body: 10, metadata: 9 },
  standard: { frameTitle: 14, title: 14, heading: 13, body: 12, metadata: 10 },
  comfortable: {
    frameTitle: 16,
    title: 16,
    heading: 14,
    body: 14,
    metadata: 12,
  },
} as const satisfies Record<string, CanvasReadability>;

export const canvasReadability: CanvasReadability = readabilityPresets.standard;
