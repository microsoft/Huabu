// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Check, ChevronDown, Languages } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  changeLanguage,
  currentLanguage,
  LANGUAGE_OPTIONS,
} from '@/i18n/language';

import { Button } from '../Common/Button';
import { DropdownMenu, DropdownMenuItem } from '../Common/DropdownMenu';
import { MENU_CHECK_CLASS } from '../Common/menuStyles';
import { toast } from '../Common/Toast';

import type { SupportedLanguage } from '@/i18n';

/**
 * The interface language, as a quiet control for the guide's first screen.
 * It starts on the language Huabu picked from the system, and a choice takes
 * effect at once and is kept, like the one in Settings.
 *
 * `onChoose` replaces how the choice is made and kept, for a page that is
 * not the app itself (the desktop agreement, which asks the main process).
 */
export function LanguageMenu({
  onChoose = changeLanguage,
}: {
  onChoose?: (language: SupportedLanguage) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const current = currentLanguage();
  return (
    <DropdownMenu
      open={open}
      onOpenChange={setOpen}
      align="bottom-right"
      aria-label={t('settings.language')}
      trigger={
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('settings.language')}
          aria-haspopup="menu"
        >
          <Languages aria-hidden />
          {LANGUAGE_OPTIONS.find((option) => option.value === current)?.label}
          <ChevronDown aria-hidden />
        </Button>
      }
    >
      {LANGUAGE_OPTIONS.map(({ value, label }) => (
        <DropdownMenuItem
          key={value}
          role="menuitemradio"
          aria-checked={value === current}
          trailing={
            value === current ? (
              <span className={MENU_CHECK_CLASS}>
                <Check aria-hidden />
              </span>
            ) : undefined
          }
          onClick={() => {
            setOpen(false);
            onChoose(value).catch((error: unknown) => {
              console.error('[onboarding] Could not change language:', error);
              toast(error instanceof Error ? error.message : String(error), {
                tone: 'danger',
              });
            });
          }}
        >
          {label}
        </DropdownMenuItem>
      ))}
    </DropdownMenu>
  );
}
