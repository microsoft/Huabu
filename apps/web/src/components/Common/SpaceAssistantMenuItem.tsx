// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/components/Common/cn';
import { DropdownMenuItem } from '@/components/Common/DropdownMenu';
import {
  MENU_CHECK_CLASS,
  MENU_HINT_CLASS,
  MENU_SEPARATOR_CLASS,
} from '@/components/Common/menuStyles';
import { SpaceAssistantIcon } from '@/components/Common/SpaceAssistantIcon';

/**
 * The Space Assistant's row of a destination menu: an option like the ones
 * below it, with a short grey hint, a fill and a check when chosen, and a rule
 * under it that sets it apart from the conversations. Shared by the lasso and
 * comment pickers so the destination menus agree.
 */
export function SpaceAssistantMenuItem({
  selected,
  disabled,
  onSelect,
}: {
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <DropdownMenuItem
        icon={<SpaceAssistantIcon />}
        disabled={disabled}
        aria-current={selected ? true : undefined}
        className={cn(
          'rounded-lg',
          selected && 'bg-info-bg focus-visible:bg-info-bg',
        )}
        trailing={
          selected ? (
            <span className={MENU_CHECK_CLASS}>
              <Check aria-hidden />
            </span>
          ) : (
            <span className={MENU_HINT_CLASS}>{t('spaceAssistant.hint')}</span>
          )
        }
        onClick={() => {
          if (!disabled) onSelect();
        }}
      >
        <span className="block truncate">{t('spaceAssistant.name')}</span>
      </DropdownMenuItem>
      <div role="separator" className={cn(MENU_SEPARATOR_CLASS, 'my-1')} />
    </>
  );
}
