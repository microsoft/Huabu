// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { getElectronBridge } from '@/hooks/useElectron';
import { writeApplicationPreference } from '@/utils/desktopStorage';

import { i18n, supportedLngs, type SupportedLanguage } from './index';

/** Each language named in itself, so it reads the same whatever is current. */
const LANGUAGE_LABELS: Record<SupportedLanguage, string> = {
  en: 'English',
  'zh-CN': '简体中文',
  ru: 'Русский',
};

/** The interface languages, for a picker. */
export const LANGUAGE_OPTIONS = supportedLngs.map((lng) => ({
  value: lng,
  label: LANGUAGE_LABELS[lng],
}));

/** The interface language in use. */
export function currentLanguage(): SupportedLanguage {
  return (i18n.resolvedLanguage ?? i18n.language) as SupportedLanguage;
}

/**
 * Change the interface language and keep the choice. The desktop app saves
 * it as an application preference before i18next changes; a browser relies
 * on i18next's own best-effort cache. Throws when the choice cannot be saved.
 */
export async function changeLanguage(value: SupportedLanguage): Promise<void> {
  if (getElectronBridge()?.tabs)
    writeApplicationPreference('huabu.language', value);
  await i18n.changeLanguage(value);
}
