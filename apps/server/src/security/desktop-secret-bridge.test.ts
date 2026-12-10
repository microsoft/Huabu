// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: { data: unknown }) => void;

/** Load the bridge against a fake Electron parent port. */
async function loadBridge() {
  let listener: Listener | undefined;
  const sent: Array<Record<string, unknown>> = [];
  vi.stubEnv('HUABU_SECRET_BRIDGE', '1');
  Object.assign(process, {
    parentPort: {
      on: (_event: 'message', next: Listener) => {
        listener = next;
      },
      postMessage: (message: Record<string, unknown>) => sent.push(message),
    },
  });
  vi.resetModules();
  const bridge = await import('./desktop-secret-bridge.js');
  return {
    bridge,
    sent,
    receive: (data: unknown) => listener?.({ data }),
  };
}

describe('desktop secret bridge writes', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    Reflect.deleteProperty(process, 'parentPort');
  });

  it('times a write out after 10 seconds', async () => {
    const { bridge } = await loadBridge();
    const write = bridge.setDesktopSecret('llm:provider:openai:api-key', 'k');
    const settled = expect(write).rejects.toThrow('Timed out writing');
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
  });

  it('keeps waiting while Electron main says it is asking the user', async () => {
    const { bridge, sent, receive } = await loadBridge();
    const write = bridge.setDesktopSecret('llm:provider:openai:api-key', 'k');
    const requestId = sent[0]?.requestId as string;

    receive({ type: 'secret:pending', requestId });
    await vi.advanceTimersByTimeAsync(60_000);
    receive({ type: 'secret:result', requestId, ok: true });

    await expect(write).resolves.toBeUndefined();
    expect(bridge.getDesktopSecret('llm:provider:openai:api-key')).toBe('k');
  });
});
