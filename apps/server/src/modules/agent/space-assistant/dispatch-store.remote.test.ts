// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describeDispatchStoreContract } from './dispatch-store.contract.js';
import { PRODUCT_STORAGE_PROFILES } from '../../storage/testing.js';

// Every profile `pnpm test:storage-backends` has provisioned, Postgres among them.
for (const profile of PRODUCT_STORAGE_PROFILES)
  describeDispatchStoreContract(profile);
