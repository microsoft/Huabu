// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useSyncExternalStore } from 'react';

/**
 * The colour scheme a framed page is given here: whether
 * `prefers-color-scheme: dark` matches inside a frame.
 *
 * It is not the application document's own answer. An engine may hand a
 * frame the scheme its embedder uses (`color-scheme` on the root) rather
 * than the system's: under a dark system the application, which declares a
 * light scheme, still prefers dark, while the pages it frames are told light.
 * Engines differ on this, so the answer is measured, not derived: a hidden
 * frame reports what it sees. Whatever is drawn to stand in for a live page
 * uses this, and so matches it.
 */

const QUERY = '(prefers-color-scheme: dark)';
const MESSAGE = 'huabu-frame-color-scheme';
/** How long a frame may take to answer before the estimate is used. */
const PROBE_TIMEOUT_MS = 1000;

// `null` until the first answer.
let dark: boolean | null = null;
let probing = false;
let attached = false;
const listeners = new Set<() => void>();

function publish(next: boolean) {
  if (dark === next) return;
  dark = next;
  for (const listener of listeners) listener();
}

/** What a frame is most likely given, where it cannot be asked. */
function estimate(): boolean {
  const scheme = getComputedStyle(document.documentElement).colorScheme;
  const light = /\blight\b/.test(scheme);
  const darkScheme = /\bdark\b/.test(scheme);
  if (light !== darkScheme) return darkScheme;
  return typeof matchMedia === 'function' && matchMedia(QUERY).matches;
}

function probe() {
  if (probing || typeof document === 'undefined' || !document.body) return;
  probing = true;
  const frame = document.createElement('iframe');
  // Scripts only: the probe reads one media query and reports it.
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText =
    'position:fixed;width:0;height:0;border:0;visibility:hidden;pointer-events:none';
  // The frame answers when asked, not as it starts: a frame is told its
  // scheme only once it has been laid out, and a script that reads the
  // query while the frame is still being created sees the default instead.
  frame.srcdoc = `<!doctype html><script>addEventListener('message', function () { parent.postMessage({ type: ${JSON.stringify(MESSAGE)}, dark: matchMedia(${JSON.stringify(QUERY)}).matches }, '*') })</script>`;
  frame.addEventListener('load', () =>
    frame.contentWindow?.postMessage(MESSAGE, '*'),
  );
  const finish = (answer: boolean) => {
    window.removeEventListener('message', onMessage);
    clearTimeout(timer);
    frame.remove();
    probing = false;
    publish(answer);
  };
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow) return;
    const data = event.data as { type?: unknown; dark?: unknown } | null;
    if (data?.type !== MESSAGE || typeof data.dark !== 'boolean') return;
    finish(data.dark);
  };
  const timer = setTimeout(() => finish(estimate()), PROBE_TIMEOUT_MS);
  window.addEventListener('message', onMessage);
  document.body.append(frame);
}

function attach() {
  if (attached || typeof window === 'undefined') return;
  attached = true;
  probe();
  // Ask again whenever the answer may have changed: the system's scheme, or
  // the scheme the application declares on its root.
  if (typeof matchMedia === 'function')
    matchMedia(QUERY).addEventListener('change', probe);
  if (typeof MutationObserver !== 'undefined')
    new MutationObserver(probe).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
}

function subscribe(listener: () => void) {
  attach();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `null` until it is known; then whether a framed page is told dark. */
export function useFramePrefersDark(): boolean | null {
  return useSyncExternalStore(
    subscribe,
    () => dark,
    () => null,
  );
}

/** Test seam: forget the answer and ask again on the next use. */
export function resetFrameColorScheme(): void {
  dark = null;
  probing = false;
  attached = false;
}
