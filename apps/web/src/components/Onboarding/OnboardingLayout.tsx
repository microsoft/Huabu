// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { CSSProperties, ReactNode } from 'react';

/**
 * The canvas dot grid, kept to the edges of the window so it frames the
 * guide without sitting behind its text.
 */
const GRID_STYLE: CSSProperties = {
  backgroundImage: 'radial-gradient(var(--canvas-grid) 1px, transparent 1.5px)',
  backgroundSize: '24px 24px',
  maskImage:
    'radial-gradient(ellipse 52% 60% at 50% 46%, transparent 62%, black 100%)',
};

interface OnboardingLayoutProps {
  /** The step strip. Its row is kept when absent, so the heading stays put. */
  stepper?: ReactNode;
  /** A quiet control in the top right corner: the language, or Close. */
  corner?: ReactNode;
  /** The step's one heading. */
  title: string;
  /** One line under the heading, only where the step needs explaining. */
  description?: string;
  /** What the step asks for: a field, a list. */
  children: ReactNode;
  /** One line under the content, such as why the step failed. */
  note?: ReactNode;
  /** The step's buttons. */
  actions: ReactNode;
}

/**
 * The full-window frame every first-run guide step is laid out in: a single
 * centred column holding the step strip, the heading, the step's content, one
 * line for a note, and its buttons. The strip's row and the note's line are
 * always reserved, so nothing moves between steps or when a message appears.
 */
export function OnboardingLayout({
  stepper,
  corner,
  title,
  description,
  children,
  note,
  actions,
}: OnboardingLayoutProps) {
  return (
    <div className="bg-bg-default relative h-full overflow-y-auto">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-70"
        style={GRID_STYLE}
      />
      {corner && <div className="absolute top-4 right-4 z-10">{corner}</div>}
      <main className="relative flex min-h-full flex-col items-center px-6 pt-12 pb-12">
        <div className="flex min-h-6 items-center">{stepper}</div>
        <h1 className="text-fg-default mt-24 text-center text-[32px] leading-10 font-semibold tracking-tight">
          {title}
        </h1>
        {description && (
          <p className="text-fg-muted mt-2 text-center text-[15px] leading-6">
            {description}
          </p>
        )}
        <div
          className={
            description ? 'mt-8 w-full max-w-120' : 'mt-10 w-full max-w-120'
          }
        >
          {children}
        </div>
        <div className="mt-3 flex min-h-6 max-w-120 items-center">{note}</div>
        <div className="mt-3 flex items-center gap-3">{actions}</div>
      </main>
    </div>
  );
}
