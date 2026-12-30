// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { DndContext } from '@dnd-kit/core';
import { act, useEffect, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { MODEL_SELECTION_ID } from '@huabu/shared';

import { ApiError } from '@/api/_client';
import { setAcpSessionConfigOption, setAcpSessionModel } from '@/api/acp';
import { agentApi } from '@/api/agent';
import { agentInboxApi } from '@/api/agentInbox';
import {
  queryConversationTitles,
  setConversationTitle,
} from '@/api/conversationTitles';
import { Button } from '@/components/Common/Button';
import { toast } from '@/components/Common/Toast';
import { resetAgentTurnAcceptanceObserversForTests } from '@/hooks/agentTurnController';
import { useBuiltinThreadSettings } from '@/hooks/useBuiltinThreadSettings';
import { useChatHistory } from '@/hooks/useChatHistory';
import { useConversationTitles } from '@/hooks/useConversationTitles';
import { i18n } from '@/i18n';
import { useAcpThreadChangesStore } from '@/store/acpThreadChangesStore';
import useCanvasStore from '@/store/canvasStore';
import { useChatStore } from '@/store/chatStore';
import {
  acknowledgeConversationResult,
  conversationViewForNode,
} from '@/store/conversationOwner';
import {
  observeConversationExecution,
  saveConversationWorkingDirectory,
  useConversationPreparationStore,
} from '@/store/conversationPreparation';
import {
  conversationTitleKey,
  getConversationTitle,
  refreshConversationTitles,
  useConversationTitleStore,
} from '@/store/conversationTitleStore';
import { useLLMStore } from '@/store/llmStore';
import { usePanelStore } from '@/store/panelStore';
import {
  createEmptyWorkspace,
  openTarget,
} from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import {
  conversationOwnerKey,
  useRemoteConversationOwnerStore,
} from '@/store/remoteConversationOwner';

import { BuiltinSessionSelectors } from './BuiltinSessionSelectors';
import {
  PreviewTab,
  PreviewTabDragOverlay,
} from '../PreviewWorkspace/PreviewTab';

import { ChatPanel } from './index';

import type { AcpConnectionInfo } from './AcpConnectionBadge';
import type { AcpSessionSelectors } from './AcpSessionSelectors';
import type * as AcpApi from '@/api/acp';
import type { ChatSession } from '@/hooks/useChatSession';
import type * as CanvasStore from '@/store/canvasStore';
import type * as ConversationOwner from '@/store/conversationOwner';
import type {
  CanvasPreviewWorkspace,
  PreviewTab as TabModel,
} from '@/store/previewWorkspace/model';
import type { ConversationTitle, AgentStreamEvent } from '@huabu/shared';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const saveCanvasForSubmission = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
const sessionMetaState = vi.hoisted(() => ({
  loading: false,
  error: null as Error | null,
  updatedAt: 0,
  refresh: vi.fn(),
  applyOptimistic: vi.fn(),
}));
const historyState = vi.hoisted(() => ({
  current: false,
  latestVisible: true,
}));
vi.mock('@/store/conversationOwner', async (original) => ({
  ...(await original<typeof ConversationOwner>()),
  acknowledgeConversationResult: vi.fn(),
}));

// Keep real panel, editor, tab, stores, and stream hook; replace unrelated UI
// and network boundaries with complete, stable fixtures.
vi.mock('react-router-dom', () => ({ useNavigate: () => () => {} }));
vi.mock('@/components/Common/Loading', () => ({ Loading: () => null }));
vi.mock('@/components/Common/Toast', async () => ({
  ...(await vi.importActual<object>('@/components/Common/Toast')),
  toast: vi.fn(),
}));
vi.mock('@/hooks/useChatHistory', () => ({
  useChatHistory: vi.fn(() => ({
    isCurrentOwnerHistory: historyState.current,
  })),
}));
vi.mock('@/hooks/useAcpProfiles', () => ({
  useAcpProfiles: () => ({ profiles: [], loaded: true, refresh: vi.fn() }),
}));
vi.mock('@/hooks/useAcpSessionMeta', () => ({
  useAcpSessionMeta: () => ({
    meta: {
      selections: {},
      usage: null,
      updatedAt: sessionMetaState.updatedAt,
    },
    source: 'none',
    loading: sessionMetaState.loading,
    error: sessionMetaState.error,
    refresh: sessionMetaState.refresh,
    applyOptimistic: sessionMetaState.applyOptimistic,
  }),
}));
vi.mock('@/hooks/useAcpSlashCommands', () => ({
  useAcpSlashCommands: () => ({
    commands: [],
    loading: false,
    refreshIfStale: vi.fn(),
  }),
}));
vi.mock('@/hooks/useInternalSlashCommands', () => ({
  useInternalSlashCommands: () => ({
    commands: [],
    loading: false,
    refreshIfStale: vi.fn(),
  }),
}));
vi.mock('@/hooks/useBuiltinThreadSettings', () => ({
  useBuiltinThreadSettings: vi.fn(() => ({
    models: [],
    settings: { reasoningEffort: null },
    effectiveModelId: null,
    loading: false,
    saving: false,
    selectModel: vi.fn(),
    selectReasoningEffort: vi.fn(),
  })),
}));
vi.mock('@/components/Messages/MessageList', () => ({
  MessageList: ({
    isHistoryReady,
    isHistoryLoading,
    onLatestVisibleChange,
  }: {
    isHistoryReady?: boolean;
    isHistoryLoading?: boolean;
    onLatestVisibleChange?: (visible: boolean) => void;
  }) => {
    useEffect(() => onLatestVisibleChange?.(historyState.latestVisible));
    return (
      <div
        data-history-ready={isHistoryReady}
        data-history-loading={isHistoryLoading}
      />
    );
  },
}));
vi.mock('./ChangeReviewCard', () => ({ ChangeReviewCard: () => null }));
vi.mock('./AgentSelector', () => ({ AgentSelector: () => null }));
vi.mock('./BuiltinSessionSelectors', () => ({
  BuiltinSessionSelectors: vi.fn(
    (_props: ComponentProps<typeof BuiltinSessionSelectors>) => null,
  ),
}));
vi.mock('./AcpSessionSelectors', () => ({
  AcpSessionSelectors: ({
    onSelectModel,
    onSelectConfigOption,
  }: ComponentProps<typeof AcpSessionSelectors>) => (
    <>
      <Button onClick={() => void onSelectModel('model-a')}>Model A</Button>
      <Button onClick={() => void onSelectModel('model-b')}>Model B</Button>
      <Button onClick={() => void onSelectConfigOption('effort', 'high')}>
        High effort
      </Button>
    </>
  ),
}));
vi.mock('./ThreadChatInput', () => ({
  ThreadChatInput: ({
    onSubmit,
    agentSelectorSlot,
    acpSelectorsSlot,
    submitDisabled,
    deferSubmission,
  }: {
    agentSelectorSlot?: React.ReactNode;
    acpSelectorsSlot?: React.ReactNode;
    submitDisabled?: boolean;
    deferSubmission?: boolean;
    onSubmit: (
      event: React.FormEvent,
      mode: 'ask',
      draft: string,
    ) => Promise<void>;
  }) => (
    <form
      data-submit-disabled={String(submitDisabled)}
      data-defer-submission={String(deferSubmission)}
      onSubmit={(event) => {
        void onSubmit(event, 'ask', 'First prompt\nMore detail');
      }}
    >
      {agentSelectorSlot}
      {acpSelectorsSlot}
      <Button type="submit">Send fixture prompt</Button>
    </form>
  ),
}));
vi.mock('@/api/conversationTitles', () => ({
  queryConversationTitles: vi.fn(),
  setConversationTitle: vi.fn(),
}));
vi.mock('@/api/agent', () => ({
  streamAgentConversationOwner: vi.fn(() => Promise.resolve()),
  agentApi: { streamMessage: vi.fn(), stopThread: vi.fn() },
}));
vi.mock('@/api/agentInbox', () => ({
  agentInboxApi: { get: vi.fn(), submit: vi.fn() },
}));
vi.mock('@/api/acp', async (original) => ({
  ...(await original<typeof AcpApi>()),
  setAcpSessionMode: vi.fn(),
  setAcpSessionModel: vi.fn(),
  setAcpSessionConfigOption: vi.fn(),
}));
vi.mock('@/store/canvasStore', async (importOriginal) => ({
  ...(await importOriginal<typeof CanvasStore>()),
  saveCanvasForSubmission,
}));

const query = vi.mocked(queryConversationTitles);
const save = vi.mocked(setConversationTitle);
const serverTitles = new Map<string, ConversationTitle>();
const finishStreams = new Set<() => void>();

async function loadTitle(
  title: string,
  source: ConversationTitle['source'] = 'acp',
) {
  serverTitles.set(conversationTitleKey('canvas', 'thread'), { title, source });
  await refreshConversationTitles('canvas', ['thread']);
}
const systemLikeTitle =
  'You are a helpful assistant collaborating with a user inside **Huabu**, an infinite visual Space. The user works on an i';
let root: Root;
let container: HTMLDivElement;
const baseSession: ChatSession = {
  canvasId: 'canvas',
  ownerCanvasId: 'canvas',
  threadId: 'thread',
  conversationView: null,
};
const baseTab: TabModel = {
  id: 'tab',
  target: { kind: 'chat', canvasId: 'canvas', threadId: 'thread' },
  transient: false,
  lastActiveSeq: 1,
};

function Tab({
  tab = baseTab,
  onTitleEditorHostChange,
  chatConnection,
}: {
  tab?: TabModel;
  onTitleEditorHostChange?: (element: HTMLSpanElement | null) => void;
  chatConnection?: AcpConnectionInfo;
}) {
  return (
    <PreviewTab
      tab={tab}
      groupId="group"
      isActive
      tabElementId={`tab-${tab.id}`}
      panelElementId={`panel-${tab.id}`}
      onActivate={vi.fn()}
      onClose={vi.fn()}
      onPromote={vi.fn()}
      onNavigate={vi.fn()}
      onTitleEditorHostChange={onTitleEditorHostChange}
      chatConnection={chatConnection}
    />
  );
}
function ColdWorkspace({ workspace }: { workspace: CanvasPreviewWorkspace }) {
  useConversationTitles(workspace);
  return (
    <DndContext>
      {Object.values(workspace.tabs).map((tab) => (
        <Tab key={tab.id} tab={tab} />
      ))}
    </DndContext>
  );
}
function PanelFixture({
  session,
  tab,
  onCommit,
  props,
}: {
  session: ChatSession;
  tab: TabModel;
  onCommit: () => void;
  props: Partial<ComponentProps<typeof ChatPanel>>;
}) {
  const [host, setHost] = useState<HTMLSpanElement | null>(null);
  const [connection, setConnection] = useState<AcpConnectionInfo | null>(null);
  return (
    <DndContext>
      <Tab
        tab={tab}
        onTitleEditorHostChange={setHost}
        chatConnection={connection ?? undefined}
      />
      <PreviewTabDragOverlay tab={tab} />
      <ChatPanel
        session={session}
        previewTabId="tab"
        onCommit={onCommit}
        titleEditorHost={host}
        onConnectionChange={
          props.hideDuplicateTitle ? setConnection : undefined
        }
        {...props}
      />
    </DndContext>
  );
}
async function renderPanel(
  session = baseSession,
  tab = baseTab,
  onCommit = vi.fn(),
  props: Partial<ComponentProps<typeof ChatPanel>> = {},
) {
  usePreviewWorkspaceStore.setState({
    canvasId: session.canvasId,
    readIntentByTab: {},
    workspace: {
      ...createEmptyWorkspace(),
      groups: [{ id: 'group', tabIds: [tab.id], activeTabId: tab.id }],
      activeGroupId: 'group',
      tabs: { [tab.id]: tab },
    },
  });
  await act(async () =>
    root.render(
      <PanelFixture
        session={session}
        tab={tab}
        onCommit={onCommit}
        props={props}
      />,
    ),
  );
}
function header() {
  return container.querySelector<HTMLButtonElement>(
    'button[aria-label="Rename conversation"], button[aria-label="Rename node"]',
  )!;
}
function title() {
  return container.querySelector('[data-testid="preview-tab-title"]')
    ?.textContent;
}
async function edit(value: string) {
  await act(async () => header().click());
  const input = container.querySelector<HTMLInputElement>(
    'input[aria-label="Rename conversation"], input[aria-label="Rename node"]',
  )!;
  expect(input.maxLength).toBe(120);
  await fillTitle(input, value);
  return input;
}
async function fillTitle(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    assert(setValue);
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function enter(input: HTMLInputElement) {
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  historyState.current = false;
  historyState.latestVisible = true;
  usePanelStore.setState({ isRightCollapsed: false });
  vi.mocked(acknowledgeConversationResult).mockResolvedValue(undefined);
  useRemoteConversationOwnerStore.setState({ entries: {} });
  saveCanvasForSubmission.mockResolvedValue(undefined);
  resetAgentTurnAcceptanceObserversForTests();
  sessionMetaState.loading = false;
  sessionMetaState.error = null;
  sessionMetaState.updatedAt = 0;
  serverTitles.clear();
  await i18n.changeLanguage('en');
  useConversationTitleStore.setState({
    entries: {},
    pending: {},
    refreshEpoch: 0,
  });
  useChatStore.setState({
    threadsById: {},
    bindingByThread: {},
    settingsByThread: {},
    lastActionByThread: {},
    selectionAttachment: null,
  });
  useConversationPreparationStore.setState({
    directories: {},
    executions: {},
    pending: {},
    queuedControls: {},
    locked: {},
    revisions: {},
  });
  useChatStore.getState().setHistoryLoaded('thread', true);
  useChatStore.getState().setHistoryLoaded('other', true);
  useLLMStore.setState({
    config: { provider: 'test', model: 'test', authenticated: true },
    loading: false,
  });
  useAcpThreadChangesStore.setState({ load: async () => {} });
  useCanvasStore.setState({
    canvasId: 'canvas',
    nodes: [],
    edges: [],
    flushCanvasEvents: async () => {},
    getAgentChatContext: () => ({ selectedNodes: [] }),
  });
  query.mockImplementation(async ({ canvasId, threadIds }) => ({
    titles: Object.fromEntries(
      threadIds.map((id) => [
        id,
        serverTitles.get(conversationTitleKey(canvasId, id)) ?? {
          title: null,
          source: null,
        },
      ]),
    ),
  }));
  save.mockImplementation(async (canvasId, threadId, { title }) => {
    const value: ConversationTitle = { title, source: 'user' };
    serverTitles.set(conversationTitleKey(canvasId, threadId), value);
    return value;
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => {
    for (const finish of finishStreams) finish();
    finishStreams.clear();
  });
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('rendered conversation titles', () => {
  const remoteSession: ChatSession = {
    ...baseSession,
    ownerCanvasId: 'child',
    conversationView: {
      presentationAnchor: { canvasId: 'child', nodeId: 'agent' },
      conversationOwner: {
        canvasId: 'child',
        nodeId: 'agent',
        threadId: 'thread',
      },
    },
  };
  const remoteTab: TabModel = {
    ...baseTab,
    target: {
      kind: 'conversation',
      canvasId: 'child',
      nodeId: 'agent',
      threadId: 'thread',
    },
  };
  function seedRemoteOwner() {
    useRemoteConversationOwnerStore.setState({
      entries: {
        [conversationOwnerKey('child', 'agent', 'thread')]: {
          owner: {
            canvasId: 'child',
            nodeId: 'agent',
            threadId: 'thread',
            spaceTitle: 'Child',
            source: {
              label: 'Original name',
              status: 'done',
              viewed: false,
              invocationToken: 'new-run',
              hasAuthoredContent: true,
              agentBinding: { kind: 'internal' },
            },
          },
        },
      },
    });
    useChatStore
      .getState()
      .setMessages('thread', [{ id: 'u', role: 'user', content: 'Task' }]);
  }

  it('uses the shared remote title for immediate repeated edits before owner polling', async () => {
    seedRemoteOwner();
    serverTitles.set(conversationTitleKey('child', 'thread'), {
      title: 'Original name',
      source: 'user',
    });
    await refreshConversationTitles('child', ['thread']);
    await renderPanel(remoteSession, remoteTab);
    await enter(await edit('New name'));
    expect(title()).toBe('New name');
    expect(
      useRemoteConversationOwnerStore.getState().entries[
        conversationOwnerKey('child', 'agent', 'thread')
      ]?.owner?.source.label,
    ).toBe('Original name');
    await act(async () => header().click());
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Rename node"]',
      )?.value,
    ).toBe('New name');
  });

  it('requires explicit read intent and current rendered history before acknowledging a restored preview', async () => {
    seedRemoteOwner();
    vi.useFakeTimers();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('visible');
    try {
      historyState.current = true;
      await renderPanel(remoteSession, remoteTab);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
        window.dispatchEvent(new Event('focus'));
      });
      expect(acknowledgeConversationResult).not.toHaveBeenCalled();
      historyState.current = false;
      await act(async () =>
        usePreviewWorkspaceStore.getState().markTabInteracted('tab'),
      );
      await act(async () => vi.advanceTimersByTimeAsync(20));
      expect(acknowledgeConversationResult).not.toHaveBeenCalled();
      historyState.current = true;
      historyState.latestVisible = false;
      await act(async () =>
        root.render(
          <PanelFixture
            session={remoteSession}
            tab={remoteTab}
            onCommit={vi.fn()}
            props={{}}
          />,
        ),
      );
      await act(async () => vi.advanceTimersByTimeAsync(20));
      expect(acknowledgeConversationResult).not.toHaveBeenCalled();
      historyState.latestVisible = true;
      await act(async () =>
        root.render(
          <PanelFixture
            session={remoteSession}
            tab={remoteTab}
            onCommit={vi.fn()}
            props={{}}
          />,
        ),
      );
      await act(async () => vi.advanceTimersByTimeAsync(20));
      expect(acknowledgeConversationResult).toHaveBeenCalledWith(
        remoteSession.conversationView,
        { invocationToken: 'new-run', status: 'done', viewed: false },
      );
    } finally {
      focus.mockRestore();
      visibility.mockRestore();
    }
  });

  it('blocks unavailable-owner submission without clearing pre-first-send settings', async () => {
    const actual = await vi.importActual<{
      useBuiltinThreadSettings: typeof useBuiltinThreadSettings;
    }>('@/hooks/useBuiltinThreadSettings');
    vi.mocked(useBuiltinThreadSettings).mockImplementation(
      actual.useBuiltinThreadSettings,
    );
    const llmApi = await import('@/api/llm');
    vi.spyOn(llmApi, 'getLLMModels').mockResolvedValue([]);
    seedRemoteOwner();
    const selection = { modelId: 'chosen-model', reasoningEffort: 'high' };
    useChatStore.getState().setMessages('thread', []);
    useChatStore.getState().setThreadSettings('thread', selection);
    await renderPanel(remoteSession, remoteTab);
    expect(useChatStore.getState().settingsByThread.thread).toEqual(selection);
    await renderPanel(remoteSession, remoteTab, vi.fn(), {
      ownerUnavailable: true,
    });

    const selectors = vi.mocked(BuiltinSessionSelectors).mock.lastCall?.[0];
    assert(selectors);
    await act(async () => {
      await selectors.onSelectModel('unavailable-model');
      await selectors.onSelectReasoningEffort('low');
    });
    expect(toast).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().settingsByThread.thread).toEqual(selection);
    const form = container.querySelector('form');
    assert(form);
    expect(form.dataset.submitDisabled).toBe('true');
    await act(async () =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    expect(agentApi.streamMessage).not.toHaveBeenCalled();
    expect(useChatStore.getState().settingsByThread.thread).toEqual(selection);
    expect(useBuiltinThreadSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        threadId: 'thread',
        canvasId: 'child',
      }),
    );
    await renderPanel(remoteSession, remoteTab);
    expect(container.querySelector('form')?.dataset.submitDisabled).toBe(
      'false',
    );
    expect(useChatStore.getState().settingsByThread.thread).toEqual(selection);
  });

  it('disables writes without tearing down reply history on a retryable observation failure', async () => {
    seedRemoteOwner();
    await renderPanel(remoteSession, remoteTab, vi.fn(), {
      ownerUnavailable: true,
      ownerStreamUnavailable: false,
    });
    expect(container.querySelector('form')?.dataset.submitDisabled).toBe(
      'true',
    );
    expect(vi.mocked(useChatHistory).mock.lastCall?.[3]).toBe(false);
    await renderPanel(remoteSession, remoteTab, vi.fn(), {
      ownerUnavailable: true,
    });
    expect(vi.mocked(useChatHistory).mock.lastCall?.[3]).toBe(true);
  });

  it('hides cached permission actions while verifying the transcript', async () => {
    useChatStore.getState().setMessages('thread', [
      {
        id: 'assistant-1',
        role: 'assistant',
        segments: [
          {
            kind: 'permission',
            requestId: 'permission-1',
            toolCall: { toolCallId: 'tool-1', title: 'Run npm install' },
            options: [],
          },
        ],
      },
    ]);
    await renderPanel();
    expect(container.textContent).toContain('Run npm install');
    await act(async () =>
      useChatStore.getState().setHistoryLoaded('thread', false),
    );
    expect(container.textContent).not.toContain('Run npm install');
  });

  it('reports failed built-in selections without committing the tab', async () => {
    const failure = new Error('Rejected by server');
    const selectModel = vi.fn().mockRejectedValue(failure);
    const selectReasoningEffort = vi.fn().mockRejectedValue(failure);
    vi.mocked(useBuiltinThreadSettings).mockReturnValue({
      models: [],
      settings: { modelId: 'model-1', reasoningEffort: 'high' },
      effectiveModelId: 'model-1',
      loading: false,
      saving: true,
      selectModel,
      selectReasoningEffort,
    });
    const onCommit = vi.fn();
    await renderPanel(baseSession, baseTab, onCommit);
    const selectors = vi.mocked(BuiltinSessionSelectors).mock.lastCall?.[0];
    assert(selectors);
    expect(selectors.disabled).toBe(true);
    // A save in flight neither blocks Send nor routes it through the queue.
    const form = container.querySelector('form');
    expect(form?.dataset.submitDisabled).toBe('false');
    expect(form?.dataset.deferSubmission).toBe('false');
    await act(async () => {
      await selectors.onSelectModel('model-2');
      await selectors.onSelectReasoningEffort('low');
    });
    expect(toast).toHaveBeenCalledWith(
      expect.stringContaining('Rejected by server'),
      { tone: 'danger' },
    );
    expect(toast).toHaveBeenCalledTimes(2);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'preserves consecutive selector choices and releases submission gating with firstFailure=%s',
    async (firstFailure) => {
      const binding = {
        kind: 'external' as const,
        profileId: 'profile-1',
        alias: 'Agent',
      };
      useChatStore.getState().setAgentBinding('thread', binding);
      observeConversationExecution('canvas', 'thread', undefined);
      const calls: string[] = [];
      let finish!: () => void;
      const wait = new Promise<void>((resolve) => {
        finish = resolve;
      });
      finishStreams.add(finish);
      vi.mocked(setAcpSessionModel).mockImplementation(
        async (_threadId, { modelId }) => {
          calls.push(modelId);
          if (modelId === 'model-a') {
            await wait;
            if (firstFailure) throw new Error('Model A rejected');
          }
          return { ok: true, modelId };
        },
      );
      vi.mocked(setAcpSessionConfigOption).mockImplementation(
        async (_threadId, { configOptionId, value }) => {
          calls.push(configOptionId);
          return { ok: true, configOptionId, value };
        },
      );
      sessionMetaState.refresh.mockImplementation(async () => {
        calls.push('refresh');
        observeConversationExecution('canvas', 'thread', {
          binding,
          workingDirPath: '/frozen',
          workingDirectoryOverride: null,
        });
      });
      await renderPanel();
      await act(async () => {
        for (const text of ['Model A', 'Model B', 'High effort']) {
          const button = [...container.querySelectorAll('button')].find(
            (item) => item.textContent === text,
          );
          assert(button);
          button.click();
        }
      });
      expect(calls).toEqual(['model-a']);
      expect(
        container.querySelector('form')?.getAttribute('data-submit-disabled'),
      ).toBe('false');
      await act(async () => {
        finish();
        await vi.waitFor(() =>
          expect(calls).toEqual([
            'model-a',
            'refresh',
            'model-b',
            'refresh',
            'effort',
            'refresh',
          ]),
        );
      });
      expect(
        container.querySelector('form')?.getAttribute('data-submit-disabled'),
      ).toBe('false');
      expect(
        sessionMetaState.applyOptimistic.mock.calls.map(([patch]) => patch),
      ).toEqual([
        { selection: { id: MODEL_SELECTION_ID, value: 'model-a' } },
        ...(firstFailure
          ? [{ selection: { id: MODEL_SELECTION_ID, value: null } }]
          : []),
        { selection: { id: MODEL_SELECTION_ID, value: 'model-b' } },
        { selection: { id: 'effort', value: 'high' } },
      ]);
      expect(toast).toHaveBeenCalledTimes(firstFailure ? 1 : 0);
      expect(
        container.querySelector('[aria-label="Working directory: /frozen"]'),
      ).not.toBeNull();
    },
  );

  it('keeps queued choices on their original conversation after switching the panel', async () => {
    useChatStore.getState().setAgentBinding('thread', {
      kind: 'external',
      profileId: 'profile-1',
      alias: 'Agent',
    });
    observeConversationExecution('canvas', 'thread', undefined);
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    finishStreams.add(finish);
    vi.mocked(setAcpSessionModel).mockImplementation(
      async (_threadId, { modelId }) => {
        if (modelId === 'model-a') await wait;
        return { ok: true, modelId };
      },
    );
    await renderPanel();
    await act(async () => {
      for (const text of ['Model A', 'Model B']) {
        const button = [...container.querySelectorAll('button')].find(
          (item) => item.textContent === text,
        );
        assert(button);
        button.click();
      }
    });
    await renderPanel(
      { ...baseSession, threadId: 'other' },
      {
        ...baseTab,
        target: { kind: 'chat', canvasId: 'canvas', threadId: 'other' },
      },
    );
    await act(async () => {
      finish();
      await vi.waitFor(() =>
        expect(
          useConversationPreparationStore.getState().queuedControls,
        ).toEqual({}),
      );
    });
    expect(vi.mocked(setAcpSessionModel).mock.calls.map(([id]) => id)).toEqual([
      'thread',
      'thread',
    ]);
    expect(sessionMetaState.applyOptimistic).toHaveBeenCalledOnce();
    expect(sessionMetaState.refresh).not.toHaveBeenCalled();
    expect(
      container.querySelector('form')?.getAttribute('data-submit-disabled'),
    ).toBe('false');
  });

  it('shows the same directory control in standalone Chat and carries its intent on Send', async () => {
    const binding = {
      kind: 'external' as const,
      profileId: 'profile-1',
      alias: 'Agent',
    };
    useChatStore.getState().setAgentBinding('thread', binding);
    observeConversationExecution('canvas', 'thread', undefined);
    await saveConversationWorkingDirectory(baseSession, '/chat/project');
    vi.mocked(agentApi.streamMessage).mockImplementation(
      async (_prompt, threadId, _mode, callbacks, options) => {
        callbacks.onAccepted?.({
          threadId,
          turnStartSeq: 1,
          requestId: options?.requestId,
        });
        callbacks.onComplete();
      },
    );
    await renderPanel();
    expect(
      container.querySelector(
        '[aria-label="Working directory: /chat/project"]',
      ),
    ).not.toBeNull();
    await act(async () => {
      container
        .querySelector('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(agentApi.streamMessage).toHaveBeenCalledWith(
      expect.any(String),
      'thread',
      'ask',
      expect.any(Object),
      expect.objectContaining({ cwd: '/chat/project', agentBinding: binding }),
    );
  });

  it('queues a submission instead of blocking it while history is not ready', async () => {
    vi.mocked(agentInboxApi.submit).mockImplementation(async (request) => {
      assert(request.requestId);
      assert(request.threadId);
      return {
        threadId: request.threadId,
        messageId: request.requestId,
        requestId: request.requestId,
        received: true,
        status: 'queued',
      };
    });
    vi.mocked(agentInboxApi.get).mockResolvedValue({
      paused: false,
      revision: 0,
      messages: [],
    });
    useChatStore.getState().setHistoryLoaded('thread', false);
    await renderPanel();
    const form = container.querySelector('form');
    expect(form?.getAttribute('data-submit-disabled')).toBe('false');
    expect(form?.getAttribute('data-defer-submission')).toBe('true');
    await act(async () => {
      container
        .querySelector('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(agentApi.streamMessage).not.toHaveBeenCalled();
    expect(agentInboxApi.submit).not.toHaveBeenCalled();
    expect(useChatStore.getState().threadsById.thread.queuedTurns).toHaveLength(
      1,
    );
    await act(async () => {
      useChatStore.getState().setHistoryLoaded('thread', true);
      await vi.waitFor(() =>
        expect(agentInboxApi.submit).toHaveBeenCalledTimes(1),
      );
    });
    expect(agentApi.streamMessage).not.toHaveBeenCalled();
    expect(agentInboxApi.submit).toHaveBeenCalledWith(
      expect.objectContaining({ canvasId: 'canvas', threadId: 'thread' }),
    );
  });

  it('keeps scroll readiness false after history fails until retry succeeds', async () => {
    useChatStore.getState().setHistoryLoaded('thread', false);
    await renderPanel();
    const list = () => container.querySelector('[data-history-ready]');
    expect(list()?.getAttribute('data-history-loading')).toBe('true');
    expect(list()?.getAttribute('data-history-ready')).toBe('false');
    await act(async () =>
      useChatStore.getState().setHistoryError('thread', 'offline'),
    );
    expect(list()?.getAttribute('data-history-loading')).toBe('false');
    expect(list()?.getAttribute('data-history-ready')).toBe('false');
    await act(async () => {
      useChatStore.getState().setHistoryError('thread', null);
      useChatStore.getState().setHistoryLoaded('thread', true);
    });
    expect(list()?.getAttribute('data-history-ready')).toBe('true');
    expect(list()?.getAttribute('data-history-loading')).toBe('false');
  });
  it.each(['connected', 'connecting', 'failed'] as const)(
    'moves the %s capability status to the tab without losing failure recovery',
    async (status) => {
      useChatStore.getState().setAgentBinding('thread', {
        kind: 'external',
        profileId: 'fixture',
        alias: 'Fixture',
      });
      sessionMetaState.loading = status === 'connecting';
      sessionMetaState.error =
        status === 'failed' ? new Error('Cache unavailable') : null;
      await renderPanel(baseSession, baseTab, vi.fn(), {
        hideDuplicateTitle: true,
      });
      const dot = container.querySelector(
        `[data-acp-connection-status="${status}"]`,
      );
      if (status === 'connected') {
        // Working is the normal state and gets no mark anywhere.
        expect(
          container.querySelector('[data-acp-connection-status]'),
        ).toBeNull();
        expect(container.querySelector('[role="alert"]')).toBeNull();
        return;
      }
      assert(dot);
      expect(dot.closest('[role="tab"]')).not.toBeNull();
      expect(
        dot.parentElement?.querySelector('[data-testid="preview-tab-icon"]'),
      ).not.toBeNull();
      expect(
        container.querySelectorAll('[data-acp-connection-status]'),
      ).toHaveLength(1);
      expect(dot.classList.contains('absolute')).toBe(true);
      const alert = container.querySelector('[role="alert"]');
      if (status === 'failed') {
        expect(alert?.textContent).toContain('Fixture');
        expect(alert?.getAttribute('title')).toBe('Cache unavailable');
        await act(async () =>
          alert?.querySelector<HTMLButtonElement>('button')?.click(),
        );
        expect(sessionMetaState.refresh).toHaveBeenCalledOnce();
      } else {
        expect(alert).toBeNull();
      }
      await act(async () => {
        useChatStore.getState().setAgentBinding('thread', { kind: 'internal' });
      });
      expect(
        container.querySelector('[data-acp-connection-status]'),
      ).toBeNull();
      expect(container.querySelector('[role="alert"]')).toBeNull();
    },
  );

  it('removes an otherwise empty Question header when the status is the normal one', async () => {
    const node = {
      id: 'question',
      type: 'question',
      position: { x: 0, y: 0 },
      data: {
        label: 'External question',
        status: 'done',
        threadId: 'thread',
        agentBinding: {
          kind: 'external',
          profileId: 'fixture',
          alias: 'Fixture',
        },
      },
    };
    useCanvasStore.setState({ nodes: [node] });
    await renderPanel(
      {
        ...baseSession,
        conversationView: conversationViewForNode(node, 'canvas'),
      },
      {
        ...baseTab,
        target: { kind: 'node', canvasId: 'canvas', nodeId: node.id },
      },
      vi.fn(),
      { hideDuplicateTitle: true },
    );
    expect(container.querySelector('[data-acp-connection-status]')).toBeNull();
    expect(container.querySelector('.h-7.shrink-0')).toBeNull();
    expect(container.querySelector('.overflow-visible.pt-3')).not.toBeNull();
    expect(container.querySelector('.overflow-visible.pt-1')).toBeNull();
  });

  it('hides the duplicate title but retains save controls, and waits for hydration before renaming', async () => {
    useChatStore.getState().setHistoryLoaded('thread', false);
    useChatStore.getState().setAgentBinding('thread', {
      kind: 'external',
      profileId: 'fixture',
      alias: 'Fixture',
    });
    await loadTitle('Existing topic');
    const handled = vi.fn();
    const props = {
      hideDuplicateTitle: true,
      renameRequestNonce: 1,
      onRenameRequestHandled: handled,
    };
    await renderPanel(baseSession, baseTab, vi.fn(), props);
    expect(header()).toBeNull();
    expect(
      container.querySelector('input[aria-label="Rename conversation"]'),
    ).toBeNull();
    expect(handled).not.toHaveBeenCalled();
    const saveButton = container.querySelector(
      `button[aria-label="${i18n.t('chat.saveAsQuestion')}"]`,
    );
    expect(saveButton).not.toBeNull();
    expect(saveButton?.closest('.h-7')).not.toBeNull();
    expect(container.querySelector('.overflow-visible.pt-1')).not.toBeNull();
    expect(saveButton?.classList.contains('[&_svg]:h-3.25')).toBe(true);
    expect(saveButton?.classList.contains('min-h-6')).toBe(true);
    expect(saveButton?.classList.contains('text-fg-muted')).toBe(true);
    expect(container.querySelector('[data-acp-connection-status]')).toBeNull();
    await act(async () =>
      useChatStore.getState().setHistoryLoaded('thread', true),
    );
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Rename conversation"]',
    );
    assert(input);
    expect(input.value).toBe('Existing topic');
    expect(handled).toHaveBeenCalledExactlyOnceWith(1);
    expect(document.activeElement).toBe(input);
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    expect(header()).toBeNull();
    expect(save).not.toHaveBeenCalled();
    await renderPanel(baseSession, baseTab, vi.fn(), props);
    expect(
      container.querySelector('input[aria-label="Rename conversation"]'),
    ).toBeNull();
  });

  it('uses the existing durable conversation save and promotion for a tab rename request', async () => {
    useChatStore
      .getState()
      .addMessage('thread', { id: 'u', role: 'user', content: 'Question' });
    await loadTitle('Existing topic');
    const onCommit = vi.fn();
    await renderPanel(baseSession, baseTab, onCommit, {
      hideDuplicateTitle: true,
      renameRequestNonce: 1,
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Rename conversation"]',
    );
    assert(input);
    await fillTitle(input, 'Updated topic');
    await enter(input);
    expect(save).toHaveBeenCalledWith('canvas', 'thread', {
      title: 'Updated topic',
    });
    expect(onCommit).toHaveBeenCalledOnce();
    expect(title()).toBe('Updated topic');
    expect(header()).toBeNull();
  });

  it('retains failure feedback and retry when the display title is hidden', async () => {
    useChatStore
      .getState()
      .addMessage('thread', { id: 'u', role: 'user', content: 'Question' });
    await loadTitle('Original');
    await renderPanel(baseSession, baseTab, vi.fn(), {
      hideDuplicateTitle: true,
      renameRequestNonce: 1,
    });
    save.mockRejectedValueOnce(new Error('Offline'));
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Rename conversation"]',
    );
    assert(input);
    await fillTitle(input, 'Attempted');
    await enter(input);
    expect(title()).toBe('Original');
    expect(header()).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not sync conversation title',
    );
    expect(
      container.querySelector('[role="alert"]')?.getAttribute('title'),
    ).toBe('Offline');
    const retry = container.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    );
    assert(retry);
    await act(async () => retry.click());
    expect(title()).toBe('Attempted');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('preserves a missing external Profile on an empty standalone conversation', async () => {
    const binding = {
      kind: 'external' as const,
      profileId: 'deleted-profile',
      alias: 'Deleted Agent',
    };
    useChatStore.getState().setAgentBinding('thread', binding);
    await renderPanel();
    expect(useChatStore.getState().threadsById.thread.binding).toEqual(binding);
    expect(useChatStore.getState().threadsById.thread.messages).toEqual([]);
  });

  it('displays valid system-like ACP fallback in all title surfaces and upgrades it to generation', async () => {
    const key = conversationTitleKey('canvas', 'thread');
    useConversationTitleStore.setState({
      entries: {
        [key]: {
          value: { title: systemLikeTitle, source: 'acp' },
          revision: 9,
          durable: true,
        },
      },
    });
    await renderPanel();
    const overlay = () =>
      container.querySelector('[data-testid="preview-tab-drag-overlay"]');
    expect(header().textContent).toBe(systemLikeTitle);
    expect(title()).toBe(systemLikeTitle);
    expect(overlay()?.textContent).toBe(systemLikeTitle);
    query.mockResolvedValueOnce({
      titles: { thread: { title: 'Actual question', source: 'agent' } },
    });
    await act(async () => refreshConversationTitles('canvas', ['thread']));
    expect(header().textContent).toBe('Actual question');
    expect(title()).toBe('Actual question');
    expect(overlay()?.textContent).toBe('Actual question');
    await enter(await edit(systemLikeTitle));
    expect(header().textContent).toBe(systemLikeTitle);
    expect(title()).toBe(systemLikeTitle);
    expect(overlay()?.textContent).toBe(systemLikeTitle);
  });

  it('projects lower-ranked backend names and null into every title surface', async () => {
    await loadTitle('Generated', 'agent');
    await renderPanel();
    await act(async () => loadTitle('Backend fallback', 'fallback'));
    expect(header().textContent).toBe('Backend fallback');
    expect(title()).toBe('Backend fallback');
    expect(
      container.querySelector('[data-testid="preview-tab-drag-overlay"]')
        ?.textContent,
    ).toBe('Backend fallback');
    query.mockResolvedValueOnce({
      titles: { thread: { title: null, source: null } },
    });
    await act(async () => refreshConversationTitles('canvas', ['thread']));
    expect(header().textContent).toBe('New conversation');
    expect(title()).toBe('New conversation');
    expect(
      container.querySelector('[data-testid="preview-tab-drag-overlay"]')
        ?.textContent,
    ).toBe('New conversation');
  });

  it('constrains the real header tooltip wrapper and inner text while reserving badge and save controls', async () => {
    useChatStore
      .getState()
      .addMessage('thread', { id: 'u', role: 'user', content: 'Question' });
    useChatStore.getState().setAgentBinding('thread', {
      kind: 'external',
      profileId: 'fixture',
      alias: 'Fixture',
    });
    await loadTitle('Long valid topic '.repeat(7).trim());
    // A badge is only there while the status is not the normal one.
    sessionMetaState.loading = true;
    await renderPanel();
    const button = header();
    const wrapper = button.parentElement;
    const text = button.querySelector('span');
    assert(wrapper && text);
    const titleGroup = wrapper.parentElement;
    const titleSlot = titleGroup?.parentElement;
    assert(titleGroup && titleSlot);
    for (const element of [text, button, wrapper, titleGroup, titleSlot]) {
      expect(element.classList.contains('min-w-0')).toBe(true);
      expect(element.classList.contains('max-w-full')).toBe(true);
    }
    expect(wrapper.classList.contains('inline-flex')).toBe(true);
    expect(wrapper.classList.contains('shrink')).toBe(true);
    expect(wrapper.classList.contains('basis-auto')).toBe(true);
    expect(text.classList.contains('truncate')).toBe(true);
    const badge = wrapper.nextElementSibling;
    assert(badge);
    expect(badge.classList.contains('shrink-0')).toBe(true);
    expect(badge.querySelector('[aria-label]')).not.toBeNull();
    const tools = titleSlot.nextElementSibling;
    assert(tools);
    expect(tools.classList.contains('shrink-0')).toBe(true);
    expect(tools.querySelector('button')).not.toBeNull();
    const tabText = container.querySelector(
      '[data-testid="preview-tab-title"]',
    );
    assert(tabText?.parentElement);
    expect(tabText.classList.contains('truncate')).toBe(true);
    expect(tabText.parentElement.classList.contains('min-w-0')).toBe(true);
    expect(tabText.parentElement.classList.contains('flex-1')).toBe(true);
    const input = await edit('Shorter topic');
    expect(input.classList.contains('min-w-0')).toBe(true);
    expect(input.classList.contains('shrink')).toBe(true);
  });

  it('updates both rendered names from server generation and isolates the same thread in another namespace', async () => {
    await renderPanel();
    query.mockResolvedValueOnce({
      titles: { thread: { title: 'Generated topic', source: 'agent' } },
    });
    await act(async () => refreshConversationTitles('canvas', ['thread']));
    expect(header().textContent).toBe('Generated topic');
    expect(title()).toBe('Generated topic');
    await renderPanel(
      {
        ...baseSession,
        canvasId: 'other-canvas',
        ownerCanvasId: 'other-canvas',
      },
      {
        ...baseTab,
        target: { kind: 'chat', canvasId: 'other-canvas', threadId: 'thread' },
      },
    );
    expect(title()).toBe('New conversation');
    expect(header().textContent).toBe('New conversation');
    const input = await edit('Other namespace draft');
    await act(async () =>
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })),
    );
    expect(title()).toBe('Other namespace draft');
    expect(header().textContent).toBe('Other namespace draft');
    expect(getConversationTitle('canvas', 'thread').title).toBe(
      'Generated topic',
    );
  });
  it('uses the same generic, ACP, and manual title in the actual panel header and tab', async () => {
    await renderPanel();
    expect(header().textContent).toBe('New conversation');
    expect(title()).toBe('New conversation');
    await act(async () => loadTitle('ACP topic'));
    expect(header().textContent).toBe('ACP topic');
    expect(title()).toBe('ACP topic');
    const input = await edit('Manual topic');
    await enter(input);
    expect(save).toHaveBeenCalledTimes(1);
    expect(header().textContent).toBe('Manual topic');
    expect(title()).toBe('Manual topic');
    await act(async () => refreshConversationTitles('canvas', ['thread']));
    expect(title()).toBe('Manual topic');
  });

  it('cancels Escape without blur committing and persists pre-send manual edits', async () => {
    await renderPanel();
    let input = await edit('Cancel me');
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(title()).toBe('New conversation');
    expect(save).not.toHaveBeenCalled();
    input = await edit('Draft name');
    await enter(input);
    expect(title()).toBe('Draft name');
    expect(header().textContent).toBe('Draft name');
    expect(save).not.toHaveBeenCalled();
    expect(
      useConversationTitleStore.getState().pending[
        conversationTitleKey('canvas', 'thread')
      ],
    ).toBe('Draft name');
  });

  it('does not derive titles from submitted messages or raw ACP events and flushes a pre-send rename', async () => {
    let event!: (event: AgentStreamEvent) => void;
    let complete!: () => void;
    let release!: () => void;
    vi.mocked(agentApi.streamMessage).mockImplementation(
      async (_prompt, threadId, _mode, callbacks, options) => {
        callbacks.onAccepted?.({
          threadId,
          turnStartSeq: 1,
          requestId: options?.requestId,
        });
        event = callbacks.onEvent;
        complete = callbacks.onComplete!;
        await new Promise<void>((resolve) => {
          release = resolve;
          finishStreams.add(() => {
            complete();
            resolve();
          });
        });
      },
    );
    await renderPanel();
    await act(async () =>
      container
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    expect(title()).toBe('New conversation');
    expect(header().textContent).toBe('New conversation');
    expect(query).not.toHaveBeenCalled();
    await act(async () =>
      event({ type: 'text_delta', data: { content: 'Answer' } }),
    );
    expect(query).toHaveBeenCalledTimes(1);
    await act(async () =>
      event({ type: 'session_info_update', data: { title: systemLikeTitle } }),
    );
    expect(title()).toBe('New conversation');
    expect(header().textContent).toBe('New conversation');
    expect(query).toHaveBeenCalledTimes(2);
    serverTitles.set(conversationTitleKey('canvas', 'thread'), {
      title: 'Generated topic',
      source: 'agent',
    });
    await act(async () =>
      event({ type: 'session_info_update', data: { title: 'Late ACP title' } }),
    );
    expect(header().textContent).toBe('Generated topic');
    expect(title()).toBe('Generated topic');
    await act(async () => {
      complete();
      release();
    });
    expect(query).toHaveBeenCalledTimes(4);

    // A separate brand-new thread queues its title without a durable endpoint.
    useChatStore.getState().setHistoryLoaded('draft-thread', true);
    await renderPanel(
      { ...baseSession, threadId: 'draft-thread' },
      {
        ...baseTab,
        target: { kind: 'chat', canvasId: 'canvas', threadId: 'draft-thread' },
      },
    );
    await enter(await edit('Pre-send user name'));
    await act(async () =>
      container
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    expect(title()).toBe('Pre-send user name');
    await act(async () =>
      event({ type: 'session_info_update', data: { title: 'ACP title' } }),
    );
    expect(save).toHaveBeenCalledWith('canvas', 'draft-thread', {
      title: 'Pre-send user name',
    });
    await act(async () => {
      complete();
      release();
    });
    expect(title()).toBe('Pre-send user name');
  });

  it('keeps a rename during the first send pending until the first stream event', async () => {
    let event!: (event: AgentStreamEvent) => void;
    let complete!: () => void;
    let release!: () => void;
    vi.mocked(agentApi.streamMessage).mockImplementation(
      async (_prompt, threadId, _mode, callbacks, options) => {
        callbacks.onAccepted?.({
          threadId,
          turnStartSeq: 1,
          requestId: options?.requestId,
        });
        event = callbacks.onEvent;
        assert(callbacks.onComplete);
        complete = callbacks.onComplete;
        await new Promise<void>((resolve) => {
          release = resolve;
          finishStreams.add(() => {
            complete();
            resolve();
          });
        });
      },
    );
    await renderPanel();
    const form = container.querySelector('form');
    assert(form);
    await act(async () =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    save.mockRejectedValueOnce(
      new ApiError(404, { code: 'thread_not_found' }, 'Not durable yet'),
    );
    await enter(await edit('First-send name'));
    expect(save).toHaveBeenCalledTimes(1);
    expect(header().textContent).toBe('First-send name');
    expect(title()).toBe('First-send name');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      useConversationTitleStore.getState().pending[
        conversationTitleKey('canvas', 'thread')
      ],
    ).toBe('First-send name');
    await act(async () =>
      event({ type: 'text_delta', data: { content: 'Answer' } }),
    );
    expect(save).toHaveBeenCalledTimes(2);
    expect(useConversationTitleStore.getState().pending).toEqual({});
    await act(async () => {
      complete();
      release();
    });
    expect(title()).toBe('First-send name');
    expect(header().textContent).toBe('First-send name');
  });

  it('rolls back failed saves in both views and exposes Retry', async () => {
    await act(async () => loadTitle('Original'));
    useChatStore
      .getState()
      .addMessage('thread', { id: 'u', role: 'user', content: 'Prompt' });
    await renderPanel();
    save.mockRejectedValueOnce(new Error('Offline'));
    await enter(await edit('Attempted'));
    expect(title()).toBe('Original');
    expect(header().textContent).toBe('Original');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not sync conversation title',
    );
    expect(
      container.querySelector('[role="alert"]')?.getAttribute('title'),
    ).toBe('Offline');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[role="alert"] button')!
        .click(),
    );
    expect(title()).toBe('Attempted');
    expect(header().textContent).toBe('Attempted');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('does not let a delayed rename response alter another thread or call its commit callback', async () => {
    let resolve!: (value: ConversationTitle) => void;
    save.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await loadTitle('Original');
    useChatStore
      .getState()
      .addMessage('thread', { id: 'u', role: 'user', content: 'Prompt' });
    const onCommit = vi.fn();
    await renderPanel(baseSession, baseTab, onCommit);
    await enter(await edit('Saved on old thread'));
    await renderPanel(
      { ...baseSession, threadId: 'other' },
      {
        ...baseTab,
        target: { kind: 'chat', canvasId: 'canvas', threadId: 'other' },
      },
    );
    await act(async () =>
      resolve({ title: 'Saved on old thread', source: 'user' }),
    );
    expect(header().textContent).toBe('New conversation');
    expect(title()).toBe('New conversation');
    expect(onCommit).not.toHaveBeenCalled();
    expect(getConversationTitle('canvas', 'thread').title).toBe(
      'Saved on old thread',
    );
  });

  it.each([false, true])(
    'keeps Questions on canonical node labels without a title PUT (tab editor: %s)',
    async (hideDuplicateTitle) => {
      const node = {
        id: 'question',
        type: 'question',
        position: { x: 0, y: 0 },
        data: {
          label: 'Canonical',
          labelSource: 'user',
          status: 'done',
          threadId: 'thread',
        },
      };
      const tryRename = vi.fn(async (_kind, _id, label) => {
        useCanvasStore.setState({
          nodes: [{ ...node, data: { ...node.data, label } }],
        });
        return true;
      });
      useCanvasStore.setState({ nodes: [node], tryRename });
      await loadTitle('Irrelevant cached title');
      await renderPanel(
        {
          ...baseSession,
          conversationView: conversationViewForNode(node, 'canvas'),
        },
        {
          ...baseTab,
          target: { kind: 'node', canvasId: 'canvas', nodeId: 'question' },
        },
        vi.fn(),
        {
          hideDuplicateTitle,
          renameRequestNonce: hideDuplicateTitle ? 1 : undefined,
        },
      );
      expect(title()).toBe('Canonical');
      if (hideDuplicateTitle) {
        expect(header()).toBeNull();
        const input =
          container.querySelector<HTMLInputElement>('[role="tab"] input');
        assert(input);
        expect(input.value).toBe('Canonical');
        await fillTitle(input, 'Renamed node');
        await enter(input);
      } else {
        expect(header().textContent).toBe('Canonical');
        await enter(await edit('Renamed node'));
      }
      expect(tryRename).toHaveBeenCalledWith(
        'node',
        'question',
        'Renamed node',
      );
      expect(save).not.toHaveBeenCalled();
      if (hideDuplicateTitle) expect(header()).toBeNull();
      else expect(header().textContent).toBe('Renamed node');
      expect(title()).toBe('Renamed node');
    },
  );

  it.each([
    { cwd: undefined, override: undefined },
    { cwd: '/chat/project', override: '/chat/project' },
    { cwd: '/profile/original', override: null },
    { cwd: '/legacy/directory', override: undefined },
  ])(
    'transfers naming without turning inherited or unknown directory origin into an override (%j)',
    async ({ cwd, override }) => {
      const addNode = vi.fn((input) =>
        useCanvasStore.setState({
          nodes: [
            {
              id: input.id,
              type: input.nodeType,
              data: input.data,
              position: { x: 0, y: 0 },
            },
          ],
        }),
      );
      const replaceTabTarget = vi.fn();
      useCanvasStore.setState({ addNode });
      usePreviewWorkspaceStore.setState({ replaceTabTarget });
      if (cwd) {
        observeConversationExecution('canvas', 'thread', {
          binding: { kind: 'external', alias: 'Agent', profileId: 'profile-1' },
          workingDirPath: cwd,
          workingDirectoryOverride: override,
        });
      }
      useChatStore
        .getState()
        .addMessage('thread', { id: 'u', role: 'user', content: 'Prompt' });
      await renderPanel();
      await enter(await edit('Keep this name'));
      const saveButton = container.querySelector<HTMLButtonElement>(
        'button:has(svg.lucide-bookmark)',
      )!;
      await act(async () => saveButton.click());
      expect(addNode.mock.calls[0][0].data).toMatchObject({
        label: 'Keep this name',
        labelSource: 'user',
        threadId: 'thread',
        ...(override
          ? { agentLaunchOverrides: { workingDirPath: override } }
          : {}),
      });
      if (!override) {
        expect(addNode.mock.calls[0][0].data).not.toHaveProperty(
          'agentLaunchOverrides',
        );
      }
      expect(replaceTabTarget).toHaveBeenCalledOnce();
    },
  );

  it('batch hydrates ALL cold tabs, retries errors, and finds post-stream generation within a bounded window', async () => {
    vi.useFakeTimers();
    let workspace = createEmptyWorkspace();
    for (let index = 0; index < 205; index++)
      workspace = openTarget(
        workspace,
        { kind: 'chat', canvasId: 'canvas', threadId: `cold-${index}` },
        {},
        { tabId: `cold-${index}` },
      ).workspace;
    query.mockRejectedValueOnce(new Error('Offline'));
    query.mockImplementation(async ({ threadIds }) => ({
      titles: Object.fromEntries(
        threadIds.map((id) => [
          id,
          { title: `Fallback ${id}`, source: 'fallback' },
        ]),
      ),
    }));
    await act(async () => root.render(<ColdWorkspace workspace={workspace} />));
    expect(query.mock.calls.map(([body]) => body.threadIds.length)).toEqual([
      100, 100, 5,
    ]);
    query.mockImplementation(async ({ threadIds }) => ({
      titles: Object.fromEntries(
        threadIds.map((id) => [
          id,
          { title: `Generated ${id}`, source: 'agent' },
        ]),
      ),
    }));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(
      container.querySelector(
        '[data-preview-tab-id="cold-0"] [data-testid="preview-tab-title"]',
      )?.textContent,
    ).toBe('Generated cold-0');
    expect(
      container.querySelector(
        '[data-preview-tab-id="cold-204"] [data-testid="preview-tab-title"]',
      )?.textContent,
    ).toBe('Generated cold-204');
    const calls = query.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(300000));
    expect(query).toHaveBeenCalledTimes(calls);
  });

  it('stops retrying a permanent fallback rather than polling forever', async () => {
    vi.useFakeTimers();
    const workspace = openTarget(
      createEmptyWorkspace(),
      baseTab.target,
      {},
      { tabId: baseTab.id },
    ).workspace;
    query.mockResolvedValue({
      titles: { thread: { title: 'Fallback forever', source: 'fallback' } },
    });
    await act(async () => root.render(<ColdWorkspace workspace={workspace} />));
    await act(async () => vi.advanceTimersByTimeAsync(300000));
    expect(query).toHaveBeenCalledTimes(6);
    await act(async () => vi.advanceTimersByTimeAsync(300000));
    expect(query).toHaveBeenCalledTimes(6);
    expect(title()).toBe('Fallback forever');
  });
});
