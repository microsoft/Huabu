// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openPreviewNode: vi.fn(() => 'tab-1'),
  requestChatOpen: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@/components/Common/Toast', () => ({ toast: mocks.toast }));
vi.mock('@/store/previewWorkspace/actions', () => ({
  openPreviewNode: mocks.openPreviewNode,
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

import { openNodePreview } from './activateNodeTarget';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openPreviewNode.mockReturnValue('tab-1');
  usePreviewWorkspaceStore.setState({ requestChatOpen: mocks.requestChatOpen });
});

describe('openNodePreview', () => {
  it('opens a permanent tab by default, as a deep link does', () => {
    expect(openNodePreview({ id: 'n', type: 'note', data: {} })).toBe(true);
    expect(mocks.openPreviewNode).toHaveBeenCalledWith('n', {
      transient: false,
    });
  });

  it('passes through what a list row asks for', () => {
    openNodePreview(
      { id: 'n', type: 'note', data: {} },
      { transient: true, preserveFocus: true, markReadIntent: false },
    );
    expect(mocks.openPreviewNode).toHaveBeenCalledWith('n', {
      transient: true,
      markReadIntent: false,
      preserveFocus: true,
    });
  });

  it('opens a Question only when it has a conversation, and scrolls it to the end', () => {
    expect(
      openNodePreview(
        { id: 'q', type: 'question', data: { threadId: 'thread-1' } },
        { userInitiated: true },
      ),
    ).toBe(true);
    expect(mocks.openPreviewNode).toHaveBeenCalledWith('q', {
      transient: false,
      userInitiated: true,
    });
    expect(mocks.requestChatOpen).toHaveBeenCalledWith('tab-1', 'bottom');

    mocks.openPreviewNode.mockClear();
    expect(openNodePreview({ id: 'q2', type: 'question', data: {} })).toBe(
      false,
    );
    expect(mocks.openPreviewNode).not.toHaveBeenCalled();
  });

  it('does not tell a user-initiated Agent choice apart for other nodes', () => {
    openNodePreview(
      { id: 'n', type: 'note', data: {} },
      { userInitiated: true },
    );
    expect(mocks.openPreviewNode).toHaveBeenCalledWith('n', {
      transient: false,
    });
  });

  it('says so when there is nothing to open, unless the caller does', () => {
    expect(openNodePreview({ id: 'f', type: 'frame', data: {} })).toBe(false);
    expect(mocks.toast).toHaveBeenCalledOnce();

    mocks.toast.mockClear();
    expect(
      openNodePreview({ id: 'f', type: 'frame', data: {} }, { notify: false }),
    ).toBe(false);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
