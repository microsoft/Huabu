// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useState } from 'react';

import { queryWorkspaceActiveAgents } from '@/api/spaceCard';
import { useWorkspaceStore } from '@/store/workspaceStore';

import type { WorkspaceActiveAgentSpace } from '@huabu/shared';

const POLL_INTERVAL_MS = 5_000;

/**
 * Poll active/attention-needing Agent conversations across writable Spaces in
 * the active Workspace while the Topics sidebar is mounted and visible.
 */
export function useWorkspaceActiveAgents(
  excludeCanvasId: string | undefined,
  enabled: boolean,
): WorkspaceActiveAgentSpace[] {
  const workspaceId = useWorkspaceStore((s) => s.workspaceId);
  const isReady = useWorkspaceStore((s) => s.isReady);
  const isSyncing = useWorkspaceStore((s) => s.isSyncing);
  const [spaces, setSpaces] = useState<WorkspaceActiveAgentSpace[]>([]);

  useEffect(() => {
    setSpaces([]);
  }, [workspaceId, excludeCanvasId]);

  useEffect(() => {
    if (!enabled || !isReady || isSyncing) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let disposed = false;

    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (!disposed && !document.hidden) {
        timer = setTimeout(() => void refresh(), delay);
      }
    };

    const refresh = async () => {
      if (disposed || document.hidden) return;
      const ws = useWorkspaceStore.getState();
      if (!ws.isReady || ws.isSyncing) return;

      controller?.abort();
      const request = new AbortController();
      controller = request;

      try {
        const response = await queryWorkspaceActiveAgents(
          excludeCanvasId,
          request.signal,
        );
        if (disposed || request.signal.aborted) return;
        setSpaces((prev) =>
          JSON.stringify(prev) === JSON.stringify(response.spaces)
            ? prev
            : response.spaces,
        );
        const current = useWorkspaceStore.getState();
        if (current.workspaceId === workspaceId && !current.isSyncing) {
          for (const entry of response.spaces) {
            if (current.spaceTitles[entry.canvasId] !== entry.title) {
              current.setSpaceTitle(entry.canvasId, entry.title);
            }
          }
        }
      } catch (error) {
        if (request.signal.aborted || disposed) return;
        console.error('Workspace active agents refresh failed', error);
      } finally {
        if (controller === request) {
          controller = undefined;
          schedule(POLL_INTERVAL_MS);
        }
      }
    };

    const handleVisibilityOrFocus = () => {
      controller?.abort();
      controller = undefined;
      clearTimeout(timer);
      if (!document.hidden) {
        void refresh();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    void refresh();

    return () => {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [enabled, excludeCanvasId, isReady, isSyncing, workspaceId]);

  return enabled ? spaces : [];
}
