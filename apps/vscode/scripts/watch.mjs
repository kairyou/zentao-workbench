import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { context } from "esbuild";
import "./copy-zentao-icon.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const webviewRoot = fileURLToPath(new URL("../webview-ui/", import.meta.url));
const webviewRequire = createRequire(new URL("../webview-ui/package.json", import.meta.url));
const { createServer } = await import(pathToFileURL(webviewRequire.resolve("vite")).href);
let extension;
let webview;
let extensionReady = false;
let webviewReady = false;
let stopping = false;
const ready = () => {
  if (!stopping && extensionReady && webviewReady) console.log("[toolkit-watch] ready");
};
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  await Promise.allSettled([extension?.dispose(), webview?.close()]);
  process.exit(code);
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
process.stdin.setEncoding("utf8");
process.stdin.on("data", (text) => {
  if (text.trim().toLowerCase() === "q") void stop();
});
process.stdin.on("end", () => void stop());

try {
  console.log("[toolkit-watch] starting");
  extension = await context({
    absWorkingDir: appRoot,
    entryPoints: ["src/extension.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["vscode"],
    sourcemap: true,
    outfile: "dist/extension.cjs",
    logLevel: "info",
    plugins: [
      {
        name: "watch-readiness",
        setup(build) {
          build.onStart(() => {
            extensionReady = false;
            console.log("[toolkit-watch] building");
          });
          build.onEnd((result) => {
            extensionReady = result.errors.length === 0;
            ready();
          });
        },
      },
    ],
  });
  await extension.watch();
  webview = await createServer({ root: webviewRoot, configFile: `${webviewRoot}/vite.config.mts` });
  await webview.listen();
  webviewReady = true;
  webview.printUrls();
  console.log("[toolkit-watch] Press q then Enter, or Ctrl+C, to stop both services.");
  ready();
} catch (error) {
  console.error(error);
  await stop(1);
}
