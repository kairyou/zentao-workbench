import { copyFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cliDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const assetsDir = join(cliDir, "assets");

const artifacts = [
  [join(repoRoot, "apps", "vscode", "dist", "zentao-workbench.vsix"), "zentao-workbench.vsix"],
  [
    join(repoRoot, "apps", "desktop", "dist", "release", "zentao-workbench-orca.tar.gz"),
    "zentao-workbench-orca.tar.gz",
  ],
  [
    join(repoRoot, "apps", "desktop", "dist", "release", "zentao-workbench-paseo.tar.gz"),
    "zentao-workbench-paseo.tar.gz",
  ],
  [
    join(repoRoot, "apps", "desktop", "dist", "release", "zentao-workbench-dsh.tar.gz"),
    "zentao-workbench-dsh.tar.gz",
  ],
  [
    join(repoRoot, "apps", "desktop", "dist", "release", "zentao-workbench-opencode.tar.gz"),
    "zentao-workbench-opencode.tar.gz",
  ],
];

rmSync(assetsDir, { recursive: true, force: true });
mkdirSync(assetsDir, { recursive: true });

let totalBytes = 0;
for (const [source, name] of artifacts) {
  let size = 0;
  try {
    size = statSync(source).size;
  } catch {
    throw new Error(
      `Missing release artifact: ${source}. Run package:vscode and desktop release first.`,
    );
  }
  if (size <= 0) throw new Error(`Release artifact is empty: ${source}`);
  copyFileSync(source, join(assetsDir, name));
  totalBytes += size;
  console.log(`Staged ${name} (${(size / 1024 / 1024).toFixed(2)} MB)`);
}
console.log(`Total staged CLI assets: ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
