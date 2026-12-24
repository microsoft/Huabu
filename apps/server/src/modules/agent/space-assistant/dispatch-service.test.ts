// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const ws = vi.hoisted(() => ({
  id: 'w1',
  owner: null as string | null,
  leases: 0,
  leaseRefused: false,
  /** No Workspace is open, as in a Server just started. */
  noWorkspace: false,
  /** How many leases are given before one is refused. */
  leasesBeforeRefusal: 0,
}));
const settings = vi.hoisted(() => ({
  enabled: true,
  profile: 'claude' as string | null,
}));

vi.mock('../../storage/index.js', async () => {
  const support = await import('./dispatch-storage.test-support.js');
  return support.dispatchStorageModule;
});
vi.mock('../../workspace.js', () => ({
  getWorkspaceHandle: () =>
    ws.noWorkspace ? undefined : { workspaceId: ws.id },
  acquireWorkspaceOperationLease: () => {
    if (ws.leaseRefused && ws.leasesBeforeRefusal-- <= 0)
      throw new Error('A Workspace switch is pending');
    ws.leases += 1;
    return { release: () => void (ws.leases -= 1) };
  },
}));
vi.mock('../../identity/personal-settings.js', () => ({
  personalOwnerKey: () => ws.owner,
  callerAccess: () => null,
}));
vi.mock('./settings.js', () => ({
  getSpaceAssistantSettings: async () => ({ enabled: settings.enabled }),
  resolveRouterProfileId: async () => settings.profile,
}));
vi.mock('./router-session.js', () => ({
  RouterError: class RouterError extends Error {
    constructor(
      readonly reason: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('./worker-table.js', () => ({ readSpaceWorkers: vi.fn() }));
vi.mock('./dispatch-delivery.js', () => {
  class NotDeliveredError extends Error {}
  class WorkerGoneError extends Error {}
  return {
    NotDeliveredError,
    WorkerGoneError,
    deliverNewWorker: vi.fn(),
    deliverToWorker: vi.fn(),
    inboxState: vi.fn(),
  };
});

import {
  inboxState,
  NotDeliveredError,
  WorkerGoneError,
} from './dispatch-delivery.js';
import {
  DispatchConflictError,
  routerMessage,
  SpaceAssistantDisabledError,
  SpaceDispatchService,
  SpaceNotFoundError,
} from './dispatch-service.js';
import { resetDispatchStorage } from './dispatch-storage.test-support.js';
import { dispatchStore, type DispatchRecord } from './dispatch-store.js';
import { RouterError, type RouterOptions } from './router-session.js';
import { renderInkOcrRaster } from '../../canvas/snapshot-nodes.js';
import { withCanvasMutexes } from '../../canvas/write-coordinator.js';

import type { SpaceWorker, readSpaceWorkers } from './worker-table.js';
import type {
  SpaceDispatchBody,
  SpaceDispatchPayload,
  SpaceDispatchView,
} from '@huabu/shared';
import type { CanvasNode } from '@huabu/shared/canvas-engine';

const payload = (
  requestId: string,
  content = 'make a chart',
): SpaceDispatchPayload => ({
  requestId,
  canvasId: 'space-1',
  turn: { content },
  placement: { x: 0, y: 0 },
  sourceNodeIds: [],
  agentBinding: { kind: 'internal' },
});

const body = (requestId: string, content?: string): SpaceDispatchBody => ({
  ...payload(requestId, content),
  workspaceId: ws.id,
});

/** A dispatch of the Space every test sends to. */
const key = (requestId: string) => ({
  workspaceId: 'w1',
  canvasId: 'space-1',
  requestId,
});

const worker: SpaceWorker = {
  nodeId: 'node-w',
  threadId: 'thread-w',
  title: 'Chart',
  status: 'running',
};

function setup(overrides: Record<string, unknown> = {}) {
  let clock = Date.now();
  const deps = {
    store: dispatchStore,
    readWorkers: vi.fn<typeof readSpaceWorkers>(async () => ({
      workers: [worker],
      nodes: [],
    })),
    canWrite: vi.fn(async () => true),
    decide: vi.fn(),
    deliverNewWorker: vi.fn(
      async (record: {
        decision?: {
          nodeId: string | null;
          threadId: string | null;
          title: string;
        };
      }) => ({
        kind: 'new_worker' as const,
        nodeId: record.decision?.nodeId ?? '',
        threadId: record.decision?.threadId ?? '',
        title: record.decision?.title ?? '',
      }),
    ),
    deliverToWorker: vi.fn(async () => ({
      kind: 'to_worker' as const,
      nodeId: 'node-w',
      threadId: 'thread-w',
      title: 'Chart',
      delivery: 'new_turn' as const,
    })),
    now: () => clock,
    ...overrides,
  };
  const service = new SpaceDispatchService(deps as never);
  return {
    service,
    deps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

/** Wait until the dispatch settles (or reaches `phase`). */
async function settled(
  service: SpaceDispatchService,
  requestId: string,
  want: (view: SpaceDispatchView) => boolean = (v) =>
    v.phase === 'done' || v.phase === 'failed',
): Promise<SpaceDispatchView> {
  for (let i = 0; i < 200; i++) {
    const view = await service.get({ ...key(requestId), workspaceId: ws.id });
    if (view && want(view)) return view;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('dispatch did not settle');
}

beforeEach(() => {
  resetDispatchStorage();
  settings.enabled = true;
  settings.profile = 'claude';
  ws.id = 'w1';
  ws.owner = null;
  ws.leases = 0;
  ws.leaseRefused = false;
  ws.noWorkspace = false;
  ws.leasesBeforeRefusal = 0;
});

describe('SpaceDispatchService', () => {
  const sketch: CanvasNode = {
    id: 'sk',
    type: 'sketch',
    position: { x: 0, y: 0 },
    style: { width: 120, height: 120 },
    data: {
      type: 'sketch',
      initialSize: { width: 120, height: 120 },
      strokes: [
        {
          id: 'selected',
          points: [
            [10, 10],
            [20, 50],
            [40, 15],
          ],
          color: 'black',
          size: 4,
        },
        {
          id: 'other',
          points: [
            [80, 80],
            [100, 110],
          ],
          color: 'black',
          size: 4,
        },
      ],
    },
  };
  const ink = (strokeIds = ['selected']): SpaceDispatchBody => ({
    ...body('r1'),
    turn: {
      content: '',
      inputKind: 'ink-intent',
      canvasContext: {
        selectedNodes: [{ id: 'sk', type: 'sketch', strokeIds }],
      },
    },
  });
  const strokeSubsets = [{ nodeId: 'sk', strokeIds: ['selected'] }];
  function withCrop(request: SpaceDispatchBody, png: Buffer) {
    request.turn.canvasContext?.selectedNodes?.push({
      id: 'note',
      type: 'note',
    });
    request.turn.groundingVisual = {
      kind: 'visible-canvas',
      dataUrl: `data:image/png;base64,${png.toString('base64')}`,
      viewport: {
        x: 0,
        y: 0,
        width: 120,
        height: 120,
        devicePixelRatio: 1,
        zoom: 1,
      },
      crop: { x: 0, y: 0, width: 120, height: 120 },
      selectedNodeIds: ['note'],
      strokeSubsets,
    };
  }

  it.each([false, true])(
    'routes selected strokes with only their own optional crop (mixed: %s)',
    async (mixed) => {
      let delivered: SpaceDispatchBody['turn'] | undefined;
      const { service, deps } = setup({
        deliverToWorker: async (record: DispatchRecord) => {
          delivered = (await dispatchStore.fullBody(record)).turn;
          return {
            kind: 'to_worker',
            nodeId: 'node-w',
            threadId: 'thread-w',
            title: 'Chart',
            delivery: 'new_turn',
          };
        },
      });
      deps.readWorkers.mockResolvedValue({
        workers: [worker],
        nodes: [sketch],
      });
      const request = ink();
      const selected = await renderInkOcrRaster([sketch], strokeSubsets);
      const expected = [selected.png.toString('base64')];
      if (mixed) {
        const crop = await renderInkOcrRaster(
          [sketch],
          [{ nodeId: 'sk', strokeIds: ['other'] }],
        );
        expected.push(crop.png.toString('base64'));
        withCrop(request, crop.png);
      }
      deps.decide.mockResolvedValue({
        spaceId: 'space-1',
        action: 'to_worker',
        worker: 'w1',
        title: '',
      });
      await service.submit(request);
      expect((await settled(service, 'r1')).outcome?.kind).toBe('to_worker');
      expect(deps.decide.mock.calls[0][2].images).toEqual(
        expected.map((data) => ({
          type: 'image',
          mimeType: 'image/png',
          data,
        })),
      );
      expect(delivered).toEqual(request.turn);
    },
  );

  it('does not route on incomplete strokes', async () => {
    const { service, deps } = setup();
    deps.readWorkers.mockResolvedValue({ workers: [worker], nodes: [sketch] });
    await service.submit(ink(['selected', 'missing']));
    expect((await settled(service, 'r1')).degraded).toBe('router_unavailable');
    expect(deps.decide).not.toHaveBeenCalled();
  });

  it('does not forward a small crop claiming excessive pixel dimensions', async () => {
    const { service, deps } = setup();
    deps.readWorkers.mockResolvedValue({ workers: [worker], nodes: [sketch] });
    const request = ink();
    const { png } = await renderInkOcrRaster([sketch], strokeSubsets);
    png.writeUInt32BE(1_000_000_000, 16);
    withCrop(request, png);
    await service.submit(request);
    expect((await settled(service, 'r1')).degraded).toBe('router_unavailable');
    expect(deps.decide).not.toHaveBeenCalled();
  });

  it('uses a new worker rather than retrying without vision', async () => {
    const { service, deps } = setup();
    deps.readWorkers.mockResolvedValue({ workers: [worker], nodes: [sketch] });
    deps.decide.mockRejectedValue(
      new RouterError('router_unavailable', 'ACP image input unsupported'),
    );
    await service.submit(ink());
    expect(await settled(service, 'r1')).toMatchObject({
      degraded: 'router_unavailable',
      outcome: { kind: 'new_worker' },
    });
    expect(deps.decide).toHaveBeenCalledTimes(1);
    expect(deps.decide.mock.calls[0][2].images).toHaveLength(1);
  });

  it('starts the worker the router chose and records the outcome', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'Competitor chart',
    });
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('done');
    expect(view.degraded).toBeUndefined();
    expect(view.outcome).toMatchObject({
      kind: 'new_worker',
      title: 'Competitor chart',
    });
    expect(deps.deliverNewWorker).toHaveBeenCalledTimes(1);
    // The new worker's ids were reserved when the decision was recorded.
    expect(view.outcome?.nodeId).toMatch(/^node-/);
    expect(view.outcome?.threadId).toMatch(/^thread-/);
  });

  it('hands a message to the worker the router chose', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'to_worker',
      worker: 'w1',
      title: '',
    });
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.outcome).toMatchObject({
      kind: 'to_worker',
      delivery: 'new_turn',
    });
    expect(deps.deliverNewWorker).not.toHaveBeenCalled();
  });

  it('refuses a worker that is not in this Space', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'to_worker',
      worker: 'w9',
      title: '',
    });
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.degraded).toBe('invalid_decision');
    expect(deps.deliverToWorker).not.toHaveBeenCalled();
    expect(deps.deliverNewWorker).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['tool_used', new RouterError('tool_used', 'tool')],
    ['pool_full', new RouterError('pool_full', 'full')],
    ['router_unavailable', new Error('boom')],
  ] as const)(
    'falls back to a new worker when the router fails (%s)',
    async (reason, error) => {
      const { service, deps } = setup();
      deps.decide.mockRejectedValue(error);
      await service.submit(body('r1'));
      const view = await settled(service, 'r1');
      expect(view.phase).toBe('done');
      expect(view.degraded).toBe(reason);
      expect(view.outcome?.kind).toBe('new_worker');
    },
  );

  it('falls back when no router Agent is configured', async () => {
    settings.profile = null;
    const { service } = setup({
      decide: vi.fn(() => {
        throw new RouterError('not_configured', 'none');
      }),
    });
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.degraded).toBe('not_configured');
    expect(view.phase).toBe('done');
  });

  it('fails a router timeout without delivery and only retries on a fresh send', async () => {
    const { service, deps } = setup();
    deps.decide
      .mockRejectedValueOnce(new RouterError('timeout', 'slow'))
      .mockResolvedValueOnce({
        spaceId: 'space-1',
        action: 'to_worker',
        worker: 'w1',
        title: '',
      });
    await service.submit(body('r1'));
    const failed = await settled(service, 'r1');
    expect(failed.phase).toBe('failed');
    expect(failed.error).toMatch(/timed out/i);
    expect(failed.outcome).toBeUndefined();
    expect(failed.degraded).toBeUndefined();
    expect((await dispatchStore.get(key('r1')))?.decision).toBeUndefined();
    expect(await service.submit(body('r1'))).toEqual(failed);
    expect(deps.deliverToWorker).not.toHaveBeenCalled();
    expect(deps.deliverNewWorker).not.toHaveBeenCalled();
    await service.submit(body('r2'));
    expect((await settled(service, 'r2')).outcome?.threadId).toBe('thread-w');
    expect(deps.decide).toHaveBeenCalledTimes(2);
    expect(deps.deliverToWorker).toHaveBeenCalledTimes(1);
    expect(deps.deliverNewWorker).not.toHaveBeenCalled();
  });

  it('keeps a timeout terminal even when the Workspace changed while waiting', async () => {
    const { service, deps } = setup();
    deps.decide.mockImplementation(async () => {
      ws.id = 'other';
      throw new RouterError('timeout', 'slow');
    });
    await service.submit(body('r1'));
    await vi.waitFor(async () => {
      expect((await dispatchStore.get(key('r1')))?.stage).toBe('failed');
    });
    ws.id = 'w1';
    expect((await service.submit(body('r1'))).phase).toBe('failed');
    expect(deps.decide).toHaveBeenCalledTimes(1);
    expect(deps.deliverNewWorker).not.toHaveBeenCalled();
    expect(deps.deliverToWorker).not.toHaveBeenCalled();
  });

  it('gives a ready router a full decision turn after a long wait', async () => {
    vi.useFakeTimers();
    try {
      const { service, deps } = setup();
      deps.decide.mockImplementation(
        async (_record, _workers, options: RouterOptions) => {
          options.onPhase?.('starting');
          await new Promise((resolve) => setTimeout(resolve, 119_999));
          options.onPhase?.('thinking');
          await new Promise((resolve) => setTimeout(resolve, 179_999));
          return {
            spaceId: 'space-1',
            action: 'to_worker',
            worker: 'w1',
            title: '',
          };
        },
      );
      await service.submit(body('r1'));
      await vi.advanceTimersByTimeAsync(119_999 + 179_999);
      expect((await service.get(key('r1')))?.outcome?.threadId).toBe(
        'thread-w',
      );
      expect(deps.deliverToWorker).toHaveBeenCalledTimes(1);
      expect(deps.deliverNewWorker).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['starting', 120_000],
    ['thinking', 180_000],
  ] as const)(
    'ignores a late new-worker decision after %s times out',
    async (phase, limit) => {
      vi.useFakeTimers();
      try {
        const { service, deps } = setup();
        deps.decide.mockImplementation(
          async (_record, _workers, options: RouterOptions) => {
            options.onPhase?.(phase);
            await new Promise((resolve) => setTimeout(resolve, limit + 1));
            return {
              spaceId: 'space-1',
              action: 'new_worker',
              worker: null,
              title: 'Late',
            };
          },
        );
        await service.submit(body('r1'));
        await vi.advanceTimersByTimeAsync(limit - 1);
        expect((await service.get(key('r1')))?.phase).toBe(phase);
        await vi.advanceTimersByTimeAsync(1);
        const failed = await service.get(key('r1'));
        expect(failed?.phase).toBe('failed');
        expect(deps.decide.mock.calls[0][2].signal.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await service.get(key('r1'))).toEqual(failed);
        expect(deps.deliverNewWorker).not.toHaveBeenCalled();
        expect(deps.deliverToWorker).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('is idempotent by request id', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    await service.submit(body('r1'));
    await service.submit(body('r1'));
    await settled(service, 'r1');
    await service.submit(body('r1'));
    expect(deps.decide).toHaveBeenCalledTimes(1);
    expect(deps.deliverNewWorker).toHaveBeenCalledTimes(1);
  });

  it('starts a new worker when the chosen one left before delivery', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'to_worker',
      worker: 'w1',
      title: '',
    });
    deps.deliverToWorker.mockRejectedValue(new WorkerGoneError('gone'));
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.outcome?.kind).toBe('new_worker');
    expect(view.degraded).toBe('worker_unavailable');
  });

  it('delivers again after a failure, and gives up after the last attempt', async () => {
    const { service, deps, advance } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    deps.deliverNewWorker.mockRejectedValue(new Error('disk full'));
    await service.submit(body('r1'));
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      advance(120_000);
      service.kick();
    }
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('failed');
    expect(view.error).toBe('disk full');
    expect(deps.deliverNewWorker.mock.calls.length).toBe(5);
    // The router is asked once, however often delivery is retried.
    expect(deps.decide).toHaveBeenCalledTimes(1);
  });

  it('resumes what a restart left open, without asking the router again', async () => {
    const first = setup({
      deliverNewWorker: vi.fn(() => new Promise(() => undefined)),
    });
    first.deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    await first.service.submit(body('r1'));
    await settled(first.service, 'r1', (v) => v.phase === 'delivering');
    first.service.stop();

    // A new service on the same stored queue: the process restarted.
    const second = setup();
    second.service.kick();
    const view = await settled(second.service, 'r1');
    expect(view.phase).toBe('done');
    expect(second.deps.decide).not.toHaveBeenCalled();
    expect(second.deps.deliverNewWorker).toHaveBeenCalledTimes(1);
    // It delivers under the ids the first run reserved.
    const record = await dispatchStore.get(key('r1'));
    expect(view.outcome?.nodeId).toBe(record?.decision?.nodeId);
  });

  it('refuses when the feature is off or the Space is missing', async () => {
    const { service, deps } = setup();
    settings.enabled = false;
    await expect(service.submit(body('r1'))).rejects.toBeInstanceOf(
      SpaceAssistantDisabledError,
    );
    settings.enabled = true;
    deps.readWorkers.mockResolvedValue(null);
    await expect(service.submit(body('r2'))).rejects.toBeInstanceOf(
      SpaceNotFoundError,
    );
    expect(await dispatchStore.get(key('r1'))).toBeUndefined();
  });

  it('shows each step to a watcher', async () => {
    const { service, deps } = setup();
    deps.decide.mockImplementation(
      async (
        _record: unknown,
        _workers: unknown,
        options: { onPhase: (phase: 'thinking') => void },
      ) => {
        options.onPhase('thinking');
        return {
          spaceId: 'space-1',
          action: 'new_worker',
          worker: null,
          title: 'x',
        };
      },
    );
    const phases: string[] = [];
    service.subscribe(key('r1'), (view) => phases.push(view.phase));
    await service.submit(body('r1'));
    await settled(service, 'r1');
    expect(phases).toContain('thinking');
    expect(phases).toContain('delivering');
    expect(phases.at(-1)).toBe('done');
  });

  it('does not answer an id that was used in another Workspace or by another person', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    await service.submit(body('r1'));
    await settled(service, 'r1');
    // An id is the page's choice within its Space: another Space's is another dispatch.
    expect(
      await service.get({ ...key('r1'), canvasId: 'space-2' }),
    ).toBeUndefined();
    // Another Workspace holds its own dispatches: this id is not in it.
    ws.id = 'w2';
    expect(await service.get(key('r1'))).toBeUndefined();
    ws.id = 'w1';
    // The same id from another person is refused, not answered.
    ws.owner = 'someone-else';
    await expect(service.submit(body('r1'))).rejects.toBeInstanceOf(
      DispatchConflictError,
    );
    expect(await service.get(key('r1'))).toBeUndefined();
  });

  it('runs a dispatch only as the person who sent it', async () => {
    ws.owner = 'a'.repeat(32);
    const first = setup({
      deliverNewWorker: vi.fn(() => new Promise(() => undefined)),
    });
    first.deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    await first.service.submit(body('r1'));
    await settled(first.service, 'r1', (v) => v.phase === 'delivering');
    first.service.stop();

    ws.owner = 'b'.repeat(32);
    const other = setup();
    other.service.kick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(other.deps.deliverNewWorker).not.toHaveBeenCalled();

    ws.owner = 'a'.repeat(32);
    const again = setup();
    again.service.kick();
    ws.owner = 'a'.repeat(32);
    expect((await settled(again.service, 'r1')).phase).toBe('done');
  });

  it('names the new node as soon as the decision is recorded', async () => {
    const { service, deps } = setup({
      deliverNewWorker: vi.fn(() => new Promise(() => undefined)),
    });
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'Chart',
    });
    await service.submit(body('r1'));
    const view = await settled(service, 'r1', (v) => v.phase === 'delivering');
    expect(view.outcome).toMatchObject({ kind: 'new_worker', title: 'Chart' });
    expect(view.outcome?.nodeId).toMatch(/^node-/);
  });

  it('releases the Workspace while waiting for startup and does not submit twice', async () => {
    const send = vi.fn().mockResolvedValue({
      kind: 'to_worker',
      nodeId: 'node-w',
      threadId: 'thread-w',
      title: 'Chart',
      pending: true,
    });
    const { service, deps, advance } = setup({ deliverToWorker: send });
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'to_worker',
      worker: 'w1',
      title: '',
    });
    vi.mocked(inboxState)
      .mockReset()
      .mockResolvedValue({ pending: true, unconfirmed: false });
    const views: SpaceDispatchView[] = [];
    const stop = service.subscribe(key('r1'), (view) => views.push(view));
    await service.submit(body('r1'));
    await vi.waitFor(async () =>
      expect((await dispatchStore.open())[0]?.outcome?.threadId).toBe(
        'thread-w',
      ),
    );
    expect(ws.leases).toBe(0);
    stop();
    expect(views.at(-1)).toMatchObject({ phase: 'delivering', admitted: true });
    expect(await service.submit(body('r1'))).toMatchObject({
      phase: 'delivering',
      admitted: true,
    });
    await vi.waitFor(() =>
      expect(inboxState).toHaveBeenCalledWith('space-1', 'thread-w', 'r1'),
    );
    vi.mocked(inboxState).mockResolvedValueOnce({
      pending: false,
      unconfirmed: false,
    });
    advance(2000);
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('done');
    expect(send).toHaveBeenCalledOnce();
    expect(deps.decide).toHaveBeenCalledOnce();
  });

  it('fails, and does not send again, a message the Inbox of the worker gave up', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'to_worker',
      worker: 'w1',
      title: '',
    });
    deps.deliverToWorker.mockRejectedValue(new NotDeliveredError('x'));
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('failed');
    expect(deps.deliverToWorker).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a sender who lost write access to the Space', async () => {
    const { service, deps } = setup();
    deps.canWrite.mockResolvedValue(false);
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('failed');
    expect(view.error).toMatch(/write access/);
    expect(deps.readWorkers).toHaveBeenCalledTimes(1); // only the check at accept
    expect(deps.decide).not.toHaveBeenCalled();
    expect(deps.deliverNewWorker).not.toHaveBeenCalled();
  });

  it('checks access again before delivering, not only before deciding', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    deps.canWrite.mockResolvedValueOnce(true).mockResolvedValue(false);
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('failed');
    expect(deps.deliverNewWorker).not.toHaveBeenCalled();
  });

  it('holds its Workspace still while it reads and delivers, not while the router thinks', async () => {
    const { service, deps } = setup();
    let whileReading = -1;
    let whileThinking = -1;
    let whileDelivering = -1;
    deps.readWorkers.mockImplementation(async () => {
      whileReading = ws.leases;
      return { workers: [], nodes: [] };
    });
    deps.decide.mockImplementation(async () => {
      whileThinking = ws.leases;
      return {
        spaceId: 'space-1',
        action: 'new_worker',
        worker: null,
        title: 'x',
      };
    });
    deps.deliverNewWorker.mockImplementation(async () => {
      whileDelivering = ws.leases;
      return {
        kind: 'new_worker' as const,
        nodeId: 'n',
        threadId: 't',
        title: 'x',
      };
    });
    await service.submit(body('r1'));
    await settled(service, 'r1');
    expect(whileReading).toBe(1);
    expect(whileThinking).toBe(0);
    expect(whileDelivering).toBe(1);
    // The queue is read under a short lease of its own now and then.
    await vi.waitFor(() => expect(ws.leases).toBe(0));
  });

  it('decides again later when the Workspace was switched while the router thought', async () => {
    const { service, deps } = setup();
    deps.decide.mockImplementation(async () => {
      ws.id = 'other';
      return {
        spaceId: 'space-1',
        action: 'new_worker',
        worker: null,
        title: 'x',
      };
    });
    await service.submit(body('r1'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    ws.id = 'w1';
    expect((await dispatchStore.get(key('r1')))?.stage).toBe('queued');
    expect(deps.deliverNewWorker).not.toHaveBeenCalled();
  });

  it('waits when the Workspace cannot be held or is not the one the dispatch was sent in', async () => {
    const { service, deps, advance } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    // The request itself is let in; the work behind it is refused.
    ws.leaseRefused = true;
    ws.leasesBeforeRefusal = 1;
    await service.submit(body('r1'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(deps.decide).not.toHaveBeenCalled();
    expect((await service.get(key('r1')))?.phase).toBe('queued');
    ws.leaseRefused = false;
    advance(5_000);
    service.kick();
    expect((await settled(service, 'r1')).phase).toBe('done');
  });

  it('waits out a router that is starting or compacting instead of giving up after seconds', async () => {
    vi.useFakeTimers();
    try {
      const { service, deps } = setup();
      let answer: (value: unknown) => void = () => undefined;
      deps.decide.mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      await service.submit(body('r1'));
      await vi.advanceTimersByTimeAsync(60_000);
      answer({
        spaceId: 'space-1',
        action: 'new_worker',
        worker: null,
        title: 'x',
      });
      await vi.advanceTimersByTimeAsync(10);
      vi.useRealTimers();
      const view = await settled(service, 'r1');
      expect(view.phase).toBe('done');
      expect(view.degraded).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not make a second node when making the first one fails', async () => {
    const { service, deps, advance } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    deps.deliverNewWorker.mockRejectedValue(new WorkerGoneError('gone'));
    await service.submit(body('r1'));
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      advance(120_000);
      service.kick();
    }
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('failed');
    // Counted like any failure, and always for the same reserved node.
    expect(deps.deliverNewWorker.mock.calls.length).toBeLessThanOrEqual(5);
    const nodeIds = new Set(
      deps.deliverNewWorker.mock.calls.map((call) => call[0].decision?.nodeId),
    );
    expect(nodeIds.size).toBe(1);
  });

  it('shows the second message the worker the first one just chose', async () => {
    const { service, deps } = setup({
      deliverNewWorker: vi.fn(() => new Promise(() => undefined)),
    });
    const seen: string[][] = [];
    deps.decide.mockImplementation(
      async (_r: unknown, workers: Array<{ title: string }>) => {
        seen.push(workers.map((w) => w.title));
        return {
          spaceId: 'space-1',
          action: 'new_worker',
          worker: null,
          title: 'Chart',
        };
      },
    );
    await service.submit(body('r1', 'make a chart'));
    await service.submit(body('r2', 'add a column to it'));
    await settled(service, 'r2', (v) => v.phase === 'delivering');
    // The first message saw the Space's own worker only; the second saw the new one too.
    expect(seen[0]).toEqual(['Chart']);
    expect(seen[1]).toEqual(['Chart', 'Chart']);
  });

  it.each(['decide', 'fail'])(
    'holds only the deferred Space until its first message can %s',
    async (result) => {
      const { service, deps, advance } = setup();
      const order: string[] = [];
      deps.decide.mockImplementation(async (record: DispatchRecord) => {
        order.push(record.requestId);
        if (result === 'fail' && record.requestId === 'first')
          throw new RouterError('timeout', 'timeout');
        return {
          spaceId: record.canvasId,
          action: 'to_worker',
          worker: 'w1',
          title: '',
        };
      });
      const { record } = await dispatchStore.add(payload('first'), {
        workspaceId: ws.id,
        owner: null,
        routerProfileId: 'claude',
      });
      await dispatchStore.update(record, { notBefore: deps.now() + 2000 });
      await service.submit(body('second'));
      await service.submit({ ...body('other'), canvasId: 'space-2' });
      await vi.waitFor(async () =>
        expect(
          (await service.get({ ...key('other'), canvasId: 'space-2' }))?.phase,
        ).toBe('done'),
      );
      expect(order).toEqual(['other']);
      expect((await dispatchStore.get(key('second')))?.stage).toBe('queued');
      advance(3000);
      service.kick();
      expect((await settled(service, 'second')).phase).toBe('done');
      expect(order).toEqual(['other', 'first', 'second']);
      expect((await settled(service, 'first')).phase).toBe(
        result === 'fail' ? 'failed' : 'done',
      );
      service.stop();
    },
  );

  it('keeps the next decision behind a running one that cannot save its answer', async () => {
    const { service, deps, advance } = setup();
    const answer = {
      spaceId: 'space-1',
      action: 'to_worker',
      worker: 'w1',
      title: '',
    };
    let release: () => void = () => undefined;
    deps.decide.mockResolvedValue(answer).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(answer);
        }),
    );
    await service.submit(body('first'));
    await vi.waitFor(() => expect(deps.decide).toHaveBeenCalledOnce());
    await service.submit(body('second'));
    ws.leaseRefused = true;
    release();
    await vi.waitFor(async () =>
      expect((await dispatchStore.get(key('first')))?.notBefore).toBeDefined(),
    );
    ws.leaseRefused = false;
    advance(3000);
    service.kick();
    await settled(service, 'second');
    expect(deps.decide.mock.calls.map(([record]) => record.requestId)).toEqual([
      'first',
      'first',
      'second',
    ]);
    service.stop();
  });

  it("decides in the order the messages were sent, whatever each one's preparation costs", async () => {
    const { service, deps } = setup();
    // The first message's access check is slow; the second one's is not.
    deps.canWrite
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve(true), 80)),
      )
      .mockResolvedValue(true);
    const order: string[] = [];
    deps.decide.mockImplementation(
      async (
        record: { requestId: string },
        workers: Array<{ title: string }>,
      ) => {
        order.push(`${record.requestId}:${workers.length}`);
        return {
          spaceId: 'space-1',
          action: 'new_worker',
          worker: null,
          title: 'Chart',
        };
      },
    );
    deps.deliverNewWorker.mockImplementation(
      () => new Promise(() => undefined),
    );
    await service.submit(body('first'));
    await service.submit(body('second'));
    await settled(service, 'second', (v) => v.phase === 'delivering');
    // The second one was decided after the first, and saw the first one's new worker.
    expect(order).toEqual(['first:1', 'second:2']);
  });

  it('does not show one Workspace the workers another has, nor hold it behind them', async () => {
    const { service, deps } = setup();
    // A dispatch of another Workspace that holds the same Space and worker ids.
    const { record } = await dispatchStore.add(payload('foreign'), {
      workspaceId: 'w-other',
      owner: null,
      routerProfileId: 'claude',
    });
    await dispatchStore.update(record, {
      stage: 'decided',
      decision: {
        action: 'new_worker',
        workerThreadId: null,
        title: 'Secret job',
        nodeId: 'node-f',
        threadId: 'thread-w',
      },
    });
    const seen: string[][] = [];
    deps.decide.mockImplementation(
      async (_r: unknown, workers: Array<{ title: string }>) => {
        seen.push(workers.map((w) => w.title));
        return {
          spaceId: 'space-1',
          action: 'to_worker',
          worker: 'w1',
          title: '',
        };
      },
    );
    await service.submit(body('mine'));
    const view = await settled(service, 'mine');
    expect(seen[0]).toEqual(['Chart']);
    // Not held behind the other Workspace's message for the same thread id.
    expect(view.phase).toBe('done');
  });

  it('looks again for a message held behind an earlier one that another sender owns', async () => {
    const { service, deps, advance } = setup();
    await dispatchStore.add(payload('theirs'), {
      workspaceId: 'w1',
      owner: 'b'.repeat(32),
      routerProfileId: 'claude',
    });
    await dispatchStore.update(key('theirs'), {
      stage: 'decided',
      decision: {
        action: 'to_worker',
        workerThreadId: 'thread-w',
        title: '',
        nodeId: 'node-w',
        threadId: null,
      },
    });
    await dispatchStore.add(payload('mine'), {
      workspaceId: 'w1',
      owner: null,
      routerProfileId: 'claude',
    });
    await dispatchStore.update(key('mine'), {
      stage: 'decided',
      decision: {
        action: 'to_worker',
        workerThreadId: 'thread-w',
        title: '',
        nodeId: 'node-w',
        threadId: null,
      },
    });
    service.kick();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(deps.deliverToWorker).not.toHaveBeenCalled();
    // The other sender's message is gone: this one is delivered when looked at again.
    await dispatchStore.update(key('theirs'), { stage: 'done' });
    advance(5_000);
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect((await settled(service, 'mine')).phase).toBe('done');
  });

  it('does not hold a message behind an earlier one for ever', async () => {
    const { service, deps, advance } = setup();
    // An earlier message of a sender who is not here, for the same worker.
    await dispatchStore.add(payload('theirs'), {
      workspaceId: 'w1',
      owner: 'b'.repeat(32),
      routerProfileId: 'claude',
    });
    const decision = {
      action: 'to_worker' as const,
      workerThreadId: 'thread-w',
      title: '',
      nodeId: 'node-w',
      threadId: null,
    };
    await dispatchStore.update(key('theirs'), { stage: 'decided', decision });
    await dispatchStore.add(payload('mine'), {
      workspaceId: 'w1',
      owner: null,
      routerProfileId: 'claude',
    });
    await dispatchStore.update(key('mine'), { stage: 'decided', decision });
    service.kick();
    await settled(service, 'mine', (v) => v.phase === 'waiting');
    expect(deps.deliverToWorker).not.toHaveBeenCalled();
    advance(16 * 60_000);
    service.kick();
    expect((await settled(service, 'mine')).phase).toBe('done');
    expect(deps.deliverToWorker).toHaveBeenCalledTimes(1);
  });

  it("picks a Workspace's dispatch up again when it is the active one again", async () => {
    vi.useFakeTimers();
    try {
      const { service, deps } = setup({ now: () => Date.now() });
      deps.decide.mockResolvedValue({
        spaceId: 'space-1',
        action: 'to_worker',
        worker: 'w1',
        title: '',
      });
      deps.deliverToWorker.mockRejectedValueOnce(new Error('transient'));
      await service.submit(body('r1'));
      await vi.advanceTimersByTimeAsync(50);
      expect(deps.deliverToWorker).toHaveBeenCalledTimes(1);
      // The person switches to another Workspace while it waits to retry.
      ws.id = 'w2';
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deps.deliverToWorker).toHaveBeenCalledTimes(1);
      // And back: it goes on without anyone asking.
      ws.id = 'w1';
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deps.deliverToWorker).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the queue again after a read that failed', async () => {
    vi.useFakeTimers();
    try {
      const { service, deps } = setup({ now: () => Date.now() });
      deps.decide.mockResolvedValue({
        spaceId: 'space-1',
        action: 'new_worker',
        worker: null,
        title: 'x',
      });
      const real = dispatchStore.open;
      let fails = 1;
      const spy = vi
        .spyOn(dispatchStore, 'open')
        .mockImplementation(async () => {
          if (fails-- > 0) throw new Error('storage hiccup');
          return real();
        });
      await service.submit(body('r1'));
      await vi.advanceTimersByTimeAsync(100);
      expect(deps.deliverNewWorker).not.toHaveBeenCalled();
      // Storage is back; nobody has asked again, and it goes on.
      await vi.advanceTimersByTimeAsync(6_000);
      spy.mockRestore();
      expect(deps.deliverNewWorker).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a copied Space before looking up a retry in the wrong Workspace', async () => {
    const { service } = setup();
    const request = body('r1');
    ws.id = 'w2';
    await expect(service.submit(request)).rejects.toThrow('Workspace changed');
    expect(await dispatchStore.open()).toEqual([]);
    expect(ws.leases).toBe(0);
  });

  it('refuses a message while a Workspace switch is pending, queuing nothing', async () => {
    const { service } = setup();
    ws.leaseRefused = true;
    await expect(service.submit(body('r1'))).rejects.toThrow(
      'Workspace switch',
    );
    ws.leaseRefused = false;
    expect(await dispatchStore.get(key('r1'))).toBeUndefined();
  });

  it('holds its Workspace still from the start of the request until the message is queued', async () => {
    const { service, deps } = setup();
    let during = -1;
    const realAdd = deps.store.add;
    deps.store.add = (async (...args: Parameters<typeof realAdd>) => {
      during = ws.leases;
      return realAdd(...args);
    }) as typeof realAdd;
    const sending = service.submit(body('r1'));
    // Before the first await has finished, the Workspace is already held.
    expect(ws.leases).toBe(1);
    await sending;
    expect(during).toBe(1);
    await vi.waitFor(() => expect(ws.leases).toBe(0));
  });

  it('looks for no queue while no Workspace is open', async () => {
    const { service } = setup();
    const open = vi.spyOn(dispatchStore, 'open');
    ws.noWorkspace = true;
    service.kick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('keeps two Workspaces with the same Space and request ids apart', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    // The first one never finishes delivering.
    deps.deliverNewWorker.mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    await service.submit(body('r1'));
    await vi.waitFor(() => expect(deps.deliverNewWorker).toHaveBeenCalled());
    const heard: string[] = [];
    service.subscribe(key('r1'), (view) => heard.push(view.phase));
    ws.id = 'w2';
    await service.submit(body('r1'));
    // The other Workspace's dispatch runs and settles though this id is running in the first.
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('done');
    expect(await service.get(key('r1'))).toBeUndefined();
    ws.id = 'w1';
    expect((await service.get(key('r1')))?.phase).not.toBe('done');
    // And the first Workspace's listener did not hear the other's outcome.
    expect(heard).not.toContain('done');
  });

  it('writes a deferral to the Workspace the dispatch is in, not to the one open now', async () => {
    const { service, deps } = setup();
    deps.decide.mockImplementation(async () => {
      ws.id = 'w2';
      return {
        spaceId: 'space-1',
        action: 'new_worker',
        worker: null,
        title: 'x',
      };
    });
    await service.submit(body('r1'));
    // The same ids already exist in the other Workspace.
    await dispatchStore.add(
      payload('r1'),
      { workspaceId: 'w2', owner: null, routerProfileId: null },
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    const other = await dispatchStore.get({ ...key('r1'), workspaceId: 'w2' });
    expect(other?.notBefore).toBeUndefined();
    expect(other?.stage).toBe('queued');
    ws.id = 'w1';
  });

  it('lets a dispatch wait for an earlier one to the same worker even when another Space has the same request id', async () => {
    const deliver = vi.fn(
      (_record: { canvasId: string; requestId: string }) =>
        new Promise<never>(() => undefined),
    );
    const { service } = setup({ deliverToWorker: deliver });
    const decision = {
      action: 'to_worker' as const,
      workerThreadId: 'thread-w',
      title: 'Chart',
      nodeId: 'node-w',
      threadId: null,
    };
    const add = async (
      requestId: string,
      canvasId: string,
      createdAt: number,
    ) => {
      await dispatchStore.add(
        { ...payload(requestId), canvasId },
        { workspaceId: 'w1', owner: null, routerProfileId: null },
        createdAt,
      );
      await dispatchStore.update(
        { workspaceId: 'w1', canvasId, requestId },
        { stage: 'decided', decision },
        createdAt,
      );
    };
    // Recent, or a dispatch that has waited as long as a busy worker is let through.
    const t = Date.now();
    await add('r1', 'space-2', t);
    await add('earlier', 'space-1', t + 1);
    await add('r1', 'space-1', t + 2);
    service.kick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // In Space 1 only the earlier one is being delivered; this one waits behind it.
    const space1 = deliver.mock.calls
      .map((call) => call[0])
      .filter((record) => record.canvasId === 'space-1')
      .map((record) => record.requestId);
    expect(space1).toEqual(['earlier']);
  });

  it('waits before trying again a dispatch whose run could not even record its failure, instead of looping', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    await service.submit(body('r1'));
    await settled(service, 'r1', (view) => view.phase !== 'queued');
    const update = vi
      .spyOn(dispatchStore, 'update')
      .mockRejectedValue(new Error('the store is failing'));
    // A new dispatch whose every write fails.
    await service.submit(body('r2'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const tries = deps.canWrite.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Not started again while it waits out its pause.
    expect(deps.canWrite.mock.calls.length).toBe(tries);
    update.mockRestore();
    service.stop();
  });

  it('queues a message only while the Space is not held by the artifact sweep', async () => {
    const { service } = setup();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sweeping = withCanvasMutexes(['space-1'], () => held);
    const submitting = service.submit(body('r1'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The sweep is between its last read of the queue and removing files.
    expect(await dispatchStore.get(key('r1'))).toBeUndefined();
    release();
    await sweeping;
    await submitting;
    expect(await dispatchStore.get(key('r1'))).toBeDefined();
  });

  it('delivers messages for one worker in the order they were sent', async () => {
    const { service, deps, advance } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'to_worker',
      worker: 'w1',
      title: '',
    });
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    deps.deliverToWorker.mockImplementation((async (record: {
      requestId: string;
    }) => {
      if (record.requestId === 'first') await gate;
      order.push(record.requestId);
      return {
        kind: 'to_worker' as const,
        nodeId: 'node-w',
        threadId: 'thread-w',
        title: 'Chart',
        delivery: 'new_turn' as const,
      };
    }) as never);
    await service.submit(body('first'));
    await settled(service, 'first', (v) => v.phase === 'delivering');
    await service.submit(body('second'));
    // Held behind the first, and shown as waiting.
    await settled(service, 'second', (v) => v.phase === 'waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    release();
    await settled(service, 'first');
    advance(3_000);
    service.kick();
    await settled(service, 'second');
    expect(order).toEqual(['first', 'second']);
  });

  it("fails, without retrying, a message the worker's Inbox gave up", async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'to_worker',
      worker: 'w1',
      title: '',
    });
    deps.deliverToWorker.mockRejectedValue(new NotDeliveredError('removed'));
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    expect(view.phase).toBe('failed');
    expect(deps.deliverToWorker).toHaveBeenCalledTimes(1);
  });

  it('tries again to record a delivery that was made before it repeats it', async () => {
    const { service, deps } = setup();
    deps.decide.mockResolvedValue({
      spaceId: 'space-1',
      action: 'new_worker',
      worker: null,
      title: 'x',
    });
    const real = dispatchStore.update;
    let fails = 1;
    const spy = vi
      .spyOn(dispatchStore, 'update')
      .mockImplementation(async (id, patch, now) => {
        if (patch.stage === 'done' && fails-- > 0) throw new Error('disk busy');
        return real(id, patch, now);
      });
    await service.submit(body('r1'));
    const view = await settled(service, 'r1');
    spy.mockRestore();
    expect(view.phase).toBe('done');
    expect(deps.deliverNewWorker).toHaveBeenCalledTimes(1);
  });
});

describe('routerMessage', () => {
  it('is what the person typed', () => {
    expect(routerMessage({ content: '  add a column  ' })).toBe('add a column');
  });

  it('is the comments written on passages when nothing was typed', () => {
    expect(
      routerMessage({
        content: '',
        quotedComments: [
          {
            quote: 'the pricing table',
            contextBefore: '',
            contextAfter: '',
            comment: 'add a deposit column',
          },
        ],
      }),
    ).toBe('add a deposit column');
  });

  it('is the words the page took from the selected notes, which the selection context does not carry', () => {
    expect(
      routerMessage({
        content: '',
        canvasContext: { selectedNodes: [{ id: 'a', type: 'note' }] },
        selectionText: 'add a column to the chart',
      }),
    ).toBe('(the text of the selected notes: add a column to the chart)');
  });

  it('is the text of the selected notes when nothing was typed', () => {
    const message = routerMessage({
      content: '',
      canvasContext: {
        selectedNodes: [
          { id: 'a', type: 'note', content: 'Add a deposit column' },
          { id: 'b', type: 'image' },
          { id: 'c', type: 'text', content: 'to the chart' },
        ],
      },
    });
    expect(message).toContain('Add a deposit column / to the chart');
  });

  it('says there are no words when there are none', () => {
    expect(routerMessage({ content: '' })).toMatch(/hand-drawn/);
    expect(
      routerMessage({
        content: ' ',
        canvasContext: { selectedNodes: [{ id: 'i', type: 'image' }] },
      }),
    ).toMatch(/hand-drawn/);
  });

  it('keeps a long note from filling the router request', () => {
    const message = routerMessage({
      content: '',
      canvasContext: {
        selectedNodes: [{ id: 'a', type: 'note', content: 'x'.repeat(9_000) }],
      },
    });
    expect(message.length).toBeLessThanOrEqual(1_500);
  });
});
