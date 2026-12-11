// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Navigate } from 'react-router-dom';

/**
 * The `/` route: redirects to the Workspace's Spaces page (`/spaces`).
 */
export function WorkspaceLanding() {
  return <Navigate to="/spaces" replace />;
}
