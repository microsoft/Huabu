// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { Page } from '@playwright/test';

export interface PaintedFrame {
  data: string;
  at: number;
}

export async function paintedMotion(
  page: Page,
  frames: PaintedFrame[],
  bounds: { x: number; y: number; width: number; height: number },
) {
  return page.evaluate(
    async ({ frames, bounds }) => {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true });
      const x = Math.ceil(bounds.x + 24);
      const y = Math.ceil(bounds.y + 24);
      const width = Math.min(540, Math.floor(bounds.width - 80));
      const height = Math.floor(bounds.height - 48);
      async function decode(data: string) {
        if (!context)
          throw new Error('Canvas required for painted text matching');
        const binary = atob(data);
        const bytes = Uint8Array.from(binary, (character) =>
          character.charCodeAt(0),
        );
        const bitmap = await createImageBitmap(
          new Blob([bytes], { type: 'image/png' }),
        );
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        const pixels = context.getImageData(x, y, width, height).data;
        const hashes: number[] = [];
        const ink: number[] = [];
        for (let row = 0; row < height; row++) {
          let hash = 2166136261;
          let count = 0;
          const base = pixels[row * width * 4];
          for (let column = 0; column < width; column++) {
            const index = (row * width + column) * 4;
            const value =
              (pixels[index] + pixels[index + 1] + pixels[index + 2]) / 3;
            const foreground = Math.abs(value - base) > 48 ? 1 : 0;
            count += foreground;
            hash = Math.imul(hash ^ foreground, 16777619) >>> 0;
          }
          hashes.push(hash);
          ink.push(count);
        }
        return { hashes, ink };
      }
      const samples: { at: number; dy: number; anchors: number }[] = [];
      let unmatchedPairs = 0;
      let previous: Awaited<ReturnType<typeof decode>> | undefined;
      for (const frame of frames) {
        const current = await decode(frame.data);
        if (previous) {
          const byStrip = new Map<string, number[]>();
          for (let row = 0; row < height - 12; row++) {
            const key = current.hashes.slice(row, row + 12).join(',');
            const existing = byStrip.get(key);
            if (existing) existing.push(row);
            else byStrip.set(key, [row]);
          }
          const displacements: number[] = [];
          for (let row = 8; row < height - 20; row += 11) {
            if (
              previous.ink.slice(row, row + 12).reduce((a, b) => a + b, 0) < 100
            )
              continue;
            const key = previous.hashes.slice(row, row + 12).join(',');
            const matches = byStrip
              .get(key)
              ?.filter((next) => Math.abs(next - row) <= 180);
            if (matches?.length === 1) displacements.push(matches[0] - row);
          }
          displacements.sort((a, b) => a - b);
          if (displacements.length >= 3) {
            const dy = displacements[Math.floor(displacements.length / 2)];
            const agreed = displacements.filter((value) => value === dy).length;
            if (agreed / displacements.length >= 0.8) {
              samples.push({ at: frame.at, dy, anchors: agreed });
            } else unmatchedPairs++;
          } else unmatchedPairs++;
        }
        previous = current;
      }
      return {
        capturedFrames: frames.length,
        matchedPairs: samples.length,
        unmatchedPairs,
        movingPairs: samples.filter((sample) => sample.dy !== 0).length,
        maxReversePx: Math.max(0, ...samples.map((sample) => -sample.dy)),
        paintedTravelPx: samples.reduce((sum, sample) => sum + sample.dy, 0),
        samples,
      };
    },
    { frames, bounds },
  );
}
