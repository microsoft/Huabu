// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Route } from 'lucide-react';

/**
 * The Space Assistant's icon: a path between two points, for a message that is
 * routed to whichever Agent should take it. One place, so the menu row and the
 * button that names the assistant show the same one.
 */
export function SpaceAssistantIcon({ size = 16 }: { size?: number }) {
  return <Route size={size} aria-hidden />;
}
