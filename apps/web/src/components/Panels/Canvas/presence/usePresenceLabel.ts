// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import type { PresenceActivity } from './presencePaint';
import type { RemotePresencePage } from '@/store/canvasPresence/canvasPresenceStore';

/**
 * Text shown beside another page's marker: the person's name once pages
 * carry one, otherwise the page's device label, otherwise a generic name.
 * An Agent's marker carries its name only: that it is writing a node is
 * shown by the typing dots beside the label, not by words.
 */
export function usePresenceLabel(): (
  page: Pick<RemotePresencePage, 'label' | 'displayName' | 'kind'>,
  activity?: PresenceActivity,
) => string {
  const { t } = useTranslation();
  return useCallback(
    (page, activity) => {
      const isAgent = page.kind === 'agent';
      const label =
        page.displayName?.trim() ||
        page.label.trim() ||
        t(isAgent ? 'canvasPresence.agent' : 'canvasPresence.anotherDevice');
      if (isAgent) return label;
      if (activity === 'editing') return t('canvasPresence.editing', { label });
      if (activity === 'dragging') return t('canvasPresence.moving', { label });
      return label;
    },
    [t],
  );
}
