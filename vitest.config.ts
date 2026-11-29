import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./src/test-helpers/global-setup.ts"],
    testTimeout: 15_000,
  },
  resolve: {
    alias: {
      "@catenext/shared": fileURLToPath(new URL("./shared/src/index.ts", import.meta.url)),
    },
  },
});
