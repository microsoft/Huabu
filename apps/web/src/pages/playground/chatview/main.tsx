// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import {
  ChatDocument,
  predictedHeight,
  syntheticParts,
} from '@/components/ChatView/core';
import { ReadingController } from '@/components/ChatView/scroll';
import { Button } from '@/components/Common/Button';
import { TextInput } from '@/components/Common/TextInput';

import '../../../index.css';
import './style.css';

import type {
  Block,
  Fixture,
  ProjectedPart,
  Strategy,
} from '@/components/ChatView/core';

const FIXTURES: Fixture[] = [
  'history-code',
  'single-code',
  'history-plain',
  'single-plain',
];
const STRATEGIES: Strategy[] = ['source', 'tint', 'contained'];
const commits = new Map<string, number>();
const timings: number[] = [];
let blockRenderToLayoutMs = 0;
let historyPage = 0;

function makeDocument(fixture: Fixture, count: number) {
  const doc = new ChatDocument();
  doc.apply(syntheticParts(fixture, count));
  return doc;
}

function tinted(line: string) {
  return line
    .split(/(\b(?:const|let|return|function)\b|"[^"]*")/g)
    .map((token, index) =>
      /^(?:const|let|return|function)$/.test(token) ? (
        <span className="text-info-fg" key={index}>
          {token}
        </span>
      ) : token.startsWith('"') ? (
        <span className="text-success-fg" key={index}>
          {token}
        </span>
      ) : (
        token
      ),
    );
}

const BlockView = memo(function BlockView({
  block,
  strategy,
}: {
  block: Block;
  strategy: Strategy;
}) {
  const started = performance.now();
  useLayoutEffect(() => {
    commits.set(block.id, (commits.get(block.id) ?? 0) + 1);
    blockRenderToLayoutMs += performance.now() - started;
  });
  return (
    <div
      data-cv-block={block.id}
      data-kind={block.kind}
      data-closed={block.closed}
      data-predicted-height={predictedHeight(block)}
      className={`cv-block ${block.kind === 'code' ? 'cv-code' : ''}`}
      style={
        strategy === 'contained'
          ? {
              contentVisibility: 'auto',
              containIntrinsicSize: `auto ${predictedHeight(block) - 24}px`,
            }
          : undefined
      }
    >
      {block.text.split('\n').map((line, index) => (
        <span
          className="cv-line"
          data-cv-line={`${block.id}/line/${index}`}
          key={index}
        >
          {strategy !== 'source' && block.kind === 'code'
            ? tinted(line)
            : line || '\u00a0'}
        </span>
      ))}
    </div>
  );
});

const PartView = memo(function PartView({
  doc,
  id,
  strategy,
}: {
  doc: ChatDocument;
  id: string;
  strategy: Strategy;
}) {
  const part = useSyncExternalStore(
    (listener) => doc.subscribe(id, listener),
    () => doc.get(id),
  );
  if (!part) throw new Error(`Missing projected part: ${id}`);
  const body = part.blocks.map((block) => (
    <BlockView key={block.id} block={block} strategy={strategy} />
  ));
  return (
    <article
      data-part-id={id}
      data-message-id={part.messageId}
      data-complete={part.complete}
    >
      {part.part.kind === 'thinking' ? (
        <details>
          <summary>Synthetic thinking</summary>
          {body}
        </details>
      ) : (
        body
      )}
    </article>
  );
});

function Transcript({
  doc,
  strategy,
}: {
  doc: ChatDocument;
  strategy: Strategy;
}) {
  const ids = useSyncExternalStore(doc.subscribeOrder, doc.getIds);
  return ids.map((id) => (
    <PartView key={id} doc={doc} id={id} strategy={strategy} />
  ));
}

export interface LabMetrics {
  parts: number;
  blocks: number;
  lines: number;
  scrollTop: number;
  scrollHeight: number;
  viewportHeight: number;
  mode: string;
  writes: ReadingController['writes'];
  layoutChanges: number;
  layouts: ReadingController['layouts'];
  commits: Record<string, number>;
  commitMs: number[];
  blockRenderToLayoutMs: number;
  document: ChatDocument['stats'];
}

export interface LabApi {
  fixture: (fixture: Fixture, count?: number) => void;
  strategy: (strategy: Strategy) => void;
  prepend: () => void;
  step: (chunk?: string) => void;
  stream: (enabled: boolean) => void;
  grow: (height: number) => void;
  wrap: (enabled: boolean) => void;
  font: (size: number) => void;
  follow: () => void;
  metrics: () => LabMetrics;
  resetMetrics: () => void;
  document: () => ChatDocument;
}

declare global {
  interface Window {
    chatviewLab: LabApi;
  }
}

function Inspector({ read }: { read: () => LabMetrics }) {
  const [snapshot, setSnapshot] = useState<ReturnType<typeof inspect>>();
  function inspect() {
    const root = document.querySelector<HTMLElement>('[data-cv-viewport]');
    const bounds = root?.getBoundingClientRect();
    const blocks = Array.from(
      root?.querySelectorAll<HTMLElement>('[data-cv-block]') ?? [],
    )
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return bounds && rect.bottom >= bounds.top && rect.top <= bounds.bottom;
      })
      .slice(0, 12)
      .map((element) => ({
        id: element.dataset.cvBlock,
        kind: element.dataset.kind,
        height: Number(element.getBoundingClientRect().height.toFixed(2)),
        predictedHeight: Number(element.dataset.predictedHeight),
      }));
    return { ...read(), visibleBlocks: blocks };
  }
  useEffect(() => {
    const timer = setInterval(() => setSnapshot(inspect()), 300);
    return () => clearInterval(timer);
  });
  return (
    <aside className="cv-inspector" aria-label="ChatView Inspector">
      <h2>Inspector</h2>
      <p>
        Live geometry, commit cost and the only scroll writer. Bounded to 120
        writes / 240 commit samples.
      </p>
      <pre data-inspector>
        {snapshot
          ? JSON.stringify(
              {
                ...snapshot,
                commits: Object.keys(snapshot.commits).length,
                commitMs: snapshot.commitMs.slice(-8),
                writes: snapshot.writes.slice(-8),
                layouts: snapshot.layouts.slice(-8),
              },
              null,
              2,
            )
          : 'Waiting for first sample...'}
      </pre>
    </aside>
  );
}

function App() {
  const [doc, setDoc] = useState(() => makeDocument('history-code', 30));
  const [fixture, setFixture] = useState<Fixture>('history-code');
  const [strategy, setStrategy] = useState<Strategy>('source');
  const [streaming, setStreaming] = useState(true);
  const [error, setError] = useState('');
  const [count, setCount] = useState('30');
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const controller = useRef<ReadingController | null>(null);
  const live = useRef({ text: '', sequence: 0 });
  const api = useRef<LabApi | null>(null);

  function resetMetrics() {
    commits.clear();
    timings.length = 0;
    blockRenderToLayoutMs = 0;
    if (controller.current) {
      controller.current.writes = [];
      controller.current.layoutChanges = 0;
      controller.current.layouts = [];
    }
  }
  function transact(update: () => void, reflow = false) {
    const start = performance.now();
    const commit = () => flushSync(update);
    if (controller.current) controller.current.transaction(commit, reflow);
    else commit();
    timings.push(performance.now() - start);
    if (timings.length > 240) timings.shift();
  }
  function step(chunk = '\nconst streamed = "synthetic live delta";') {
    live.current.text += chunk;
    const next: ProjectedPart = {
      id: 'live/text',
      messageId: 'live',
      sequence: ++live.current.sequence,
      complete: false,
      part: { kind: 'text', text: live.current.text },
    };
    transact(() => doc.apply([next]));
  }
  function metrics(): LabMetrics {
    const root = viewport.current;
    return {
      parts: doc.getIds().length,
      blocks: root?.querySelectorAll('[data-cv-block]').length ?? 0,
      lines: root?.querySelectorAll('[data-cv-line]').length ?? 0,
      scrollTop: root?.scrollTop ?? 0,
      scrollHeight: root?.scrollHeight ?? 0,
      viewportHeight: root?.clientHeight ?? 0,
      mode: controller.current?.mode ?? 'reading',
      writes: [...(controller.current?.writes ?? [])],
      layoutChanges: controller.current?.layoutChanges ?? 0,
      layouts: [...(controller.current?.layouts ?? [])],
      commits: Object.fromEntries(commits),
      commitMs: [...timings],
      blockRenderToLayoutMs,
      document: { ...doc.stats },
    };
  }

  api.current = {
    fixture(next, size = 30) {
      if (
        !FIXTURES.includes(next) ||
        !Number.isInteger(size) ||
        size < 1 ||
        size > 2000
      )
        throw new Error(
          'Choose a known synthetic fixture and 1–2000 sections.',
        );
      setStreaming(false);
      resetMetrics();
      live.current = { text: '', sequence: 0 };
      const resource =
        content.current?.querySelector<HTMLElement>('[data-resource]');
      if (resource) resource.style.height = '0px';
      viewport.current?.classList.remove('cv-wrap');
      viewport.current?.style.removeProperty('--cv-font-size');
      flushSync(() => {
        setFixture(next);
        setCount(String(size));
        setError('');
        setDoc(makeDocument(next, size));
      });
    },
    strategy(next) {
      if (!STRATEGIES.includes(next))
        throw new Error(`Unknown renderer: ${next}`);
      transact(() => setStrategy(next), true);
    },
    prepend() {
      transact(() =>
        doc.apply(
          syntheticParts('history-code', 3, `older-${++historyPage}`),
          true,
        ),
      );
    },
    step,
    stream: setStreaming,
    grow(height) {
      if (!Number.isFinite(height) || height < 0 || height > 2000)
        throw new Error(
          'Synthetic resource height must be between 0 and 2000px.',
        );
      const resource =
        content.current?.querySelector<HTMLElement>('[data-resource]');
      if (!resource) throw new Error('Synthetic resource not mounted');
      resource.style.height = `${height}px`;
    },
    wrap(enabled) {
      transact(
        () => viewport.current?.classList.toggle('cv-wrap', enabled),
        true,
      );
    },
    font(size) {
      if (!Number.isFinite(size) || size < 10 || size > 28)
        throw new Error('Font size must be 10–28px.');
      transact(
        () =>
          viewport.current?.style.setProperty('--cv-font-size', `${size}px`),
        true,
      );
    },
    follow: () => controller.current?.latest(true),
    metrics,
    resetMetrics,
    document: () => doc,
  };

  useLayoutEffect(() => {
    if (!viewport.current || !content.current)
      throw new Error('Missing lab viewport');
    const next = new ReadingController(viewport.current, content.current);
    controller.current = next;
    next.latest();
    return () => {
      next.dispose();
      controller.current = null;
    };
  }, [doc]);

  useLayoutEffect(() => {
    if (!api.current) throw new Error('Lab API not ready');
    window.chatviewLab = api.current;
  });

  useEffect(() => {
    if (!streaming) return;
    const timer = setInterval(() => api.current?.step(), 40);
    return () => clearInterval(timer);
  }, [streaming]);

  function load() {
    const size = Number(count);
    if (!Number.isInteger(size) || size < 1 || size > 2000) {
      setError('Section count must be an integer between 1 and 2000.');
      return;
    }
    setError('');
    api.current?.fixture(fixture, size);
  }

  return (
    <main className="cv-lab">
      <header>
        <h1>ChatView Beta · Phase 1–2</h1>
        <p>
          Synthetic only · independent entry · no backend · no product
          integration · streaming ready
        </p>
        <nav aria-label="Synthetic replay controls">
          {FIXTURES.map((value) => (
            <Button
              key={value}
              variant="outline"
              tone={fixture === value ? 'info' : 'neutral'}
              aria-pressed={fixture === value}
              onClick={() => api.current?.fixture(value)}
            >
              {value}
            </Button>
          ))}
          <TextInput
            aria-label="Synthetic section count"
            value={count}
            onChange={(event) => setCount(event.target.value)}
          />
          <Button variant="outline" onClick={load}>
            Load sections
          </Button>
          <Button variant="outline" onClick={() => api.current?.prepend()}>
            Load older
          </Button>
          <Button
            variant="outline"
            onClick={() => setStreaming(!streaming)}
            aria-pressed={streaming}
          >
            {streaming ? 'Pause stream' : 'Stream at 25Hz'}
          </Button>
          <Button
            variant="outline"
            onClick={() => {
              setStreaming(false);
              transact(() =>
                doc.apply([
                  {
                    id: 'live/text',
                    messageId: 'live',
                    sequence: ++live.current.sequence,
                    complete: true,
                    part: { kind: 'text', text: live.current.text },
                  },
                ]),
              );
            }}
          >
            Complete reply
          </Button>
          <Button
            variant="outline"
            onClick={() => controller.current?.latest(true)}
          >
            Follow latest
          </Button>
        </nav>
        <nav aria-label="Rendering strategy">
          {STRATEGIES.map((value) => (
            <Button
              key={value}
              variant="outline"
              tone={strategy === value ? 'info' : 'neutral'}
              aria-pressed={strategy === value}
              onClick={() => api.current?.strategy(value)}
            >
              {value}
            </Button>
          ))}
          <Button
            variant="outline"
            onClick={() =>
              api.current?.grow(
                content.current?.querySelector<HTMLElement>('[data-resource]')
                  ?.offsetHeight
                  ? 0
                  : 240,
              )
            }
          >
            Toggle resource above
          </Button>
          <Button
            variant="outline"
            onClick={() =>
              api.current?.wrap(
                !viewport.current?.classList.contains('cv-wrap'),
              )
            }
          >
            Toggle wrap
          </Button>
          <Button variant="outline" onClick={() => api.current?.font(18)}>
            18px font
          </Button>
        </nav>
        {error ? (
          <p role="alert" className="text-danger-fg">
            {error}
          </p>
        ) : null}
      </header>
      <section className="cv-workbench">
        <div
          ref={viewport}
          data-cv-viewport
          className="cv-viewport"
          tabIndex={0}
          role="textbox"
          aria-readonly="true"
          aria-multiline="true"
          aria-label="Synthetic transcript"
        >
          <div ref={content} data-cv-content>
            <div
              data-resource
              data-cv-block="synthetic-resource"
              className="cv-resource"
            />
            <Transcript doc={doc} strategy={strategy} />
          </div>
        </div>
        <Inspector read={metrics} />
      </section>
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing ChatView root');
createRoot(root).render(<App />);
