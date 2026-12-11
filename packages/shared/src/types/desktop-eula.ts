// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

export interface DesktopEulaDocument {
  text: string;
  version: string;
  requiresAcceptance: boolean;
}

export interface DesktopEulaApi {
  read(): Promise<DesktopEulaDocument>;
  respond(decision: 'agree' | 'decline' | 'close'): Promise<void>;
}
