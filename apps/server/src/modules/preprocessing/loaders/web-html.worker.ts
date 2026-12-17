// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** Worker-thread entry point for `htmlToSnapshot`; see `web.loader.ts`. */

import { htmlToSnapshot } from './web-html.js';
import { serveWorkerJobs } from '../../web/worker-protocol.js';

serveWorkerJobs((job: { rawHtml: string; baseUrl?: string }) =>
  htmlToSnapshot(job.rawHtml, job.baseUrl),
);
