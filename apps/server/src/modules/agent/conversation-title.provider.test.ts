// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MountedTestStorage } from '../storage/testing.js';
import type { ThreadRecord } from '@agenetes/agenetes';
const complete = vi.hoisted(() => vi.fn());
const runText = vi.hoisted(() => vi.fn());
vi.mock('./llm.js', () => ({ llmComplete: complete }));
vi.mock('./functional-text.js', () => ({ runFunctionalText: runText }));

let tmp: string | undefined;
let mounted: MountedTestStorage | undefined;
afterEach(async () => {
  await mounted?.close();
  mounted = undefined;
  vi.unstubAllEnvs();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  vi.resetModules();
  complete.mockReset();
  runText.mockReset();
});

describe('zero-LLM conversation initialization', () => {
  it('never invokes Utility LLM providers during initialization and lets agent titles override ACP', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'huabu-title-provider-'));
    vi.stubEnv('HUABU_DATA_DIR', tmp);
    vi.resetModules();
    const { mountTestWorkspace } = await import('../storage/testing.js');
    const { createSpace } = await import('../storage/index.js');
    mounted = await mountTestWorkspace(
      { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
      'title-provider-workspace-',
    );
    const created = await createSpace('canvas-a', 'Provider naming fixture');
    if (!created.ok) throw new Error('Failed to create naming fixture Space');
    const { ConversationTitleService } =
      await import('./conversation-title.service.js');
    let record: ThreadRecord = {
      driverSchemaVersion: 1,
      spec: {
        kind: 'test',
        workloadType: 'Deployment',
        threadId: 'thread-a',
        namespace: { name: 'canvas-a' },
        spec: {},
      },
      state: {
        driverState: {},
        metadata: { sessionInfo: { title: 'ACP fallback', updatedAt: null } },
      },
    };
    const onError = vi.fn();
    const service = new ConversationTitleService({
      readRecord: () => record,
      updateHostMetadata: (_canvas, _thread, patch) => {
        record = {
          ...record,
          hostMetadata: { ...record.hostMetadata, ...patch },
        };
      },
      firstPrompt: () => 'Original first prompt',
      notifications: async function* () {},
      onError,
    });
    await service.initialize('canvas-a', 'thread-a', 'Later prompt');
    expect(onError).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(runText).not.toHaveBeenCalled();
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: 'ACP fallback',
      source: 'acp',
    });

    const updated = await service.setAgentTitle(
      'canvas-a',
      'thread-a',
      'Agent self-title',
    );
    expect(updated).toEqual({
      exists: true,
      title: { title: 'Agent self-title', source: 'agent' },
      updated: true,
    });
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: 'Agent self-title',
      source: 'agent',
    });
    expect(record.state.metadata?.sessionInfo?.title).toBe('ACP fallback');
    expect(complete).not.toHaveBeenCalled();
    expect(runText).not.toHaveBeenCalled();
  });
});
