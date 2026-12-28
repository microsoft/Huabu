// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  readDispatchScreenshot,
  type DispatchRecord,
} from './dispatch-store.js';
import {
  readImageDimensions,
  renderInkOcrRaster,
} from '../../canvas/snapshot-nodes.js';
import {
  collectSketchStrokeSubsets,
  selectedInkGeometry,
} from '../conversation/envelope.js';
import { MAX_DECODE_PIXELS } from '../conversation/prompt/image-downscale.js';
import { MAX_INLINE_IMAGE_BYTES } from '../conversation/prompt/image-inlining.js';

import type { AgentInputPart } from '@agenetes/protocol';
import type { CanvasNode } from '@huabu/shared/canvas-engine';

export type RouterImage = Extract<AgentInputPart, { type: 'image' }>;

function pngPart(bytes: Buffer): RouterImage {
  const size = readImageDimensions(bytes, 'image/png');
  if (
    !size ||
    size.width * size.height > MAX_DECODE_PIXELS ||
    bytes.length > MAX_INLINE_IMAGE_BYTES
  )
    throw new Error('Invalid or oversized router image');
  return {
    type: 'image',
    mimeType: 'image/png',
    data: bytes.toString('base64'),
  };
}

/** The same Space snapshot as the worker table, never a whole Sketch or a referenced file. */
export async function routerImages(
  record: DispatchRecord,
  nodes: CanvasNode[],
): Promise<RouterImage[]> {
  const subsets = collectSketchStrokeSubsets(
    record.body.turn.canvasContext?.selectedNodes ?? [],
  );
  const geometry = selectedInkGeometry(nodes, subsets);
  if (!geometry.length) throw new Error('Missing selected Ink');
  const { png } = await renderInkOcrRaster(nodes, geometry);
  const images = [pngPart(png)];
  if (record.grounding)
    images.push(pngPart(await readDispatchScreenshot(record)));
  return images;
}
