// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, it } from 'vitest';

import { agentRequestSchema } from '@huabu/shared';

import {
  commentedImageKey,
  commentedImageKeys,
  quotedCommentVisuals,
  renderQuotedComments,
} from './quoted-comments.js';

it('preserves PDF page evidence and an authored comment alongside the user task', () => {
  const request = agentRequestSchema.parse({
    content: 'Explain this',
    quotedComments: [
      {
        quote: 'captured <passage>',
        comment: 'Explain the passage',
        contextBefore: '',
        contextAfter: '',
        source: {
          kind: 'pdf',
          canvasId: 'space',
          nodeId: 'pdf<&',
          pages: [1, 2],
        },
      },
    ],
  });
  const text = renderQuotedComments(request.quotedComments);
  expect(text).toContain('<kind>pdf</kind>');
  expect(text).toContain('<pages>1, 2</pages>');
  expect(text).toContain('<node_id>pdf&lt;&amp;</node_id>');
  expect(text).toContain('<quote>captured &lt;passage&gt;</quote>');
  expect(text).not.toContain('earlier assistant reply');
});

it('preserves a cross-conversation Chat quotation identity', () => {
  const request = agentRequestSchema.parse({
    content: 'Compare',
    quotedComments: [
      {
        quote: 'answer',
        comment: 'Compare this answer',
        contextBefore: '',
        contextAfter: '',
        source: {
          kind: 'chat',
          canvasId: 'space',
          threadId: 'source-thread',
          messageId: 'source-message',
        },
      },
    ],
  });
  expect(renderQuotedComments(request.quotedComments)).toContain(
    '<thread_id>source-thread</thread_id>',
  );
  expect(renderQuotedComments(request.quotedComments)).toContain(
    '<message_id>source-message</message_id>',
  );
});

it('renders file-reference PDF page evidence with device provenance and optional node_id', () => {
  const request = agentRequestSchema.parse({
    content: 'Review these PDF passages',
    quotedComments: [
      {
        quote: 'Node-free excerpt',
        comment: 'Check theorem 1',
        contextBefore: '',
        contextAfter: '',
        source: {
          kind: 'file-reference',
          canvasId: 'space',
          agentletId: 'dev-1',
          path: '/papers/theorem.pdf',
          contentVersion: 'b'.repeat(64),
          pages: [2, 3],
        },
      },
      {
        quote: 'Pinned node excerpt',
        comment: 'Compare corollary',
        contextBefore: '',
        contextAfter: '',
        source: {
          kind: 'file-reference',
          canvasId: 'space',
          nodeId: 'node-ref-1',
          agentletId: 'dev-1',
          path: '/papers/theorem.pdf',
          contentVersion: 'b'.repeat(64),
          pages: [5],
        },
      },
    ],
  });
  const text = renderQuotedComments(request.quotedComments);
  expect(text).toContain(
    'captured from a read-only PDF preview on the source device.',
  );
  expect(text).toContain('<kind>file-reference</kind>');
  expect(text).toContain('<agentlet_id>dev-1</agentlet_id>');
  expect(text).toContain('<path>/papers/theorem.pdf</path>');
  expect(text).toContain(
    `<content_version>${'b'.repeat(64)}</content_version>`,
  );
  expect(text).toContain('<pages>2, 3</pages>');
  expect(text).toContain('<node_id>node-ref-1</node_id>');
  expect(text).toContain('<pages>5</pages>');
  expect(text).not.toContain('offset_unit="utf-16"');
});

it('names an image region and supplies the captured image only for a whole-image comment', () => {
  const request = agentRequestSchema.parse({
    content: '',
    quotedComments: [
      {
        quote: 'A passage',
        comment: 'First',
        contextBefore: '',
        contextAfter: '',
      },
      {
        quote: 'Mock<up>',
        comment: 'Too tight here',
        contextBefore: '',
        contextAfter: '',
        source: {
          kind: 'image',
          canvasId: 'space',
          nodeId: 'image-1',
          src: 'artifact-src.png',
          region: { x: 0.25, y: 0.1, width: 0.5, height: 0.4 },
        },
      },
      {
        quote: 'Whole',
        comment: 'Too dark',
        contextBefore: '',
        contextAfter: '',
        source: {
          kind: 'image',
          canvasId: 'space',
          nodeId: 'image-2',
          src: 'artifact-whole.png',
        },
      },
    ],
  });
  const text = renderQuotedComments(request.quotedComments, {
    canCropImages: true,
  });
  expect(text).toContain('<kind>image</kind>');
  expect(text).toContain('<node_id>image-1</node_id>');
  expect(text).toContain(
    '<region unit="fraction-of-image" x="0.25" y="0.1" width="0.5" height="0.4" />',
  );
  // Only image comments are numbered, among themselves.
  expect(text).toContain('mention "Image comment 1"');
  expect(text).toContain('mention "Image comment 2"');
  expect(text).not.toContain('Image comment 3');
  expect(text).toContain('<region>whole image</region>');
  expect(text).toContain('<quote>Mock&lt;up&gt;</quote>');
  // Only a region is scaled down on the overlay, so only it says how to get the detail back.
  expect(text?.match(/download the captured image/g)).toHaveLength(1);

  // The region's image is the server-rendered overlay, not a per-comment visual.
  expect(quotedCommentVisuals(request.quotedComments)).toEqual([
    {
      type: 'image',
      source: 'selection',
      originNodeId: 'image-2',
      url: '/api/canvas/space/artifact/artifact-whole.png',
      label: 'Image comment 2: the commented image',
    },
  ]);
});

it('has no per-comment visual for a region comment', () => {
  expect(
    quotedCommentVisuals([
      {
        quote: 'Mockup',
        comment: 'Here',
        contextBefore: '',
        contextAfter: '',
        source: {
          kind: 'image',
          canvasId: 'space',
          nodeId: 'image-1',
          src: 'artifact-src.png',
          region: { x: 0, y: 0, width: 0.5, height: 0.5 },
        },
      },
    ]),
  ).toEqual([]);
});

it('rejects an image region that leaves the image', () => {
  const source = {
    kind: 'image',
    canvasId: 'space',
    nodeId: 'image-1',
    src: 'artifact-src.png',
  };
  for (const region of [
    { x: 0.8, y: 0, width: 0.5, height: 0.5 },
    { x: 0, y: 0, width: 0, height: 0.5 },
    { x: -0.1, y: 0, width: 0.5, height: 0.5 },
  ]) {
    expect(
      agentRequestSchema.safeParse({
        content: '',
        quotedComments: [
          {
            quote: 'Mockup',
            comment: 'Here',
            contextBefore: '',
            contextAfter: '',
            source: { ...source, region },
          },
        ],
      }).success,
    ).toBe(false);
  }
});

it('qualifies bare visual keys with the capture Space and leaves other URLs alone', () => {
  const visuals = quotedCommentVisuals([
    {
      quote: 'Mockup',
      comment: 'Here',
      contextBefore: '',
      contextAfter: '',
      source: {
        kind: 'image',
        canvasId: 'elsewhere',
        nodeId: 'image-1',
        src: 'artifact-src.png',
      },
    },
    {
      quote: 'Whole',
      comment: 'There',
      contextBefore: '',
      contextAfter: '',
      source: {
        kind: 'image',
        canvasId: 'elsewhere',
        nodeId: 'image-2',
        src: 'https://example.com/whole.png',
      },
    },
  ]);
  expect(visuals.map((visual) => visual.url)).toEqual([
    '/api/canvas/elsewhere/artifact/artifact-src.png',
    'https://example.com/whole.png',
  ]);
});

const imageComment = (
  nodeId: string,
  comment: string,
  region?: { x: number; y: number; width: number; height: number },
) => ({
  quote: 'Mockup',
  comment,
  contextBefore: '',
  contextAfter: '',
  source: {
    kind: 'image' as const,
    canvasId: 'space',
    nodeId,
    src: `artifact-${nodeId}.png`,
    ...(region ? { region } : {}),
  },
});

it('sends a node as one image however many comments point at it', () => {
  const region = { x: 0, y: 0, width: 0.5, height: 0.5 };
  // A whole-image comment on a node with region comments adds nothing: the
  // overlay already shows the whole image.
  expect(
    quotedCommentVisuals([
      imageComment('image-1', 'Whole'),
      imageComment('image-1', 'Here', region),
    ]),
  ).toEqual([]);
  // The same node commented twice as a whole is one image.
  expect(
    quotedCommentVisuals([
      imageComment('image-1', 'First'),
      imageComment('image-1', 'Second'),
    ]).map((visual) => visual.url),
  ).toEqual(['/api/canvas/space/artifact/artifact-image-1.png']);
});

it('names the bitmaps a turn comments on, and only those', () => {
  const region = { x: 0, y: 0, width: 0.5, height: 0.5 };
  expect(
    commentedImageKeys([
      imageComment('image-1', 'Whole'),
      imageComment('image-2', 'Here', region),
      {
        quote: 'A passage',
        comment: 'Text',
        contextBefore: '',
        contextAfter: '',
      },
    ]),
  ).toEqual(
    new Set([
      commentedImageKey('space', 'image-1', 'artifact-image-1.png'),
      commentedImageKey('space', 'image-2', 'artifact-image-2.png'),
    ]),
  );
  expect(commentedImageKeys(undefined)).toEqual(new Set());
});

it('keeps both captures when the Image was replaced between a whole-image and a region comment', () => {
  // The overlay is drawn from the replacement; the original capture is a
  // different bitmap and is still shown.
  const replaced = {
    ...imageComment('image-1', 'Here', { x: 0, y: 0, width: 0.5, height: 0.5 }),
  };
  replaced.source = { ...replaced.source, src: 'artifact-replacement.png' };
  expect(
    quotedCommentVisuals([imageComment('image-1', 'Whole'), replaced]).map(
      (visual) => visual.url,
    ),
  ).toEqual(['/api/canvas/space/artifact/artifact-image-1.png']);
});

it('says how to get a region at full resolution only to an Agent that can crop', () => {
  const comments = [
    imageComment('image-1', 'Here', { x: 0, y: 0, width: 0.5, height: 0.5 }),
  ];
  expect(renderQuotedComments(comments, { canCropImages: true })).toContain(
    'download the captured image',
  );
  const without = renderQuotedComments(comments);
  expect(without).not.toContain('download the captured image');
  expect(without).toContain('scaled down to at most 1568px');
});

it('ignores the crop an older client still sends with an image region', () => {
  const request = agentRequestSchema.parse({
    content: '',
    quotedComments: [
      {
        ...imageComment('image-1', 'Here', {
          x: 0,
          y: 0,
          width: 0.5,
          height: 0.5,
        }),
        source: {
          ...imageComment('image-1', 'Here').source,
          region: { x: 0, y: 0, width: 0.5, height: 0.5 },
          crop: 'artifact-crop.png',
        },
      },
    ],
  });
  expect(request.quotedComments?.[0].source).not.toHaveProperty('crop');
  expect(quotedCommentVisuals(request.quotedComments)).toEqual([]);
});

it('captions the one image of a bitmap with every comment number that points at it', () => {
  const visuals = quotedCommentVisuals([
    imageComment('image-1', 'First'),
    imageComment('image-2', 'Other'),
    imageComment('image-1', 'Second'),
  ]);
  // Comments 1 and 3 share the one image of image-1; comment 2 has its own.
  expect(visuals.map((visual) => visual.label)).toEqual([
    'Image comments 1, 3: the commented image',
    'Image comment 2: the commented image',
  ]);
});

it('says a page comment quotes the text under its region and names the element', () => {
  const page = {
    scrollX: 0,
    scrollY: 150,
    width: 640,
    height: 420,
    element: 'p#notes',
  };
  const request = agentRequestSchema.parse({
    content: '',
    quotedComments: [
      {
        quote: 'Figures cover the last seven days.',
        comment: 'Shorten this',
        contextBefore: 'Notes',
        contextAfter: '',
        source: {
          kind: 'image',
          canvasId: 'space',
          nodeId: 'web-1',
          src: 'artifact-page.png',
          region: { x: 0.1, y: 0.5, width: 0.3, height: 0.1 },
          page: { ...page, quotesText: true },
        },
      },
      {
        quote: 'Weekly board',
        comment: 'Use bars',
        contextBefore: '',
        contextAfter: '',
        source: {
          kind: 'image',
          canvasId: 'space',
          nodeId: 'web-1',
          src: 'artifact-page.png',
          region: { x: 0.2, y: 0.1, width: 0.3, height: 0.3 },
          page: { ...page, element: 'canvas#chart', quotesText: false },
        },
      },
    ],
  });

  const rendered = renderQuotedComments(request.quotedComments) ?? '';
  expect(rendered).toContain(
    'This comment points at part of a Web node\'s page on the Canvas. The visuals after this block that mention "Image comment 1" are a picture of the page as the user saw it, with what they pointed at; the quote below is the text inside the region, as the page reported it.',
  );
  expect(rendered).toContain(
    'mention "Image comment 2" are a picture of the page as the user saw it, with what they pointed at; the region covers no text, so the quote below is only the node\'s label.',
  );
  expect(rendered).not.toContain('points at an Image node');
  expect(rendered).toContain(
    '<page scroll_x="0" scroll_y="150" viewport_width="640" viewport_height="420" />',
  );
  expect(rendered).toContain('<element>p#notes</element>');
  expect(rendered).toContain('<element>canvas#chart</element>');
  // Both regions are on one picture, so the Agent is sent one image.
  expect(commentedImageKeys(request.quotedComments).size).toBe(1);
});
