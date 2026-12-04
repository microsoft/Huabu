// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, it } from 'vitest';

import { agentRequestSchema } from '@huabu/shared';

import { renderQuotedComments } from './quoted-comments.js';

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
