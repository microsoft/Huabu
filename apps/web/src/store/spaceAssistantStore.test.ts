// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/spaceAssistant', () => ({ getSpaceAssistantSettings: api.get }));

import { useSpaceAssistantStore } from './spaceAssistantStore';

beforeEach(() => {
  useSpaceAssistantStore.setState({ enabled: false, loaded: false });
  vi.clearAllMocks();
});

describe('spaceAssistantStore', () => {
  it('is off before the settings load', () => {
    expect(useSpaceAssistantStore.getState()).toMatchObject({
      enabled: false,
      loaded: false,
    });
  });

  it('takes the saved setting, and asks once for concurrent loads', async () => {
    api.get.mockResolvedValue({ enabled: true });
    await Promise.all([
      useSpaceAssistantStore.getState().load(),
      useSpaceAssistantStore.getState().load(),
    ]);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(useSpaceAssistantStore.getState()).toMatchObject({
      enabled: true,
      loaded: true,
    });
  });

  it('stays off when the settings cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    api.get.mockRejectedValue(new Error('offline'));
    await useSpaceAssistantStore.getState().load();
    expect(useSpaceAssistantStore.getState()).toMatchObject({
      enabled: false,
      loaded: true,
    });
  });
});
