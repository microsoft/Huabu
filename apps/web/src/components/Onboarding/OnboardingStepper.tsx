// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Check } from 'lucide-react';
import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '../Common/Button';
import { cn } from '../Common/cn';

interface OnboardingStepperProps {
  /** Each step's name, in order. */
  steps: readonly string[];
  /** Index of the step being shown. */
  current: number;
  /** Go back to a finished step. Steps ahead cannot be jumped to. */
  onSelect: (index: number) => void;
}

/**
 * The guide's step strip, small enough to sit above the heading without
 * competing with it: a numbered dot and a name per step, joined by a line. A finished step shows a tick and is a button back to it, which is how
 * the guide goes back; it has no Back button.
 */
export function OnboardingStepper({
  steps,
  current,
  onSelect,
}: OnboardingStepperProps) {
  const { t } = useTranslation();
  return (
    <ol aria-label={t('onboarding.steps')} className="flex items-center gap-2">
      {steps.map((name, index) => {
        const done = index < current;
        const face = (
          <>
            <span
              aria-hidden
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold',
                done
                  ? 'bg-success-fg text-fg-inverse'
                  : index === current
                    ? 'bg-inverse text-fg-inverse'
                    : 'border-edge-default bg-surface text-fg-subtle border',
              )}
            >
              {done ? <Check size={12} strokeWidth={2.5} /> : index + 1}
            </span>
            <span
              className={cn(
                'text-xs',
                index === current
                  ? 'text-fg-default font-medium'
                  : 'text-fg-muted',
              )}
            >
              {name}
            </span>
          </>
        );
        return (
          <Fragment key={name}>
            {index > 0 && (
              <li
                aria-hidden
                className={cn(
                  'h-px w-5',
                  index <= current ? 'bg-fg-subtle' : 'bg-edge-default',
                )}
              />
            )}
            <li aria-current={index === current ? 'step' : undefined}>
              {done ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="-mx-1.5 gap-1.5 px-1.5 py-1"
                  aria-label={t('onboarding.backToStep', { step: name })}
                  onClick={() => onSelect(index)}
                >
                  {face}
                </Button>
              ) : (
                <span className="flex items-center gap-1.5">{face}</span>
              )}
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}
