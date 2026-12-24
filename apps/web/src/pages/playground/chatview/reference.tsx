// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createRoot } from 'react-dom/client';

import { MessageList } from '@/components/Messages/MessageList';
import { ChatSessionProvider } from '@/hooks/useChatSession';
import '@/i18n';
import '@/index.css';

import { replay, session } from './replay';

const container = document.getElementById('root');
if (!container) throw new Error('Missing reference root');
const root = createRoot(container);
function render(tick: number, page: number, expanded: boolean) {
  const { messages, pages } = replay(tick, page, expanded);
  root.render(
    <ChatSessionProvider value={session}>
      <main className="bg-surface mx-auto flex h-screen max-w-3xl flex-col py-12">
        <MessageList
          messages={messages}
          historyPages={pages}
          threadId={session.threadId}
          isLoading
          hideAIActions
        />
      </main>
    </ChatSessionProvider>,
  );
}
Object.assign(window, { renderReplay: render });
render(1, 0, false);
