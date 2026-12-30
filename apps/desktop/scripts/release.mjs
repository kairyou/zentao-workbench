import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeReleasePackage } from "../../../scripts/release-archive.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const feedBase = process.env.ZENTAO_WORKBENCH_UPDATE_BASE;
const out = join(appDir, "dist", "release");
rmSync(out, { recursive: true, force: true });

const targets = [
  {
    app: "zentao-workbench-orca",
    sources: [
      ["dist/orca-plugin.json", "orca-plugin.json"],
      ["dist/worker.mjs", "worker.mjs"],
      ["dist/commit-cli.mjs", "commit-cli.mjs"],
      ...(feedBase ? [["dist/update-process.mjs", "update-process.mjs"]] : []),
      ["dist/panel", "panel"],
    ],
  },
  {
    app: "zentao-workbench-paseo",
    sources: [
      ["dist/paseo-plugin.json", "paseo-plugin.json"],
      ["dist/index.client.tsx", "index.client.tsx"],
      ["dist/index.server.ts", "index.server.ts"],
      ["dist/commit-cli.mjs", "commit-cli.mjs"],
    ],
  },
  {
    app: "zentao-workbench-dsh",
    sources: [
      ["dist/package.json", "package.json"],
      ["dist/cordis.patch.yml", "cordis.patch.yml"],
      ["dist/dsh-host.mjs", "dsh-host.mjs"],
      ["dist/dsh-client.js", "dsh-client.js"],
      ["dist/zentao-workbench.css", "zentao-workbench.css"],
      ["dist/commit-cli.mjs", "commit-cli.mjs"],
    ],
  },
  {
    app: "zentao-workbench-opencode",
    sources: [
      ["dist/opencode/package.json", "package.json"],
      ["dist/opencode/gui-experimental.cjs", "gui-experimental.cjs"],
      ["dist/opencode/zentao-workbench.css", "zentao-workbench.css"],
    ],
  },
];

for (const target of targets) {
  const { written } = writeReleasePackage({
    appDir,
    app: target.app,
    sources: target.sources,
    formats: ["tar.gz"],
    flat: true,
    clean: false,
  });
  renameSync(join(out, written[0]), join(out, `${target.app}.tar.gz`));
}

if (feedBase) {
  const archive = "zentao-workbench-orca.tar.gz";
  const build = Number(process.env.BUILD_NUMBER);
  if (!Number.isSafeInteger(build) || build <= 0) throw new Error("Invalid build number");
  const versionedArchive = `zentao-workbench-orca-build-${build}.tar.gz`;
  copyFileSync(join(out, archive), join(out, versionedArchive));
  const payload = JSON.stringify({
    schemaVersion: 1,
    build,
    archive: versionedArchive,
    sha256: createHash("sha256")
      .update(readFileSync(join(out, archive)))
      .digest("hex"),
  });
  writeFileSync(
    join(out, "latest.json"),
    `${payload}
`,
  );
}
