// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import equal from 'fast-deep-equal';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { ChatView, profiles } from '@/components/ChatView/ChatView';
import { ChatDocument } from '@/components/ChatView/core';
import { Button } from '@/components/Common/Button';
import { ChatPanelView } from '@/components/Panels/ChatPanel/ChatPanelView';
import { ChatSessionProvider } from '@/hooks/useChatSession';
import '@/index.css';

import { endTick, lastPage, permissionTick, replay, session } from './replay';

import type { ReadingRow } from '@/components/ChatView/ChatView';
import type { ReadingController } from '@/components/ChatView/scroll';
import type { ChatMessage } from '@/store/chatTypes';

class PanelReplay {
  private doc = new ChatDocument();
  private revision = 0;
  private rows = new WeakMap<ChatMessage, ReadingRow>();
  tick = 1;
  page = 0;
  expanded = false;
  snapshot = this.read();

  read() {
    const started = performance.now();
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
      started,
      rows,
      pending: snapshot.pending,
      tick: this.tick,
      page: this.page,
    };
  }
}

const manual = new URLSearchParams(location.search).has('manual');

function DelayedChart() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 500);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div
      data-cv-block="chart"
      data-cv-line="chart"
      className="text-fg-muted text-xs"
    >
      {ready ? (
        <img
          alt="Synthetic build trend"
          className="mx-auto max-w-full"
          src={`data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="420" height="110"><polyline fill="none" stroke="CanvasText" stroke-width="3" points="0,92 96,58 178,65 225,38 305,52 412,9"/></svg>')}`}
        />
      ) : (
        'Loading synthetic chart…'
      )}
    </div>
  );
}

function Inspector({
  view,
  started,
}: {
  view: React.RefObject<ChatView | null>;
  started: number;
}) {
  const [summary, setSummary] = useState('');
  const commit = useRef(0);
  useLayoutEffect(() => {
    commit.current = performance.now() - started;
  }, [started]);
  useEffect(() => {
    const sample = () => {
      const c = view.current?.controller;
      if (!c) return;
      const change = c.layouts.at(-1);
      const write = c.writes.at(-1);
      setSummary(
        [
          `${c.mode} · source ${c.anchorId ?? '—'}`,
          `Replay → layout effect ${commit.current.toFixed(1)}ms (not paint)`,
          `${c.content.querySelectorAll('[data-cv-block]').length} blocks · ${c.layoutChanges} changes`,
          change
            ? `${change.block} · ${change.before} → ${change.after}px`
            : 'No layout changes',
          write ? `${write.reason} · ${write.effective}px` : 'No scroll writes',
        ].join('\n'),
      );
    };
    sample();
    const timer = setInterval(sample, 250);
    return () => clearInterval(timer);
  }, [view]);
  return (
    <pre
      data-inspector
      className="bg-inverse text-fg-inverse pointer-events-none absolute right-3 bottom-16 z-10 max-w-full rounded-lg p-3 text-xs whitespace-pre-wrap"
    >
      {summary}
    </pre>
  );
}

function Panel() {
  const [source] = useState(() => new PanelReplay());
  const [frame, setFrame] = useState(source.snapshot);
  const [paused, setPaused] = useState(manual);
  const [pressure, setPressure] = useState(false);
  const [profile, setProfile] = useState<keyof typeof profiles>('Reader');
  const [inspect, setInspect] = useState(false);
  const [away, setAway] = useState(false);
  const view = useRef<ChatView>(null);
  const position = useRef<
    ReturnType<ReadingController['bookmark']> | undefined
  >(undefined);
  const finished = frame.tick === endTick;
  useEffect(() => {
    if (!manual) return;
    function renderReplay(tick: number, page: number, expanded: boolean) {
      if (
        !Number.isInteger(tick) ||
        tick < source.tick ||
        tick > endTick ||
        !Number.isInteger(page) ||
        page < source.page ||
        page > lastPage
      )
        throw new Error('Invalid replay step');
      source.tick = tick;
      source.page = page;
      source.expanded = expanded;
      setFrame(source.read());
    }
    Object.assign(window, { renderReplay });
    return () => {
      Reflect.deleteProperty(window, 'renderReplay');
    };
  }, [source]);
  useEffect(() => {
    if (paused || finished || frame.pending) return;
    const timer = setInterval(
      () => {
        if (source.tick === permissionTick || source.tick >= endTick) return;
        source.tick++;
        if (pressure && source.tick % 24 === 0)
          source.expanded = !source.expanded;
        setFrame(source.read());
      },
      pressure ? 40 : 100,
    );
    return () => clearInterval(timer);
  }, [source, paused, finished, frame.pending, pressure]);

  return (
    <ChatSessionProvider value={session}>
      <main className="bg-bg-default text-fg-default h-dvh p-3 sm:p-6">
        <ChatPanelView
          className="border-edge-default relative mx-auto w-full rounded-xl border sm:w-[min(100%,48rem)]"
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
                  onClick={() =>
                    setProfile(profile === 'Reader' ? 'Developer' : 'Reader')
                  }
                >
                  {profile}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  tone={pressure ? 'info' : 'neutral'}
                  aria-pressed={pressure}
                  onClick={() => setPressure(!pressure)}
                >
                  Pressure
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={inspect}
                  onClick={() => setInspect(!inspect)}
                >
                  Inspect
                </Button>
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
                profile={profiles[profile]}
                rows={frame.rows}
                bookmark={position.current}
                onLeave={(value) => {
                  position.current = value;
                }}
              >
                {pressure && <DelayedChart />}
              </ChatView>
              {inspect && <Inspector view={view} started={frame.started} />}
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
