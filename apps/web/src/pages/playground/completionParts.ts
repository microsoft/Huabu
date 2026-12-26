// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { AssistantPart } from '@huabu/shared';

export function completionParts(
  scenario: string,
  appended: boolean,
): AssistantPart[] {
  const parts: AssistantPart[] = [];
  const complex = scenario.startsWith('complex');
  if (complex) {
    parts.push({
      kind: 'tool',
      toolCallId: 'read',
      title: 'Read source',
      variant: 'generic',
      toolKind: 'read',
      status: 'completed',
      locations: [],
      content: [],
    });
  }
  const text = Array.from({ length: appended ? 112 : 100 }, (_, i) =>
    complex && i % 10 === 0
      ? `\`\`\`ts\nconst value = ${i};\n\`\`\``
      : `Reading marker ${i}: keep this paragraph in view.`,
  ).join('\n\n');
  parts.push({ kind: 'text', text });
  return parts;
}
