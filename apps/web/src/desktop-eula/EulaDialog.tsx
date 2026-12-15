// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { i18n, type SupportedLanguage } from '@/i18n';

import { Button } from '../components/Common/Button';
import { LanguageMenu } from '../components/Onboarding/LanguageMenu';
import {
  OnboardingDialog,
  OnboardingLayout,
} from '../components/Onboarding/OnboardingLayout';

import type {
  DesktopEulaApi,
  DesktopEulaDocument,
} from '@huabu/shared/desktop-eula';

/**
 * The agreement, in the same dialog as the first-run guide, which it comes
 * before: the heading, the complete text scrolling inside the dialog, and
 * the answer at the bottom right.
 *
 * - `accept`: a new install. The interface language can be chosen here,
 *   since this is the first screen anyone sees.
 * - `updated`: someone who accepted an earlier agreement.
 * - `view`: opened from Settings, to read. Closing changes nothing.
 *
 * It cannot be dismissed while it asks: declining quits Huabu.
 */
export function EulaDialog({
  document,
  api,
}: {
  document: DesktopEulaDocument;
  api: DesktopEulaApi;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const textRef = useRef<HTMLElement>(null);
  const { mode } = document;
  const paragraphs = document.text.trim().split(/\r?\n\s*\r?\n/);

  const respond = async (decision: 'agree' | 'decline' | 'close') => {
    setBusy(true);
    setError('');
    try {
      await api.respond(decision);
      // Declining quits Huabu with this dialog still up. A quit that is
      // cancelled leaves it here, to be answered again.
      if (decision === 'decline') setBusy(false);
    } catch (failure) {
      console.error('[eula] Could not submit decision:', failure);
      setError(failure instanceof Error ? failure.message : String(failure));
      setBusy(false);
    }
  };
  // The app's language is the main process's to keep; this page follows. A
  // choice that could not be kept is said here: this page has no toasts.
  const chooseLanguage = async (language: SupportedLanguage) => {
    setError('');
    try {
      await api.setLanguage(language);
      await i18n.changeLanguage(language);
    } catch (failure) {
      console.error('[eula] Could not change language:', failure);
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return (
    <OnboardingDialog
      onEscape={mode === 'view' ? () => void respond('close') : undefined}
    >
      <OnboardingLayout
        focusRef={textRef}
        title={t(mode === 'updated' ? 'eula.updatedTitle' : 'eula.title')}
        corner={
          mode === 'accept' ? (
            <LanguageMenu onChoose={chooseLanguage} />
          ) : mode === 'view' ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              className="text-fg-subtle h-7 w-7"
              title={t('actions.close')}
              aria-label={t('actions.close')}
              disabled={busy}
              onClick={() => void respond('close')}
            >
              <X />
            </Button>
          ) : undefined
        }
        note={
          error ? (
            // It follows the whole agreement in the scrolling content, so it
            // is brought into view when it appears.
            <p
              ref={(element) => element?.scrollIntoView({ block: 'nearest' })}
              role="alert"
              className="text-danger-fg pb-1 text-[13px]"
            >
              {error}
            </p>
          ) : undefined
        }
        actions={
          mode === 'view' ? (
            <Button
              size="md"
              className="min-w-24"
              disabled={busy}
              onClick={() => void respond('close')}
            >
              {t('actions.close')}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                size="md"
                className="min-w-24"
                disabled={busy}
                onClick={() => void respond('decline')}
              >
                {t('eula.decline')}
              </Button>
              <Button
                size="md"
                className="min-w-24"
                disabled={busy}
                onClick={() => void respond('agree')}
              >
                {t(mode === 'updated' ? 'eula.agree' : 'eula.agreeAndContinue')}
              </Button>
            </>
          )
        }
      >
        {/* The agreement keeps its own language and wording, whole and in
            order; only its headings are marked up. It takes focus, and Tab
            comes back to it, so the keyboard can scroll all of it. */}
        {/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- The complete agreement must support keyboard scrolling. */}
        <article
          ref={textRef}
          tabIndex={0}
          aria-label={t('eula.fullText')}
          className="text-fg-muted focus-visible:outline-info rounded-sm text-[13px] leading-5 break-words outline-none focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          {paragraphs.map((paragraph, index) =>
            index === 0 ? (
              <h3
                key={index}
                className="text-fg-default text-[13px] leading-5 font-semibold"
              >
                {paragraph}
              </h3>
            ) : index === 1 && paragraph.startsWith('Last Updated:') ? (
              <p key={index} className="text-fg-subtle mb-3 text-xs">
                {paragraph}
              </p>
            ) : /^\d+\.\s+\S/.test(paragraph) ? (
              <h4
                key={index}
                className="text-fg-default mt-4 mb-1.5 text-[13px] leading-5 font-semibold"
              >
                {paragraph}
              </h4>
            ) : (
              <p key={index} className="mb-3 whitespace-pre-wrap">
                {paragraph}
              </p>
            ),
          )}
        </article>
        {/* eslint-enable jsx-a11y/no-noninteractive-tabindex */}
      </OnboardingLayout>
    </OnboardingDialog>
  );
}
