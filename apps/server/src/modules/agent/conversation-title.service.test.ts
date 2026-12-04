// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../workspace/paths.js', async (importOriginal) => {
  const paths = await importOriginal<typeof workspacePaths>();
  const { getWorkspaceHandle } = await import('../workspace.js');
  return {
    ...paths,
    // Unit service cases have no storage backend; preserve the production
    // owner/empty-Space identity while integration suites cover real roots.
    canvasAcpNamespace: (canvasId: string) => ({
      name: canvasId,
      ...(canvasId && getWorkspaceHandle()
        ? { ownerId: getWorkspaceHandle()?.workspaceId }
        : {}),
    }),
  };
});

import {
  CONVERSATION_TITLE_METADATA_KEY,
  ConversationTitleService,
  effectiveConversationTitle,
} from './conversation-title.service.js';
import { runInWorkspace } from '../workspace/context.js';
import { getWorkspaceHandle } from '../workspace.js';

import type { ConversationTitleDependencies } from './conversation-title.service.js';
import type * as workspacePaths from '../workspace/paths.js';
import type { ThreadRecord } from '@agenetes/agenetes';

function fixture() {
  const records = new Map<string, ThreadRecord>([
    [
      'canvas-a/thread-a',
      {
        driverSchemaVersion: 1,
        spec: {
          kind: 'test',
          workloadType: 'Deployment',
          threadId: 'thread-a',
          namespace: { name: 'canvas-a' },
          spec: {},
        },
        state: { driverState: {} },
      },
    ],
  ]);
  const getRecord = (canvas = 'canvas-a', thread = 'thread-a') => {
    const record = records.get(`${canvas}/${thread}`);
    if (!record) throw new Error(`Missing thread record: ${canvas}/${thread}`);
    return record;
  };
  const deps: ConversationTitleDependencies = {
    readRecord: (canvas, thread) => records.get(`${canvas}/${thread}`),
    updateHostMetadata: vi.fn((canvas, thread, patch) => {
      const record = getRecord(canvas, thread);
      records.set(`${canvas}/${thread}`, {
        ...record,
        hostMetadata: { ...record.hostMetadata, ...patch },
      });
    }),
    firstPrompt: vi.fn(() => 'Original first prompt'),
    notifications: vi.fn(async function* () {}),
    publishTitleInvalidation: vi.fn(),
    onError: vi.fn(),
  };
  const service = new ConversationTitleService(deps);
  const metadata = (title: string | null) => {
    records.set('canvas-a/thread-a', {
      ...getRecord(),
      state: {
        driverState: {},
        metadata: { sessionInfo: { title, updatedAt: null } },
      },
    });
  };
  const notify = async (
    title: string | null,
    target = service,
    canvas = 'canvas-a',
    thread = 'thread-a',
  ) => {
    let finished = false;
    vi.mocked(deps.notifications).mockImplementationOnce(async function* () {
      yield { sessionInfo: { title, updatedAt: null } };
      finished = true;
    });
    target.subscribe(canvas, thread);
    await vi.waitFor(() => expect(finished).toBe(true));
  };
  return { service, deps, records, getRecord, metadata, notify };
}

describe('conversation title service (user > agent > acp > fallback)', () => {
  it.each(['initialization', 'subscription'])(
    'keeps same-ID title %s independent across Workspace owners',
    async (operation) => {
      const { deps, getRecord } = fixture();
      const records = new Map(
        ['workspace-a', 'workspace-b'].map((owner) => [
          owner,
          structuredClone(getRecord()),
        ]),
      );
      const owner = () => getWorkspaceHandle()?.workspaceId ?? '';
      const inWorkspace = <T>(id: string, run: () => T): T =>
        runInWorkspace(
          { handle: { workspaceId: id, name: id }, path: null },
          run,
        );
      deps.readRecord = () => records.get(owner());
      deps.updateHostMetadata = vi.fn((_canvas, _thread, patch) => {
        const record = records.get(owner());
        if (!record) throw new Error('Missing scoped record');
        records.set(owner(), {
          ...record,
          hostMetadata: { ...record.hostMetadata, ...patch },
        });
      });
      deps.firstPrompt = vi.fn(() => undefined);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      deps.notifications = vi.fn(async function* () {
        yield { sessionInfo: { title: `${owner()} ACP`, updatedAt: null } };
        await gate;
      });
      const service = new ConversationTitleService(deps);
      try {
        if (operation === 'initialization') {
          await inWorkspace('workspace-a', () =>
            service.initialize('canvas-a', 'thread-a', 'Workspace A prompt'),
          );
          await inWorkspace('workspace-b', () =>
            service.initialize('canvas-a', 'thread-a', 'Workspace B prompt'),
          );
          expect(
            records.get('workspace-a')?.hostMetadata?.[
              CONVERSATION_TITLE_METADATA_KEY
            ],
          ).toEqual({ title: 'Workspace A prompt', source: 'fallback' });
          expect(
            records.get('workspace-b')?.hostMetadata?.[
              CONVERSATION_TITLE_METADATA_KEY
            ],
          ).toEqual({ title: 'Workspace B prompt', source: 'fallback' });
        } else {
          inWorkspace('workspace-a', () =>
            service.subscribe('canvas-a', 'thread-a'),
          );
          inWorkspace('workspace-b', () =>
            service.subscribe('canvas-a', 'thread-a'),
          );
          inWorkspace('workspace-a', () =>
            service.subscribe('canvas-a', 'thread-a'),
          );
          await vi.waitFor(() =>
            expect(deps.notifications).toHaveBeenCalledTimes(2),
          );
          await vi.waitFor(() =>
            expect(
              records.get('workspace-b')?.hostMetadata?.[
                CONVERSATION_TITLE_METADATA_KEY
              ],
            ).toEqual({ title: 'workspace-b ACP', source: 'acp' }),
          );
          expect(
            records.get('workspace-a')?.hostMetadata?.[
              CONVERSATION_TITLE_METADATA_KEY
            ],
          ).toEqual({ title: 'workspace-a ACP', source: 'acp' });
        }
        expect(deps.onError).not.toHaveBeenCalled();
      } finally {
        release();
      }
    },
  );

  it('normalizes titles with the shared host and ACP policies', async () => {
    const { service, getRecord, notify } = fixture();
    await notify('  ACP\t title  ');
    expect(getRecord().hostMetadata).toEqual({
      [CONVERSATION_TITLE_METADATA_KEY]: { title: 'ACP title', source: 'acp' },
    });
    await notify('Injected\nprompt');
    expect(getRecord().hostMetadata).toEqual({
      [CONVERSATION_TITLE_METADATA_KEY]: { title: 'ACP title', source: 'acp' },
    });
    const agentResult = await service.setAgentTitle(
      'canvas-a',
      'thread-a',
      '  Agent\n\t title  ',
    );
    expect(agentResult).toEqual({
      exists: true,
      title: { title: 'Agent title', source: 'agent' },
      updated: true,
    });
    expect(getRecord().hostMetadata).toEqual({
      [CONVERSATION_TITLE_METADATA_KEY]: {
        title: 'Agent title',
        source: 'agent',
      },
    });
    await expect(
      service.setAgentTitle('canvas-a', 'thread-a', 'x'.repeat(121)),
    ).rejects.toThrow('Invalid conversation title');
    await service.setUserTitle('canvas-a', 'thread-a', '  Manual\n\t title  ');
    expect(getRecord().hostMetadata).toEqual({
      [CONVERSATION_TITLE_METADATA_KEY]: {
        title: 'Manual title',
        source: 'user',
      },
    });
    await expect(
      service.setUserTitle('canvas-a', 'thread-a', ' \n '),
    ).rejects.toThrow('Invalid conversation title');
    await expect(
      service.setAgentTitle('canvas-a', 'thread-a', ' \n '),
    ).rejects.toThrow('Invalid conversation title');
  });

  it('derives first-prompt fallback on query and resolvePromptTitle without persisting', async () => {
    const { service, deps, getRecord } = fixture();
    vi.mocked(deps.firstPrompt).mockReturnValue('Intro\n# **First** heading');
    const before = JSON.stringify(getRecord());
    expect(await service.query('canvas-a', ['thread-a'])).toEqual({
      titles: { 'thread-a': { title: 'First heading', source: 'fallback' } },
    });
    vi.mocked(deps.firstPrompt).mockReturnValue(undefined);
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: null,
      source: null,
    });
    expect(
      await service.resolvePromptTitle(
        'canvas-a',
        'thread-a',
        '# **Live** submission',
      ),
    ).toEqual({
      title: 'Live submission',
      source: 'fallback',
    });
    expect(JSON.stringify(getRecord())).toBe(before);
    expect(deps.updateHostMetadata).not.toHaveBeenCalled();
  });

  it('persists deterministic fallback from submission before history exists and skips blank prompts', async () => {
    const { service, deps, getRecord } = fixture();
    vi.mocked(deps.firstPrompt).mockReturnValue(undefined);
    await service.initialize('canvas-a', 'thread-a', ' \n ');
    expect(getRecord().hostMetadata).toBeUndefined();
    await service.initialize('canvas-a', 'thread-a', '# **First** submission');
    expect(getRecord().hostMetadata).toEqual({
      [CONVERSATION_TITLE_METADATA_KEY]: {
        title: 'First submission',
        source: 'fallback',
      },
    });
  });

  it('supports setAgentTitle topic-drift updates, unchanged short-circuit, and strict user protection', async () => {
    const { service, deps, getRecord, metadata, notify } = fixture();
    await service.initialize('canvas-a', 'thread-a', 'Prompt');
    expect(getRecord().hostMetadata?.[CONVERSATION_TITLE_METADATA_KEY]).toEqual(
      {
        title: 'Original first prompt',
        source: 'fallback',
      },
    );
    await notify('ACP');
    expect(getRecord().hostMetadata?.[CONVERSATION_TITLE_METADATA_KEY]).toEqual(
      {
        title: 'ACP',
        source: 'acp',
      },
    );
    expect(
      await service.setAgentTitle('canvas-a', 'thread-a', 'Initial topic'),
    ).toEqual({
      exists: true,
      title: { title: 'Initial topic', source: 'agent' },
      updated: true,
    });
    expect(deps.publishTitleInvalidation).toHaveBeenCalledWith(
      'canvas-a',
      'thread-a',
    );
    vi.mocked(deps.updateHostMetadata).mockClear();
    expect(
      await service.setAgentTitle('canvas-a', 'thread-a', '  Initial topic  '),
    ).toEqual({
      exists: true,
      title: { title: 'Initial topic', source: 'agent' },
      updated: false,
      reason: 'unchanged',
    });
    expect(deps.updateHostMetadata).not.toHaveBeenCalled();
    expect(
      await service.setAgentTitle('canvas-a', 'thread-a', 'Drifted topic'),
    ).toEqual({
      exists: true,
      title: { title: 'Drifted topic', source: 'agent' },
      updated: true,
    });
    vi.mocked(deps.updateHostMetadata).mockClear();
    metadata('Late ACP');
    await notify('Late ACP');
    expect(getRecord().hostMetadata?.[CONVERSATION_TITLE_METADATA_KEY]).toEqual(
      {
        title: 'Drifted topic',
        source: 'agent',
      },
    );
    expect(deps.updateHostMetadata).not.toHaveBeenCalled();

    await service.setUserTitle('canvas-a', 'thread-a', 'Manual');
    vi.mocked(deps.updateHostMetadata).mockClear();
    expect(
      await service.setAgentTitle('canvas-a', 'thread-a', 'Attempted override'),
    ).toEqual({
      exists: true,
      title: { title: 'Manual', source: 'user' },
      updated: false,
      reason: 'user_title_protected',
    });
    await service.initialize('canvas-a', 'thread-a', 'Rejected');
    await notify('Rejected ACP');
    expect(getRecord().hostMetadata?.[CONVERSATION_TITLE_METADATA_KEY]).toEqual(
      {
        title: 'Manual',
        source: 'user',
      },
    );
    expect(deps.updateHostMetadata).not.toHaveBeenCalled();
    expect(
      await service.resolvePromptTitle(
        'canvas-a',
        'thread-a',
        'Next turn prompt',
      ),
    ).toEqual({
      title: 'Manual',
      source: 'user',
    });
  });

  it('normalizes legacy stored generated titles to agent and allows setAgentTitle to update them', async () => {
    const { service, records, getRecord, metadata, notify } = fixture();
    records.set('canvas-a/thread-a', {
      ...getRecord(),
      hostMetadata: {
        otherFeature: { enabled: true },
        [CONVERSATION_TITLE_METADATA_KEY]: {
          title: 'Legacy generated title',
          source: 'generated',
        },
      },
    });
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: 'Legacy generated title',
      source: 'agent',
    });
    metadata('Late ACP');
    await notify('Late ACP');
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: 'Legacy generated title',
      source: 'agent',
    });
    expect(
      await service.setAgentTitle(
        'canvas-a',
        'thread-a',
        'Refined agent title',
      ),
    ).toEqual({
      exists: true,
      title: { title: 'Refined agent title', source: 'agent' },
      updated: true,
    });
    expect(getRecord().hostMetadata).toEqual({
      otherFeature: { enabled: true },
      [CONVERSATION_TITLE_METADATA_KEY]: {
        title: 'Refined agent title',
        source: 'agent',
      },
    });
  });

  it('orders manual > agent > current ACP > saved ACP > fallback without driver metadata writes', async () => {
    const { service, metadata, getRecord, notify } = fixture();
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: 'Original first prompt',
      source: 'fallback',
    });
    await notify('Saved ACP');
    metadata('Current ACP');
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: 'Current ACP',
      source: 'acp',
    });
    metadata('');
    expect((await service.get('canvas-a', 'thread-a')).title).toBe('Saved ACP');
    await service.setAgentTitle('canvas-a', 'thread-a', 'Agent title');
    metadata('Late ACP');
    await notify('Late ACP');
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: 'Agent title',
      source: 'agent',
    });
    expect(
      await service.setUserTitle('canvas-a', 'thread-a', ' My name '),
    ).toEqual({
      title: 'My name',
      source: 'user',
    });
    expect(getRecord().state.metadata?.sessionInfo?.title).toBe('Late ACP');
  });

  it('accepts prompt-like ACP text and never mutates query reads', async () => {
    const { service, deps, metadata, getRecord, notify } = fixture();
    const title =
      'You are a helpful assistant collaborating with a user inside **Huabu**';
    metadata(title);
    const before = JSON.stringify(getRecord());
    expect(
      (await service.query('canvas-a', ['thread-a'])).titles['thread-a'],
    ).toEqual({
      title,
      source: 'acp',
    });
    expect(JSON.stringify(getRecord())).toBe(before);
    expect(deps.updateHostMetadata).not.toHaveBeenCalled();
    await notify(title);
    metadata('x'.repeat(121));
    await notify('x'.repeat(121));
    expect((await service.get('canvas-a', 'thread-a')).title).toBe(title);
  });

  it.each([null, '', '  ', 'x'.repeat(121)])(
    'ignores invalid raw/saved ACP %j without recovery',
    async (invalid) => {
      const { service, deps, metadata, records, getRecord, notify } = fixture();
      metadata(invalid);
      records.set('canvas-a/thread-a', {
        ...getRecord(),
        hostMetadata: {
          [CONVERSATION_TITLE_METADATA_KEY]: { title: invalid, source: 'acp' },
        },
      });
      const before = JSON.stringify(getRecord());
      expect((await service.get('canvas-a', 'thread-a')).source).toBe(
        'fallback',
      );
      await notify(invalid);
      expect(JSON.stringify(getRecord())).toBe(before);
      expect(deps.updateHostMetadata).not.toHaveBeenCalled();
    },
  );

  it('skips duplicate persisted ACP writes across restart and accepts changed titles', async () => {
    const { deps, metadata, getRecord, notify } = fixture();
    metadata('First ACP');
    await notify('First ACP');
    vi.mocked(deps.updateHostMetadata).mockClear();
    const restarted = new ConversationTitleService(deps);
    await notify('First ACP', restarted);
    expect(deps.updateHostMetadata).not.toHaveBeenCalled();
    metadata('Changed ACP');
    await notify('Changed ACP', restarted);
    expect(getRecord().hostMetadata).toEqual({
      [CONVERSATION_TITLE_METADATA_KEY]: {
        title: 'Changed ACP',
        source: 'acp',
      },
    });
    expect(deps.updateHostMetadata).toHaveBeenCalledOnce();
  });

  it('validates names and does not create or rename absent/cross-canvas threads', async () => {
    const { service, deps, notify } = fixture();
    await expect(
      service.setUserTitle('canvas-a', 'thread-a', 'x'.repeat(121)),
    ).rejects.toThrow('Invalid conversation title');
    expect(await service.hasConversation('canvas-a', 'thread-a')).toBe(true);
    expect(await service.hasConversation('canvas-a', 'missing')).toBe(false);
    expect(await service.hasConversation('canvas-b', 'thread-a')).toBe(false);
    expect(await service.query('canvas-b', ['thread-a', '__proto__'])).toEqual({
      titles: {
        'thread-a': { title: null, source: null },
        ['__proto__']: { title: null, source: null },
      },
    });
    expect(
      await service.setUserTitle('canvas-b', 'thread-a', 'Name'),
    ).toBeNull();
    expect(await service.setAgentTitle('canvas-b', 'thread-a', 'Name')).toEqual(
      {
        exists: false,
        title: { title: null, source: null },
        updated: false,
      },
    );
    await service.initialize('canvas-a', 'missing', 'Prompt');
    await service.initialize('canvas-b', 'thread-a', 'Generated');
    await notify('ACP', service, 'canvas-b');
    expect(deps.firstPrompt).not.toHaveBeenCalled();
    expect(deps.updateHostMetadata).not.toHaveBeenCalled();
    expect(
      (await service.query('canvas-a', ['thread-a'])).titles['thread-a'],
    ).toEqual({
      title: 'Original first prompt',
      source: 'fallback',
    });
    expect(
      (await service.query('canvas-b', ['thread-a'])).titles['thread-a'],
    ).toEqual({
      title: null,
      source: null,
    });
    expect(effectiveConversationTitle()).toEqual({ title: null, source: null });
  });

  it('subscribes before replaying a cached ACP title and retains it after blank updates', async () => {
    const { service, deps, metadata, getRecord } = fixture();
    metadata('Cached ACP');
    let finished = false;
    deps.notifications = vi.fn(() => {
      expect(deps.updateHostMetadata).not.toHaveBeenCalled();
      return (async function* () {
        expect(getRecord().hostMetadata).toEqual({
          [CONVERSATION_TITLE_METADATA_KEY]: {
            title: 'Cached ACP',
            source: 'acp',
          },
        });
        metadata('');
        yield { sessionInfo: { title: '', updatedAt: null } };
        finished = true;
      })();
    });
    service.subscribe('canvas-a', 'thread-a');
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(await service.get('canvas-a', 'thread-a')).toEqual({
      title: 'Cached ACP',
      source: 'acp',
    });
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it('continues after a subscriber write failure and respects a manual rename', async () => {
    const { service, deps, getRecord } = fixture();
    const error = new Error('storage unavailable');
    vi.mocked(deps.updateHostMetadata).mockImplementationOnce(() => {
      throw error;
    });
    let finished = false;
    deps.notifications = vi.fn(async function* () {
      yield { sessionInfo: { title: 'Failed ACP', updatedAt: null } };
      yield { sessionInfo: { title: 'Recovered ACP', updatedAt: null } };
      expect(await service.get('canvas-a', 'thread-a')).toEqual({
        title: 'Recovered ACP',
        source: 'acp',
      });
      await service.setUserTitle('canvas-a', 'thread-a', 'Manual');
      yield { sessionInfo: { title: 'Late ACP', updatedAt: null } };
      finished = true;
    });
    service.subscribe('canvas-a', 'thread-a');
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(deps.onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(getRecord().hostMetadata).toEqual({
      [CONVERSATION_TITLE_METADATA_KEY]: { title: 'Manual', source: 'user' },
    });
  });

  it('subscribes once per namespace and retains queued useful ACP after blanks', async () => {
    const { service, deps, records, metadata, getRecord } = fixture();
    metadata('');
    records.set('canvas-b/thread-a', {
      ...getRecord(),
      spec: { ...getRecord().spec, namespace: { name: 'canvas-b' } },
    });
    const finished: string[] = [];
    deps.notifications = vi.fn(async function* (canvasId) {
      yield { sessionInfo: { title: `${canvasId} first`, updatedAt: null } };
      yield {
        sessionInfo: { title: `${canvasId} last useful`, updatedAt: null },
      };
      yield { sessionInfo: { title: '  ', updatedAt: null } };
      finished.push(canvasId);
    });
    service.subscribe('canvas-a', 'thread-a');
    service.subscribe('canvas-b', 'thread-a');
    service.subscribe('canvas-a', 'thread-a');
    await vi.waitFor(() => expect(finished).toHaveLength(2));
    expect(deps.notifications).toHaveBeenCalledTimes(2);
    for (const canvas of ['canvas-a', 'canvas-b']) {
      expect(
        await new ConversationTitleService(deps).get(canvas, 'thread-a'),
      ).toEqual({ title: `${canvas} last useful`, source: 'acp' });
      expect(records.get(`${canvas}/thread-a`)?.hostMetadata).toEqual({
        [CONVERSATION_TITLE_METADATA_KEY]: {
          title: `${canvas} last useful`,
          source: 'acp',
        },
      });
      expect(
        records.get(`${canvas}/thread-a`)?.state.metadata?.sessionInfo?.title,
      ).toBe('');
    }
    expect(deps.onError).not.toHaveBeenCalled();
    service.subscribe('canvas-a', 'thread-a');
    await vi.waitFor(() => expect(finished).toHaveLength(3));
  });
});
