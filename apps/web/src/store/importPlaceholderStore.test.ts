// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, expect, it } from 'vitest';

import {
  useImportPlaceholderStore,
  type ImportPlaceholder,
} from './importPlaceholderStore';

const store = useImportPlaceholderStore;
const card = (id: string, canvasId = 'space'): ImportPlaceholder => ({
  id,
  canvasId,
  nodeType: 'pdf',
  name: `${id}.pdf`,
  x: 0,
  y: 0,
  width: 400,
  height: 400,
});
const cards = () =>
  store
    .getState()
    .placeholders.map(({ id, x, y, selected, dragging, moved }) => ({
      id,
      x,
      y,
      selected: Boolean(selected),
      dragging: Boolean(dragging),
      moved: Boolean(moved),
    }));

afterEach(() => store.setState({ placeholders: [] }));

it('takes the selection and position React Flow reports for a card', () => {
  store.getState().show(card('import-a'));
  store.getState().show(card('import-b'));
  const untouched = store.getState().placeholders[1];
  store.getState().applyNodeChanges([
    { id: 'import-a', type: 'select', selected: true },
    {
      id: 'import-a',
      type: 'position',
      position: { x: 30, y: 40 },
      dragging: true,
    },
    // Not this store's business: sizes are set by the card, not measured.
    { id: 'import-b', type: 'dimensions', dimensions: { width: 1, height: 1 } },
  ]);
  expect(cards()[0]).toEqual({
    id: 'import-a',
    x: 30,
    y: 40,
    selected: true,
    dragging: true,
    moved: true,
  });
  // A card that did not change keeps its object, so its node does too.
  expect(store.getState().placeholders[1]).toBe(untouched);

  // The release ends the drag and keeps the position.
  store
    .getState()
    .applyNodeChanges([{ id: 'import-a', type: 'position', dragging: false }]);
  expect(cards()[0]).toMatchObject({ x: 30, y: 40, dragging: false });
});

it('selects and removes cards of one Space only', () => {
  store.getState().show(card('import-a'));
  store.getState().show(card('import-b'));
  store.getState().show(card('import-c', 'other'));
  store.getState().setAllSelected('space', true);
  expect(cards().map((item) => item.selected)).toEqual([true, true, false]);

  store.getState().setAllSelected('space', false);
  const before = store.getState().placeholders;
  store.getState().setAllSelected('space', false);
  expect(store.getState().placeholders).toBe(before);

  store
    .getState()
    .applyNodeChanges([{ id: 'import-b', type: 'select', selected: true }]);
  expect(store.getState().removeSelected('space')).toBe(1);
  expect(cards().map((item) => item.id)).toEqual(['import-a', 'import-c']);
  expect(store.getState().removeSelected('space')).toBe(0);
});
