// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  watch: vi.fn(),
  get: vi.fn(),
  toast: vi.fn(),
  save: vi.fn(),
  workspace: { workspaceId: 'w1', isSyncing: false },
  canvas: { canvasId: 'space-1', nodes: [] as Array<{ id: string }> },
  listeners: new Set<() => void>(),
}));

vi.mock('@/api/spaceAssistant', () => ({
  submitSpaceDispatch: mocks.submit,
  watchSpaceDispatch: mocks.watch,
  getSpaceDispatch: mocks.get,
}));
vi.mock('@/components/Common/Toast', () => ({ toast: mocks.toast }));
vi.mock('@/store/spaceDocumentStore', () => ({
  saveSpaceForSubmission: mocks.save,
}));
vi.mock('@/store/workspaceStore', () => ({
  useWorkspaceStore: { getState: () => mocks.workspace },
}));
vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  },
}));
vi.mock('@/store/canvasStore', () => ({
  default: {
    getState: () => mocks.canvas,
    subscribe: (listener: () => void) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
  },
}));

import { useImportPlaceholderStore } from '@/store/importPlaceholderStore';

import { sendToSpaceAssistant } from './spaceAssistantDispatch';

import type { SpaceDispatchView } from '@huabu/shared';

const view = (
  phase: SpaceDispatchView['phase'],
  extra: Partial<SpaceDispatchView> = {},
): SpaceDispatchView => ({
  requestId: 'r',
  canvasId: 'space-1',
  phase,
  ...extra,
});

const send = () =>
  sendToSpaceAssistant({
    canvasId: 'space-1',
    turn: { content: 'make a chart' },
    source: { x: 0, y: 0, width: 100, height: 100 },
    sourceNodeIds: ['n1'],
    agentBinding: { kind: 'external', profileId: 'claude', alias: 'Claude' },
  });

const cards = () => useImportPlaceholderStore.getState().placeholders;

/** Let the follow-up work that is not awaited by `send` run. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  mocks.canvas = { canvasId: 'space-1', nodes: [] };
  mocks.workspace = { workspaceId: 'w1', isSyncing: false };
  mocks.listeners.clear();
  useImportPlaceholderStore.setState({ placeholders: [] });
  mocks.save.mockResolvedValue(undefined);
  mocks.submit.mockResolvedValue(view('queued'));
  mocks.watch.mockImplementation(
    async (
      _id: string,
      _canvas: string,
      on: (v: SpaceDispatchView) => void,
    ) => {
      on(view('thinking'));
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('sendToSpaceAssistant', () => {
  it('shows the card before the server has answered, below the source', async () => {
    let accept: (v: SpaceDispatchView) => void = () => undefined;
    mocks.submit.mockReturnValue(new Promise((resolve) => (accept = resolve)));
    const sending = send();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toMatchObject({
      canvasId: 'space-1',
      nodeType: 'question',
      status: 'spaceAssistant.arranging',
    });
    expect(cards()[0]?.y).toBeGreaterThan(100);
    accept(view('queued'));
    expect(await sending).toBe(true);
  });

  it('gives a second message about the same node a place of its own while the first card waits', async () => {
    const first = send();
    const second = sendToSpaceAssistant({
      canvasId: 'space-1',
      turn: { content: 'and a table' },
      source: { x: 0, y: 0, width: 100, height: 100 },
      sourceNodeIds: ['n1'],
      agentBinding: { kind: 'internal' },
    });
    const [a, b] = cards();
    expect(a && b).toBeTruthy();
    const apart =
      Math.abs((a?.x ?? 0) - (b?.x ?? 0)) >= (a?.width ?? 1) ||
      Math.abs((a?.y ?? 0) - (b?.y ?? 0)) >= (a?.height ?? 1);
    expect(apart).toBe(true);
    void first;
    void second;
  });

  it('does not send a saved selection to a copied Space after switching Workspaces', async () => {
    mocks.save.mockImplementationOnce(async () => {
      mocks.workspace.workspaceId = 'w2';
    });
    expect(await send()).toBe(false);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(cards()).toHaveLength(0);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.stringContaining('spaceHierarchy.workspaceChanged'),
      { tone: 'danger' },
    );
  });

  it('sends one request that carries the placement, sources and Agent', async () => {
    await send();
    const body = mocks.submit.mock.calls[0]?.[0];
    expect(body).toMatchObject({
      workspaceId: 'w1',
      canvasId: 'space-1',
      turn: { content: 'make a chart' },
      sourceNodeIds: ['n1'],
      agentBinding: { kind: 'external', profileId: 'claude' },
      placement: { x: expect.any(Number), y: expect.any(Number) },
    });
    expect(body.requestId).toMatch(/^request-/);
    expect(mocks.watch).toHaveBeenCalledWith(
      body.requestId,
      { canvasId: 'space-1', workspaceId: 'w1' },
      expect.any(Function),
    );
    expect(body.placement).toEqual({ x: cards()[0]?.x, y: cards()[0]?.y });
  });

  it('does not reconnect into another Workspace after the submission returns', async () => {
    mocks.submit.mockImplementationOnce(async () => {
      mocks.workspace.workspaceId = 'w2';
      return view('queued');
    });
    expect(await send()).toBe(true);
    expect(mocks.watch).not.toHaveBeenCalled();
    expect(cards()).toHaveLength(0);
  });

  it('sends the words of the selected notes for the router, which the selection context lacks', async () => {
    mocks.canvas.nodes = [
      {
        id: 'n1',
        type: 'note',
        position: { x: 0, y: 0 },
        data: { content: ' add a column to the chart ' },
      },
      {
        id: 'n2',
        type: 'note',
        position: { x: 0, y: 0 },
        data: { content: 'gone', contentMissing: true },
      },
    ] as never;
    await sendToSpaceAssistant({
      canvasId: 'space-1',
      turn: {
        content: '',
        canvasContext: {
          selectedNodes: [
            { id: 'n1', type: 'note' },
            { id: 'n2', type: 'note' },
          ],
        },
      },
      sourceNodeIds: ['n1', 'n2'],
      agentBinding: { kind: 'internal' },
    });
    expect(mocks.submit.mock.calls[0]?.[0].turn.selectionText).toBe(
      'add a column to the chart',
    );
  });

  it('sends a selection of more notes than a dispatch connects, cut to what the contract allows', async () => {
    const ids = Array.from({ length: 51 }, (_, index) => `n${index}`);
    await sendToSpaceAssistant({
      canvasId: 'space-1',
      turn: { content: 'group these' },
      sourceNodeIds: ids,
      agentBinding: { kind: 'internal' },
    });
    expect(mocks.submit.mock.calls[0]?.[0].sourceNodeIds).toEqual(
      ids.slice(0, 50),
    );
  });

  it('removes the card and says why when the server refuses', async () => {
    mocks.submit.mockRejectedValue(new Error('offline'));
    expect(await send()).toBe(false);
    expect(cards()).toHaveLength(0);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.stringContaining('offline'),
      { tone: 'danger' },
    );
    expect(mocks.watch).not.toHaveBeenCalled();
  });

  it('says when a router is starting or tidying up', async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(view('starting'));
        expect(cards()[0]?.status).toBe('spaceAssistant.starting');
        on(view('compacting'));
        expect(cards()[0]?.status).toBe('spaceAssistant.compacting');
        on(view('thinking'));
        expect(cards()[0]?.status).toBe('spaceAssistant.arranging');
        on(view('failed', { error: 'x' }));
      },
    );
    await send();
    await settle();
  });

  it('says it is slow after a while, and keeps saying so', async () => {
    let finish: () => void = () => undefined;
    let report: (v: SpaceDispatchView) => void = () => undefined;
    mocks.watch.mockImplementation(
      (_i: string, _c: string, on: (v: SpaceDispatchView) => void) =>
        new Promise<void>((resolve) => {
          report = on;
          finish = resolve;
        }),
    );
    await send();
    await vi.advanceTimersByTimeAsync(4_100);
    expect(cards()[0]?.status).toBe('spaceAssistant.slow');
    report(view('thinking'));
    expect(cards()[0]?.status).toBe('spaceAssistant.slow');
    report(view('compacting'));
    expect(cards()[0]?.status).toBe('spaceAssistant.compacting');
    finish();
  });

  it('keeps the card until the new node arrives, then swaps them in one step', async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(
          view('done', {
            outcome: {
              kind: 'new_worker',
              nodeId: 'node-new',
              threadId: 't',
              title: 'Chart',
            },
          }),
        );
      },
    );
    await send();
    await settle();
    expect(cards()).toHaveLength(1);
    mocks.canvas.nodes = [{ id: 'node-new' }];
    for (const listener of mocks.listeners) listener();
    await settle();
    expect(cards()).toHaveLength(0);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('gives up waiting for a node that never arrives', async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(
          view('done', {
            outcome: {
              kind: 'new_worker',
              nodeId: 'n',
              threadId: 't',
              title: '',
            },
          }),
        );
      },
    );
    await send();
    await vi.advanceTimersByTimeAsync(10_100);
    expect(cards()).toHaveLength(0);
  });

  it('tells which worker took the message', async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(
          view('done', {
            outcome: {
              kind: 'to_worker',
              nodeId: 'n',
              threadId: 't',
              title: 'Chart',
              delivery: 'new_turn',
            },
          }),
        );
      },
    );
    await send();
    await settle();
    expect(cards()).toHaveLength(0);
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('Chart'), {
      tone: 'info',
    });
  });

  it('says in one line that the default Agent took over', async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(
          view('done', {
            degraded: 'timeout',
            outcome: {
              kind: 'new_worker',
              nodeId: 'n',
              threadId: 't',
              title: '',
            },
          }),
        );
      },
    );
    await send();
    mocks.canvas.nodes = [{ id: 'n' }];
    for (const listener of mocks.listeners) listener();
    await settle();
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.stringContaining('Claude'),
      { tone: 'info' },
    );
    expect(cards()).toHaveLength(0);
  });

  it('reports a failed dispatch and clears the card', async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(view('failed', { error: 'disk full' }));
      },
    );
    await send();
    await settle();
    expect(cards()).toHaveLength(0);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.stringContaining('disk full'),
      { tone: 'danger' },
    );
  });

  it('checks an admitted message without reopening the stream or resending, until receipt fails', async () => {
    const admitted = view('waiting', { admitted: true });
    mocks.watch.mockImplementationOnce(async (_id, _query, on) => on(admitted));
    mocks.get.mockResolvedValue(admitted);
    await send();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(cards()).toHaveLength(1);
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.get).toHaveBeenCalledWith(
      mocks.submit.mock.calls[0]?.[0].requestId,
      { canvasId: 'space-1', workspaceId: 'w1' },
    );
    mocks.get.mockResolvedValue(view('failed', { error: 'cancelled' }));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(cards()).toHaveLength(0);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.stringContaining('cancelled'),
      { tone: 'danger' },
    );
    const checks = mocks.get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.get).toHaveBeenCalledTimes(checks);
    expect(mocks.watch).toHaveBeenCalledOnce();
    expect(mocks.submit).toHaveBeenCalledOnce();
  });

  it('recovers a missed receipt by GET and stops checking after a Workspace switch', async () => {
    const admitted = view('delivering', { admitted: true });
    mocks.watch.mockImplementation(async (_id, _query, on) => on(admitted));
    mocks.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(
      view('done', {
        outcome: {
          kind: 'to_worker',
          nodeId: 'n',
          threadId: 't',
          title: 'Chart',
        },
      }),
    );
    await send();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('Chart'), {
      tone: 'info',
    });
    await send();
    mocks.workspace.workspaceId = 'w2';
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.watch).toHaveBeenCalledTimes(2);
    expect(cards()).toHaveLength(0);
  });

  it('looks again when the stream drops, and does not lose the outcome', async () => {
    mocks.watch
      .mockRejectedValueOnce(new Error('network'))
      .mockImplementationOnce(
        async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
          on(
            view('done', {
              outcome: {
                kind: 'to_worker',
                nodeId: 'n',
                threadId: 't',
                title: 'Chart',
              },
            }),
          );
        },
      );
    await send();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.watch).toHaveBeenCalledTimes(2);
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('Chart'), {
      tone: 'info',
    });
  });

  it("says a hand-over queued behind the worker's running step is queued", async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(
          view('done', {
            outcome: {
              kind: 'to_worker',
              nodeId: 'n',
              threadId: 't',
              title: 'Chart',
              delivery: 'next_turn',
            },
          }),
        );
      },
    );
    await send();
    await settle();
    expect(mocks.toast).toHaveBeenCalledWith('spaceAssistant.queued', {
      tone: 'info',
    });
  });

  it('swaps the card in the step the node arrives, before the dispatch settles', async () => {
    let report: (v: SpaceDispatchView) => void = () => undefined;
    let finish: () => void = () => undefined;
    mocks.watch.mockImplementation(
      (_i: string, _c: string, on: (v: SpaceDispatchView) => void) =>
        new Promise<void>((resolve) => {
          report = on;
          finish = resolve;
        }),
    );
    await send();
    report(
      view('delivering', {
        outcome: {
          kind: 'new_worker',
          nodeId: 'node-new',
          threadId: 't',
          title: '',
        },
      }),
    );
    await settle();
    expect(cards()).toHaveLength(1);
    mocks.canvas.nodes = [{ id: 'node-new' }];
    for (const listener of mocks.listeners) listener();
    await settle();
    expect(cards()).toHaveLength(0);
    finish();
  });

  it('keeps the request id the caller gave, so a retry is the same dispatch', async () => {
    await sendToSpaceAssistant({
      canvasId: 'space-1',
      turn: { content: 'x' },
      source: { x: 0, y: 0, width: 10, height: 10 },
      sourceNodeIds: [],
      agentBinding: { kind: 'internal' },
      requestId: 'request-fixed',
    });
    expect(mocks.submit.mock.calls[0]?.[0].requestId).toBe('request-fixed');
  });

  it('says so when the chosen Agent could not take it and a new one was started', async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(
          view('done', {
            degraded: 'worker_unavailable',
            outcome: {
              kind: 'new_worker',
              nodeId: 'n',
              threadId: 't',
              title: '',
            },
          }),
        );
      },
    );
    await send();
    mocks.canvas.nodes = [{ id: 'n' }];
    for (const listener of mocks.listeners) listener();
    await settle();
    expect(mocks.toast).toHaveBeenCalledWith(
      'spaceAssistant.workerUnavailable',
      {
        tone: 'info',
      },
    );
  });

  it('warns when a steered message may not have reached the Agent', async () => {
    mocks.watch.mockImplementation(
      async (_i: string, _c: string, on: (v: SpaceDispatchView) => void) => {
        on(
          view('done', {
            outcome: {
              kind: 'to_worker',
              nodeId: 'n',
              threadId: 't',
              title: 'Pricing',
              delivery: 'next_turn',
              unconfirmed: true,
            },
          }),
        );
      },
    );
    await send();
    await settle();
    expect(mocks.toast).toHaveBeenCalledWith(
      'spaceAssistant.maybeNotDelivered {"title":"Pricing"}',
      { tone: 'warning' },
    );
  });

  it('places a message that names no area below its first node', async () => {
    mocks.canvas.nodes = [
      {
        id: 'src',
        type: 'note',
        position: { x: 400, y: 100 },
        measured: { width: 300, height: 200 },
      },
    ] as never;
    await sendToSpaceAssistant({
      canvasId: 'space-1',
      turn: { content: 'x' },
      sourceNodeIds: ['src'],
      agentBinding: { kind: 'internal' },
    });
    const card = cards()[0];
    // Centred under the node, below its bottom edge.
    expect(card?.y).toBeGreaterThan(300);
    expect((card?.x ?? 0) + (card?.width ?? 0) / 2).toBeCloseTo(550, 0);
  });

  it('places a message that names neither area nor node near the centre of the view', async () => {
    mocks.canvas.nodes = [];
    await sendToSpaceAssistant({
      canvasId: 'space-1',
      turn: { content: 'x' },
      sourceNodeIds: [],
      agentBinding: { kind: 'internal' },
    });
    const card = cards()[0];
    expect(card).toBeDefined();
    // Free space around the centre, which is the origin when the view is not mounted.
    expect(Math.abs((card?.x ?? 0) + (card?.width ?? 0) / 2)).toBeLessThan(400);
  });

  it('places a message about a node inside a Frame by where the node really is', async () => {
    mocks.canvas.nodes = [
      {
        id: 'frame',
        type: 'frame',
        position: { x: 1000, y: 1000 },
        width: 800,
        height: 600,
      },
      {
        id: 'inner',
        type: 'note',
        parentId: 'frame',
        position: { x: 50, y: 40 },
        measured: { width: 200, height: 100 },
      },
    ] as never;
    await sendToSpaceAssistant({
      canvasId: 'space-1',
      turn: { content: 'x' },
      sourceNodeIds: ['inner'],
      agentBinding: { kind: 'internal' },
    });
    // Near the frame's offset, not near the origin.
    expect(cards()[0]?.x).toBeGreaterThan(900);
    expect(cards()[0]?.y).toBeGreaterThan(1000);
  });

  it('saves the Space before it posts, with the card already showing', async () => {
    let saved: () => void = () => undefined;
    mocks.save.mockReturnValue(
      new Promise<void>((resolve) => {
        saved = resolve;
      }),
    );
    const sending = send();
    expect(cards()).toHaveLength(1);
    await settle();
    expect(mocks.submit).not.toHaveBeenCalled();
    saved();
    await sending;
    expect(mocks.save).toHaveBeenCalledWith('space-1');
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  });

  it('does not post, and takes the card back, when the Space cannot be saved', async () => {
    mocks.save.mockRejectedValue(new Error('save failed'));
    expect(await send()).toBe(false);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(cards()).toHaveLength(0);
  });
});
