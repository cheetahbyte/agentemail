import { fileURLToPath, URL } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Vitest 4 uses the plugin, not defineWorkersConfig or poolOptions.
// Keep bindings explicit: never load developer secrets or remote resources.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      main: "./src/index.ts",
      remoteBindings: false,
      miniflare: {
        compatibilityDate: "2026-01-01",
        compatibilityFlags: ["nodejs_compat"],
        d1Databases: ["DB"],
        r2Buckets: { BLOBS: "test-blobs", QUEUE_CAPTURE: "test-queue-capture" },
        workers: [
          {
            name: "queue-capture",
            compatibilityDate: "2026-01-01",
            modules: true,
            script: `export default {
            async queue(batch, env) {
              for (const message of batch.messages) {
                await env.CAPTURE.put(message.id, JSON.stringify(message.body));
                message.ack();
              }
            }
          }`,
            r2Buckets: { CAPTURE: "test-queue-capture" },
            queueConsumers: { "email-events": { maxBatchSize: 1, maxBatchTimeout: 0 } },
          },
        ],
        queueProducers: { EVENTS: "email-events" },
        bindings: {
          EMAIL_DOMAIN: "mail.example.com",
          ADMIN_API_KEY: "test-admin-secret-not-for-production",
          TEST_MIGRATIONS: await readD1Migrations(
            fileURLToPath(new URL("./migrations", import.meta.url)),
          ),
        },
      },
    })),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    sequence: { concurrent: false },
  },
});
