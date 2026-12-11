/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:workers";
import { applyD1Migrations, reset, type D1Migration } from "cloudflare:test";
import { beforeEach, afterEach, vi } from "vitest";

import type { Env as AppEnv } from "../src/types";

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      QUEUE_CAPTURE: R2Bucket;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

// Vitest 4's Workers integration isolates files, not individual tests.
// reset() also removes D1 tables, so migrations must run after every reset.
beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
