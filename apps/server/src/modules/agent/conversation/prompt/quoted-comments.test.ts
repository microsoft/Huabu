// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, it } from 'vitest';

import { agentRequestSchema } from '@huabu/shared';

import {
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

it('names an image region and supplies its outlined image and crop as visuals', () => {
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
          overlay: 'artifact-outline.png',
          crop: 'artifact-crop.png',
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
  const text = renderQuotedComments(request.quotedComments);
  expect(text).toContain('<kind>image</kind>');
  expect(text).toContain('<node_id>image-1</node_id>');
  expect(text).toContain(
    '<region unit="fraction-of-image" x="0.25" y="0.1" width="0.5" height="0.4" />',
  );
  expect(text).toContain('visuals named "Quoted comment 2"');
  expect(text).toContain('<region>whole image</region>');
  expect(text).toContain('<quote>Mock&lt;up&gt;</quote>');

  expect(quotedCommentVisuals(request.quotedComments)).toEqual([
    {
      type: 'image',
      source: 'selection',
      originNodeId: 'image-1',
      url: '/api/canvas/space/artifact/artifact-outline.png',
      label: 'Quoted comment 2: the image with the commented region outlined',
    },
    {
      type: 'image',
      source: 'selection',
      originNodeId: 'image-1',
      url: '/api/canvas/space/artifact/artifact-crop.png',
      label: 'Quoted comment 2: the commented region, cropped',
    },
    {
      type: 'image',
      source: 'selection',
      originNodeId: 'image-2',
      url: '/api/canvas/space/artifact/artifact-whole.png',
      label: 'Quoted comment 3: the commented image',
    },
  ]);
});

it('falls back to the captured image when a region has no rendered visuals', () => {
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
  ).toEqual([
    {
      type: 'image',
      source: 'selection',
      originNodeId: 'image-1',
      url: '/api/canvas/space/artifact/artifact-src.png',
      label: 'Quoted comment 1: the image (region outline unavailable)',
    },
  ]);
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
        src: '/api/canvas/other/artifact/artifact-src.png',
        region: { x: 0, y: 0, width: 0.5, height: 0.5 },
        overlay: 'artifact-outline.png',
        crop: 'https://example.com/crop.png',
      },
    },
  ]);
  expect(visuals.map((visual) => visual.url)).toEqual([
    '/api/canvas/elsewhere/artifact/artifact-outline.png',
    'https://example.com/crop.png',
  ]);
});
