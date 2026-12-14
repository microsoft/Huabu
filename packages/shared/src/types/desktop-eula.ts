// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Why the agreement is shown: to be accepted on a new install, to be
 * accepted again after it changed, or only to be read.
 */
export type DesktopEulaMode = 'accept' | 'updated' | 'view';

export interface DesktopEulaDocument {
  text: string;
  version: string;
  mode: DesktopEulaMode;
  /** The interface language the app is set to; `null` follows the system. */
  language: string | null;
  /** Height of the window's title strip, which the dialog stays below. */
  topInset: number;
}

export interface DesktopEulaApi {
  read(): Promise<DesktopEulaDocument>;
  respond(decision: 'agree' | 'decline' | 'close'): Promise<void>;
  /** Change the app's interface language, as Settings does. */
  setLanguage(language: string): Promise<void>;
}
