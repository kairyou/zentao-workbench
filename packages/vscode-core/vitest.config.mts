import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The extension entry imports the real "vscode" module, which only resolves
// inside VSCode. Tests alias it to a minimal stub covering the used surface.
export default defineConfig({
  resolve: {
    alias: {
      vscode: fileURLToPath(new URL("./src/testing/vscode-stub.ts", import.meta.url)),
    },
  },
});
