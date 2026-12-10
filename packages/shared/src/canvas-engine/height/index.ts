// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Node height subsystem — public surface.
 *
 * The internal split is:
 * - `policy.ts`      - per-node-type height ownership + reference widths
 * - `compute.ts`     - intrinsic content height → node layout height
 * - `freshness.ts`   - hint keying and "can this number be trusted?"
 * - `materialize.ts` - applying a hint to concrete node geometry
 * - `textEstimate.ts` - a Text or Question box without a renderer
 *
 * See `docs/proposals/node-height-ownership-model.md`.
 */

export {
  type HeightKind,
  type HeightMode,
  type HeightPolicy,
  NODE_SHELL_INSET,
  getFixedHeight,
  getHeightPolicy,
  getHeightRefWidth,
  isAlwaysAutoHeightType,
  isAutoHeightByDefaultType,
  isWidthOnlyNodeType,
  resolveHeightMode,
} from './policy.js';

export {
  HEIGHT_QUANTIZATION_STEP,
  autoHeightContentWidth,
  contentScaleFor,
  intrinsicToLayoutHeight,
  quantizeHeight,
} from './compute.js';

export {
  type AutoHeightFreshness,
  type AutoHeightHintRead,
  type AutoHeightKey,
  type MeasuredSizeKey,
  HEIGHT_LAYOUT_VERSION,
  autoHeightKey,
  estimatedSizeKey,
  measuredBoxFromHint,
  measuredSizeKey,
  readAutoHeightHint,
  readMeasuredSizeHint,
} from './freshness.js';

export {
  type TextBoxInput,
  type TextBoxMetrics,
  QUESTION_BOX_METRICS,
  TEXT_BOX_METRICS,
  countWrappedLines,
  estimateNodeTextBox,
  estimateTextBoxHeight,
  latinTracking,
  questionDisplayText,
} from './textEstimate.js';

export {
  materializeAutoHeight,
  materializeAutoHeights,
  resolveAutoLayoutHeight,
} from './materialize.js';
