import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: process.env.CI ? 1 : 2,
    testTimeout: process.env.CI ? 10_000 : 5_000,
  },
});
