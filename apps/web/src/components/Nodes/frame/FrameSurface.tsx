// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore } from '@xyflow/react';
import { forwardRef } from 'react';

import { cn } from '@/components/Common/cn';

import { FRAME_DESIGN_CONFIG, frameSurfaceStyle } from './frameDesign';
import { useFrameRegionVisible } from './FrameZoomContext';
import { useFrameBackground } from './useFrameBackground';
import { isWhiteAccent } from '../design/accentTokens';
import { CardOutline } from '../design/CardOutline';
import { canvasRadius } from '../design/nodeDesign';

import type { ComponentPropsWithoutRef } from 'react';

export interface FrameSurfaceProps extends ComponentPropsWithoutRef<'div'> {
  accent: string | null;
  borderRadius?: number;
}

/**
 * Store-free Frame shell shared by the canvas node and visual playgrounds.
 */
export const FrameSurface = forwardRef<HTMLDivElement, FrameSurfaceProps>(
  ({ accent, borderRadius, className, style, ...props }, ref) => {
    const resolvedBorderRadius =
      borderRadius ?? FRAME_DESIGN_CONFIG.tiers[1].borderRadius;

    return (
      <div
        ref={ref}
        className={cn('bg-surface', className)}
        style={{
          ...frameSurfaceStyle(accent),
          borderRadius: resolvedBorderRadius,
          ...style,
        }}
        {...props}
      />
    );
  },
);

FrameSurface.displayName = 'FrameSurface';

// Keep zoom updates local to the shell, not the editable Frame or its children.
export const CanvasFrameSurface = forwardRef<
  HTMLDivElement,
  FrameSurfaceProps & { frameId: string }
>(
  (
    {
      frameId,
      borderRadius = FRAME_DESIGN_CONFIG.tiers[1].borderRadius,
      ...props
    },
    ref,
  ) => {
    const overview = useFrameRegionVisible(frameId);
    const backgroundColor = useFrameBackground(frameId, props.accent);
    const radius = useStore((state) =>
      canvasRadius(borderRadius, state.transform[2]),
    );
    return (
      <FrameSurface
        ref={ref}
        {...props}
        borderRadius={radius}
        style={{ backgroundColor, ...props.style }}
      >
        {props.children}
        {!overview &&
          isWhiteAccent(
            props.accent || FRAME_DESIGN_CONFIG.appearance.defaultAccent,
          ) && <CardOutline radius={radius} />}
      </FrameSurface>
    );
  },
);
CanvasFrameSurface.displayName = 'CanvasFrameSurface';
