// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MilkdownEditor } from '../MilkdownEditor';
import { MilkdownPreview } from '../MilkdownPreview';

const setMarkdown = vi.hoisted(() => vi.fn());

vi.mock('../createMilkdown', () => ({
  createMilkdown: async ({ root }: { root: HTMLElement }) => {
    const editor = document.createElement('div');
    editor.className = 'ProseMirror';
    root.appendChild(editor);
    const methods = { setMarkdown } as Record<string, unknown>;
    return new Proxy(methods, {
      get: (target, key: string) =>
        key === 'then' ? undefined : (target[key] ??= vi.fn(() => () => {})),
    });
  },
}));
vi.mock('../blockDrag', () => ({
  attachBlockDragListeners: () => () => {},
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setMarkdown.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function renderPreview(markdown: string, deferUpdates: boolean) {
  return act(async () =>
    root.render(
      <MilkdownPreview
        markdown={markdown}
        deferUpdates={deferUpdates}
        onTextSelection={() => {}}
      />,
    ),
  );
}

it('keeps a streaming preview as it is while updates are deferred, then applies the latest', async () => {
  await renderPreview('first', false);
  await renderPreview('first second', true);
  await renderPreview('first second third', true);
  expect(setMarkdown).not.toHaveBeenCalled();
  await renderPreview('first second third', false);
  expect(setMarkdown).toHaveBeenCalledTimes(1);
  expect(setMarkdown).toHaveBeenLastCalledWith('first second third');
});

function renderEditor(markdown: string, defer: boolean) {
  return act(async () =>
    root.render(
      <MilkdownEditor
        markdown={markdown}
        deferExternalUpdates={defer}
        onChange={() => {}}
      />,
    ),
  );
}

it('holds back an incoming Note edit while a comment is written, then applies the latest', async () => {
  await renderEditor('original', false);
  await renderEditor('edited once', true);
  await renderEditor('edited twice', true);
  expect(setMarkdown).not.toHaveBeenCalled();
  await renderEditor('edited twice', false);
  expect(setMarkdown).toHaveBeenCalledTimes(1);
  expect(setMarkdown).toHaveBeenLastCalledWith('edited twice');
});
