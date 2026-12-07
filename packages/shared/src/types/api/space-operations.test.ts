// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  AGENT_COMMAND_SCHEMAS,
  SPACE_EXECUTE_MAX_COMMANDS,
  agentCanvasCommandSchema,
  builtInAgentCanvasCommandSchema,
  inspectNodesQuerySchema,
  rfsExecuteRequestSchema,
  spaceQueryResponseSchema,
} from './space-operations.js';
import {
  AGENT_CANVAS_COMMAND_TYPES,
  CANVAS_NODE_TYPES,
} from '../canvas/index.js';

it('shares Canvas source addresses with strict Space SEARCH responses', () => {
  const match = {
    nodeId: 'note',
    nodeType: 'note',
    label: 'Note',
    field: 'content',
    snippet: 'needle',
    matchStart: 0,
    matchLength: 6,
    occurrenceIndex: 0,
    source: { hash: 'a'.repeat(64), offset: 10, length: 6 },
  };
  const response = (value: object) => ({
    type: 'SEARCH',
    result: {
      count: 1,
      truncated: false,
      matches: [{ tier: 'content', match: value }],
    },
    basis: 'b1.00000000-0000-4000-8000-000000000000.1',
  });
  expect(spaceQueryResponseSchema.parse(response(match))).toEqual(
    response(match),
  );
  expect(
    spaceQueryResponseSchema.safeParse(
      response({
        ...match,
        source: { ...match.source, offset: -1 },
      }),
    ).success,
  ).toBe(false);
  expect(
    spaceQueryResponseSchema.safeParse(
      response({
        ...match,
        unexpected: true,
      }),
    ).success,
  ).toBe(false);
});

describe('agentCanvasCommandSchema', () => {
  it('accepts initialization by PDF ID at both public boundaries without caller-assigned Note IDs', () => {
    const command = { type: 'INITIALIZE_PDF_NOTE', nodeId: 'node-paper' };
    for (const schema of [
      agentCanvasCommandSchema,
      builtInAgentCanvasCommandSchema,
    ]) {
      expect(schema.parse(command)).toEqual(command);
      expect(
        schema.safeParse({ ...command, noteNodeId: 'node-existing' }).success,
      ).toBe(false);
      expect(schema.safeParse({ ...command, nodeId: '' }).success).toBe(false);
    }
  });

  it('rejects the retired Pin command at both agent boundaries', () => {
    const command = {
      type: 'SET_PORTAL_NODE_PINS',
      updates: [
        {
          sourceCanvasId: 'canvas-source',
          sourceNodeIds: ['node-source'],
          pinned: true,
        },
      ],
    };
    expect(agentCanvasCommandSchema.safeParse(command).success).toBe(false);
    expect(builtInAgentCanvasCommandSchema.safeParse(command).success).toBe(
      false,
    );
    expect(AGENT_CANVAS_COMMAND_TYPES).not.toContain(command.type);
  });

  it.each(['canvasRef', 'frameRef', 'nodeRef'])(
    'retires the %s node kind',
    (nodeType) => {
      expect(CANVAS_NODE_TYPES).not.toContain(nodeType);
      const command = {
        type: 'CREATE_NODES',
        nodes: [{ nodeType, position: { x: 0, y: 0 } }],
      };
      expect(agentCanvasCommandSchema.safeParse(command).success).toBe(false);
      expect(builtInAgentCanvasCommandSchema.safeParse(command).success).toBe(
        false,
      );
    },
  );

  it('keeps spacePreview, Data, and Frame as supported canvas node kinds and accepts non-cyclic JSON Schema conversion', () => {
    expect(CANVAS_NODE_TYPES).toContain('spacePreview');
    expect(CANVAS_NODE_TYPES).toContain('frame');
    expect(CANVAS_NODE_TYPES).toContain('data');

    const createData = {
      type: 'CREATE_NODES',
      nodes: [
        {
          nodeType: 'data',
          position: { x: 10, y: 20 },
          data: {
            label: 'Config',
            content: '{"confirmed":true}',
            dataSchema: {
              type: 'object',
              properties: { confirmed: { type: 'boolean' } },
              required: ['confirmed'],
              additionalProperties: false,
            },
          },
        },
      ],
    };
    expect(agentCanvasCommandSchema.safeParse(createData).success).toBe(true);
    expect(
      agentCanvasCommandSchema.safeParse({
        type: 'CREATE_NODES',
        nodes: [
          {
            nodeType: 'data',
            position: { x: 0, y: 0 },
            data: {
              dataSchema: {
                type: 'object',
                properties: { apiToken: { type: 'string' } },
                additionalProperties: false,
              },
            },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('keeps the schema registry aligned with the agent command catalogue', () => {
    expect(Object.keys(AGENT_COMMAND_SCHEMAS).sort()).toEqual(
      [...AGENT_CANVAS_COMMAND_TYPES].sort(),
    );
  });

  it('accepts revision-guarded content and dataSchema updates and documents expectRev for external callers only', () => {
    expect(
      agentCanvasCommandSchema.safeParse({
        type: 'MERGE_NODE_DATA',
        patches: [
          {
            nodeId: 'node-1',
            expectRev: 'rev-1',
            patch: { content: 'Updated' },
          },
          {
            nodeId: 'node-2',
            expectRev: 'rev-2',
            patch: { dataSchema: null },
          },
        ],
      }).success,
    ).toBe(true);
    expect(AGENT_COMMAND_SCHEMAS.MERGE_NODE_DATA.description).toContain(
      'dataSchema',
    );
    expect(AGENT_COMMAND_SCHEMAS.MERGE_NODE_DATA.description).toContain(
      'without content or dataSchema is ignored',
    );
    expect(
      JSON.stringify(builtInAgentCanvasCommandSchema.toJSONSchema()),
    ).not.toContain('expectRev');
  });

  it('requires explicit positions and rejects caller-assigned create ids', () => {
    const missingPosition = agentCanvasCommandSchema.safeParse({
      type: 'CREATE_NODES',
      nodes: [{ nodeType: 'note', data: { label: 'Draft' } }],
    });
    const callerAssignedId = agentCanvasCommandSchema.safeParse({
      type: 'CREATE_NODES',
      nodes: [
        {
          id: 'node-invented',
          nodeType: 'note',
          position: { x: 0, y: 0 },
        },
      ],
    });

    expect(missingPosition.success).toBe(false);
    expect(callerAssignedId.success).toBe(false);
  });

  it('rejects UI-only commands', () => {
    expect(
      agentCanvasCommandSchema.safeParse({
        type: 'SET_NODE_SELECTION',
        nodeIds: ['node-1'],
      }).success,
    ).toBe(false);
  });

  it('rejects caller-owned authorship metadata', () => {
    expect(
      agentCanvasCommandSchema.safeParse({
        type: 'CONNECT_NODES',
        edges: [
          {
            source: 'node-1',
            target: 'node-2',
            style: { label: 'supports', labelSource: 'user' },
          },
        ],
      }).success,
    ).toBe(false);
  });
});

describe('Space operation limits', () => {
  it('accepts a thread association only on inspect-node results', () => {
    const node = {
      id: 'node-agent',
      type: 'question',
      filename: 'nodes/Agent.md',
      position: { x: 0, y: 0 },
      absolutePosition: { x: 0, y: 0 },
      size: { width: 200, height: 80 },
      threadId: 'thread-agent',
    };

    expect(
      spaceQueryResponseSchema.safeParse({
        type: 'INSPECT_NODES',
        result: {
          count: 1,
          total: 1,
          truncated: false,
          nodes: [node],
        },
        basis: 'b1.00000000-0000-4000-8000-000000000000.1',
      }).success,
    ).toBe(true);
    expect(
      spaceQueryResponseSchema.safeParse({
        type: 'GET_SPACE_OUTLINE',
        result: {
          version: 1,
          bbox: null,
          nodes: [node],
          edges: [],
          spatial: { clusters: [] },
        },
        basis: 'b1.00000000-0000-4000-8000-000000000000.1',
      }).success,
    ).toBe(false);
  });

  it('requires a basis on every query response', () => {
    const response = {
      type: 'INSPECT_EDGES',
      result: { count: 0, total: 0, truncated: false, edges: [] },
    };
    expect(spaceQueryResponseSchema.safeParse(response).success).toBe(false);
    expect(
      spaceQueryResponseSchema.safeParse({
        ...response,
        basis: 'b1.00000000-0000-4000-8000-000000000000.1',
      }).success,
    ).toBe(true);
  });

  it('accepts an optional request id and basis on execute', () => {
    const commands = [{ type: 'DELETE_NODES', nodeIds: ['node-1'] }];
    expect(
      rfsExecuteRequestSchema.safeParse({
        operationId: '11111111-1111-4111-8111-111111111111',
        basis: 'b1.00000000-0000-4000-8000-000000000000.1',
        commands,
      }).success,
    ).toBe(true);
    expect(
      rfsExecuteRequestSchema.safeParse({ operationId: 'run-1', commands })
        .success,
    ).toBe(false);
    expect(
      rfsExecuteRequestSchema.safeParse({ basis: 'b'.repeat(129), commands })
        .success,
    ).toBe(false);
  });

  it('bounds inspect results', () => {
    expect(
      inspectNodesQuerySchema.safeParse({
        type: 'INSPECT_NODES',
        ids: ['node-1'],
        limit: 201,
      }).success,
    ).toBe(false);
  });

  it('bounds execute batches', () => {
    const command = {
      type: 'DELETE_NODES' as const,
      nodeIds: ['node-1'],
    };
    expect(
      rfsExecuteRequestSchema.safeParse({
        commands: Array.from(
          { length: SPACE_EXECUTE_MAX_COMMANDS + 1 },
          () => command,
        ),
      }).success,
    ).toBe(false);
  });
});
