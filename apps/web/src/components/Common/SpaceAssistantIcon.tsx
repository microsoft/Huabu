// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Sparkles } from 'lucide-react';

/**
 * The Space Assistant's icon. One place, so the menu row and the button that
 * names the assistant show the same one.
 */
export function SpaceAssistantIcon({ size = 16 }: { size?: number }) {
  return <Sparkles size={size} aria-hidden />;
}
