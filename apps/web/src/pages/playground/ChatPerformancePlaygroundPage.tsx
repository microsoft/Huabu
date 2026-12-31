// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Activity, useMemo, useState } from 'react';

import { Button } from '@/components/Common/Button';
import { MessageList } from '@/components/Messages/MessageList';
import { ThreadChatInput } from '@/components/Panels/ChatPanel/ThreadChatInput';
import { selectRetainedPreviewTabs } from '@/components/Panels/PreviewWorkspace/retainedPreviewTabs';
import { useChatHistory } from '@/hooks/useChatHistory';
import { ChatSessionProvider } from '@/hooks/useChatSession';
import { useChatStore } from '@/store/chatStore';
import { activateTab } from '@/store/previewWorkspace/model';
import { messageListViewKey } from '@/store/previewWorkspace/scrollMemory';

import { completionParts } from './completionParts';

import type { ChatMessage } from '@/store/chatTypes';
import type { CanvasPreviewWorkspace } from '@/store/previewWorkspace/model';

const SESSION = {
  threadId: 'chat-performance-thread',
  canvasId: 'chat-performance-canvas',
  ownerCanvasId: 'chat-performance-canvas',
  conversationView: null,
} as const;

function buildMessages(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, index): ChatMessage => {
    if (index % 2 === 0) {
      return {
        id: `user-${index}`,
        role: 'user',
        content: `Representative question ${index / 2 + 1}`,
      };
    }
    return {
      id: `assistant-${index}`,
      role: 'assistant',
      segments: [
        {
          kind: 'text',
          text: `## Representative answer ${(index + 1) / 2}\n\nThis fixture includes **Markdown**, a [link](https://example.com), and enough text to exercise the real historical message renderer.`,
        },
      ],
    };
  });
}

export default function ChatPerformancePlaygroundPage() {
  if (new URLSearchParams(window.location.search).get('mode') === 'history')
    return <HistoryFixture />;
  return new URLSearchParams(window.location.search).get('mode') ===
    'activation' ? (
    <ActivationFixture />
  ) : (
    <ComposerFixture />
  );
}

function HistoryFixture() {
  const history = useChatHistory(SESSION, NOOP);
  const thread = useChatStore((state) => state.threadsById[SESSION.threadId]);
  const scenario = new URLSearchParams(window.location.search).get(
    'completion',
  );
  return (
    <ChatSessionProvider value={SESSION}>
      <main
        data-chat-history-fixture
        data-cached={thread?.messages.length ?? 0}
        data-pages={thread?.historyPages?.length ?? 0}
        data-loaded-pages={
          thread?.historyPages?.filter((page) => page.loaded).length ?? 0
        }
        className="bg-bg-default mx-auto flex h-full w-full max-w-3xl flex-col p-4"
      >
        {scenario === 'refresh' ? (
          <Button
            onClick={() =>
              useChatStore.getState().setHistoryLoaded(SESSION.threadId, false)
            }
          >
            Refresh history
          </Button>
        ) : (
          scenario && <CompletionControls scenario={scenario} />
        )}
        <MessageList
          readingLab={
            new URLSearchParams(location.search).get('reading') === 'lab'
          }
          messages={thread?.messages ?? []}
          threadId={SESSION.threadId}
          viewKey={messageListViewKey(SESSION.canvasId, SESSION.threadId)}
          isLoading={thread?.isStreaming ?? false}
          isHistoryLoading={!thread?.historyLoaded}
          isHistoryReady={thread?.historyLoaded}
          hasOlderHistory={thread?.hasOlderHistory}
          isLoadingOlderHistory={thread?.isLoadingOlderHistory}
          olderHistoryError={thread?.olderHistoryError ?? undefined}
          onLoadOlderHistory={history.loadOlderHistory}
          historyPages={thread?.historyPages}
          onLoadHistoryPage={history.loadHistoryPage}
          historyPageError={history.historyPageError}
          onRetryHistory={history.retryHistory}
          onVisibleMessagesChange={history.updateHistoryViewport}
        />
      </main>
    </ChatSessionProvider>
  );
}

function CompletionControls({ scenario }: { scenario: string }) {
  const { threadId } = SESSION;
  const store = useChatStore.getState();
  const prefix = scenario.endsWith('stable') ? 'saved' : 'live';
  const id = `${prefix}:1`;
  return (
    <div>
      <Button
        onClick={() => {
          store.setThreadLoading(threadId, true);
          store.addMessage(threadId, {
            id: `${prefix}:0`,
            role: 'user',
            content: 'Explain the result',
          });
          store.addMessage(threadId, {
            id,
            role: 'assistant',
            segments: completionParts(scenario, false),
          });
        }}
      >
        Start
      </Button>
      <Button
        onClick={() =>
          store.updateMessage(threadId, id, (message) =>
            message.role === 'assistant'
              ? { ...message, segments: completionParts(scenario, true) }
              : message,
          )
        }
      >
        Append
      </Button>
      <Button
        onClick={() => {
          store.setThreadLoading(threadId, false);
          if (scenario !== 'stop') store.markTurnCompleted(threadId, id);
        }}
      >
        Finish
      </Button>
    </div>
  );
}

function ComposerFixture() {
  const params = new URLSearchParams(window.location.search);
  const messageCount = Math.max(
    0,
    Number.parseInt(params.get('messages') ?? '0', 10) || 0,
  );
  const visibleMessageCount = Math.max(
    0,
    Number.parseInt(
      params.get('visibleMessages') ?? String(messageCount),
      10,
    ) || 0,
  );
  const messages = useMemo(
    () =>
      visibleMessageCount === 0
        ? []
        : buildMessages(messageCount).slice(-visibleMessageCount),
    [messageCount, visibleMessageCount],
  );

  return (
    <ChatSessionProvider value={SESSION}>
      <main
        data-chat-performance-fixture={messageCount}
        data-chat-visible-messages={messages.length}
        className="bg-bg-default mx-auto flex h-full w-full max-w-3xl flex-col p-4"
      >
        <MessageList messages={messages} isLoading={false} />
        <div className="pt-3">
          <ThreadChatInput
            onSubmit={() => undefined}
            onStop={() => undefined}
            mode="ask"
          />
        </div>
      </main>
    </ChatSessionProvider>
  );
}

const TAB_IDS = ['a', 'b', 'c'];
const RETAINABLE_TABS = new Set(TAB_IDS);
const NOOP = () => undefined;

function buildTurn(tabId: string, turn: number): ChatMessage[] {
  const historyTurnId = `${tabId}-turn-${turn}`;
  return [
    {
      id: `${historyTurnId}-user`,
      historyTurnId,
      role: 'user',
      content: `Question ${turn}: inspect the cached history for tab ${tabId}.`,
    },
    {
      id: `${historyTurnId}-tool`,
      historyTurnId,
      role: 'assistant',
      segments: [
        { kind: 'thinking', text: 'Inspecting the representative source.' },
        {
          kind: 'tool',
          toolCallId: `${historyTurnId}-read`,
          title: `Read source for turn ${turn}`,
          variant: 'generic',
          toolKind: 'read',
          status: 'completed',
          locations: [{ path: 'src/history.ts', line: turn }],
          content: [
            {
              type: 'content',
              content: { type: 'text', text: `const turn = ${turn};` },
            },
          ],
        },
        {
          kind: 'text',
          text: `## Inspection ${turn}\n\nThe **cached** result contains a [reference](https://example.com) and \`inline code\`.\n\n- Preserve full history\n- Render recent turns\n\n> Older turns stay available.`,
        },
      ],
    },
    {
      id: `${historyTurnId}-answer`,
      historyTurnId,
      role: 'assistant',
      segments: [
        {
          kind: 'text',
          text: `### Result ${turn}\n\n| Property | Value |\n| --- | --- |\n| Tab | ${tabId} |\n| Turn | ${turn} |\n\n\`\`\`ts\nconst cachedTurn = ${turn};\n\`\`\`\n\nThis second assistant message belongs to the same complete user turn.`,
        },
      ],
    },
  ];
}

interface FixtureThread {
  messages: ChatMessage[];
  turnCount: number;
  isLoading: boolean;
  completedTurnId?: string;
}

function requireThread(threads: Record<string, FixtureThread>, id: string) {
  const thread = threads[id];
  if (!thread) throw new Error(`Missing fixture thread: ${id}`);
  return thread;
}

function ActivationPanel({
  tabId,
  active,
  activationId,
  thread,
  onSend,
}: {
  tabId: string;
  active: boolean;
  activationId: number;
  thread: FixtureThread;
  onSend: () => void;
}) {
  const [mountId] = useState(() => crypto.randomUUID());
  const [submittedDraft, setSubmittedDraft] = useState('');
  const session = useMemo(
    () => ({ ...SESSION, threadId: `activation-fixture-${tabId}` }),
    [tabId],
  );
  return (
    <ChatSessionProvider value={session}>
      <section
        data-activation-panel={tabId}
        data-preview-active={active}
        data-mount-id={mountId}
        data-activation-id={activationId}
        data-cached-messages={thread.messages.length}
        data-submitted-draft={submittedDraft}
        className="flex min-h-0 flex-1 flex-col"
      >
        <MessageList
          readingLab={
            new URLSearchParams(location.search).get('reading') === 'lab'
          }
          messages={thread.messages}
          isLoading={thread.isLoading}
          isActive={active}
          viewKey={session.threadId}
          activationId={activationId}
        />
        <div className="pt-3">
          <ThreadChatInput
            onSubmit={(event, _mode, draft) => {
              event.preventDefault();
              setSubmittedDraft(draft);
              useChatStore.getState().setDraft(session.threadId, '');
              onSend();
            }}
            onStop={NOOP}
            mode="ask"
          />
        </div>
      </section>
    </ChatSessionProvider>
  );
}

function ActivationFixture() {
  const [threads, setThreads] = useState<Record<string, FixtureThread>>(() => {
    const requested = Number.parseInt(
      new URLSearchParams(window.location.search).get('turns') ?? '100',
      10,
    );
    const turnCount = Math.min(200, Math.max(3, requested || 100));
    return Object.fromEntries(
      TAB_IDS.map((id) => [
        id,
        {
          turnCount,
          isLoading: false,
          messages: Array.from({ length: turnCount }, (_, index) =>
            buildTurn(id, index + 1),
          ).flat(),
        },
      ]),
    );
  });
  const [workspace, setWorkspace] = useState<CanvasPreviewWorkspace>(() => ({
    tabs: Object.fromEntries(
      TAB_IDS.map((id, index) => [
        id,
        {
          id,
          target: {
            kind: 'chat',
            canvasId: SESSION.canvasId,
            threadId: `activation-fixture-${id}`,
          },
          transient: false,
          lastActiveSeq: index === 0 ? 1 : 0,
        },
      ]),
    ),
    groups: [{ id: 'fixture', tabIds: TAB_IDS, activeTabId: 'a' }],
    activeGroupId: 'fixture',
    splitRatio: 0.5,
    activationSeq: 1,
  }));
  const group = workspace.groups[0];
  if (!group?.activeTabId) throw new Error('Missing active fixture group');
  const activeTabId = group.activeTabId;
  const thread = requireThread(threads, activeTabId);
  const retainedTabs = selectRetainedPreviewTabs(
    group,
    workspace,
    RETAINABLE_TABS,
  );

  function updateTurn(complete: boolean, tabId = activeTabId) {
    setThreads((current) => {
      const previous = requireThread(current, tabId);
      if (previous.isLoading !== complete) return current;
      const turnCount = previous.turnCount + (complete ? 0 : 1);
      const turnId = `${tabId}-turn-${turnCount}`;
      return {
        ...current,
        [tabId]: {
          turnCount,
          isLoading: !complete,
          completedTurnId: complete ? turnId : previous.completedTurnId,
          messages: complete
            ? previous.messages.map((message) =>
                message.historyTurnId === turnId
                  ? { ...message, historyTurnActive: false }
                  : message,
              )
            : [
                ...previous.messages,
                ...buildTurn(tabId, turnCount).map((message) => ({
                  ...message,
                  historyTurnActive: true,
                })),
              ],
        },
      };
    });
  }

  return (
    <main
      data-chat-activation-fixture
      data-build-mode={import.meta.env.PROD ? 'production' : 'development'}
      data-active-tab={activeTabId}
      data-presentation="virtual"
      className="bg-bg-default mx-auto flex h-full w-full max-w-3xl flex-col p-4"
    >
      <nav aria-label="Fixture tabs" className="flex flex-wrap gap-2 pb-2">
        {TAB_IDS.map((id) => (
          <Button
            key={id}
            variant="outline"
            aria-pressed={activeTabId === id}
            onClick={() =>
              setWorkspace((current) =>
                current.groups[0]?.activeTabId === id
                  ? current
                  : activateTab(current, id),
              )
            }
          >
            Tab {id.toUpperCase()}
          </Button>
        ))}
        <Button
          variant="outline"
          disabled={thread.isLoading}
          onClick={() => updateTurn(false)}
        >
          Start turn
        </Button>
        <Button
          variant="outline"
          disabled={!thread.isLoading}
          onClick={() => updateTurn(true)}
        >
          Complete turn
        </Button>
        <Button
          variant="outline"
          onClick={() =>
            setThreads((current) => {
              const previous = requireThread(current, activeTabId);
              const tail = previous.messages.at(-1);
              return {
                ...current,
                [activeTabId]: {
                  ...previous,
                  messages: previous.messages.map((message) =>
                    message === tail && message.role === 'assistant'
                      ? {
                          ...message,
                          segments: [
                            ...message.segments,
                            {
                              kind: 'text',
                              text: 'Streaming paragraph with **additional output**.\n\n'.repeat(
                                40,
                              ),
                            },
                          ],
                        }
                      : message,
                  ),
                },
              };
            })
          }
        >
          Append output
        </Button>
      </nav>
      {activeTabId !== 'a' && (
        <Button variant="outline" onClick={() => updateTurn(false, 'a')}>
          Add background turn to A
        </Button>
      )}
      {retainedTabs.map((tab) => (
        <Activity
          key={tab.id}
          mode={tab.id === activeTabId ? 'visible' : 'hidden'}
        >
          <ActivationPanel
            tabId={tab.id}
            active={tab.id === activeTabId}
            activationId={tab.lastActiveSeq}
            thread={requireThread(threads, tab.id)}
            onSend={() => updateTurn(false, tab.id)}
          />
        </Activity>
      ))}
    </main>
  );
}
