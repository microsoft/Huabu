// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { memo, useMemo } from 'react';

import { FONT_FAMILY_CSS } from '@/utils/node/nodeFontConfig';
import { buildFontStr, measureSingleLine } from '@/utils/node/textMeasure';

import { getAccentTokens, isWhiteAccent } from '../design/accentTokens';
import {
  MIN_BODY_FONT,
  previewDesign,
  farLabelContentBox,
} from '../design/farZoomDesign';
import { NoteExcerpt } from '../semanticZoom/NoteExcerpt';

import type { MarkdownExcerptRow } from '@huabu/shared/canvas-engine';
import type { CSSProperties } from 'react';

// One line grid lets the browser wrap the title first and spend the remaining
// rows on the description, without measuring either text run during zoom.
function lineGrid(lines: number, lineHeight: number): CSSProperties {
  return {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: lines,
    maxHeight: lines * lineHeight,
    lineHeight: `${lineHeight}px`,
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    whiteSpace: 'normal',
  };
}

const FrameIndex = memo(function FrameIndex({ names }: { names: string }) {
  return (
    <span
      data-frame-region-summary=""
      className="text-fg-muted block"
      style={{ fontSize: MIN_BODY_FONT, lineHeight: 'inherit' }}
    >
      {names.split('\n').map((name, index) => (
        <span key={index} className="block ps-[1em]">
          <span aria-hidden="true" className="-ms-[1em] inline-block w-[1em]">
            •
          </span>
          {name}
        </span>
      ))}
    </span>
  );
});

export function LayerLabel({
  title,
  description,
  intro,
  count,
  accent,
  width,
  height,
  zoom,
  fontSize,
}: {
  title: string;
  description?: string;
  intro?: readonly MarkdownExcerptRow[];
  count: number;
  accent?: string | null;
  width: number;
  height: number;
  zoom: number;
  fontSize: number;
}) {
  const {
    labelLine: lineHeight,
    labelWeight,
    labelInset,
    labelInsetInline,
  } = previewDesign(width, height, fontSize);
  const titleWidth = useMemo(
    () =>
      measureSingleLine(
        title,
        buildFontStr(
          fontSize,
          FONT_FAMILY_CSS.default,
          String(labelWeight),
          'normal',
        ),
      ) ?? title.length * fontSize,
    [title, fontSize, labelWeight],
  );
  if (height < lineHeight || width < fontSize) return null;
  const { lines, availableWidth, verticalInset } = farLabelContentBox(
    width,
    height,
    labelInsetInline,
    labelInset,
    lineHeight,
  );
  // Keep the title's full line budget. Omit the entire badge on tight fits.
  const badgeWidth = 3 + Math.max(16, 6 + String(count).length * MIN_BODY_FONT);
  const showCount =
    availableWidth >= fontSize + badgeWidth &&
    Math.ceil(titleWidth) + badgeWidth <= availableWidth * lines;
  const showDescription = (intro?.length || description) && lines > 1;
  const colors =
    accent && !isWhiteAccent(accent) ? getAccentTokens(accent) : null;
  return (
    <div
      data-frame-region-label=""
      className="pointer-events-none absolute top-0 left-0 flex origin-top-left flex-col justify-center overflow-hidden"
      style={{
        width,
        height,
        paddingBlock: verticalInset,
        paddingInline: (width - availableWidth) / 2,
        textAlign: showDescription ? 'left' : 'center',
        transform: `scale(${1 / zoom})`,
      }}
    >
      <div
        className="w-fit max-w-full self-center"
        style={{ ...lineGrid(lines, lineHeight), fontSize }}
      >
        <span data-frame-region-title="" style={{ fontWeight: labelWeight }}>
          {title}
        </span>
        {showCount && (
          <span
            data-frame-region-count=""
            className="inline-flex items-center justify-center rounded-full align-top text-xs whitespace-nowrap tabular-nums"
            style={{
              minWidth: 16,
              fontSize: MIN_BODY_FONT,
              height: 16,
              marginBlock: (lineHeight - 16) / 2,
              marginInlineStart: 3,
              paddingInline: 3,
              lineHeight: '16px',
              color: colors?.fg ?? 'var(--fg-muted)',
              backgroundColor: colors?.highlightBg ?? 'var(--bg-hover)',
            }}
          >
            {count}
          </span>
        )}
        {showDescription &&
          (intro?.length ? (
            <span
              data-frame-intro=""
              className="text-fg-muted block"
              style={{ fontSize: MIN_BODY_FONT, lineHeight: 'inherit' }}
            >
              <NoteExcerpt rows={intro} lines={lines - 1} />
            </span>
          ) : (
            description && <FrameIndex names={description} />
          ))}
      </div>
    </div>
  );
}
