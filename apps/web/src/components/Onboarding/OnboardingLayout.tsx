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
  /** The step's one heading. */
  title: string;
  /** What the step asks for: a field, a list. */
  children: ReactNode;
  /** One line under the content, such as why the step failed. */
  note?: ReactNode;
  /** The step's buttons. */
  actions: ReactNode;
}

/**
 * The full-window frame every first-run guide step is laid out in: a single
 * centred column holding the heading, the step's content, one line for a
 * note, and its buttons. The note's line is always reserved, so the buttons
 * do not move when a message appears.
 */
export function OnboardingLayout({
  title,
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
      <main className="relative flex min-h-full flex-col items-center px-6 pt-[max(3rem,22dvh)] pb-12">
        <h1 className="text-fg-default text-center text-[32px] leading-10 font-semibold tracking-tight">
          {title}
        </h1>
        <div className="mt-10 w-full max-w-120">{children}</div>
        <div className="mt-3 flex min-h-6 max-w-120 items-center">{note}</div>
        <div className="mt-3 flex items-center gap-3">{actions}</div>
      </main>
    </div>
  );
}
