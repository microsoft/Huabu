// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Fragment, memo } from 'react';

import { NODE_TYPOGRAPHY } from '../design/nodeTypography';

import type { MarkdownExcerptRow } from '@huabu/shared/canvas-engine';

const headings = [
  NODE_TYPOGRAPHY.title,
  NODE_TYPOGRAPHY.h2,
  NODE_TYPOGRAPHY.h3,
  NODE_TYPOGRAPHY.h4,
  NODE_TYPOGRAPHY.h5,
  NODE_TYPOGRAPHY.h6,
];

function PreviewImage({
  src,
  alt,
  maxHeight,
}: {
  src: string;
  alt: string;
  maxHeight: number;
}) {
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      draggable={false}
      referrerPolicy="no-referrer"
      className="inline-block w-full object-contain align-top"
      style={{ maxHeight }}
      onError={(event) => {
        event.currentTarget.style.display = 'none';
      }}
    />
  );
}

// Inline runs keep the whole excerpt inside the parent's single line clamp.
export const NoteExcerpt = memo(function NoteExcerpt({
  rows,
  lines,
  imageHeight,
}: {
  rows: readonly MarkdownExcerptRow[];
  lines: number;
  imageHeight: number;
}) {
  // One extra row lets the browser paint the overflow ellipsis.
  return rows
    .slice(0, lines + 1)
    .map(({ text, image, alt, heading, marker, runs }, index) => {
      if (image)
        return (
          <PreviewImage
            key={`${index}:${image}`}
            src={image}
            alt={alt ?? ''}
            maxHeight={imageHeight}
          />
        );
      const metrics = heading && headings[heading - 1];
      const field =
        !heading && !runs && text.match(/^[\p{L}\p{N} ]+(?:：|: )/u)?.[0];
      return (
        <Fragment key={index}>
          {index > 0 && <br />}
          <span
            data-note-excerpt-row=""
            role={heading ? 'heading' : undefined}
            aria-level={heading}
            className={heading ? 'text-fg-default' : undefined}
            style={
              metrics
                ? {
                    fontSize: `${metrics.size / NODE_TYPOGRAPHY.noteBody.size}em`,
                    fontWeight: metrics.weight,
                  }
                : undefined
            }
          >
            {marker && (
              <span className="text-fg-subtle">
                {marker}
                {'\u00a0'}
              </span>
            )}
            {runs ? (
              runs.map((run, i) => {
                if (run.type === 'strong')
                  return (
                    <strong key={i} className="text-fg-default font-medium">
                      {run.text}
                    </strong>
                  );
                if (run.type === 'inlineCode')
                  return (
                    <code
                      key={i}
                      className="bg-bg-default rounded px-[0.2em] font-mono text-[0.95em]"
                    >
                      {run.text}
                    </code>
                  );
                return run.text;
              })
            ) : field ? (
              <>
                <strong className="text-fg-default font-medium">{field}</strong>
                {text.slice(field.length)}
              </>
            ) : (
              text
            )}
          </span>
        </Fragment>
      );
    });
});
