// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Latency benchmark for the Space Assistant's router.
 *
 *   node space-assistant-bench.mjs [--base http://127.0.0.1:3001] [--n 40] [--gap 0] [--space <canvasId>]
 *
 * It talks to a running Server with a connected Claude Profile and the Space
 * Assistant turned on. For each message it posts a dispatch and follows its
 * events, and reports:
 *   - acceptMs:   POST until the Server's 202 (the page's own card is shown before this);
 *   - decideMs:   the router's `thinking` event to the decision being recorded
 *                 (`delivering`), the stage the 1.5 s / 2.5 s targets are about;
 *   - totalMs:    POST until the dispatch settles.
 * New workers are started on the built-in Agent so a run costs no Claude turns
 * beyond the router's own. It prints one JSON object per message, then a summary.
 * Not part of the product; it is a performance regression check.
 */

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, token, index, all) => {
    if (token.startsWith('--')) pairs.push([token.slice(2), all[index + 1]]);
    return pairs;
  }, []),
);
const BASE = args.base ?? 'http://127.0.0.1:3001';
const N = Number(args.n ?? 40);
/** Milliseconds between messages; people do not send them back to back, and a router compacts in the gaps. */
const GAP = Number(args.gap ?? 0);
const json = { 'content-type': 'application/json' };

const MESSAGES = [
  'Make a competitor comparison chart for the bike-share proposal',
  'Add a deposit column to the competitor comparison chart',
  'Summarise the pricing section into three bullet points',
  'Translate the abstract into English',
  'Draw a map of the pilot districts',
  'Add the 2025 ridership numbers to the pricing summary',
  'Write a short intro for the proposal',
  'Make the district map greener',
];

async function api(path, init) {
  const response = await fetch(BASE + path, init);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response;
}

const post = (path, body, method = 'POST') =>
  api(path, { method, headers: json, body: JSON.stringify(body) });

async function followDispatch(requestId, canvasId, t0) {
  const response = await api(
    `/api/space-assistant/dispatches/${requestId}/events?canvasId=${canvasId}`,
  );
  const marks = {};
  let last;
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() ?? '';
    for (const part of parts) {
      const data = part.split('data: ')[1];
      if (!data) continue;
      last = JSON.parse(data);
      marks[last.phase] ??= performance.now() - t0;
    }
  }
  return { marks, last };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

await post('/api/space-assistant/settings', { enabled: true }, 'PUT');
const canvasId =
  args.space ??
  (await (await post('/api/canvas', { title: 'space-assistant-bench' })).json())
    .canvasId;

// Warm the Space's router first: a first request after a reclaim is not what is measured.
await post('/api/space-assistant/preheat', { canvasId });
const warm = `warm-${Date.now()}`;
await post('/api/space-assistant/dispatches', {
  requestId: warm,
  canvasId,
  turn: { content: MESSAGES[0] },
  placement: { x: 0, y: 0 },
  agentBinding: { kind: 'internal' },
});
await followDispatch(warm, canvasId, performance.now());

const rows = [];
for (let i = 0; i < N; i++) {
  const requestId = `bench-${Date.now()}-${i}`;
  const t0 = performance.now();
  await post('/api/space-assistant/dispatches', {
    requestId,
    canvasId,
    turn: { content: MESSAGES[i % MESSAGES.length] },
    placement: { x: 400 * (i % 6), y: 300 * Math.floor(i / 6) },
    agentBinding: { kind: 'internal' },
  });
  const acceptMs = performance.now() - t0;
  const { marks, last } = await followDispatch(requestId, canvasId, t0);
  const row = {
    i,
    acceptMs: Math.round(acceptMs),
    decideMs:
      marks.thinking !== undefined && marks.delivering !== undefined
        ? Math.round(marks.delivering - marks.thinking)
        : null,
    totalMs: Math.round(marks.done ?? marks.failed ?? 0),
    phase: last?.phase,
    kind: last?.outcome?.kind,
    degraded: last?.degraded ?? null,
  };
  rows.push(row);
  console.log(JSON.stringify(row));
  if (GAP > 0) await new Promise((resolve) => setTimeout(resolve, GAP));
}

const decide = rows
  .map((row) => row.decideMs)
  .filter((ms) => ms !== null)
  .sort((a, b) => a - b);
const accept = rows.map((row) => row.acceptMs).sort((a, b) => a - b);
console.log(
  JSON.stringify({
    summary: {
      n: rows.length,
      degraded: rows.filter((row) => row.degraded).length,
      newWorkers: rows.filter((row) => row.kind === 'new_worker').length,
      toWorkers: rows.filter((row) => row.kind === 'to_worker').length,
      decideMs: {
        min: decide[0],
        p50: percentile(decide, 0.5),
        p95: percentile(decide, 0.95),
        max: decide.at(-1),
      },
      acceptMs: { p50: percentile(accept, 0.5), p95: percentile(accept, 0.95) },
    },
  }),
);
