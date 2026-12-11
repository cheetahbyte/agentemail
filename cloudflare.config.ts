import { bindings, defineConfig, triggers } from "cf/config";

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
      EMAIL_DOMAIN: bindings.text("mail.example.com"),
      // Set locally in .dev.vars; upload with `cf deploy --secrets-file`.
      ADMIN_API_KEY: bindings.secret(),
      DB: bindings.d1({
        name: "agentemail",
        // Placeholder. Replace with the ID from `cf d1 create`. cf accepts only v4 UUIDs.
        id: "00000000-0000-4000-8000-000000000000",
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
