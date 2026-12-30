// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentTurnFailedError, type ApiError } from './_client';
import {
  agentApi,
  getAgentConversationOwner,
  streamAgentConversationOwner,
} from './agent';

import type { AgentStreamCallbacks } from './agent';
import type { AgentHostStreamEvent } from '@huabu/shared';

function frame(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function callbacks(): AgentStreamCallbacks {
  return {
    onEvent: vi.fn(),
    onAccepted: vi.fn(),
    onReceived: vi.fn(),
    onError: vi.fn(),
    onComplete: vi.fn(),
  };
}

function respond(events: AgentHostStreamEvent[]) {
  const fetchMock = vi
    .fn()
    .mockResolvedValue(
      new Response(
        events.map((event) => frame(event.type, event.data)).join(''),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('does not present completion when a numbered reply skipped a delta', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          `id: 1\n${frame('text_delta', { content: 'first' })}id: 3\n${frame('done', {})}`,
        ),
    ),
  );
  const receive = callbacks();
  await expect(agentApi.reconnectStream('a', 'space', receive)).rejects.toThrow(
    'sequence gap',
  );
  expect(receive.onEvent).toHaveBeenCalledOnce();
  expect(receive.onComplete).not.toHaveBeenCalled();
});

it('keeps durable receipt separate from turn acceptance', async () => {
  const receipt = {
    threadId: 'thread-a',
    messageId: 'message-a',
    requestId: 'message-a',
    received: true as const,
    status: 'queued' as const,
  };
  respond([
    { type: 'received', data: receipt },
    { type: 'end', data: {} },
  ]);
  const receive = callbacks();
  await agentApi.streamMessage('Hello', 'thread-a', 'operate', receive);
  expect(receive.onReceived).toHaveBeenCalledWith(receipt);
  expect(receive.onAccepted).not.toHaveBeenCalled();
});

it('times out only the short owner query after ten seconds and permits a later read', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(
    (_url, options: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        options.signal?.addEventListener(
          'abort',
          () => reject(options.signal?.reason),
          { once: true },
        );
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  const request = getAgentConversationOwner('canvas', 'thread');
  const failure = expect(request).rejects.toMatchObject({
    status: 408,
    message: 'Unable to refresh the conversation: the status query timed out',
  });
  await vi.advanceTimersByTimeAsync(9999);
  expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await failure;
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ threadId: 'thread' })),
  );
  await expect(getAgentConversationOwner('canvas', 'thread')).resolves.toEqual({
    threadId: 'thread',
  });
});

it('times out a state stream without a first snapshot, but not a slow Agent after a snapshot', async () => {
  vi.useFakeTimers();
  let write!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async (_url, options: RequestInit) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              write = controller;
              options.signal?.addEventListener(
                'abort',
                () => controller.error(options.signal?.reason),
                { once: true },
              );
            },
          }),
        ),
    ),
  );
  const controller = new AbortController();
  const receive = vi.fn();
  const first = streamAgentConversationOwner(
    'canvas',
    'thread',
    receive,
    controller.signal,
  );
  const failure = expect(first).rejects.toMatchObject({
    status: 408,
    message: 'Unable to refresh the conversation: the status query timed out',
  });
  await vi.advanceTimersByTimeAsync(10_000);
  await failure;
  const second = streamAgentConversationOwner(
    'canvas',
    'thread',
    receive,
    controller.signal,
  );
  const stopped = expect(second).rejects.toMatchObject({ name: 'AbortError' });
  await vi.advanceTimersByTimeAsync(0);
  write.enqueue(
    new TextEncoder().encode(
      'event: snapshot\ndata: {"streamId":"s","revision":1,"value":{"state":"ready","owner":{}}}\n\n',
    ),
  );
  await vi.advanceTimersByTimeAsync(20_000);
  expect(receive).toHaveBeenCalledOnce();
  expect(controller.signal.aborted).toBe(false);
  controller.abort();
  await stopped;
});

it('does not let heartbeats extend the first-owner-snapshot deadline', async () => {
  vi.useFakeTimers();
  let write!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async (_url, options: RequestInit) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              write = controller;
              options.signal?.addEventListener(
                'abort',
                () => controller.error(options.signal?.reason),
                { once: true },
              );
            },
          }),
        ),
    ),
  );
  const receive = vi.fn();
  const request = streamAgentConversationOwner(
    'canvas',
    'thread',
    receive,
    new AbortController().signal,
  );
  const failure = expect(request).rejects.toMatchObject({ status: 408 });
  await vi.advanceTimersByTimeAsync(0);
  write.enqueue(new TextEncoder().encode(': ok\n\n'));
  await vi.advanceTimersByTimeAsync(9999);
  write.enqueue(new TextEncoder().encode(': ping\n\n'));
  expect(receive).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await failure;
});

describe('agent API host acceptance', () => {
  it.each([undefined, null, 'off'] as const)(
    'preserves reasoning-effort reset intent on the wire: %s',
    async (reasoningEffort) => {
      const fetchMock = respond([{ type: 'end', data: {} }]);
      await agentApi.streamMessage(
        'Hello',
        'thread-a',
        'operate',
        callbacks(),
        {
          reasoningEffort,
        },
      );
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      if (reasoningEffort === undefined) {
        expect(body).not.toHaveProperty('reasoningEffort');
      } else {
        expect(body.reasoningEffort).toBe(reasoningEffort);
      }
    },
  );

  it.each([undefined, 'reconcile'] as const)(
    'sends the same request identity to dispatch and Stop (reason: %s)',
    async (reason) => {
      const fetchMock = respond([{ type: 'end', data: {} }]);
      await agentApi.streamMessage(
        'Hello',
        'thread-a',
        'operate',
        callbacks(),
        {
          requestId: 'request-a',
        },
      );
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
        requestId: 'request-a',
      });
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            stopped: false,
            acceptance: null,
            request: { id: 'request-a', accepted: false },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await expect(
        agentApi.stopThread('thread-a', 'canvas-a', 'request-a', reason),
      ).resolves.toMatchObject({
        request: { id: 'request-a', accepted: false },
      });
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
        requestId: 'request-a',
        ...(reason ? { reason } : {}),
      });
    },
  );

  it('sends quoted comments as structured input rather than interpolating the prompt', async () => {
    const fetchMock = respond([{ type: 'end', data: {} }]);
    const quotedComments = [
      {
        quote: 'Original reply',
        contextBefore: 'Before ',
        contextAfter: ' after',
        comment: 'Explain this.',
      },
    ];
    await agentApi.streamMessage('', 'thread-a', 'operate', callbacks(), {
      quotedComments,
    });
    const options = fetchMock.mock.calls[0]?.[1];
    if (typeof options?.body !== 'string')
      throw new Error('Missing request body');
    expect(JSON.parse(options.body)).toMatchObject({
      content: '',
      quotedComments,
    });
    expect(options.body).not.toContain('<quoted_comments>');
  });

  it('sends hidden visible-Canvas grounding with an Ink request', async () => {
    const fetchMock = respond([{ type: 'end', data: {} }]);
    const groundingVisual = {
      kind: 'visible-canvas' as const,
      dataUrl: 'data:image/png;base64,cG5n',
      viewport: {
        x: 0,
        y: 0,
        zoom: 1,
        width: 100,
        height: 100,
        devicePixelRatio: 1,
      },
      crop: { x: 0, y: 0, width: 100, height: 100 },
      selectedNodeIds: ['note-1'],
      strokeSubsets: [{ nodeId: 'sketch-1', strokeIds: ['stroke-1'] }],
    };
    const inkResources = [
      {
        id: 'sigil',
        fingerprint: '0123456789abcdef',
        targetNodeId: 'paper',
        targetType: 'pdf' as const,
        label: 'Paper',
        sourceBounds: { x: 0, y: 0, width: 40, height: 40 },
        sources: [1, 2, 3, 4].map((i) => ({
          nodeId: 'sketch-1',
          strokeId: `stroke-${i}`,
        })),
      },
    ];

    await agentApi.streamMessage('', 'thread-a', 'operate', callbacks(), {
      inputKind: 'ink-intent',
      canvasId: 'canvas-a',
      canvasContext: {
        selectedNodes: [
          { id: 'sketch-1', type: 'sketch', strokeIds: ['stroke-1'] },
          { id: 'note-1', type: 'note' },
        ],
      },
      groundingVisual,
      inkResources,
    });

    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body.groundingVisual).toEqual(groundingVisual);
    expect(body.inkResources).toEqual(inkResources);
  });

  it('returns durable acceptance from stop', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            stopped: true,
            acceptance: { threadId: 'thread-a', turnStartSeq: 2 },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    await expect(agentApi.stopThread('thread-a', 'canvas-a')).resolves.toEqual({
      stopped: true,
      acceptance: { threadId: 'thread-a', turnStartSeq: 2 },
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      expect.stringContaining('/agent/stop/thread-a?canvasId=canvas-a'),
      expect.anything(),
    );
  });

  it('preserves an unknown stop outcome as a rejected request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));

    await expect(agentApi.stopThread('thread-a')).rejects.toThrow('offline');
  });

  it.each([
    { data: null },
    { data: {} },
    { data: { threadId: '', turnStartSeq: 1 } },
    { data: { threadId: 'thread-a', turnStartSeq: 0 } },
    { data: { threadId: 'thread-a', turnStartSeq: -1 } },
    { data: { threadId: 'thread-a', turnStartSeq: 1.5 } },
    { data: { threadId: 'thread-a', turnStartSeq: '1' } },
  ])('rejects invalid acceptance payload $data', async ({ data }) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(frame('accepted', data))),
    );
    const handlers = callbacks();
    await agentApi.streamMessage('', 'thread-a', 'operate', handlers, {
      inputKind: 'ink-intent',
    });
    expect(handlers.onAccepted).not.toHaveBeenCalled();
    expect(handlers.onEvent).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledExactlyOnceWith(
      new Error('Invalid agent acceptance'),
    );
  });

  it('delivers acceptance before stream completion without changing onEvent', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream)));
    const handlers = callbacks();
    const pending = agentApi.streamMessage(
      '',
      'thread-a',
      'operate',
      handlers,
      { inputKind: 'ink-intent' },
    );
    const encoder = new TextEncoder();
    const accepted = { threadId: 'thread-a', turnStartSeq: 7 };
    try {
      controller.enqueue(encoder.encode(frame('accepted', accepted)));
      await vi.waitFor(() =>
        expect(handlers.onAccepted).toHaveBeenCalledExactlyOnceWith(accepted),
      );
      expect(handlers.onEvent).not.toHaveBeenCalled();
      expect(handlers.onComplete).not.toHaveBeenCalled();
    } finally {
      controller.enqueue(
        encoder.encode(
          frame('text_delta', { content: 'Answer' }) + frame('end', {}),
        ),
      );
      controller.close();
      await pending;
    }
    expect(handlers.onEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'text_delta',
      data: { content: 'Answer' },
    });
    expect(handlers.onComplete).toHaveBeenCalledOnce();
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it('sends inputKind only when supplied and preserves empty Ink content', async () => {
    const fetchMock = respond([{ type: 'end', data: {} }]);
    await agentApi.streamMessage('', 'thread-a', 'ask', callbacks(), {
      inputKind: 'ink-intent',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      content: '',
      inputKind: 'ink-intent',
      mode: 'ask',
    });
    await agentApi.streamMessage('Hello', 'thread-b', 'ask', callbacks());
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty(
      'inputKind',
    );
  });

  it('keeps onAccepted optional for existing event consumers', async () => {
    respond([
      { type: 'accepted', data: { threadId: 'thread-a', turnStartSeq: 1 } },
      { type: 'text_delta', data: { content: 'Legacy' } },
      { type: 'end', data: {} },
    ]);
    const handlers = {
      onEvent: vi.fn(),
      onError: vi.fn(),
      onComplete: vi.fn(),
    };
    await agentApi.streamMessage('Hello', 'thread-a', 'ask', handlers);
    expect(handlers.onEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'text_delta',
      data: { content: 'Legacy' },
    });
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(handlers.onComplete).toHaveBeenCalledOnce();
  });

  it('reports a stream that closes without a terminal event as an error', async () => {
    respond([
      { type: 'accepted', data: { threadId: 'thread-a', turnStartSeq: 1 } },
      { type: 'text_delta', data: { content: 'Partial' } },
    ]);
    const handlers = callbacks();
    await agentApi.streamMessage('Hi', 'thread-a', 'operate', handlers);
    expect(handlers.onAccepted).toHaveBeenCalledOnce();
    expect(handlers.onError).toHaveBeenCalledExactlyOnceWith(
      new Error('Agent stream ended before a terminal event'),
    );
    expect(handlers.onComplete).not.toHaveBeenCalled();
  });

  it('does not infer acceptance from meta or from a preparation error', async () => {
    respond([
      { type: 'meta', data: { threadId: 'thread-a', mode: 'operate' } },
      { type: 'error', data: { error: 'Ink could not be prepared' } },
      { type: 'accepted', data: { threadId: 'thread-a', turnStartSeq: 1 } },
      { type: 'end', data: {} },
    ]);
    const handlers = callbacks();
    await agentApi.streamMessage('', 'thread-a', 'operate', handlers, {
      inputKind: 'ink-intent',
    });
    expect(handlers.onAccepted).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledExactlyOnceWith(
      new AgentTurnFailedError('Ink could not be prepared'),
    );
    expect(handlers.onComplete).not.toHaveBeenCalled();
  });

  it('preserves a structured pre-stream rejection for retry classification', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            message: 'Select the strokes again.',
            code: 'ink_visual_unavailable',
          }),
          {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      ),
    );
    const handlers = callbacks();

    await agentApi.streamMessage('', 'thread-a', 'operate', handlers, {
      inputKind: 'ink-intent',
    });

    expect(handlers.onAccepted).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining<Partial<ApiError>>({
        name: 'ApiError',
        message: 'Select the strokes again.',
        status: 409,
        code: 'ink_visual_unavailable',
      }),
    );
  });

  it('shares acceptance parsing with reconnect while suppressing meta', async () => {
    const accepted = { threadId: 'thread-a', turnStartSeq: 3 };
    respond([
      { type: 'meta', data: { threadId: 'thread-a', mode: 'ask' } },
      { type: 'accepted', data: accepted },
      { type: 'end', data: {} },
    ]);
    const handlers = callbacks();
    await expect(
      agentApi.reconnectStream('thread-a', 'canvas-a', handlers),
    ).resolves.toEqual({ status: 'completed' });
    expect(handlers.onAccepted).toHaveBeenCalledExactlyOnceWith(accepted);
    expect(handlers.onEvent).not.toHaveBeenCalled();
  });
});
