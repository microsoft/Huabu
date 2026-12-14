// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Permanent Canvas-wide search field above the Layers filters.
 * Mounting or manually expanding Layers never steals focus; explicit
 * Cmd/Ctrl+F requests focus after the panel becomes interactive.
 * Escape clears the search and returns focus to Canvas without hiding
 * the field. Scope transfers retain the query and restart search.
 * Collapse retains the session; changing its owning Space/Workspace
 * or unmounting closes the scope and cancels pending requests.
 */

import { Loader2, Search, X } from 'lucide-react';
import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { formatShortcutById, getShortcutKeys } from '../../../config/shortcuts';
import useCanvasStore from '../../../store/canvasStore';
import { usePanelStore } from '../../../store/panelStore';
import { useSearchStore, type SearchScope } from '../../../store/searchStore';
import { useWorkspaceStore } from '../../../store/workspaceStore';
import { isMac, shortcutTokens } from '../../../utils/platform';
import { Button } from '../../Common/Button';
import { cn } from '../../Common/cn';
import { TextInput } from '../../Common/TextInput';

interface CanvasSearchInputProps {
  inputRef?: React.RefObject<HTMLInputElement>;
  isActive?: boolean;
  closeOnUnmount?: boolean;
  /** When set (Studio Workspace Topics), searches across all listed Workspace Spaces. */
  workspaceCanvasIds?: readonly string[];
}

const searchShortcutKeys = getShortcutKeys('search.open');
if (!searchShortcutKeys)
  throw new Error('Missing search.open shortcut definition');
const searchShortcutTokens = shortcutTokens(searchShortcutKeys);

function ensureSearchScope(nextScope: SearchScope): void {
  const s = useSearchStore.getState();
  if (nextScope.kind === 'canvas') {
    if (s.scope?.kind === 'canvas' && s.scope.canvasId === nextScope.canvasId) {
      return;
    }
  } else if (s.scope?.kind === 'workspace') {
    const nextIds = new Set(nextScope.canvasIds);
    if (
      s.scope.canvasIds.length === nextScope.canvasIds.length &&
      s.scope.canvasIds.every((id) => nextIds.has(id))
    ) {
      return;
    }
  }

  const query = s.query;
  s.open(nextScope);
  if (query.length > 0) s.setQuery(query);
}

export function ensureCanvasSearchScope(canvasId: string | null): void {
  if (!canvasId) return;
  ensureSearchScope({ kind: 'canvas', canvasId });
}

export function ensureWorkspaceSearchScope(canvasIds: readonly string[]): void {
  ensureSearchScope({ kind: 'workspace', canvasIds });
}

export const CanvasSearchInput = ({
  inputRef: externalRef,
  isActive = true,
  closeOnUnmount = true,
  workspaceCanvasIds,
}: CanvasSearchInputProps): React.JSX.Element => {
  const { t } = useTranslation();
  const localRef = useRef<HTMLInputElement>(null);
  const inputRef = externalRef ?? localRef;

  const canvasId = useCanvasStore((s) => s.canvasId);
  const workspaceId = useWorkspaceStore((s) => s.workspaceId);
  const query = useSearchStore((s) => s.query);
  const isStreaming = useSearchStore((s) => s.isStreaming);
  const results = useSearchStore((s) => s.results);
  const scope = useSearchStore((s) => s.scope);
  const error = useSearchStore((s) => s.error);
  const setQuery = useSearchStore((s) => s.setQuery);
  const close = useSearchStore((s) => s.close);
  const isLeftCollapsed = usePanelStore((s) => s.isLeftCollapsed);
  const focusRequest = usePanelStore((s) => s.focusCanvasSearchRequest);

  // The permanent Layers field owns cleanup even while another tab is active.
  useEffect(() => {
    const currentScope = useSearchStore.getState().scope;
    if (currentScope?.kind === 'canvas' && currentScope.canvasId !== canvasId) {
      close();
    }
  }, [canvasId, close]);

  useEffect(() => {
    // Earlier passive effects may have already closed or transferred the session.
    if (!isActive || !useSearchStore.getState().scope) return;
    if (workspaceCanvasIds !== undefined) {
      ensureWorkspaceSearchScope(workspaceCanvasIds);
      return;
    }
    if (canvasId) ensureCanvasSearchScope(canvasId);
    else close();
  }, [isActive, scope, canvasId, close, workspaceCanvasIds]);

  useEffect(() => {
    if (!isActive || focusRequest === null || isLeftCollapsed) return;
    const input = inputRef.current;
    if (!input || input.closest('.hidden')) return;
    if (workspaceCanvasIds !== undefined) {
      ensureWorkspaceSearchScope(workspaceCanvasIds);
    } else {
      ensureCanvasSearchScope(canvasId);
    }
    input.focus({ preventScroll: true });
    input.select();
    usePanelStore.setState({ focusCanvasSearchRequest: null });
  }, [
    isActive,
    focusRequest,
    isLeftCollapsed,
    inputRef,
    workspaceCanvasIds,
    canvasId,
  ]);

  useEffect(() => {
    if (!closeOnUnmount) return;
    return () => {
      useSearchStore.getState().close();
    };
  }, [closeOnUnmount, workspaceId]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (workspaceCanvasIds !== undefined) {
        ensureWorkspaceSearchScope(workspaceCanvasIds);
      } else {
        ensureCanvasSearchScope(canvasId);
      }
      setQuery(e.target.value);
    },
    [canvasId, setQuery, workspaceCanvasIds],
  );

  const handleClear = useCallback(() => {
    close();
    inputRef.current?.focus({ preventScroll: true });
  }, [close, inputRef]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        const root =
          document.querySelector<HTMLElement>('[data-canvas-root]') ??
          document.querySelector<HTMLElement>('[data-center-editor]') ??
          document.querySelector<HTMLElement>(
            '[data-canvas-panel="right"]:not([data-collapsed])',
          );
        root?.focus({ preventScroll: true });
      }
    },
    [close],
  );

  // The "count" badge mirrors the centred overlay's UX: while the
  // request is streaming we show the live count next to a spinner;
  // once `isStreaming` flips false the spinner disappears but the
  // final count stays visible. Hidden when there's nothing to
  // count (empty query / no results yet) so the chrome stays
  // minimal in the dormant state.
  const showCount = query.length > 0 && results.length > 0;

  return (
    <div
      className={cn(
        'bg-bg-default focus-within:bg-surface flex h-8 items-center gap-2 rounded-md border px-2 transition-colors',
        error
          ? 'border-danger'
          : 'border-edge-default focus-within:border-info',
      )}
    >
      <Search size={14} className="text-fg-subtle shrink-0" />
      <TextInput
        ref={inputRef}
        type="text"
        name="canvas-search"
        autoComplete="off"
        value={query}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        placeholder={t('layers.searchPlaceholder')}
        spellCheck={false}
        className="placeholder:text-fg-muted min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 py-1 text-sm font-normal placeholder:text-xs focus:ring-0 max-md:text-base"
        data-canvas-search-input="true"
        data-search-scope="canvas"
        aria-label={t('layers.searchAria')}
        aria-invalid={!!error}
      />
      {isStreaming && (
        <Loader2
          size={12}
          className="text-fg-subtle shrink-0 animate-spin"
          aria-label={t('search.searching')}
        />
      )}
      {showCount && (
        <span className="text-fg-subtle shrink-0 text-xs font-normal tabular-nums">
          {results.length}
        </span>
      )}
      {query.length === 0 && (
        <kbd className="bg-bg-default text-fg-subtle inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-xs font-normal">
          {isMac
            ? searchShortcutTokens.map((token, index) => (
                <span key={`${index}-${token}`}>{token}</span>
              ))
            : formatShortcutById('search.open')}
        </kbd>
      )}
      {query.length > 0 && (
        <Button
          variant="ghost"
          iconOnly
          size="sm"
          title={`${t('search.clear')} (${formatShortcutById('search.close')})`}
          onClick={handleClear}
          className="p-0.5! [&_svg]:h-3 [&_svg]:w-3"
        >
          <X size={12} />
        </Button>
      )}
    </div>
  );
};
