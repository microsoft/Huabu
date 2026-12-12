// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import { getElectronBridge } from '@/hooks/useElectron';
import {
  readApplicationPreference,
  writeApplicationPreference,
} from '@/utils/desktopStorage';

/**
 * The first-run guide: whether it is showing, and which step.
 *
 * Whether the guide has been gone through is remembered on this machine, as
 * the application preference `huabu.onboarding.v1` (the desktop app's
 * preferences, or `localStorage` in a browser). The Server keeps none of it.
 *
 * - No record and no Workspace: a new install. The guide starts.
 * - No record but a Workspace is already open: someone who used Huabu before
 *   the guide existed. The record is written at once and nothing is shown.
 * - A record: nothing is shown. Help can open the guide again, which then
 *   starts over without forgetting the record.
 *
 * A desktop Space tab never shows the guide and never writes the record; its
 * Home view does.
 */

const RECORD_KEY = 'huabu.onboarding.v1';

/** How the guide ended: every step done, or the Agent step left for later. */
export type OnboardingOutcome = 'completed' | 'skipped';

/** The guide's steps, in order. */
export const ONBOARDING_STEPS = ['homeFolder', 'agent'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

function hasRecord(): boolean {
  try {
    return readApplicationPreference(RECORD_KEY) !== null;
  } catch (error) {
    // Preferences that cannot be read must not put the guide in front of
    // someone who may have finished it.
    console.error('[onboarding] Could not read the guide record:', error);
    return true;
  }
}

function writeRecord(outcome: OnboardingOutcome): void {
  try {
    writeApplicationPreference(
      RECORD_KEY,
      JSON.stringify({ completedAt: new Date().toISOString(), outcome }),
    );
  } catch (error) {
    // The guide then shows again on the next launch, which is recoverable.
    console.error('[onboarding] Could not save the guide record:', error);
  }
}

interface OnboardingState {
  /**
   * `pending` until the Workspace is known; `guide` while the guide is in
   * front of the app; `done` otherwise.
   */
  phase: 'pending' | 'guide' | 'done';
  step: OnboardingStep;
  /** Opened again from Help, over a Workspace that is already open. */
  reopened: boolean;
  /** Decide, once the Workspace is known, whether the guide starts. */
  begin: (workspaceReady: boolean) => void;
  /** Move to a step: forward when one is finished, or back from the strip. */
  goTo: (step: OnboardingStep) => void;
  /** End the guide and remember how it ended. */
  finish: (outcome: OnboardingOutcome) => void;
  /** Open the guide again from its first step. */
  reopen: () => void;
  /** Leave a reopened guide as it was found. */
  close: () => void;
}

export const useOnboardingStore = create<OnboardingState>((set, get) => ({
  phase: 'pending',
  step: 'homeFolder',
  reopened: false,
  begin: (workspaceReady) => {
    if (get().phase !== 'pending') return;
    if (getElectronBridge()?.tabs?.context.role === 'space' || hasRecord()) {
      set({ phase: 'done' });
      return;
    }
    if (workspaceReady) {
      writeRecord('completed');
      set({ phase: 'done' });
      return;
    }
    set({ phase: 'guide', step: 'homeFolder', reopened: false });
  },
  goTo: (step) => set({ step }),
  finish: (outcome) => {
    writeRecord(outcome);
    set({ phase: 'done', reopened: false });
  },
  reopen: () => set({ phase: 'guide', step: 'homeFolder', reopened: true }),
  close: () => {
    if (get().reopened) set({ phase: 'done', reopened: false });
  },
}));
