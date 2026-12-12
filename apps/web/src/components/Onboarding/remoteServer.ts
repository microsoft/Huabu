// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { getElectronBridge } from '../../hooks/useElectron';

/**
 * The host of a Server on another machine, whose folders and devices are not
 * this computer's; `null` when the Server runs on this one. A desktop app
 * says which it is; a browser is on this machine when the page is served from
 * a loopback address.
 */
export function remoteServerHost(): string | null {
  const { hostname, host } = window.location;
  const local =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]';
  return getElectronBridge()?.isRemoteServer || !local ? host : null;
}
