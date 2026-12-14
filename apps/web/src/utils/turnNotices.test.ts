// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { isDefaultSpaceTitle } from '@huabu/shared';

import en from '@/i18n/resources/en/common.json';
import ru from '@/i18n/resources/ru/common.json';
import zhCN from '@/i18n/resources/zh-CN/common.json';

import {
  composeNotice,
  createTurnWatcher,
  firstSentence,
  readConversations,
  unseenIn,
  type TurnEvent,
} from './turnNotices';

import type { ChatMessage } from '@/store/chatTypes';

const question = (id: string, data: Record<string, unknown> = {}) => ({
  id,
  data: { type: 'question', label: 'Plan', ...data },
});

const reply = (text: string): ChatMessage => ({
  id: 'm2',
  role: 'assistant',
  segments: [{ kind: 'text', text }] as never,
});

const thread = (patch: {
  messages?: ChatMessage[];
  isStreaming?: boolean;
  completedTurnId?: string;
}) => ({ messages: [], isStreaming: false, ...patch });

/** Read with every given thread owned by the Space. */
const readAll = (
  nodes: Parameters<typeof readConversations>[0],
  threads: Parameters<typeof readConversations>[1],
) => readConversations(nodes, threads, new Set(Object.keys(threads)));

const wording = {
  done: (name: string) => (name ? `${name} finished` : 'Finished'),
  error: (name: string) => (name ? `${name} failed` : 'Failed'),
  approval: (name: string) =>
    name ? `${name} needs your approval` : 'Needs your approval',
  several: (count: number) => `${count} conversations have news`,
};

describe('firstSentence', () => {
  it('takes the opening sentence and drops Markdown markers', () => {
    expect(firstSentence('\n## **Done.** More follows.')).toBe('Done.');
    expect(firstSentence('写好了。接下来')).toBe('写好了。');
    expect(firstSentence('See v1.2 for details\nnext line')).toBe(
      'See v1.2 for details',
    );
    expect(firstSentence('x'.repeat(200))).toHaveLength(140);
  });
});

describe('turn watcher', () => {
  it('reports nothing for what a page finds when it opens', () => {
    const watcher = createTurnWatcher();
    const nodes = [question('n1', { threadId: 't1', status: 'done' })];
    expect(watcher.take(readAll(nodes, {}))).toEqual([]);
    // History arriving afterwards is not news either.
    const loaded = {
      t1: thread({
        messages: [{ id: 'm3', role: 'status', status: 'error' }],
      }),
    };
    expect(watcher.take(readAll(nodes, loaded))).toEqual([]);
  });

  it('reports a turn that ran here with the opening of its reply', () => {
    const watcher = createTurnWatcher();
    const nodes = [question('n1', { threadId: 't1' })];
    watcher.take(readAll(nodes, { t1: thread({}) }));
    watcher.take(readAll(nodes, { t1: thread({ isStreaming: true }) }));
    const done = {
      t1: thread({
        completedTurnId: 'm2',
        messages: [reply('The plan is ready. Details below.')],
      }),
    };
    expect(watcher.take(readAll(nodes, done))).toEqual([
      {
        key: 't1',
        kind: 'done',
        nodeId: 'n1',
        label: 'Plan',
        text: 'The plan is ready.',
      },
    ]);
    expect(watcher.take(readAll(nodes, done))).toEqual([]);
  });

  it('reports a conversation running elsewhere through its node', () => {
    const watcher = createTurnWatcher();
    watcher.take(readAll([question('n1', { status: 'running' })], {}));
    const events = watcher.take(
      readAll(
        [question('n1', { status: 'error', errorMessage: 'No quota' })],
        {},
      ),
    );
    expect(events).toMatchObject([
      { key: 'n1', kind: 'error', text: 'No quota' },
    ]);
  });

  it('reports an approval once and the end of the same turn after it', () => {
    const watcher = createTurnWatcher();
    const waiting = {
      t1: thread({
        messages: [
          {
            id: 'm2',
            role: 'assistant',
            segments: [{ kind: 'permission', requestId: 'r1' }] as never,
          },
        ],
      }),
    };
    watcher.take(readAll([], { t1: thread({ isStreaming: true }) }));
    expect(watcher.take(readAll([], waiting))).toMatchObject([
      { key: 't1', kind: 'approval', nodeId: null },
    ]);
    expect(watcher.take(readAll([], waiting))).toEqual([]);
    expect(
      watcher.take(readAll([], { t1: thread({ completedTurnId: 'm2' }) })),
    ).toMatchObject([{ kind: 'done' }]);
  });

  const asking = (requestId: string) =>
    thread({
      messages: [
        {
          id: 'm2',
          role: 'assistant',
          segments: [{ kind: 'permission', requestId }] as never,
        },
      ],
    });

  describe('a wait shown by the node', () => {
    const running = [question('n1', { threadId: 't1', status: 'running' })];
    const waiting = [
      question('n1', {
        threadId: 't1',
        status: 'running',
        awaitingApproval: true,
      }),
    ];
    const told = [{ key: 't1', kind: 'approval', nodeId: 'n1' }];

    it('is reported once though this page has no messages', () => {
      const watcher = createTurnWatcher();
      watcher.take(readAll(running, {}));
      expect(watcher.take(readAll(waiting, {}))).toMatchObject(told);
      expect(watcher.take(readAll(waiting, {}))).toEqual([]);
      // The conversation's messages arriving name the wait; it is not news.
      expect(watcher.take(readAll(waiting, { t1: asking('r1') }))).toEqual([]);
    });

    it('is reported once when its messages arrive after it', () => {
      const watcher = createTurnWatcher();
      watcher.take(readAll(running, {}));
      expect(
        watcher.take(readAll(waiting, { t1: asking('r1') })),
      ).toMatchObject(told);
      watcher.take(readAll(running, {}));
      // The second wait shows on the node before any message names it.
      expect(watcher.take(readAll(waiting, {}))).toMatchObject(told);
      expect(watcher.take(readAll(waiting, { t1: asking('r2') }))).toEqual([]);
    });

    it('is reported while the messages still name the wait before it', () => {
      const watcher = createTurnWatcher();
      watcher.take(readAll(running, {}));
      expect(
        watcher.take(readAll(waiting, { t1: asking('r1') })),
      ).toMatchObject(told);
      watcher.take(readAll(running, { t1: asking('r1') }));
      expect(
        watcher.take(readAll(waiting, { t1: asking('r1') })),
      ).toMatchObject(told);
      expect(watcher.take(readAll(waiting, { t1: asking('r2') }))).toEqual([]);
    });
  });

  it('does not report again a request whose answer was taken back', () => {
    const watcher = createTurnWatcher();
    watcher.take(readAll([], { t1: thread({ isStreaming: true }) }));
    expect(watcher.take(readAll([], { t1: asking('r1') }))).toMatchObject([
      { key: 't1', kind: 'approval', nodeId: null },
    ]);
    // Answered here, so the turn reads as going on; then the answer fails.
    watcher.take(readAll([], { t1: thread({ isStreaming: true }) }));
    expect(watcher.take(readAll([], { t1: asking('r1') }))).toEqual([]);
    // A different request is a new wait.
    expect(watcher.take(readAll([], { t1: asking('r2') }))).toMatchObject([
      { kind: 'approval' },
    ]);
  });

  it('reports nothing for a turn the person stopped', () => {
    const watcher = createTurnWatcher();
    watcher.take(readAll([], { t1: thread({ isStreaming: true }) }));
    expect(watcher.take(readAll([], { t1: thread({}) }))).toEqual([]);
  });
});

describe('readConversations', () => {
  it('leaves out a thread that belongs to another Space', () => {
    const threads = {
      mine: thread({ isStreaming: true }),
      theirs: thread({ isStreaming: true }),
    };
    expect([
      ...readConversations([], threads, new Set(['mine'])).keys(),
    ]).toEqual(['mine']);
    // A Question node names its own thread, whatever else is owned.
    expect([
      ...readConversations(
        [question('n1', { threadId: 'theirs' })],
        threads,
        new Set(),
      ).keys(),
    ]).toEqual(['theirs']);
  });
});

describe('unseenIn', () => {
  it('counts conversations holding something unseen and names the most pressing', () => {
    const waiting = thread({
      messages: [
        {
          id: 'm2',
          role: 'assistant',
          segments: [{ kind: 'permission', requestId: 'r1' }] as never,
        },
      ],
    });
    const nodes = [
      question('n1', { status: 'done' }),
      question('n2', { status: 'error', viewed: true }),
      question('n3', { status: 'done', viewed: true, threadId: 't3' }),
      question('n4', { status: 'running' }),
    ];
    expect(unseenIn(readAll(nodes, {}))).toEqual({
      attention: 'done',
      unseen: 1,
    });
    // A node waits when the Server marked it; the messages this page
    // happens to hold do not decide that.
    expect(unseenIn(readAll(nodes, { t3: waiting }))).toEqual({
      attention: 'done',
      unseen: 1,
    });
    expect(
      unseenIn(
        readAll(
          [
            ...nodes.slice(0, 2),
            question('n3', {
              status: 'running',
              awaitingApproval: true,
              threadId: 't3',
            }),
            nodes[3],
          ],
          { t9: thread({ completedTurnId: 'm2' }) },
        ),
      ),
    ).toEqual({ attention: 'approval', unseen: 2 });
    // A bare thread records no viewing; it can only await an approval.
    expect(unseenIn(readAll([], { t9: waiting }))).toEqual({
      attention: 'approval',
      unseen: 1,
    });
    expect(unseenIn(readAll([], {}))).toEqual({
      attention: null,
      unseen: 0,
    });
  });
});

describe('isDefaultSpaceTitle', () => {
  // A child Space is created with this title, in the language of the page.
  it.each([en, zhCN, ru].map((locale) => locale.canvasList.untitled))(
    'knows the title %j an unnamed Space is created with',
    (title) => {
      expect(isDefaultSpaceTitle(title)).toBe(true);
    },
  );
});

describe('composeNotice', () => {
  const event = (patch: Partial<TurnEvent> = {}): TurnEvent => ({
    key: 't1',
    kind: 'done',
    nodeId: 'n1',
    label: 'Plan',
    text: 'The plan is ready.',
    ...patch,
  });
  const on = { done: true, needsYou: true };

  it('titles a single event with who and what happened', () => {
    expect(composeNotice([event()], 'Weekly', wording, on)).toEqual({
      keys: ['t1'],
      title: 'Plan finished · Weekly',
      body: 'The plan is ready.',
      nodeIds: ['n1'],
    });
    expect(
      composeNotice(
        [event({ kind: 'error', text: 'No quota' })],
        'Untitled',
        wording,
        on,
      ),
    ).toMatchObject({ title: 'Plan failed', body: 'No quota' });
    expect(
      composeNotice([event({ kind: 'approval' })], 'Untitled', wording, on),
    ).toMatchObject({ title: 'Plan needs your approval', body: '' });
  });

  // Every kind of notice, with and without a conversation name, in a Space
  // the person named and in each form of one they did not.
  const kinds: [string, (label: string) => TurnEvent[], string, string][] = [
    ['done', (label) => [event({ label })], 'finished', 'The plan is ready.'],
    [
      'error',
      (label) => [event({ kind: 'error', label, text: 'No quota' })],
      'failed',
      'No quota',
    ],
    [
      'approval',
      (label) => [event({ kind: 'approval', label })],
      'needs your approval',
      '',
    ],
  ];
  const spaces: [string, string][] = [
    ['Weekly', ' · Weekly'],
    ['Untitled', ''],
    ['Untitled (2)', ''],
    ['', ''],
  ];
  const capital = (text: string) => text[0]?.toUpperCase() + text.slice(1);

  it.each(
    kinds.flatMap(([kind, events, what, body]) =>
      spaces.flatMap(([space, ending]) => [
        {
          kind,
          label: 'Plan',
          space,
          events: events('Plan'),
          title: `Plan ${what}${ending}`,
          body,
        },
        {
          kind,
          label: '',
          space,
          events: events(''),
          title: `${capital(what)}${ending}`,
          body,
        },
      ]),
    ),
  )(
    'words $kind of conversation "$label" in Space "$space" as "$title"',
    ({ space, events, title, body }) => {
      expect(composeNotice(events, space, wording, on)).toMatchObject({
        title,
        body,
      });
    },
  );

  it.each(
    spaces.flatMap(([space, ending]) => [
      [
        space,
        'Plan',
        'Draft',
        `2 conversations have news${ending}`,
        'Plan · Draft',
      ],
      [space, '', '', `2 conversations have news${ending}`, ''],
    ]),
  )(
    'words several conversations in Space %j named %j and %j',
    (space, first, second, title, body) => {
      expect(
        composeNotice(
          [event({ label: first }), event({ key: 't2', label: second })],
          space,
          wording,
          on,
        ),
      ).toMatchObject({ title, body });
    },
  );

  it('opens a finished turn on what it left unseen, anything else on the conversation', () => {
    expect(
      composeNotice(
        [event({ outputIds: ['out-1', 'out-2'] })],
        'Untitled',
        wording,
        on,
      )?.nodeIds,
    ).toEqual(['out-1', 'out-2']);
    expect(
      composeNotice(
        [event({ kind: 'approval', outputIds: ['out-1'] })],
        'Untitled',
        wording,
        on,
      )?.nodeIds,
    ).toEqual(['n1']);
    expect(
      composeNotice([event({ outputIds: [] })], 'Untitled', wording, on)
        ?.nodeIds,
    ).toEqual(['n1']);
  });

  it('tells several conversations as one and keeps the latest of each', () => {
    expect(
      composeNotice(
        [
          event({ kind: 'approval' }),
          event(),
          event({ key: 't2', nodeId: 'n2', label: 'Draft' }),
          event({ key: 't3', nodeId: 'n3', label: '' }),
        ],
        'Untitled',
        wording,
        on,
      ),
    ).toEqual({
      keys: ['t1', 't2', 't3'],
      title: '3 conversations have news',
      body: 'Plan · Draft',
      nodeIds: ['n1', 'n2', 'n3'],
    });
  });

  it('keeps a notice within what a notification can carry', () => {
    const long = composeNotice(
      [
        event({
          kind: 'error',
          label: 'L'.repeat(900),
          text: 'E'.repeat(5000),
        }),
      ],
      'S'.repeat(900),
      wording,
      on,
    );
    // A long name is cut, not what happened or where.
    expect(long?.title).toBe(`${'L'.repeat(39)}… failed · ${'S'.repeat(39)}…`);
    expect(long?.body.length).toBeLessThanOrEqual(300);
    const many = composeNotice(
      Array.from({ length: 80 }, (_, index) =>
        event({ key: `t${index}`, nodeId: `n${index}` }),
      ),
      'Untitled',
      wording,
      on,
    );
    expect(many?.keys).toHaveLength(64);
    expect(many?.nodeIds).toHaveLength(64);
    expect(many?.title).toBe('80 conversations have news');
    expect(many?.body).toBe('Plan');
  });

  it('leaves out what the preferences silence', () => {
    const events = [event(), event({ key: 't2', kind: 'error', nodeId: 'n2' })];
    expect(
      composeNotice(events, 'Untitled', wording, {
        done: false,
        needsYou: true,
      }),
    ).toMatchObject({ keys: ['t2'], nodeIds: ['n2'] });
    expect(
      composeNotice([event()], 'Untitled', wording, {
        done: false,
        needsYou: true,
      }),
    ).toBeNull();
    expect(composeNotice([], 'Untitled', wording, on)).toBeNull();
  });
});
