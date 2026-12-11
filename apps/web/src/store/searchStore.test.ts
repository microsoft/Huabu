// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSearchStore } from './searchStore';
import { streamCanvasSearch } from '../api/canvasSearch';

vi.mock('../api/canvasSearch', () => ({ streamCanvasSearch: vi.fn() }));

describe('workspace search', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(streamCanvasSearch).mockReset();
    useSearchStore
      .getState()
      .open({ kind: 'workspace', canvasIds: ['a', 'b'] });
  });

  afterEach(() => {
    useSearchStore.getState().close();
    vi.useRealTimers();
  });

  it('reports an error when all Spaces emit stream errors', async () => {
    vi.mocked(streamCanvasSearch).mockImplementation(
      async (id, { onEvent }) => {
        onEvent({ type: 'error', message: `${id} failed` });
      },
    );

    useSearchStore.getState().setQuery('query');
    await vi.advanceTimersByTimeAsync(200);

    expect(useSearchStore.getState()).toMatchObject({
      isStreaming: false,
      error: 'a failed',
    });
  });

  it('keeps partial success when another Space emits a stream error', async () => {
    vi.mocked(streamCanvasSearch).mockImplementation(
      async (id, { onEvent }) => {
        if (id === 'a') onEvent({ type: 'error', message: 'a failed' });
        else onEvent({ type: 'done', total: 0, truncated: false });
      },
    );

    useSearchStore.getState().setQuery('query');
    await vi.advanceTimersByTimeAsync(200);

    expect(useSearchStore.getState()).toMatchObject({
      isStreaming: false,
      error: null,
    });
  });
});
