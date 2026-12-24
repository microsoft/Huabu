// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { NODE_TYPOGRAPHY } from './nodeTypography';
import { canvasReadability } from '../../../config/canvasReadability';

export interface FarZoomDesign {
  labelFont: number;
  labelLine: number;
  labelWeight: number;
  labelInset: number;
  /** Override only horizontal spacing; vertical title-priority fit is unchanged. */
  labelInsetInline?: number;
  descriptionFont: number;
  descriptionLine: number;
  descriptionGap: number;
  descriptionMinLines?: number;
}

export const FAR_TITLE_TYPOGRAPHY = {
  labelFont: 12,
  labelLine: 16,
  labelWeight: NODE_TYPOGRAPHY.cardTitle.weight,
} as const;

/** Screen-pixel metrics shared by all far-zoom labels and preview cards. */
export const FAR_ZOOM_DESIGN = {
  ...FAR_TITLE_TYPOGRAPHY,
  labelInset: 6,
  labelInsetInline: 6,
  descriptionFont: 10,
  descriptionLine: 16,
  descriptionGap: 2,
  descriptionMinLines: 2,
} as const satisfies FarZoomDesign;

export const MIN_TITLE_FONT = canvasReadability.title;
export const MIN_BODY_FONT = canvasReadability.body;
export const MIN_META_FONT = canvasReadability.metadata;

export const FAR_CARD_DESIGN = {
  ...FAR_ZOOM_DESIGN,
  labelFont: MIN_TITLE_FONT,
  labelLine: MIN_TITLE_FONT + 4,
  descriptionFont: MIN_BODY_FONT,
  descriptionLine: MIN_BODY_FONT + 4,
} as const;

/** Keep ordinary cards in canvas units so cover and text measurements agree. */
export function cardFonts(
  zoom: number,
  title: number,
  body: number,
  meta: number,
) {
  return {
    title: Math.max(title, MIN_TITLE_FONT / zoom),
    description: Math.max(body, MIN_BODY_FONT / zoom),
    meta: Math.max(meta, MIN_META_FONT / zoom),
  };
}

export function screenTitleFont(zoom: number) {
  return Math.max(
    canvasReadability.frameTitle,
    NODE_TYPOGRAPHY.title.size * zoom,
  );
}

export function previewDesign(
  width: number,
  height: number,
  labelFont: number,
) {
  const line = labelFont + 4;
  return {
    ...FAR_ZOOM_DESIGN,
    labelInset: Math.min(12, height * 0.12, Math.max(0, (height - line) / 2)),
    labelInsetInline: Math.min(
      16,
      width * 0.12,
      Math.max(0, (width - labelFont) / 2),
    ),
    labelFont,
    labelLine: line,
    labelWeight: NODE_TYPOGRAPHY.cardTitle.weight,
    descriptionFont: MIN_BODY_FONT,
    descriptionLine: line,
    descriptionMinLines: 1,
  };
}

export function farLabelContentBox(
  width: number,
  height: number,
  insetInline: number,
  insetBlock: number,
  lineHeight: number,
) {
  const verticalInset = Math.min(
    insetBlock,
    Math.max(0, (height - lineHeight) / 2),
  );
  const availableHeight = Math.max(0, height - 2 * verticalInset);
  return {
    availableWidth: Math.max(0, width - 2 * insetInline),
    availableHeight,
    verticalInset,
    lines: Math.floor(availableHeight / lineHeight),
  };
}

/** Use complete description lines after the full title, once the minimum fits. */
export function farDescriptionLines(
  width: number,
  height: number,
  titleHeight: number,
  titleLines: number,
  config: FarZoomDesign = FAR_ZOOM_DESIGN,
) {
  if (
    width <= 0 ||
    titleHeight <= 0 ||
    titleLines <= 0 ||
    titleHeight > titleLines * config.labelLine
  )
    return 0;
  const displayedTitleHeight = Math.min(
    titleHeight,
    titleLines * config.labelLine,
  );
  const lines = Math.max(
    0,
    Math.floor(
      (height - displayedTitleHeight - config.descriptionGap) /
        config.descriptionLine,
    ),
  );
  return lines >= (config.descriptionMinLines ?? 1) ? lines : 0;
}
