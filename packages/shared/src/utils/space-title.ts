// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The title the Server gives a Space created without one. Later unnamed
 * Spaces of a Workspace take it with a number: "Untitled (1)", ... .
 */
export const DEFAULT_SPACE_TITLE = 'Untitled';

/**
 * Every title a Space may be created with when the person gives none: the
 * Server's, and the ones the web app sends in the language it is shown in
 * (`canvasList.untitled`). A repeated one is stored with a number after it.
 */
const DEFAULT_SPACE_TITLES: readonly string[] = [
  DEFAULT_SPACE_TITLE,
  '未命名',
  'Без названия',
];

const NUMBERED = / \(\d+\)$/;

/**
 * Whether a Space title is no name the person chose: empty, or a default
 * a Space is created with. A surface that names a Space to say where
 * something happened leaves such a title out.
 */
export function isDefaultSpaceTitle(title: string | null | undefined): boolean {
  const text = title?.trim() ?? '';
  return (
    text === '' || DEFAULT_SPACE_TITLES.includes(text.replace(NUMBERED, ''))
  );
}
