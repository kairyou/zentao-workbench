import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { orcaInstallFailure } from "./update-state";
import { parseUpdate, verifyUpdateArchive } from "./update-verification";
import { resolveOrcaUpdateConfig } from "./updater";

const bytes = Buffer.from("test archive");
const release = {
  schemaVersion: 1,
  build: 257,
  archive: "zentao-workbench-orca-build-257.tar.gz",
  sha256: createHash("sha256").update(bytes).digest("hex"),
};

it("accepts only newer builds and exact archive names", () => {
  expect(parseUpdate(release, 256)).toEqual(release);
  // Multi-client unified latest.json remains backward-compatible with Orca updater.
  expect(
    parseUpdate(
      {
        ...release,
        version: "0.1.8",
        packages: {
          orca: {
            version: "0.1.257",
            build: 257,
            archive: release.archive,
            sha256: release.sha256,
          },
          paseo: {
            version: "0.1.8",
            archive: "zentao-workbench-paseo.tar.gz",
            sha256: release.sha256,
          },
        },
      },
      256,
    ),
  ).toEqual(release);
  expect(parseUpdate(release, 257)).toBeUndefined();
  expect(parseUpdate(release, 258)).toBeUndefined();
  expect(() => parseUpdate({ ...release, archive: "../other.tar.gz" }, 256)).toThrow(
    "Invalid workbench update archive name",
  );
});

it("rejects a downloaded archive that does not match the manifest digest", () => {
  expect(() => verifyUpdateArchive(bytes, release.sha256)).not.toThrow();
  expect(() => verifyUpdateArchive(Buffer.from("modified archive"), release.sha256)).toThrow(
    "Invalid workbench update archive checksum",
  );
});

it("distinguishes an Orca authorization challenge from an ordinary install failure", () => {
  const code = `ap1-${"a".repeat(32)}`;
  expect(
    orcaInstallFailure(
      257,
      JSON.stringify({
        ok: false,
        error: {
          code: "approval_required",
          message: `Runs code as your account.\nFingerprint: ${code}`,
          data: { pluginKey: "local.zentao-workbench", approvalFingerprint: code },
        },
      }),
    ),
  ).toMatchObject({ state: "approval", build: 257, code, details: "Runs code as your account." });
  expect(
    orcaInstallFailure(
      257,
      JSON.stringify({
        ok: false,
        error: { code: "plugin_invalid", message: "Invalid plugin", data: { reason: "manifest" } },
      }),
    ),
  ).toMatchObject({
    state: "failed",
    build: 257,
    reason: "plugin_invalid",
  });
});

it("loads Orca update config from bundled distribution.json and rejects invalid values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zentao-orca-dist-"));
  const fakeWorkerUrl = pathToFileURL(join(dir, "worker.mjs"));
  try {
    expect(resolveOrcaUpdateConfig(fakeWorkerUrl)).toBeNull();

    await writeFile(
      join(dir, "distribution.json"),
      JSON.stringify({ updateBase: "https://updates.example.com/orca/", build: 312 }),
    );
    expect(resolveOrcaUpdateConfig(fakeWorkerUrl)).toEqual({
      base: "https://updates.example.com/orca/",
      build: 312,
    });

    await writeFile(
      join(dir, "distribution.json"),
      JSON.stringify({ updateBase: "https://updates.example.com/orca", build: 312 }),
    );
    expect(resolveOrcaUpdateConfig(fakeWorkerUrl)).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
