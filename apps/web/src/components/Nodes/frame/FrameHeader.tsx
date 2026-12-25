// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { BookOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';

import { FRAME_DESIGN_CONFIG } from './frameDesign';
import { getFrameAccentMarkerColor } from './frameHeaderMetrics';
import { InstructionFrameBadge } from './InstructionFrameBadge';

import type { FrameHeaderMetrics } from './frameHeaderMetrics';
import type { SpaceInstructionFrameKind } from '@huabu/shared';
import type { ReactNode } from 'react';

export function FrameHeader({
  metrics,
  accent,
  instructionKind,
  directAgentCount = 0,
  onOpenIntro,
  children,
}: {
  metrics: FrameHeaderMetrics;
  accent: string | null;
  instructionKind?: SpaceInstructionFrameKind | null;
  directAgentCount?: number;
  onOpenIntro?: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="pointer-events-none absolute z-10 flex min-w-0 items-center"
      style={{
        left: metrics.left,
        top: metrics.top,
        height: metrics.height,
        maxWidth: metrics.maxWidth,
        gap: Math.max(
          FRAME_DESIGN_CONFIG.header.minGap,
          metrics.height * FRAME_DESIGN_CONFIG.header.gapRatio,
        ),
        fontSize: metrics.fontSize,
      }}
    >
      <span
        aria-hidden="true"
        className="shrink-0 rounded-full"
        style={{
          width: metrics.height * FRAME_DESIGN_CONFIG.header.markerSizeRatio,
          height: metrics.height * FRAME_DESIGN_CONFIG.header.markerSizeRatio,
          backgroundColor: getFrameAccentMarkerColor(accent),
        }}
      />
      <div className="relative inline-grid min-w-0 shrink items-center">
        {children}
      </div>
      {onOpenIntro && (
        <Button
          variant="ghost"
          iconOnly
          className="nodrag pointer-events-auto shrink-0"
          title={t('node.frameIntro')}
          onClick={onOpenIntro}
          style={{ width: metrics.height, height: metrics.height, padding: 0 }}
        >
          <BookOpen
            style={{ width: metrics.fontSize, height: metrics.fontSize }}
          />
        </Button>
      )}
      {instructionKind ? (
        <InstructionFrameBadge
          kind={instructionKind}
          directAgentCount={directAgentCount}
          titleFontSize={metrics.fontSize}
        />
      ) : null}
    </div>
  );
}
