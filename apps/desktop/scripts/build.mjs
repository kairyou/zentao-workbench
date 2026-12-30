import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { build as buildPanel } from "vite";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const output = path("../dist/");
// Some bundled HTTP dependencies use require() for Node built-ins.
// esbuild does not reserve identifiers declared in a banner.
const nodeBanner = {
  js: "import { createRequire as __zentaoWorkbenchCreateRequire } from 'node:module'; const require = __zentaoWorkbenchCreateRequire(import.meta.url);",
};
// Vite library builds leave NODE_ENV references in dependencies. Desktop renderers may lack process.
const rendererDefines = { "process.env.NODE_ENV": JSON.stringify("production") };

// Orca takes inline path data and applies the active theme color.
const [orcaManifestSource, zentaoSvg] = await Promise.all([
  readFile(path("../src/hosts/orca/orca-plugin.json"), "utf8"),
  readFile(new URL(import.meta.resolve("@zentao-workbench/workbench/zentao.svg")), "utf8"),
]);
const orcaManifest = JSON.parse(orcaManifestSource);
const zentaoPanel = orcaManifest.contributes.panels.find(({ id }) => id === "zentao");
const viewBox = zentaoSvg.match(/<svg\b[^>]*\sviewBox="([^"]+)"/)?.[1];
const paths = [...zentaoSvg.matchAll(/<path\b[^>]*\sd="([^"]+)"/g)];
if (!zentaoPanel || !viewBox || paths.length !== 1) {
  throw new Error("Orca ZenTao icon requires the shared SVG to define one path and a viewBox");
}
zentaoPanel.icon = { path: paths[0][1], viewBox, mode: "fill" };

const feedBase = process.env.ZENTAO_WORKBENCH_UPDATE_BASE;
let update = null;
if (feedBase) {
  const base = new URL(feedBase);
  if (
    !/^https?:$/.test(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !base.pathname.endsWith("/")
  ) {
    throw new Error("Invalid workbench update base URL");
  }
  const buildNumber = Number(process.env.BUILD_NUMBER);
  if (!Number.isSafeInteger(buildNumber) || buildNumber <= 0)
    throw new Error("Invalid build number");
  update = { base: base.href, build: buildNumber };
  orcaManifest.version = orcaManifest.version.replace(/\.\d+$/, `.${buildNumber}`);
}
const updateDefine = { __ORCA_UPDATE__: JSON.stringify(update) };
const worker = path("../dist/worker.mjs");
const updateProcess = path("../dist/update-process.mjs");
const dshHost = path("../dist/dsh-host.mjs");

await mkdir(output, { recursive: true });
await Promise.all([
  build({
    entryPoints: [path("../src/commit-cli.ts")],
    outfile: path("../dist/commit-cli.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    banner: nodeBanner,
  }),
  build({
    entryPoints: [path("../src/hosts/orca/worker.ts")],
    outfile: worker,
    define: updateDefine,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    banner: nodeBanner,
  }),
  update
    ? build({
        entryPoints: [path("../src/hosts/orca/update-process.ts")],
        outfile: updateProcess,
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node20",
      })
    : rm(updateProcess, { force: true }),
  buildPanel({
    configFile: false,
    define: {
      __ORCA_UPDATE_ENABLED__: JSON.stringify(Boolean(update)),
      __ORCA_PLUGIN_VERSION__: JSON.stringify(orcaManifest.version),
    },
    root: path("../src/hosts/orca/"),
    base: "./",
    build: { outDir: path("../dist/panel/"), emptyOutDir: true, target: "es2022" },
  }),
  build({
    entryPoints: [path("../src/hosts/paseo/client.tsx")],
    outfile: path("../dist/index.client.tsx"),
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2020",
    jsx: "automatic",
    external: ["@getpaseo/plugin", "react", "react-native", "zod"],
  }),
  build({
    entryPoints: [path("../src/hosts/paseo/server.ts")],
    outfile: path("../dist/index.server.ts"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    external: ["@getpaseo/plugin", "zod"],
  }),
  build({
    entryPoints: [path("../src/hosts/dsh/server.ts")],
    outfile: dshHost,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    banner: nodeBanner,
    external: ["@deepseek-ai/dsh-typert-protocol"],
  }),
]);
for (const bundle of [
  worker,
  dshHost,
  path("../dist/commit-cli.mjs"),
  ...(update ? [updateProcess] : []),
]) {
  execFileSync(process.execPath, ["--check", bundle], { stdio: "inherit" });
}
await buildPanel({
  configFile: false,
  define: rendererDefines,
  build: {
    lib: {
      entry: path("../src/hosts/dsh/client.tsx"),
      formats: ["cjs"],
      fileName: () => "dsh-client.js",
      cssFileName: "zentao-workbench",
    },
    outDir: output,
    emptyOutDir: false,
    target: "es2022",
    rollupOptions: {
      external: [
        "react",
        "react/jsx-runtime",
        "react-dom",
        "react-dom/client",
        "@deepseek-ai/cordis",
        "zod",
      ],
      output: {
        inlineDynamicImports: true,
        banner:
          'window.__ModuleLoader__.load({ id: "zentao-workbench", factory: (require) => { const module = { exports: {} }; const exports = module.exports;',
        footer: "return module.exports; } });",
      },
    },
  },
});
// The OpenCode GUI loader evaluates one CommonJS file in both processes.
// The renderer contributes a DOM node with its own React root, so no Solid JSX transform is needed.
const openCodeSharedModules = new Set(["@opencode/plugin/gui", "effect", "solid-js"]);
await buildPanel({
  configFile: false,
  define: rendererDefines,
  build: {
    lib: {
      entry: path("../src/hosts/opencode/gui.ts"),
      formats: ["cjs"],
      fileName: () => "gui-experimental.cjs",
      cssFileName: "zentao-workbench",
    },
    outDir: path("../dist/opencode/"),
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      external: (id) => openCodeSharedModules.has(id) || isBuiltin(id),
      output: { exports: "named", inlineDynamicImports: true },
    },
  },
});
await Promise.all([
  writeFile(path("../dist/orca-plugin.json"), `${JSON.stringify(orcaManifest, null, 2)}\n`, "utf8"),
  ...[
    ["src/hosts/paseo/paseo-plugin.json", "paseo-plugin.json"],
    ["src/hosts/dsh/package.json", "package.json"],
    ["src/hosts/dsh/cordis.patch.yml", "cordis.patch.yml"],
    ["src/hosts/opencode/package.json", "opencode/package.json"],
  ].map(([source, target]) => copyFile(path(`../${source}`), path(`../dist/${target}`))),
]);
