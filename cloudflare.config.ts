import { existsSync } from "node:fs";
import { bindings, defineConfig, triggers } from "cf/config";

// Deployment values come from the environment or a Git-ignored .env file, not from this file.
if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({
  worker: {
    name: "agentemail",
    compatibilityDate: "2026-01-01",
    entrypoint: "src/index.ts",
    triggers: [
      triggers.queue({
        maxBatchSize: 5,
        maxRetries: 5,
        name: "email-events",
      }),
    ],
    env: {
      EMAIL_DOMAIN: bindings.text(process.env.EMAIL_DOMAIN ?? "example.com"),
      // Set locally in .dev.vars; upload with `cf deploy --secrets-file`.
      ADMIN_API_KEY: bindings.secret(),
      DB: bindings.d1({
        name: "agentemail",
        // The fallback is a local-only placeholder. cf accepts only v4 UUIDs.
        id: process.env.D1_DATABASE_ID ?? "00000000-0000-4000-8000-000000000000",
      }),
      BLOBS: bindings.r2({
        name: "agentemail-blobs",
      }),
      EMAIL: bindings.sendEmail({}),
      EVENTS: bindings.queue({
        name: "email-events",
      }),
    },
  },
});
