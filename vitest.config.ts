import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

// Tests run inside workerd with the real Durable Object, SQLite and Workflow runtimes.
// Only the LLM is stubbed: Workers AI is a remote-only binding, and tests must be
// deterministic and runnable without a Cloudflare login.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Workers AI is remote-only; never open a remote proxy (no login needed for tests).
      remoteBindings: false,
      miniflare: {
        bindings: { AI_MOCK: "true" },
      },
    }),
  ],
});
