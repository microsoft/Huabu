// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Typed-`@` trigger for the editable editor. The plugin only tracks the token
 * and offers keys; the host owns the candidate list, so the factory stays free
 * of canvas state.
 */

import { Plugin, PluginKey, TextSelection } from '@milkdown/prose/state';

import { parseNodeMention } from '@/utils/nodeMention';

import type { EditorState } from '@milkdown/prose/state';
import type { EditorView } from '@milkdown/prose/view';

export interface MilkdownMention {
  /** Text typed after `@`. */
  query: string;
  /** Viewport box of the caret line at `@`, to anchor a list under. */
  rect: DOMRect;
}

export interface MilkdownMentionHost {
  /** The token opened, changed, or (null) closed. */
  onChange(mention: MilkdownMention | null): void;
  /** Offered each key while open; return true to keep it from the document. */
  onKeyDown(event: KeyboardEvent): boolean;
}

interface MentionToken {
  from: number;
  to: number;
  query: string;
  dismissed: boolean;
}

const DISMISS = 'dismiss';
const LIST_ATTRIBUTES = [
  'aria-autocomplete',
  'aria-controls',
  'aria-activedescendant',
];

function tokenAt(state: EditorState): Omit<MentionToken, 'dismissed'> | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  const block = $from.parent;
  if (!block.isTextblock || block.type.spec.code) return null;
  // Inline leaves are one position wide, so a one-character stand-in keeps
  // text offsets equal to document offsets.
  const text = block.textBetween(0, block.content.size, undefined, ' ');
  const token = parseNodeMention(text, $from.parentOffset);
  if (!token) return null;
  const base = $from.start();
  // Any code in the token, `@` included, makes it literal text.
  let code = $from.marks().some((mark) => mark.type.spec.code);
  state.doc.nodesBetween(base + token.start, base + token.end, (node) => {
    code ||= node.marks.some((mark) => mark.type.spec.code);
  });
  if (code) return null;
  return {
    from: base + token.start,
    to: base + token.end,
    query: token.query,
  };
}

export function createMentionTrigger() {
  const key = new PluginKey<MentionToken | null>('huabu-mention');
  let host: MilkdownMentionHost | null = null;
  let view: EditorView | null = null;
  let open = false;

  function setOpen(next: boolean): void {
    if (open === next) return;
    open = next;
    // The anchor is a viewport box, so it is re-read when the Note scrolls
    // under it or the window resizes; neither produces a transaction.
    if (next) {
      window.addEventListener('scroll', publish, true);
      window.addEventListener('resize', publish);
      return;
    }
    window.removeEventListener('scroll', publish, true);
    window.removeEventListener('resize', publish);
    for (const name of LIST_ATTRIBUTES) view?.dom.removeAttribute(name);
  }

  /** Tell the host what is open now. Skipped mid-composition: the document
   *  then holds unconfirmed IME text, which is not a query yet. */
  function publish(): void {
    if (!view || !host || view.composing) return;
    const token = key.getState(view.state);
    if (!token || token.dismissed || !view.editable || !view.hasFocus()) {
      if (open) host.onChange(null);
      setOpen(false);
      return;
    }
    setOpen(true);
    const caret = view.coordsAtPos(token.from);
    host.onChange({
      query: token.query,
      rect: new DOMRect(caret.left, caret.top, 0, caret.bottom - caret.top),
    });
  }

  function dismiss(): void {
    if (view && key.getState(view.state))
      view.dispatch(view.state.tr.setMeta(key, DISMISS));
  }

  const plugin = new Plugin<MentionToken | null>({
    key,
    state: {
      init: () => null,
      apply(tr, previous, oldState, state) {
        const token = tokenAt(state);
        if (!token) return null;
        const continued =
          previous !== null && tr.mapping.map(previous.from) === token.from;
        // A token only opens by being typed. Moving the caret into existing
        // `@text`, or restructuring the block around it, does not raise the
        // list.
        if (continued)
          return {
            ...token,
            dismissed: previous.dismissed || tr.getMeta(key) === DISMISS,
          };
        const before = tr.docChanged ? tokenAt(oldState) : token;
        const existed = before && tr.mapping.map(before.from) === token.from;
        return existed ? null : { ...token, dismissed: false };
      },
    },
    view(editorView) {
      view = editorView;
      return {
        update: publish,
        destroy() {
          setOpen(false);
          view = null;
        },
      };
    },
    props: {
      // DOM-level so the list sees Enter and the arrows before any keymap.
      handleDOMEvents: {
        keydown(_view, event) {
          if (!open || !host || event.isComposing || event.keyCode === 229)
            return false;
          if (event.key === 'Escape') {
            // Escape closes the list only, not the surface around the editor.
            event.stopPropagation();
            dismiss();
          } else if (!host.onKeyDown(event)) return false;
          event.preventDefault();
          return true;
        },
        blur() {
          dismiss();
          return false;
        },
        compositionend() {
          // ProseMirror leaves composition after this handler, and confirming
          // a candidate does not always produce another transaction.
          setTimeout(publish);
          return false;
        },
      },
    },
  });

  return {
    plugin,
    setHost(next: MilkdownMentionHost | null): void {
      host = next;
      setOpen(false);
    },
    /** Name the shown list and its active option on the focused textbox, so
     *  assistive technology follows a choice made without moving focus. */
    describeList(listId: string, optionId: string | undefined): void {
      if (!view || !open) return;
      view.dom.setAttribute('aria-autocomplete', 'list');
      view.dom.setAttribute('aria-controls', listId);
      if (optionId) view.dom.setAttribute('aria-activedescendant', optionId);
      else view.dom.removeAttribute('aria-activedescendant');
    },
    /** Replace the open token with a link, followed by a plain space. */
    accept(label: string, href: string): void {
      if (!view || !label) return;
      const { state } = view;
      const token = key.getState(state);
      const linkType = state.schema.marks.link;
      if (!token || !linkType) return;
      const link = state.schema.text(label, [linkType.create({ href })]);
      const spaced = state.doc
        .resolve(token.to)
        .nodeAfter?.text?.startsWith(' ');
      const tr = state.tr.replaceWith(
        token.from,
        token.to,
        spaced ? link : [link, state.schema.text(' ')],
      );
      view.dispatch(
        tr
          .setSelection(
            TextSelection.create(tr.doc, token.from + label.length + 1),
          )
          .scrollIntoView(),
      );
    },
  };
}
