// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getNodeContent } from '@/api/canvas';

import { buildSpaceNodeChatAttachment } from './crossSpaceAttachment';

import type { Node } from '@xyflow/react';

vi.mock('@/api/canvas', () => ({ getNodeContent: vi.fn() }));
vi.mock('@/api/artifact', () => ({
  resolveArtifactUrl: (src: string, canvasId: string) => `${canvasId}/${src}`,
}));
vi.mock('@/store/spaceDocumentStore', () => ({
  getSpaceSnapshot: () => ({ title: 'Source Space' }),
}));
vi.mock('@/store/workspaceStore', () => ({
  useWorkspaceStore: { getState: () => ({ spaceTitles: {} }) },
}));

const pdf: Node = {
  id: 'pdf-1',
  type: 'pdf',
  position: { x: 0, y: 0 },
  data: { label: 'Paper', src: 'paper.pdf' },
};

describe('buildSpaceNodeChatAttachment', () => {
  beforeEach(() => vi.mocked(getNodeContent).mockReset());

  it('loads omitted PDF text from the source Space before returning a self-contained attachment', async () => {
    vi.mocked(getNodeContent).mockResolvedValue({
      nodeId: pdf.id,
      type: 'pdf',
      label: 'Paper',
      content: 'Extracted source PDF text',
      rev: 'revision',
    });

    await expect(
      buildSpaceNodeChatAttachment(pdf, 'source', 'target'),
    ).resolves.toEqual({
      type: 'pdf',
      source: 'selection',
      originCanvasId: 'source',
      originNodeId: pdf.id,
      label: 'Paper (Source Space)',
      url: 'source/paper.pdf',
      content: 'Extracted source PDF text',
    });
    expect(getNodeContent).toHaveBeenCalledExactlyOnceWith('source', pdf.id);
  });

  it('preserves same-Space lightweight references without fetching PDF text', async () => {
    await expect(
      buildSpaceNodeChatAttachment(pdf, 'source', 'source'),
    ).resolves.toEqual({
      type: 'text',
      source: 'selection',
      originNodeId: pdf.id,
      label: 'Paper',
    });
    expect(getNodeContent).not.toHaveBeenCalled();
  });

  it('reuses PDF text already loaded on the node', async () => {
    const attachment = await buildSpaceNodeChatAttachment(
      { ...pdf, data: { ...pdf.data, content: 'Loaded text' } },
      'source',
      'target',
    );
    expect(attachment.content).toBe('Loaded text');
    expect(getNodeContent).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { content: '', contentMissing: false },
    { content: 'stale', contentMissing: true },
  ])(
    'rejects unavailable PDF text instead of attaching only a URL (%j)',
    async (result) => {
      vi.mocked(getNodeContent).mockResolvedValue(
        result as Awaited<ReturnType<typeof getNodeContent>>,
      );
      await expect(
        buildSpaceNodeChatAttachment(pdf, 'source', 'target'),
      ).rejects.toThrow('Failed to load PDF text for "Paper".');
    },
  );
});
