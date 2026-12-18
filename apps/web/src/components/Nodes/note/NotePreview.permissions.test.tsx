// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { NotePreview } from './NotePreview';
import { PreviewHeaderSlotContext } from '../PreviewHeaderSlot';

const editorProps = vi.hoisted(() => ({
  current: null as {
    editable: boolean;
    onChange: (markdown: string) => void;
    onExternalUpdate: (update: {
      oldKeys: string[];
      newKeys: string[];
    }) => void;
  } | null,
}));

// The editor library is outside this component's permission boundary. Keep
// NotePreview's real callbacks, state, and read-only propagation under test.
vi.mock('@/components/Milkdown', () => ({
  MilkdownEditor: (props: NonNullable<typeof editorProps.current>) => {
    editorProps.current = props;
    return <div data-editor-editable={props.editable} />;
  },
}));
vi.mock('@/components/CodeMirror/RawMarkdownEditor', () => ({
  default: ({
    readOnly,
    value,
    searchNodeId,
  }: {
    readOnly: boolean;
    value: string;
    searchNodeId?: string;
  }) => (
    <textarea
      data-search-id={searchNodeId}
      readOnly={readOnly}
      value={value}
      onChange={() => undefined}
    />
  ),
}));
vi.mock('./NoteCommentActions', () => ({ NoteCommentActions: () => null }));
vi.mock('@/components/Milkdown/MilkdownFloatingToolbar', () => ({
  MilkdownFloatingToolbar: () => null,
}));
vi.mock('./ProvenanceOverlay', () => ({ ProvenanceOverlay: () => null }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  editorProps.current = null;
});

it('a viewer receives a non-editable note and cannot emit content or provenance updates', () => {
  const onDataChange = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <NotePreview
        data={{ content: 'Readable' }}
        readOnly
        onDataChange={onDataChange}
      />,
    ),
  );
  expect(editorProps.current?.editable).toBe(false);
  act(() => editorProps.current?.onChange('Forbidden edit'));
  act(() =>
    editorProps.current?.onExternalUpdate({
      oldKeys: ['old'],
      newKeys: ['new'],
    }),
  );
  expect(onDataChange).not.toHaveBeenCalled();
});

it('resizes only the focused preview without editing the note', () => {
  const onDataChange = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <>
        <NotePreview
          data={{ content: 'First' }}
          readOnly
          onDataChange={onDataChange}
        />
        <NotePreview data={{ content: 'Second' }} readOnly />
      </>,
    ),
  );
  const [first, second] = container.querySelectorAll<HTMLElement>(
    '[data-search-renderer]',
  );
  const press = (key: string, modifiers: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key,
      ...modifiers,
    });
    act(() => {
      first.querySelector('[data-editor-editable]')?.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };
  const scale = () => first.style.getPropertyValue('--preview-text-scale');
  expect(press('+', {})).toBe(false);
  expect(press('=', { ctrlKey: true, altKey: true })).toBe(false);
  expect(press('+', { ctrlKey: true, shiftKey: true })).toBe(true);
  expect(scale()).toBe('1.1');
  expect(second.style.getPropertyValue('--preview-text-scale')).toBe('');
  for (let i = 0; i < 15; i++) press('=', { metaKey: true });
  expect(scale()).toBe('2');
  for (let i = 0; i < 15; i++) press('-', { ctrlKey: true });
  expect(scale()).toBe('0.7');
  expect(press('0', { metaKey: true })).toBe(true);
  expect(scale()).toBe('');
  expect(onDataChange).not.toHaveBeenCalled();
});

it.each([
  {
    id: undefined,
    searchNodeId: 'node:space:pdf:notes',
    expected: 'node:space:pdf:notes',
  },
  { id: 'note', searchNodeId: undefined, expected: 'note' },
])(
  'passes the search identity to the source editor without requiring a node id: $expected',
  async ({ id, searchNodeId, expected }) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <PreviewHeaderSlotContext.Provider value={{ el: container ?? null }}>
          <NotePreview
            id={id}
            searchNodeId={searchNodeId}
            data={{ content: 'Searchable notes' }}
          />
        </PreviewHeaderSlotContext.Provider>,
      ),
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-pressed="false"]',
    );
    expect(toggle).not.toBeNull();
    await act(async () => toggle?.click());
    expect(
      container.querySelector('textarea')?.getAttribute('data-search-id'),
    ).toBe(expected);
  },
);

it('retained editor callbacks cannot emit after write permission is removed', () => {
  const onDataChange = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <NotePreview
        data={{ content: 'Unsaved draft' }}
        onDataChange={onDataChange}
      />,
    ),
  );
  const retained = editorProps.current;
  if (!retained) throw new Error('Expected mounted note editor');
  expect(retained.editable).toBe(true);
  act(() =>
    root?.render(
      <NotePreview
        data={{ content: 'Unsaved draft' }}
        readOnly
        onDataChange={onDataChange}
      />,
    ),
  );
  expect(editorProps.current?.editable).toBe(false);
  act(() => retained.onChange('Queued edit'));
  act(() => retained.onExternalUpdate({ oldKeys: ['old'], newKeys: ['new'] }));
  expect(onDataChange).not.toHaveBeenCalled();
});
