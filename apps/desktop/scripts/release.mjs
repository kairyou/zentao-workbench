import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeReleasePackage } from "../../../scripts/release-archive.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const feedBase = process.env.ZENTAO_WORKBENCH_UPDATE_BASE;
const { written } = writeReleasePackage({
  appDir,
  app: "zentao-workbench-orca",
  sources: [
    ["dist/orca-plugin.json", "orca-plugin.json"],
    ["dist/worker.mjs", "worker.mjs"],
    ["dist/commit-cli.mjs", "commit-cli.mjs"],
    ...(feedBase ? [["dist/update-process.mjs", "update-process.mjs"]] : []),
    ["dist/panel", "panel"],
  ],
  formats: ["tar.gz"],
  flat: true,
});
const out = join(appDir, "dist", "release");
const archive = "zentao-workbench-orca.tar.gz";
renameSync(join(out, written[0]), join(out, archive));

if (feedBase) {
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
