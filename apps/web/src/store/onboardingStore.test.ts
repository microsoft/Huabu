// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useOnboardingStore } from './onboardingStore';

const mocks = vi.hoisted(() => ({
  record: null as string | null,
  role: null as null | 'home' | 'space',
  readFails: false,
}));

vi.mock('@/utils/desktopStorage', () => ({
  readApplicationPreference: () => {
    if (mocks.readFails) throw new Error('Preferences unavailable');
    return mocks.record;
  },
  writeApplicationPreference: (_key: string, value: string | null) => {
    mocks.record = value;
  },
}));
vi.mock('@/hooks/useElectron', () => ({
  getElectronBridge: () =>
    mocks.role ? { tabs: { context: { role: mocks.role } } } : null,
}));

const outcome = () =>
  mocks.record
    ? (JSON.parse(mocks.record) as { outcome: string }).outcome
    : null;

beforeEach(() => {
  mocks.record = null;
  mocks.role = null;
  mocks.readFails = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useOnboardingStore.setState({
    phase: 'pending',
    step: 'homeFolder',
    reopened: false,
  });
});

describe('whether the guide starts', () => {
  it('starts on a new install: no record and no Workspace', () => {
    useOnboardingStore.getState().begin(false);
    expect(useOnboardingStore.getState()).toMatchObject({
      phase: 'guide',
      step: 'homeFolder',
      reopened: false,
    });
    expect(mocks.record).toBeNull();
  });

  it('is silently marked done for someone who used Huabu before it existed', () => {
    useOnboardingStore.getState().begin(true);
    expect(useOnboardingStore.getState().phase).toBe('done');
    expect(outcome()).toBe('completed');
  });

  it('does not start once it has been gone through, even with no Workspace', () => {
    mocks.record = JSON.stringify({ completedAt: 'then', outcome: 'skipped' });
    useOnboardingStore.getState().begin(false);
    expect(useOnboardingStore.getState().phase).toBe('done');
    expect(outcome()).toBe('skipped');
  });

  it('is left to Home in a desktop Space tab, which writes nothing', () => {
    mocks.role = 'space';
    useOnboardingStore.getState().begin(true);
    expect(useOnboardingStore.getState().phase).toBe('done');
    expect(mocks.record).toBeNull();
  });

  it('does not start when the record cannot be read', () => {
    mocks.readFails = true;
    useOnboardingStore.getState().begin(false);
    expect(useOnboardingStore.getState().phase).toBe('done');
  });

  it('is decided once', () => {
    useOnboardingStore.getState().begin(false);
    useOnboardingStore.getState().begin(true);
    expect(useOnboardingStore.getState().phase).toBe('guide');
    expect(mocks.record).toBeNull();
  });
});

describe('ending and reopening', () => {
  it('remembers how the guide ended', () => {
    useOnboardingStore.getState().begin(false);
    useOnboardingStore.getState().goTo('agent');
    useOnboardingStore.getState().finish('skipped');
    expect(useOnboardingStore.getState().phase).toBe('done');
    expect(outcome()).toBe('skipped');
  });

  it('starts over from Help and can be closed without touching the record', () => {
    mocks.record = JSON.stringify({ completedAt: 'then', outcome: 'skipped' });
    useOnboardingStore.getState().begin(true);
    useOnboardingStore.getState().reopen();
    expect(useOnboardingStore.getState()).toMatchObject({
      phase: 'guide',
      step: 'homeFolder',
      reopened: true,
    });
    useOnboardingStore.getState().close();
    expect(useOnboardingStore.getState().phase).toBe('done');
    expect(outcome()).toBe('skipped');
  });

  it('cannot be closed on a first run', () => {
    useOnboardingStore.getState().begin(false);
    useOnboardingStore.getState().close();
    expect(useOnboardingStore.getState().phase).toBe('guide');
  });
});
