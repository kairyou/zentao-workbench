import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const MANIFESTS = [
  "package.json",
  "apps/vscode/package.json",
  "apps/desktop/package.json",
  "apps/desktop/src/hosts/orca/orca-plugin.json",
  "apps/desktop/src/hosts/dsh/package.json",
  "apps/desktop/src/hosts/opencode/package.json",
  "packages/cli/package.json",
  "packages/mcp/package.json",
  "packages/zentao-client/package.json",
  "packages/reminder-core/package.json",
];

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function normalizeVersion(raw) {
  const cleaned = raw.trim().replace(/^v/, "");
  if (!SEMVER.test(cleaned)) {
    throw new Error(`Invalid semantic version "${raw}". Expected e.g. 0.1.3 or v0.1.3`);
  }
  return cleaned;
}

const args = process.argv.slice(2);
if (args[0] === "--check") {
  const expected = args[1] ? normalizeVersion(args[1]) : undefined;
  const versions = new Map();
  for (const rel of MANIFESTS) {
    const parsed = JSON.parse(readFileSync(join(root, rel), "utf8"));
    versions.set(rel, parsed.version);
  }
  const unique = new Set(versions.values());
  if (unique.size !== 1) {
    const detail = [...versions.entries()].map(([file, ver]) => `  ${file}: ${ver}`).join("\n");
    throw new Error(`Version mismatch across manifests:\n${detail}`);
  }
  const [actual] = unique;
  if (expected && actual !== expected) {
    throw new Error(
      `Release tag version (${expected}) does not match manifest version (${actual})`,
    );
  }
  console.log(`All ${MANIFESTS.length} manifests match version ${actual}.`);
} else {
  const next = args[0] ? normalizeVersion(args[0]) : undefined;
  if (!next) {
    console.error("Usage:");
    console.error("  pnpm version:bump <x.y.z>");
    console.error("  pnpm version:bump --check [vX.Y.Z]");
    process.exit(1);
  }
  for (const rel of MANIFESTS) {
    const file = join(root, rel);
    const content = readFileSync(file, "utf8");
    const parsed = JSON.parse(content);
    if (parsed.version === next) continue;
    const updated = content.replace(/"version"\s*:\s*"[^"]+"/, `"version": "${next}"`);
    if (JSON.parse(updated).version !== next) {
      throw new Error(`Failed to update version in ${rel}`);
    }
    writeFileSync(file, updated, "utf8");
    console.log(`Updated ${rel}: ${parsed.version} -> ${next}`);
  }
}
