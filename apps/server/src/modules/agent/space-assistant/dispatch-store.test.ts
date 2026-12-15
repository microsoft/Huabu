// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describeDispatchStoreContract } from './dispatch-store.contract.js';
import { PRODUCT_STORAGE_PROFILES } from '../../storage/testing.js';

// The profiles that need no service; the rest run in `dispatch-store.remote.test.ts`.
for (const profile of PRODUCT_STORAGE_PROFILES)
  describeDispatchStoreContract(profile);
