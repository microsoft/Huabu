// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// @vitest-environment happy-dom

import { Schema } from '@milkdown/prose/model';
import { EditorState, TextSelection } from '@milkdown/prose/state';
import { EditorView } from '@milkdown/prose/view';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMentionTrigger, type MilkdownMention } from '../mentionTrigger';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*', toDOM: () => ['p', 0] },
    code_block: {
      group: 'block',
      content: 'text*',
      code: true,
      toDOM: () => ['pre', 0],
    },
    text: {},
  },
  marks: {
    link: {
      attrs: { href: {} },
      inclusive: false,
      toDOM: (mark) => ['a', { href: mark.attrs.href as string }, 0],
    },
    code: { code: true, toDOM: () => ['code', 0] },
  },
});

let view: EditorView | undefined;

function mount(doc = schema.node('doc', null, [schema.node('paragraph')])) {
  const trigger = createMentionTrigger();
  const place = document.createElement('div');
  document.body.appendChild(place);
  view = new EditorView(place, {
    state: EditorState.create({ doc, plugins: [trigger.plugin] }),
  });
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({
    left: 10,
    right: 10,
    top: 20,
    bottom: 40,
  });
  view.focus();
  const changes: Array<MilkdownMention | null> = [];
  const onKeyDown = vi.fn((event: KeyboardEvent) => event.key === 'Enter');
  trigger.setHost({ onChange: (mention) => changes.push(mention), onKeyDown });
  const editor = view;
  return {
    trigger,
    view: editor,
    onKeyDown,
    type: (text: string) => editor.dispatch(editor.state.tr.insertText(text)),
    press: (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      editor.dom.dispatchEvent(event);
      return event;
    },
    /** The query now shown, or null when the list is closed. */
    shown: () => changes.at(-1)?.query ?? null,
    rect: () => changes.at(-1)?.rect,
  };
}

afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

describe('mention trigger', () => {
  it('opens on a typed @ and follows the query', () => {
    const editor = mount();
    editor.type('see @');
    expect(editor.shown()).toBe('');
    editor.type('研');
    expect(editor.shown()).toBe('研');
    editor.type(' ');
    expect(editor.shown()).toBeNull();
  });

  it('ignores @ inside an address and inside code', () => {
    const editor = mount();
    editor.type('name@example');
    expect(editor.shown()).toBeNull();

    const code = mount(
      schema.node('doc', null, [schema.node('code_block', null)]),
    );
    code.type('@a');
    expect(code.shown()).toBeNull();

    const inline = mount();
    inline.view.dispatch(
      inline.view.state.tr.addStoredMark(schema.marks.code.create()),
    );
    inline.type('@');
    expect(inline.shown()).toBeNull();
  });

  it('does not open when the caret only moves into existing @text', () => {
    const editor = mount(
      schema.node('doc', null, [
        schema.node('paragraph', null, [schema.text('ask @someone')]),
      ]),
    );
    editor.view.dispatch(
      editor.view.state.tr.setSelection(
        TextSelection.create(editor.view.state.doc, 9),
      ),
    );
    expect(editor.shown()).toBeNull();
  });

  it('does not open for a code-marked @ or a structural edit', () => {
    const coded = mount(
      schema.node('doc', null, [
        schema.node('paragraph', null, [
          schema.text('@foo', [schema.marks.code.create()]),
        ]),
      ]),
    );
    coded.view.dispatch(
      coded.view.state.tr.setSelection(
        TextSelection.create(coded.view.state.doc, 5),
      ),
    );
    coded.view.dispatch(coded.view.state.tr.setStoredMarks([]));
    coded.type('bar');
    expect(coded.shown()).toBeNull();

    const moved = mount(
      schema.node('doc', null, [
        schema.node('paragraph', null, [schema.text('@foo')]),
      ]),
    );
    moved.view.dispatch(
      moved.view.state.tr.setSelection(
        TextSelection.create(moved.view.state.doc, 5),
      ),
    );
    moved.view.dispatch(
      moved.view.state.tr.insert(0, schema.node('paragraph')),
    );
    expect(moved.shown()).toBeNull();
  });

  it('closes on Escape and stays closed for that token', () => {
    const editor = mount();
    editor.type('@a');
    const event = editor.press('Escape');
    expect(event.defaultPrevented).toBe(true);
    expect(editor.shown()).toBeNull();
    editor.type('b');
    expect(editor.shown()).toBeNull();
    editor.type(' @');
    expect(editor.shown()).toBe('');
  });

  it('offers keys to the host only while open and not composing', () => {
    const editor = mount();
    expect(editor.press('Enter').defaultPrevented).toBe(false);
    editor.type('@');
    expect(editor.press('Enter', { isComposing: true }).defaultPrevented).toBe(
      false,
    );
    expect(editor.onKeyDown).not.toHaveBeenCalled();
    expect(editor.press('Enter').defaultPrevented).toBe(true);
    expect(editor.press('x').defaultPrevented).toBe(false);
  });

  it('holds the shown query while an IME composes', () => {
    vi.useFakeTimers();
    try {
      const editor = mount();
      editor.type('@');
      const composing = vi
        .spyOn(editor.view, 'composing', 'get')
        .mockReturnValue(true);
      editor.type('yan');
      expect(editor.shown()).toBe('');
      composing.mockReturnValue(false);
      editor.view.dom.dispatchEvent(new Event('compositionend'));
      vi.runAllTimers();
      expect(editor.shown()).toBe('yan');
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-reads the anchor on scroll and names the list on the textbox', () => {
    const editor = mount();
    editor.type('@');
    vi.mocked(editor.view.coordsAtPos).mockReturnValue({
      left: 10,
      right: 10,
      top: 5,
      bottom: 25,
    });
    window.dispatchEvent(new Event('scroll'));
    expect(editor.rect()?.top).toBe(5);

    editor.trigger.describeList('list', 'list-0');
    expect(editor.view.dom.getAttribute('aria-controls')).toBe('list');
    expect(editor.view.dom.getAttribute('aria-activedescendant')).toBe(
      'list-0',
    );
    editor.press('Escape');
    expect(editor.view.dom.hasAttribute('aria-controls')).toBe(false);
    expect(editor.view.dom.hasAttribute('aria-activedescendant')).toBe(false);
  });

  it('replaces the token with a link and one plain space', () => {
    const editor = mount();
    editor.type('see @re');
    editor.trigger.accept('Research', '#node-1');
    expect(editor.view.state.doc.firstChild?.toJSON().content).toEqual([
      { type: 'text', text: 'see ' },
      {
        type: 'text',
        text: 'Research',
        marks: [{ type: 'link', attrs: { href: '#node-1' } }],
      },
      { type: 'text', text: ' ' },
    ]);
    expect(editor.view.state.selection.from).toBe(14);
    expect(editor.shown()).toBeNull();
  });
});
