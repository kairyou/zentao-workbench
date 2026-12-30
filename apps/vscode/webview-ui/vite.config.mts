import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// VSCode webview build: single IIFE bundle + css into ../dist/webview.
// The Extension Host generates the HTML itself (CSP nonce, webview URIs),
// so no index.html is needed - main.tsx is the only entry.
//
// Dev: `pnpm dev` starts a Vite dev server; the extension probes it and serves
// the webview from there with HMR (see ZenTaoViewProvider.getHtml). The port
// is shared with the extension via DEV_TOOLKIT_WEBVIEW_PORT so neither side is
// hardcoded. Production builds stay file-based.
const DEV_PORT = Number(process.env.DEV_TOOLKIT_WEBVIEW_PORT ?? 6173);

export default defineConfig({
  plugins: [react()],
  define: {
    // Webviews have no Node globals; React's dev branches reference
    // process.env.NODE_ENV, so pin it at build time.
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
  },
  // There is no index.html for the dep scanner to crawl, so name the entry
  // explicitly. Otherwise react/tdesign are only discovered on the first
  // request and Vite forces a full page reload after optimizing them, which
  // inside a VSCode webview lands on VSCode's blank placeholder iframe.
  optimizeDeps: {
    entries: ["src/main.tsx"],
  },
  server: {
    // Bind IPv4 explicitly: Electron resolves localhost to 127.0.0.1, while
    // Node may prefer [::1] - a mismatch shows up as a blank webview.
    host: "127.0.0.1",
    port: DEV_PORT,
    strictPort: true,
    cors: true,
  },
  build: {
    lib: {
      entry: resolve(__dirname, "src/main.tsx"),
      name: "DevToolkitWebview",
      formats: ["iife"],
      fileName: () => "main.js",
    },
    outDir: resolve(__dirname, "../dist/webview"),
    emptyOutDir: true,
    target: "es2022",
    minify: true,
    sourcemap: false,
    modulePreload: false,
    rollupOptions: {
      output: {
        assetFileNames: "main.[ext]",
      },
    },
  },
});
