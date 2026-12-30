import { readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";
import "./copy-zentao-icon.mjs";

const feed = process.env.DEV_TOOLKIT_UPDATE_MANIFEST_URL?.trim() || "";
if (feed) {
  const url = new URL(feed);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("Invalid update manifest URL");
  }
}
const defaultZenTaoUrl = process.env.DEV_TOOLKIT_DEFAULT_ZENTAO_URL?.trim() || "";
if (defaultZenTaoUrl) {
  const url = new URL(defaultZenTaoUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid default ZenTao URL");
  }
}
const defaultGatewayUrl = process.env.DEV_TOOLKIT_DEFAULT_GATEWAY_URL?.trim();
const defaultModelField = process.env.DEV_TOOLKIT_DEFAULT_MODEL_FIELD?.trim();
if (defaultGatewayUrl) {
  const url = new URL(defaultGatewayUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid default gateway URL");
  }
}
if (
  defaultModelField &&
  (defaultModelField.length > 128 ||
    [...defaultModelField].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ))
) {
  throw new Error("Invalid default model field");
}
await build({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["vscode"],
  sourcemap: true,
  outfile: "dist/extension.cjs",
  define: {
    __DEV_TOOLKIT_UPDATE_MANIFEST_URL__: JSON.stringify(feed),
    __DEV_TOOLKIT_DEFAULT_ZENTAO_URL__: JSON.stringify(defaultZenTaoUrl),
  },
});

// Use manifest defaults so VSCode settings and the gateway panel agree.
if (defaultGatewayUrl !== undefined || defaultModelField !== undefined) {
  const manifest = JSON.parse(await readFile("package.json", "utf8"));
  const properties = manifest.contributes.configuration.properties;
  if (defaultGatewayUrl !== undefined)
    properties["devToolkit.commitMessage.baseUrl"].default = defaultGatewayUrl;
  if (defaultModelField !== undefined)
    properties["devToolkit.commitMessage.modelField"].default = defaultModelField || "id";
  await writeFile("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
}
