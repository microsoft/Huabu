// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FragmentCommentPopover } from './FragmentCommentPopover';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/Common/Popover', () => ({
  Popover: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock('@/components/Messages/useCommentSelectionHighlight', () => ({
  useCommentSelectionHighlight: () => undefined,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<() => void> = [];
afterEach(() => {
  for (const unmount of roots.splice(0)) unmount();
  document.body.innerHTML = '';
});

async function render(props: { sendOnly?: boolean; busy?: boolean }) {
  const onAdd = vi.fn();
  const onSend = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(() => act(() => root.unmount()));
  await act(async () =>
    root.render(
      <FragmentCommentPopover
        selection={{
          text: 'quote',
          contextBefore: '',
          contextAfter: '',
          position: { x: 0, y: 0 },
        }}
        onAdd={onAdd}
        onSend={onSend}
        onDismiss={() => undefined}
        {...props}
      />,
    ),
  );
  const field = host.querySelector('textarea') as HTMLTextAreaElement;
  const button = host.querySelector('button[type="submit"]') as HTMLElement;
  return { onAdd, onSend, field, button, host };
}

async function type(field: HTMLTextAreaElement, text: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    setter?.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('FragmentCommentPopover', () => {
  it('adds the comment with the button, as it always did', async () => {
    const { onAdd, onSend, field, button } = await render({});
    await type(field, 'a comment');
    await act(async () => button.click());
    expect(onAdd).toHaveBeenCalledWith('a comment');
    expect(onSend).not.toHaveBeenCalled();
    expect(button.getAttribute('aria-label')).toBe(
      'messages.addCommentToInput',
    );
  });

  it('only sends when the comment cannot be kept for later', async () => {
    const { onAdd, onSend, field, button } = await render({ sendOnly: true });
    await type(field, 'a comment');
    await act(async () => button.click());
    expect(onSend).toHaveBeenCalledWith('a comment');
    expect(onAdd).not.toHaveBeenCalled();
    expect(button.getAttribute('aria-label')).toBe('chat.send');
  });

  it('cannot be edited or sent again while the comment is on its way', async () => {
    const { onSend, field, button } = await render({
      sendOnly: true,
      busy: true,
    });
    expect(field.readOnly).toBe(true);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await type(field, 'more words');
    await act(async () => button.click());
    expect(onSend).not.toHaveBeenCalled();
  });
});
