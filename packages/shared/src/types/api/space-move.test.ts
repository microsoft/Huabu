// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  moveSelectionBodySchema,
  moveSelectionErrorCodeSchema,
  moveSelectionErrorDetailsSchema,
  moveSelectionResponseSchema,
} from './space-move.js';

describe('moveSelectionErrorCodeSchema', () => {
  it.each([
    'MOVE_AGENT_CLOSE_FAILED',
    'MOVE_AGENT_REHOME_FAILED',
    'MOVE_OUTCOME_UNKNOWN',
    'MOVE_FAILED',
  ])('accepts the bounded lifecycle code %s', (code) => {
    expect(moveSelectionErrorCodeSchema.parse(code)).toBe(code);
  });

  it('rejects upstream and arbitrary error codes', () => {
    for (const code of [
      'rehome_conflict',
      'rehome_unknown_outcome',
      '<private-error>',
    ]) {
      expect(moveSelectionErrorCodeSchema.safeParse(code).success).toBe(false);
    }
  });
});

describe('moveSelectionBodySchema', () => {
  it('accepts a bounded move request', () => {
    expect(
      moveSelectionBodySchema.parse({
        selectedNodeIds: ['node-a', 'node-b'],
        destination: { kind: 'existing', canvasId: 'canvas-b' },
        createSourcePreview: true,
        expectedSourceVersion: 7,
      }),
    ).toEqual({
      selectedNodeIds: ['node-a', 'node-b'],
      destination: { kind: 'existing', canvasId: 'canvas-b' },
      createSourcePreview: true,
      expectedSourceVersion: 7,
    });
  });

  it('rejects empty selections and unknown fields', () => {
    expect(
      moveSelectionBodySchema.safeParse({
        selectedNodeIds: [],
        destination: { kind: 'existing', canvasId: 'canvas-b' },
        createSourcePreview: true,
        expectedSourceVersion: 7,
      }).success,
    ).toBe(false);
    expect(
      moveSelectionBodySchema.safeParse({
        selectedNodeIds: ['node-a'],
        destination: { kind: 'new', title: '  ' },
        createSourcePreview: true,
        expectedSourceVersion: 7,
      }).success,
    ).toBe(false);
  });

  it('requires an explicit source Preview choice', () => {
    expect(
      moveSelectionBodySchema.safeParse({
        selectedNodeIds: ['node-a'],
        destination: { kind: 'existing', canvasId: 'canvas-b' },
        expectedSourceVersion: 7,
      }).success,
    ).toBe(false);
  });

  it('accepts optional closure and resolution flags', () => {
    expect(
      moveSelectionBodySchema.parse({
        selectedNodeIds: ['node-a'],
        destination: { kind: 'new', title: 'Child Space', asChild: true },
        createSourcePreview: true,
        expectedSourceVersion: 3,
        expectedMovedNodeIds: ['node-a', 'node-b'],
        acceptPendingChanges: true,
        includeLinkedPdfOwners: true,
        allowMissingArtifacts: true,
      }),
    ).toMatchObject({
      expectedMovedNodeIds: ['node-a', 'node-b'],
      acceptPendingChanges: true,
      includeLinkedPdfOwners: true,
      allowMissingArtifacts: true,
    });
  });
});

describe('moveSelectionErrorDetailsSchema', () => {
  it('accepts bounded resolution and blocking details and rejects empty resolution payloads', () => {
    expect(
      moveSelectionErrorDetailsSchema.safeParse({
        kind: 'resolution_required',
        pendingChanges: {
          changeCount: 2,
          affectedNodes: [
            { nodeId: 'node-q', label: 'Agent 1', nodeType: 'question' },
          ],
        },
        linkedPdfNotes: [
          {
            noteNode: { nodeId: 'node-n', label: 'Notes', nodeType: 'note' },
            pdfNode: { nodeId: 'node-p', label: 'Paper', nodeType: 'pdf' },
          },
        ],
        missingArtifacts: {
          affectedNodes: [
            { nodeId: 'node-i', label: 'Image', nodeType: 'image' },
          ],
        },
      }).success,
    ).toBe(true);

    expect(
      moveSelectionErrorDetailsSchema.safeParse({
        kind: 'blocked',
        blockingNodes: [
          { nodeId: 'node-q', label: 'Running Agent', nodeType: 'question' },
        ],
      }).success,
    ).toBe(true);

    expect(
      moveSelectionErrorDetailsSchema.safeParse({
        kind: 'resolution_required',
      }).success,
    ).toBe(false);
  });
});

describe('moveSelectionResponseSchema', () => {
  it('accepts the durable move outcome', () => {
    expect(
      moveSelectionResponseSchema.safeParse({
        transferId: 'transfer-a',
        destination: {
          canvasId: 'canvas-b',
          title: 'Destination',
          created: false,
        },
        sourcePreviewNodeId: 'node-preview',
        sourceVersion: 8,
        destinationVersion: 4,
        roots: [
          {
            sourceNodeId: 'node-a',
            destinationNodeId: 'node-z',
            label: 'Moved',
          },
        ],
        movedNodeCount: 1,
        movedFrameCount: 0,
        preservedEdgeCount: 0,
        omittedBoundaryEdges: [],
        renamedNodes: [],
        movedConversationCount: 1,
      }).success,
    ).toBe(true);
  });

  it('accepts an outcome without a source Preview', () => {
    expect(
      moveSelectionResponseSchema.safeParse({
        transferId: 'transfer-a',
        destination: {
          canvasId: 'canvas-b',
          title: 'Destination',
          created: false,
        },
        sourcePreviewNodeId: null,
        sourceVersion: 8,
        destinationVersion: 4,
        roots: [],
        movedNodeCount: 1,
        movedFrameCount: 0,
        preservedEdgeCount: 0,
        omittedBoundaryEdges: [],
        renamedNodes: [],
        movedConversationCount: 0,
      }).success,
    ).toBe(true);
  });
});
