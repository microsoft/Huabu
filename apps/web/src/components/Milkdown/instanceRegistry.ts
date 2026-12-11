// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { MilkdownInstance } from './createMilkdown';

/**
 * The editor behind each rendered document, by the element it is mounted in.
 * A document shown read-only on the Canvas has no React owner that code
 * outside it can ask; a gesture over it finds its editor here, so a passage
 * pointed at is quoted by the same editor a selection of it would be.
 */
const instances = new WeakMap<Element, MilkdownInstance>();

/** Marks the mount element of a document whose editor is ready. */
export const MILKDOWN_READY_ATTRIBUTE = 'data-search-source-ready';

export function registerMilkdownInstance(
  root: Element,
  instance: MilkdownInstance,
): () => void {
  instances.set(root, instance);
  return () => {
    if (instances.get(root) === instance) instances.delete(root);
  };
}

/** The editor of the one document rendered inside `element`, or null. */
export function milkdownInstanceIn(element: Element): MilkdownInstance | null {
  const root = element.querySelector(`[${MILKDOWN_READY_ATTRIBUTE}]`);
  return (root && instances.get(root)) ?? null;
}
