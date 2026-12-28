// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ preheat: vi.fn(), get: vi.fn() }));
vi.mock('@/api/spaceAssistant', () => ({
  preheatSpaceAssistant: api.preheat,
  getSpaceAssistantSettings: api.get,
}));

import { useSpaceAssistantStore } from '@/store/spaceAssistantStore';

import { useSpaceAssistantPreheat } from './useSpaceAssistantPreheat';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

function Probe({ canvasId }: { canvasId: string | null }) {
  useSpaceAssistantPreheat(canvasId);
  return null;
}

async function render(canvasId: string | null) {
  await act(async () => root.render(<Probe canvasId={canvasId} />));
}

beforeEach(() => {
  api.preheat.mockResolvedValue(undefined);
  api.get.mockResolvedValue({ enabled: false });
  useSpaceAssistantStore.setState({ enabled: false, loaded: false });
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.clearAllMocks();
});

describe('useSpaceAssistantPreheat', () => {
  it('asks for the setting once and warms nothing while it is off', async () => {
    await render('space-1');
    await render('space-2');
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.preheat).not.toHaveBeenCalled();
  });

  it('warms the Space it is opened on and each one it is switched to', async () => {
    api.get.mockResolvedValue({ enabled: true });
    await render('space-1');
    expect(api.preheat).toHaveBeenCalledWith('space-1');
    await render('space-2');
    expect(api.preheat).toHaveBeenLastCalledWith('space-2');
    expect(api.preheat).toHaveBeenCalledTimes(2);
  });

  it('warms nothing without a Space, and a failure is not an error', async () => {
    api.get.mockResolvedValue({ enabled: true });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await render(null);
    expect(api.preheat).not.toHaveBeenCalled();
    api.preheat.mockRejectedValue(new Error('offline'));
    await render('space-1');
    expect(api.preheat).toHaveBeenCalledTimes(1);
  });
});
