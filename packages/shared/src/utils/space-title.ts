// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The title a Space is created with when the person gives none. Later
 * unnamed Spaces of a Workspace take it with a number: "Untitled (1)", ... .
 */
export const DEFAULT_SPACE_TITLE = 'Untitled';

const DEFAULT_SPACE_TITLE_PATTERN = new RegExp(
  `^${DEFAULT_SPACE_TITLE}( \\(\\d+\\))?$`,
);

/**
 * Whether a Space title is no name the person chose: empty, or the default
 * a Space is created with. A surface that names a Space to say where
 * something happened leaves such a title out.
 */
export function isDefaultSpaceTitle(title: string | null | undefined): boolean {
  const text = title?.trim() ?? '';
  return text === '' || DEFAULT_SPACE_TITLE_PATTERN.test(text);
}
