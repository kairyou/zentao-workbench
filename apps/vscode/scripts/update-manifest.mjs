import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { unzipSync } from "fflate";

const bytes = await readFile("dist/zentao-workbench.vsix");
const files = unzipSync(bytes, {
  filter: (file) => file.name === "extension/package.json" && file.originalSize <= 1024 * 1024,
});
const pkg = JSON.parse(Buffer.from(files["extension/package.json"] ?? []).toString("utf8"));
if (!pkg.publisher || !pkg.name || !pkg.version || !pkg.engines?.vscode)
  throw new Error("Invalid VSIX metadata");
await writeFile(
  "dist/latest.json",
  `${JSON.stringify(
    {
      schemaVersion: 1,
      extensionId: `${pkg.publisher}.${pkg.name}`,
      version: pkg.version,
      engines: { vscode: pkg.engines.vscode },
      url: "./zentao-workbench.vsix",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    null,
    2,
  )}\n`,
);
