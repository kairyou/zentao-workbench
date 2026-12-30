import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    // Each jsdom worker loads the component library and editor; keep CI memory and CPU bounded.
    maxWorkers: process.env.CI ? 1 : 2,
    testTimeout: process.env.CI ? 10_000 : 5_000,
  },
});
