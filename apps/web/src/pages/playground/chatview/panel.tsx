// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import equal from 'fast-deep-equal';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { ChatView } from '@/components/ChatView/ChatView';
import { ChatDocument } from '@/components/ChatView/core';
import { Button } from '@/components/Common/Button';
import { ChatPanelView } from '@/components/Panels/ChatPanel/ChatPanelView';
import { ChatSessionProvider } from '@/hooks/useChatSession';
import '@/index.css';

import { endTick, lastPage, replay, session } from './replay';

import type { ReadingRow } from '@/components/ChatView/ChatView';
import type { ReadingController } from '@/components/ChatView/scroll';
import type { ChatMessage } from '@/store/chatTypes';

class PanelReplay {
  private doc = new ChatDocument();
  private revision = 0;
  private rows = new WeakMap<ChatMessage, ReadingRow>();
  tick = 0;
  page = 0;
  expanded = false;
  snapshot = this.read();

  read() {
    const snapshot = replay(this.tick, this.page, this.expanded);
    const rows = snapshot.messages.map((message) => {
      const old = this.rows.get(message);
      if (old) return old;
      const { id } = message;
      const parts =
        message.role === 'assistant'
          ? message.segments.map((part, index) => {
              const key = `${id}/${part.kind}/${part.kind === 'tool' ? part.toolCallId : index}`;
              const previous = this.doc.get(key);
              const complete = !!message.historyTurnId || this.tick === endTick;
              if (
                previous &&
                previous.complete === complete &&
                equal(previous.part, part)
              )
                return previous;
              this.doc.apply([
                {
                  id: key,
                  messageId: id,
                  part,
                  sequence: ++this.revision,
                  complete,
                },
              ]);
              const result = this.doc.get(key);
              if (!result) throw new Error(`Missing projection ${key}`);
              return result;
            })
          : [];
      const row = {
        id,
        question: message.role === 'user' ? message.content : undefined,
        parts,
      };
      this.rows.set(message, row);
      return row;
    });
    return {
      rows,
      pending: snapshot.pending,
      tick: this.tick,
      page: this.page,
    };
  }
}

function Panel() {
  const [source] = useState(() => new PanelReplay());
  const [frame, setFrame] = useState(source.snapshot);
  const [paused, setPaused] = useState(false);
  const [away, setAway] = useState(false);
  const view = useRef<ChatView>(null);
  const position = useRef<
    ReturnType<ReadingController['bookmark']> | undefined
  >(undefined);
  const finished = frame.tick === endTick;
  useEffect(() => {
    if (paused || finished || frame.pending) return;
    const timer = setInterval(() => {
      source.tick++;
      setFrame(source.read());
    }, 100);
    return () => clearInterval(timer);
  }, [source, paused, finished, frame.pending]);

  return (
    <ChatSessionProvider value={session}>
      <main className="bg-bg-default text-fg-default h-dvh p-3 sm:p-6">
        <ChatPanelView
          className="border-edge-default mx-auto max-w-3xl rounded-xl border"
          title="ChatView · Synthetic session"
          tools={
            <Button size="sm" variant="ghost" onClick={() => setAway(!away)}>
              {away ? 'Return to chat' : 'Leave tab'}
            </Button>
          }
        >
          {away ? (
            <p className="text-fg-muted p-6">
              Chat is inactive. The replay continues in memory.
            </p>
          ) : (
            <>
              <div className="text-fg-muted flex flex-wrap items-center gap-2 px-3 text-xs">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={frame.page === lastPage}
                  onClick={() => {
                    source.page++;
                    setFrame(source.read());
                  }}
                >
                  Earlier history
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={finished || !!frame.pending}
                  onClick={() => setPaused(!paused)}
                >
                  {paused ? 'Resume' : 'Pause'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => location.reload()}
                >
                  Restart
                </Button>
                <span className="ml-auto tabular-nums" data-tick={frame.tick}>
                  {finished
                    ? 'Complete'
                    : frame.pending
                      ? 'Waiting'
                      : paused
                        ? 'Paused'
                        : 'Streaming'}{' '}
                  · {frame.tick}/{endTick}
                </span>
              </div>
              <ChatView
                ref={view}
                rows={frame.rows}
                bookmark={position.current}
                onLeave={(value) => {
                  position.current = value;
                }}
              />
              <div className="border-edge-default flex items-center justify-between gap-2 border-t p-3 text-xs">
                {frame.pending ? (
                  <Button
                    size="sm"
                    tone="warning"
                    onClick={() => {
                      source.tick++;
                      setFrame(source.read());
                    }}
                  >
                    Dismiss simulated request
                  </Button>
                ) : (
                  <span className="text-fg-muted">
                    In memory only · No agent connected
                  </span>
                )}
                <Button
                  size="sm"
                  onClick={() => view.current?.controller?.latest(true)}
                >
                  Follow latest
                </Button>
              </div>
            </>
          )}
        </ChatPanelView>
      </main>
    </ChatSessionProvider>
  );
}
const container = document.getElementById('root');
if (!container) throw new Error('Missing panel root');
createRoot(container).render(<Panel />);
