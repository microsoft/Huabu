// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { execFileSync } from 'node:child_process';
import { readdir, writeFile } from 'node:fs/promises';
import { cpus, platform, release } from 'node:os';
import { gzipSync } from 'node:zlib';

import { expect, test } from '@playwright/test';

import { paintedMotion } from './chatview-paint';

import type { PaintedFrame } from './chatview-paint';
import type { Fixture, Strategy } from '../src/pages/playground/chatview/core';

declare global {
  interface Window {
    chatviewProbe: {
      stop: () => {
        longTasks: number[];
        frameIntervals: number[];
        inputs: { at: number; handlerAt: number; trusted: boolean }[];
      };
    };
  }
}

function percentile(values: number[], quantile: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * quantile))] ??
    null
  );
}

test('ordered synthetic Scroll, Layout and Streaming Labs', async ({
  page,
  browser,
}, testInfo) => {
  const errors: string[] = [];
  const network: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (
      !request.url().startsWith('http://127.0.0.1:5397/') &&
      !request.url().startsWith('data:')
    )
      network.push(request.url());
    if (request.url().includes('/api/')) network.push(request.url());
  });
  await page.goto('/chatview.html');
  await page.waitForFunction(() => !!window.chatviewLab);
  await page.evaluate(() => document.fonts.ready);
  const refresh = await page.evaluate(async () => {
    const samples: number[] = [];
    let previous = await new Promise<number>(requestAnimationFrame);
    for (let index = 0; index < 30; index++) {
      const next = await new Promise<number>(requestAnimationFrame);
      samples.push(next - previous);
      previous = next;
    }
    return samples;
  });
  const report: {
    identity: Record<string, unknown>;
    environment: Record<string, unknown>;
    scroll: Record<string, unknown>[];
    layout: Record<string, unknown>[];
    streaming: Record<string, unknown>[];
    limits: string[];
    errors: string[];
    unexpectedRequests: string[];
  } = {
    identity: {
      branch: execFileSync('git', ['branch', '--show-current'], {
        encoding: 'utf8',
      }).trim(),
      head: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      base: '742bdf890cabcd353888cf34069237b81dbf1268',
      historicalBaseline: '4e347d26f0263112eab348a21ce1ddce8c09a96a',
      recordedAt: new Date().toISOString(),
      sourceState:
        'uncommitted Beta worktree; HEAD denotes the creation base, not a lab implementation commit',
      buildArtifacts: await readdir('dist/chatview/assets'),
    },
    environment: {
      browser: browser.version(),
      os: `${platform()} ${release()}`,
      cpu: cpus()[0]?.model,
      logicalCpus: cpus().length,
      viewport: page.viewportSize(),
      dpr: 1,
      build: 'isolated production React/Vite build, not Huabu desktop',
      refreshP50Ms: percentile(refresh, 0.5),
      refreshP95Ms: percentile(refresh, 0.95),
      scrollMethod:
        'CDP trusted wheel; composited PNG text-strip matching; no rAF geometry used as paint proof',
    },
    scroll: [],
    layout: [],
    streaming: [],
    errors,
    unexpectedRequests: network,
    limits: [
      'Synthetic source renderer supports fences and paragraph boundaries; other Markdown remains readable source, not a CommonMark implementation.',
      'Tint is declarative synthetic token coloring, not the product CodeMirror/Milkdown renderer.',
      'Paint matcher requires 3 unique 12px text strips with 80% displacement agreement; unmatched pairs are inconclusive.',
      'Input latency uses trusted wheel event timestamps on the browser time origin and screencast compositor timestamps. Driver-dispatch latency is reported separately. Neither includes physical input hardware.',
      'Screencast is sampled compositor output, not proof about every physical display frame. rAF intervals estimate headless cadence, not hardware refresh.',
      'Content-visibility is not DOM virtualization; mounted nodes and total source storage remain proportional to history.',
      'Part reparsing is O(active part); source line anchors do not yet survive arbitrary replacement, collapse or wrapping changes within a line.',
      'Not a product baseline rerun, production integration, full profile/rule engine, desktop, accessibility or device qualification.',
      'Streaming cost is a synchronous 60-update burst after 8 warmups, not an end-to-end paced-stream latency claim.',
    ],
  };
  async function settle() {
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
  }
  async function savePng(name: string, bytes: Buffer) {
    const path = testInfo.outputPath(name);
    await writeFile(path, bytes);
    await testInfo.attach(name, { path, contentType: 'image/png' });
  }
  const scenarios: {
    fixture: Fixture;
    strategy: Strategy;
    dynamic?: boolean;
    stream?: boolean;
    frozen?: boolean;
    reverse?: boolean;
  }[] = [
    { fixture: 'history-plain', strategy: 'source' },
    { fixture: 'history-plain', strategy: 'source', dynamic: true },
    { fixture: 'single-code', strategy: 'source' },
    { fixture: 'single-plain', strategy: 'source' },
    { fixture: 'history-code', strategy: 'source' },
    { fixture: 'history-code', strategy: 'tint' },
    { fixture: 'history-code', strategy: 'contained' },
    { fixture: 'history-code', strategy: 'contained', stream: true },
    { fixture: 'history-plain', strategy: 'source', frozen: true },
    { fixture: 'history-plain', strategy: 'source', reverse: true },
  ];
  try {
    // Phase 2 order is intentional: establish input/paint validity before layout or scaling claims.
    for (const scenario of scenarios) {
      await page.evaluate(({ fixture, strategy, frozen }) => {
        window.chatviewLab.fixture(fixture);
        window.chatviewLab.strategy(strategy);
        const viewport =
          document.querySelector<HTMLElement>('[data-cv-viewport]');
        if (!viewport) throw new Error('Missing synthetic viewport');
        viewport.style.overflowY = frozen ? 'hidden' : 'auto';
        viewport.scrollTop = Math.floor(
          (viewport.scrollHeight - viewport.clientHeight) * 0.7,
        );
        window.chatviewLab.resetMetrics();
      }, scenario);
      await settle();
      const bounds = await page.locator('[data-cv-viewport]').boundingBox();
      if (!bounds) throw new Error('No scroll viewport geometry');
      const before = await page.evaluate(() => window.chatviewLab.metrics());
      await page.evaluate(() => {
        const longTasks: number[] = [];
        const frameIntervals: number[] = [];
        const inputs: { at: number; handlerAt: number; trusted: boolean }[] =
          [];
        const viewport = document.querySelector('[data-cv-viewport]');
        if (!viewport) throw new Error('Missing input probe viewport');
        const wheel = (event: Event) =>
          inputs.push({
            at: performance.timeOrigin + event.timeStamp,
            handlerAt: performance.timeOrigin + performance.now(),
            trusted: event.isTrusted,
          });
        viewport.addEventListener('wheel', wheel, { passive: true });
        const observer = new PerformanceObserver((list) => {
          longTasks.push(...list.getEntries().map((entry) => entry.duration));
        });
        observer.observe({ type: 'longtask' });
        let running = true;
        let previous = performance.now();
        function frame(now: number) {
          frameIntervals.push(now - previous);
          previous = now;
          if (running) requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
        window.chatviewProbe = {
          stop() {
            running = false;
            observer.disconnect();
            viewport.removeEventListener('wheel', wheel);
            return { longTasks, frameIntervals, inputs };
          },
        };
      });
      const cdp = await page.context().newCDPSession(page);
      const frames: PaintedFrame[] = [];
      cdp.on('Page.screencastFrame', (event) => {
        if (event.metadata.timestamp === undefined)
          throw new Error('Missing compositor timestamp');
        frames.push({ data: event.data, at: event.metadata.timestamp * 1000 });
        void cdp.send('Page.screencastFrameAck', {
          sessionId: event.sessionId,
        });
      });
      await cdp.send('Page.startScreencast', {
        format: 'png',
        everyNthFrame: 1,
      });
      await page.mouse.move(bounds.x + 160, bounds.y + bounds.height / 2);
      await page.waitForTimeout(100);
      const inputs: number[] = [];
      for (let index = 0; index < 40; index++) {
        inputs.push(Date.now());
        await page.mouse.wheel(0, -48);
        if (scenario.dynamic && [8, 17, 26].includes(index)) {
          await page.evaluate(
            (height) => window.chatviewLab.grow(height),
            index === 17 ? 0 : 240,
          );
        }
        if (scenario.stream && index % 2 === 0)
          await page.evaluate(() => window.chatviewLab.step());
        if (scenario.reverse && index === 20) {
          await page.waitForTimeout(70);
          await page.locator('[data-cv-viewport]').evaluate((element) => {
            element.scrollTop += 120;
          });
        }
        await page.waitForTimeout(45);
      }
      await page.waitForTimeout(150);
      await cdp.send('Page.stopScreencast');
      await cdp.detach();
      const after = await page.evaluate(() => window.chatviewLab.metrics());
      const probe = await page.evaluate(() => window.chatviewProbe.stop());
      const decoder = await page.context().newPage();
      const paint = await paintedMotion(decoder, frames, bounds);
      await decoder.close();
      const evidenceFile = `paint-${report.scroll.length + 1}.json.gz`;
      await writeFile(
        testInfo.outputPath(evidenceFile),
        gzipSync(JSON.stringify({ scenario, bounds, frames })),
      );
      const inputLatencies = probe.inputs.map(({ at }, index) => {
        const nextInput = probe.inputs[index + 1]?.at ?? Infinity;
        const motion = paint.samples.find(
          (sample) => sample.dy > 0 && sample.at >= at && sample.at < nextInput,
        );
        return motion ? motion.at - at : null;
      });
      const measuredLatencies = inputLatencies.filter(
        (value): value is number => value !== null,
      );
      const compensation = after.writes.reduce(
        (sum, write) => sum + write.effective,
        0,
      );
      const actualTravel = before.scrollTop - after.scrollTop + compensation;
      const readingAccepted =
        paint.maxReversePx <= 1 &&
        paint.unmatchedPairs === 0 &&
        actualTravel >= 40 * 48 * 0.9 &&
        actualTravel <= 40 * 48 * 1.1 &&
        paint.movingPairs >= 30 &&
        measuredLatencies.length >= 30;
      const cadence = percentile(refresh, 0.5);
      const latencyP95Ms = percentile(measuredLatencies, 0.95);
      const driverLatencies = inputs.flatMap((at, index) => {
        const nextInput = inputs[index + 1] ?? Infinity;
        const motion = paint.samples.find(
          (sample) => sample.dy > 0 && sample.at >= at && sample.at < nextInput,
        );
        return motion ? [motion.at - at] : [];
      });
      const result = {
        ...scenario,
        expectedTravel: 1920,
        actualTravel,
        compensation,
        initialHeight: before.scrollHeight,
        finalHeight: after.scrollHeight,
        mountedBlocks: after.blocks,
        mountedLines: after.lines,
        latencyP50Ms: percentile(measuredLatencies, 0.5),
        latencyP95Ms,
        missedMotionInputs: inputLatencies.filter((value) => value === null)
          .length,
        inputs,
        inputLatencies,
        browserInputs: probe.inputs,
        driverLatencyP95Ms: percentile(driverLatencies, 0.95),
        readingAccepted,
        inputWithinTwoFrames:
          latencyP95Ms !== null &&
          cadence !== null &&
          latencyP95Ms <= cadence * 2,
        pageLongTasksMs: probe.longTasks,
        frameIntervalP95Ms: percentile(probe.frameIntervals, 0.95),
        inferredMissedFrames: cadence
          ? probe.frameIntervals.reduce(
              (sum, duration) =>
                sum + Math.max(0, Math.round(duration / cadence) - 1),
              0,
            )
          : null,
        beforeScrollTop: before.scrollTop,
        afterScrollTop: after.scrollTop,
        writes: after.writes,
        paint,
        evidenceFile,
      };
      report.scroll.push(result);
      expect(probe.inputs).toHaveLength(40);
      expect(probe.inputs.every((input) => input.trusted)).toBe(true);
      if (paint.maxReversePx > 1) {
        const reversal = paint.samples.find((sample) => sample.dy < -1);
        if (!reversal) throw new Error('Missing painted reversal evidence');
        const index = frames.findIndex((frame) => frame.at === reversal.at);
        for (const frameIndex of [index - 1, index]) {
          if (frames[frameIndex])
            await savePng(
              `reverse-${report.scroll.length}-${frameIndex}.png`,
              Buffer.from(frames[frameIndex].data, 'base64'),
            );
        }
      }
    }

    await page.evaluate(() => {
      window.chatviewLab.fixture('history-code', 30);
      window.chatviewLab.follow();
    });
    await settle();
    const followBefore = await page.evaluate(
      () => window.chatviewLab.metrics().scrollTop,
    );
    const scrollBounds = await page.locator('[data-cv-viewport]').boundingBox();
    if (!scrollBounds) throw new Error('Missing manual takeover viewport');
    await page.mouse.move(scrollBounds.x + 120, scrollBounds.y + 120);
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(100);
    const readingBefore = await page.evaluate(
      () => window.chatviewLab.metrics().scrollTop,
    );
    await page.evaluate(() => window.chatviewLab.step());
    await settle();
    const takeover = await page.evaluate(() => window.chatviewLab.metrics());
    report.scroll.push({
      case: 'manual-input-cancels-follow',
      followBefore,
      readingBefore,
      after: takeover.scrollTop,
      mode: takeover.mode,
      readingAccepted:
        takeover.mode === 'reading' &&
        followBefore - readingBefore >= 119 &&
        Math.abs(takeover.scrollTop - readingBefore) <= 1,
    });

    await page.evaluate(() => {
      window.chatviewLab.fixture('history-code', 30);
      const viewport =
        document.querySelector<HTMLElement>('[data-cv-viewport]');
      if (!viewport) throw new Error('Missing synthetic viewport');
      viewport.style.overflowY = 'auto';
      viewport.scrollTop = 5000;
    });
    await settle();
    const layout = await page.evaluate(() => {
      function measure() {
        return Array.from(
          document.querySelectorAll<HTMLElement>('.cv-block'),
        ).map((element) => {
          const prediction = Number(element.dataset.predictedHeight);
          const clone = element.cloneNode(true) as HTMLElement;
          clone.style.position = 'fixed';
          clone.style.left = '-20000px';
          clone.style.width = `${element.getBoundingClientRect().width}px`;
          const host = document.querySelector('[data-cv-viewport]');
          if (!host) throw new Error('Missing offscreen measurement host');
          host.appendChild(clone);
          const offscreen = clone.getBoundingClientRect().height;
          clone.remove();
          return {
            id: element.dataset.cvBlock,
            prediction,
            offscreen,
            actual: element.getBoundingClientRect().height,
            width: element.getBoundingClientRect().width,
          };
        });
      }
      const source = measure();
      window.chatviewLab.strategy('tint');
      const tinted = measure();
      window.chatviewLab.font(18);
      const font18 = measure();
      window.chatviewLab.wrap(true);
      const wrapped = measure();
      return { source, tinted, font18, wrapped };
    });
    report.layout.push({
      case: 'prediction-offscreen-enhancement-font-wrap',
      ...layout,
    });
    await page.setViewportSize({ width: 800, height: 800 });
    await settle();
    report.layout.push({
      case: 'width-800-wrapped',
      measurements: await page.locator('.cv-block').evaluateAll((elements) =>
        elements.map((element) => ({
          id: (element as HTMLElement).dataset.cvBlock,
          height: element.getBoundingClientRect().height,
          width: element.getBoundingClientRect().width,
        })),
      ),
    });
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.evaluate(() => {
      window.chatviewLab.wrap(false);
      window.chatviewLab.font(14);
    });
    await settle();
    const anchorBefore = await page.evaluate(() => {
      const viewport =
        document.querySelector<HTMLElement>('[data-cv-viewport]');
      if (!viewport) throw new Error('Missing synthetic viewport');
      const hit = document.elementFromPoint(
        viewport.getBoundingClientRect().left + 60,
        viewport.getBoundingClientRect().top + 40,
      );
      const line = hit?.closest<HTMLElement>('[data-cv-line]');
      if (!line?.dataset.cvLine)
        throw new Error('No source anchor before prepend');
      return {
        id: line.dataset.cvLine,
        top: line.getBoundingClientRect().top,
      };
    });
    await page.evaluate(() => window.chatviewLab.prepend());
    await settle();
    const anchorAfter = await page
      .locator(`[data-cv-line="${anchorBefore.id}"]`)
      .boundingBox();
    report.layout.push({
      case: 'history-prepend',
      before: anchorBefore,
      afterTop: anchorAfter?.y,
      drift: anchorAfter ? anchorAfter.y - anchorBefore.top : null,
    });

    for (const history of [30, 300, 1000]) {
      const firstReadStart = Date.now();
      const hydration = await page.evaluate((count) => {
        const started = performance.now();
        window.chatviewLab.fixture('history-code', count);
        const doc = window.chatviewLab.document();
        return {
          commitMs: performance.now() - started,
          characters: doc.getIds().reduce((sum, id) => {
            const part = doc.get(id)?.part;
            return sum + (part?.kind === 'text' ? part.text.length : 0);
          }, 0),
        };
      }, history);
      await settle();
      const firstReadable = await page.screenshot();
      const firstReadableScreenshotUpperBoundMs = Date.now() - firstReadStart;
      await expect(
        page.getByRole('textbox', { name: 'Synthetic section count' }),
      ).toHaveValue(String(history));
      if (history === 1000)
        await savePng('million-character-first-readable.png', firstReadable);
      const measurement = await page.evaluate(() => {
        for (let index = 0; index < 8; index++)
          window.chatviewLab.step('warmup\n');
        window.chatviewLab.resetMetrics();
        const coreStart = window.chatviewLab.document().stats.updateMs;
        const durations: number[] = [];
        for (let index = 0; index < 60; index++) {
          const start = performance.now();
          window.chatviewLab.step(
            `const delta_${index} = "fixed synthetic chunk";\n`,
          );
          durations.push(performance.now() - start);
        }
        return {
          durations,
          metrics: window.chatviewLab.metrics(),
          coreMeanMs:
            (window.chatviewLab.document().stats.updateMs - coreStart) / 60,
        };
      });
      const settledCommits = Object.entries(measurement.metrics.commits)
        .filter(([id]) => id.startsWith('history/'))
        .reduce((sum, [, count]) => sum + count, 0);
      report.streaming.push({
        history,
        hydration,
        firstReadableScreenshotUpperBoundMs,
        updates: 60,
        p50Ms: percentile(measurement.durations, 0.5),
        p95Ms: percentile(measurement.durations, 0.95),
        maxMs: Math.max(...measurement.durations),
        coreMeanMs: measurement.coreMeanMs,
        settledCommits,
        metrics: { ...measurement.metrics, commits: undefined },
      });
    }
    const convergence = await page.evaluate(() => {
      const text =
        '# CJK 测试\n\n```ts\nconst one = 1;\n```\n| a | b |\n| - | - |\n| 1 | 2 |\n~~~\nincomplete';
      function snapshot() {
        const part = window.chatviewLab.document().get('live/text');
        if (!part) throw new Error('Missing live projected part');
        return JSON.stringify({ source: part.part, blocks: part.blocks });
      }
      window.chatviewLab.fixture('history-plain', 1);
      window.chatviewLab.step(text);
      const expected = snapshot();
      const outcomes = [];
      for (const size of [1, 2, 7, 31]) {
        window.chatviewLab.fixture('history-plain', 1);
        for (let start = 0; start < text.length; start += size)
          window.chatviewLab.step(text.slice(start, start + size));
        const doc = window.chatviewLab.document();
        const part = doc.get('live/text');
        if (!part) throw new Error('Missing live projected part');
        doc.apply([part]);
        outcomes.push({
          chunkSize: size,
          equal: snapshot() === expected,
          copiedSourceEqual:
            part.blocks.map((block) => block.source).join('') === text,
          duplicatedParts:
            doc.getIds().filter((id) => id === 'live/text').length !== 1,
        });
      }
      const midpoint = Math.floor(text.length / 2);
      window.chatviewLab.fixture('history-plain', 1);
      window.chatviewLab.step(text.slice(0, midpoint));
      const saved = window.chatviewLab.document().get('live/text');
      if (!saved) throw new Error('Missing interruption checkpoint');
      window.chatviewLab.fixture('history-plain', 1);
      const resumed = window.chatviewLab.document();
      resumed.apply([saved]);
      let sequence = saved.sequence;
      for (let end = midpoint + 5; end < text.length + 5; end += 5) {
        resumed.apply([
          {
            id: saved.id,
            messageId: saved.messageId,
            sequence: ++sequence,
            complete: end >= text.length,
            part: { kind: 'text', text: text.slice(0, end) },
          },
        ]);
      }
      const restored = resumed.get('live/text');
      if (!restored) throw new Error('Missing resumed projection');
      outcomes.push({
        chunkSize: 5,
        resumedFromCheckpoint: midpoint,
        equal: snapshot() === expected,
        copiedSourceEqual:
          restored.blocks.map((block) => block.source).join('') === text,
        duplicatedParts:
          resumed.getIds().filter((id) => id === 'live/text').length !== 1,
      });
      return outcomes;
    });
    report.streaming.push({
      case: 'fragmented-resume-replay-vs-snapshot',
      outcomes: convergence,
    });

    expect(errors).toEqual([]);
    expect(network).toEqual([]);
    expect(
      report.scroll
        .filter((entry) => !entry.frozen && !entry.reverse)
        .every((entry) => entry.readingAccepted),
    ).toBe(true);
    expect(report.scroll.find((entry) => entry.frozen)?.readingAccepted).toBe(
      false,
    );
    const reverse = report.scroll.find((entry) => entry.reverse);
    expect(reverse?.readingAccepted).toBe(false);
    expect(
      (reverse?.paint as { maxReversePx: number }).maxReversePx,
    ).toBeGreaterThan(1);
    expect(
      layout.source.every(
        (block, index) =>
          block.actual === block.prediction &&
          block.actual === block.offscreen &&
          block.actual === layout.tinted[index]?.actual,
      ),
    ).toBe(true);
    expect(anchorAfter?.y).toBeCloseTo(anchorBefore.top, 0);
    expect(
      report.streaming
        .filter((entry) => typeof entry.history === 'number')
        .every((entry) => entry.settledCommits === 0),
    ).toBe(true);
    expect(
      convergence.every(
        (entry) =>
          entry.equal && entry.copiedSourceEqual && !entry.duplicatedParts,
      ),
    ).toBe(true);
  } finally {
    const json = JSON.stringify(report, null, 2);
    await writeFile(testInfo.outputPath('chatview-results.json'), json);
    await testInfo.attach('chatview-results.json', {
      body: json,
      contentType: 'application/json',
    });
    console.log(
      JSON.stringify(
        {
          scroll: report.scroll.map(
            ({
              paint,
              writes: _writes,
              inputs: _inputs,
              browserInputs: _browserInputs,
              inputLatencies: _inputLatencies,
              ...entry
            }) => ({
              ...entry,
              paint:
                typeof paint === 'object' && paint
                  ? { ...paint, samples: undefined }
                  : paint,
            }),
          ),
          layoutCases: report.layout.length,
          streaming: report.streaming.map(
            ({ metrics: _metrics, ...entry }) => entry,
          ),
        },
        null,
        2,
      ),
    );
  }
});
