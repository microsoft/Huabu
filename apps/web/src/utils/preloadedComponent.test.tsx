// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, Component, Suspense, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { preloadComponent } from './preloadedComponent';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

async function mount(content: ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(content));
  return container;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

function Hello({ name }: { name: string }) {
  return <p>hello {name}</p>;
}

describe('preloadComponent', () => {
  it('requests the code when called, not when rendered', () => {
    const load = vi.fn(() => new Promise<never>(() => undefined));
    preloadComponent(load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('renders nothing until the code arrives, then the component with its props', async () => {
    let arrive!: (module: { default: typeof Hello }) => void;
    const Loaded = preloadComponent<{ name: string }>(
      () =>
        new Promise<{ default: typeof Hello }>((resolve) => (arrive = resolve)),
    );
    const host = await mount(<Loaded name="Ada" />);
    expect(host.textContent).toBe('');

    await act(async () => arrive({ default: Hello }));
    expect(host.textContent).toBe('hello Ada');
  });

  // Regression: the gate used to wait on `React.lazy`, whose fallback commit
  // delayed the app by 300 ms. When the code is already there by the time the
  // gate opens (the 0 ms warm start), the first render must show it.
  it('shows code that was already loaded in the very first render', async () => {
    const Loaded = preloadComponent(async () => ({ default: Hello }));
    await Promise.resolve();
    await Promise.resolve();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    // A synchronous commit: no effect or promise turn is allowed to pass.
    act(() => root?.render(<Loaded name="Ada" />));
    expect(container.textContent).toBe('hello Ada');
  });

  it('never suspends, so no fallback is committed and no reveal is throttled', async () => {
    let arrive!: (module: { default: typeof Hello }) => void;
    const Loaded = preloadComponent<{ name: string }>(
      () =>
        new Promise<{ default: typeof Hello }>((resolve) => (arrive = resolve)),
    );
    const host = await mount(
      <Suspense fallback={<p>fallback</p>}>
        <Loaded name="Ada" />
      </Suspense>,
    );
    expect(host.textContent).toBe('');
    await act(async () => arrive({ default: Hello }));
    expect(host.textContent).toBe('hello Ada');
  });

  it('hands a failed load to the nearest error boundary', async () => {
    class Boundary extends Component<
      { children: ReactNode },
      { message: string | null }
    > {
      state = { message: null as string | null };
      static getDerivedStateFromError(error: Error) {
        return { message: error.message };
      }
      render() {
        return this.state.message ?? this.props.children;
      }
    }
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Loaded = preloadComponent<{ name: string }>(() =>
      Promise.reject(new Error('chunk failed')),
    );
    const host = await mount(
      <Boundary>
        <Loaded name="Ada" />
      </Boundary>,
    );
    await act(async () => undefined);
    expect(host.textContent).toBe('chunk failed');
  });
});
