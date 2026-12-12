// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/api/spaceAssistant', () => ({
  getSpaceAssistantSettings: api.get,
  updateSpaceAssistantSettings: api.update,
}));
vi.mock('@/components/Common/Toast', () => ({ toast: api.toast }));

import { useSpaceAssistantStore } from '@/store/spaceAssistantStore';

import { SpaceAssistantSettings } from './SpaceAssistantSettings';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  useSpaceAssistantStore.setState({ enabled: false, loaded: false });
  api.get.mockResolvedValue({ enabled: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function toggle() {
  await act(async () => root.render(<SpaceAssistantSettings />));
  const element = container.querySelector<HTMLButtonElement>('[role="switch"]');
  if (!element) throw new Error('Missing switch');
  return element;
}

describe('SpaceAssistantSettings', () => {
  it('is off until a person turns it on', async () => {
    const element = await toggle();
    expect(element.getAttribute('aria-checked')).toBe('false');
  });

  it('saves the switch and lets the rest of the page see it', async () => {
    api.update.mockResolvedValue({ enabled: true });
    const element = await toggle();
    await act(async () => element.click());
    expect(api.update).toHaveBeenCalledWith({ enabled: true });
    expect(useSpaceAssistantStore.getState().enabled).toBe(true);
  });

  it('puts the switch back and says so when saving fails', async () => {
    api.update.mockRejectedValue(new Error('denied'));
    const element = await toggle();
    await act(async () => element.click());
    expect(useSpaceAssistantStore.getState().enabled).toBe(false);
    expect(api.toast).toHaveBeenCalledWith('denied', { tone: 'danger' });
  });
});
