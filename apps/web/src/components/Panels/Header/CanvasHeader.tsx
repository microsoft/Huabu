// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import {
  AppWindow,
  FolderTree,
  LayoutGrid,
  PanelLeft,
  PanelLeftClose,
} from 'lucide-react';
import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';

import {
  SpaceNavigation,
  SpaceReturnButton,
} from '@/components/Space/SpaceNavigation';
import useCanvasStore from '@/store/canvasStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { parseSpaceRoute, type SpaceView } from '@/utils/spaceRoute';

import { AppMenu } from './AppMenu.tsx';
import { CanvasMenu } from './CanvasMenu.tsx';
import { Button } from '../../Common/Button';

interface CanvasHeaderProps {
  children?: React.ReactNode;
  /**
   * When true, the header switches to a detached "floating" card variant
   * (used when MainLayout's left panel is collapsed). The full header
   * content is still rendered — only the chrome differs.
   */
  isCollapsed?: boolean;
  /**
   * Toggles the left panel. Injected by MainLayout so the collapse control
   * can live inside the header instead of the panel body.
   */
  onToggle?: () => void;
  /**
   * Uses a smaller logo (`h-5 w-5`) suited for in-canvas use. The default
   * (`h-8 w-8`) is used on standalone pages such as the canvas list.
   */
  compact?: boolean;
  vertical?: boolean;
  /** Full-width mobile top bar used by Studio on `< 768px` viewports. */
  mobileBar?: boolean;
  spaceView?: SpaceView;
  onSwitchSpaceView?: (view: SpaceView) => void;
}

/**
 * Header variant used inside the canvas editor. Lives at the top of the left
 * column when the layers panel is expanded; switches to a floating card that
 * overlays the canvas when the layers panel is collapsed.
 */
export const CanvasHeader: React.FC<CanvasHeaderProps> = ({
  children,
  isCollapsed,
  onToggle,
  compact = false,
  vertical = false,
  mobileBar = false,
  spaceView,
  onSwitchSpaceView,
}) => {
  const { t } = useTranslation();
  const location = useLocation();
  const routeCanvasId = parseSpaceRoute(location.pathname)?.canvasId ?? '';
  const storeCanvasId = useCanvasStore((s) => s.canvasId);
  const workspaceName = useWorkspaceStore((s) => s.workspaceName);
  const headerRef = useRef<HTMLElement>(null);
  const widthBoundaryRef = useRef<HTMLSpanElement>(null);
  const hasBoundSpace = Boolean(
    routeCanvasId
      ? storeCanvasId === routeCanvasId
      : Boolean(storeCanvasId && spaceView !== 'studio'),
  );
  const nextSpaceView: SpaceView | undefined =
    spaceView === 'studio'
      ? 'canvas'
      : spaceView === 'canvas' && (vertical || mobileBar)
        ? 'studio'
        : undefined;

  return (
    <header
      ref={headerRef}
      data-canvas-header
      className={clsx(
        'bg-surface relative flex items-center overflow-hidden',
        vertical
          ? 'border-edge-default h-full w-12 flex-col gap-1 border-r px-2 py-2'
          : mobileBar
            ? 'border-edge-default h-11 w-full gap-1 border-b px-2'
            : compact
              ? 'gap-0.5'
              : 'gap-1',
        !vertical &&
          !mobileBar &&
          (isCollapsed
            ? 'shadow-bottom h-10 max-w-[min(36rem,calc(100vw-7rem))] rounded-lg border-0 px-2'
            : compact
              ? 'border-edge-default h-11 border-r px-3'
              : 'border-edge-default h-12 border-r px-3 py-1'),
      )}
    >
      {/* Keep the width budget independent of the currently visible crumbs. */}
      {isCollapsed && !vertical && !mobileBar && (
        <span
          ref={widthBoundaryRef}
          aria-hidden
          className="pointer-events-none invisible absolute h-0 w-screen"
          style={{ maxWidth: 'inherit' }}
        />
      )}
      {mobileBar && onToggle && (
        <Button
          variant="outline"
          size="sm"
          data-testid="mobile-studio-drawer-toggle"
          aria-expanded={!isCollapsed}
          className="text-fg-default shrink-0 gap-1 px-2 py-1 font-medium"
          tooltipWrapperClassName="inline-flex shrink-0"
          tooltipPlacement="bottom"
          onClick={onToggle}
          title={isCollapsed ? t('studio.browseTopics') : t('layers.collapse')}
          aria-label={
            isCollapsed ? t('studio.browseTopics') : t('layers.collapsePanel')
          }
        >
          {isCollapsed ? (
            <FolderTree className="h-3.5! w-3.5! shrink-0" />
          ) : (
            <PanelLeftClose className="h-3.5! w-3.5! shrink-0" />
          )}
          <span>{t('topics.title')}</span>
        </Button>
      )}
      {!vertical && (
        <>
          <AppMenu
            compact={compact}
            logoClassName={compact ? 'h-5 w-5' : undefined}
            triggerClassName={compact ? 'h-6 w-6 p-0' : undefined}
          />

          <div
            className={clsx(
              'min-w-0',
              isCollapsed && !mobileBar ? 'shrink' : 'flex-1',
            )}
          >
            {children ??
              (spaceView === 'studio' && !hasBoundSpace ? (
                <span className="text-fg-default block truncate px-1.5 text-[15px] font-medium">
                  {workspaceName || t('studio.title')}
                </span>
              ) : (
                <SpaceNavigation
                  widthBoundary={
                    isCollapsed && !mobileBar ? widthBoundaryRef : headerRef
                  }
                >
                  <CanvasMenu
                    spaceView={spaceView}
                    onSwitchSpaceView={onSwitchSpaceView}
                  />
                </SpaceNavigation>
              ))}
          </div>
        </>
      )}

      <div
        className={clsx(
          'flex shrink-0 items-center gap-1 empty:hidden',
          vertical ? 'flex-col' : 'ml-1',
          !vertical && !mobileBar && !isCollapsed && '-mr-1',
        )}
      >
        {!vertical && <SpaceReturnButton />}
        {onSwitchSpaceView && nextSpaceView && (
          <Button
            variant="ghost"
            iconOnly
            size={vertical ? 'md' : 'sm'}
            data-testid="switch-space-view"
            className="text-fg-subtle enabled:hover:text-fg-default"
            tooltipWrapperClassName="inline-flex shrink-0"
            onClick={() => onSwitchSpaceView(nextSpaceView)}
            title={t(
              nextSpaceView === 'studio'
                ? 'studio.switchToStudio'
                : 'studio.switchToCanvas',
            )}
            aria-label={t(
              nextSpaceView === 'studio'
                ? 'studio.switchToStudio'
                : 'studio.switchToCanvas',
            )}
          >
            {nextSpaceView === 'studio' ? (
              <AppWindow className="h-4! w-4!" />
            ) : (
              <LayoutGrid className="h-4! w-4!" />
            )}
          </Button>
        )}
        {!mobileBar && onToggle && (
          <Button
            variant="ghost"
            iconOnly
            size={vertical ? 'md' : 'sm'}
            className="text-fg-subtle enabled:hover:text-fg-default"
            tooltipWrapperClassName="inline-flex shrink-0"
            onClick={onToggle}
            title={isCollapsed ? t('layers.show') : t('layers.collapse')}
            aria-label={
              isCollapsed ? t('layers.showPanel') : t('layers.collapsePanel')
            }
          >
            {isCollapsed ? (
              <PanelLeft className="h-4! w-4!" />
            ) : (
              <PanelLeftClose className="h-4! w-4!" />
            )}
          </Button>
        )}
      </div>
    </header>
  );
};
