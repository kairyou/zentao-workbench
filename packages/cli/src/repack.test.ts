import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCliArgs, repackClients, repackOrcaArchiveBytes, repackVsixBytes } from "./index.js";
import { createTarGz, parseTarGz } from "./tar.js";
import { createZip, parseZip } from "./zip.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function buildSampleVsix(): Uint8Array {
  const pkg = {
    name: "zentao-workbench",
    publisher: "kairyou",
    version: "0.1.6",
    engines: { vscode: "^1.96.0" },
    contributes: {
      configuration: {
        properties: {
          "devToolkit.commitMessage.baseUrl": { type: "string", default: "" },
          "devToolkit.commitMessage.modelField": { type: "string", default: "id" },
        },
      },
    },
  };
  const manifestXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<PackageManifest Version="2.0.0">',
    "  <Metadata>",
    '    <Identity Language="en-US" Id="zentao-workbench" Version="0.1.6" Publisher="kairyou"/>',
    "  </Metadata>",
    "</PackageManifest>",
  ].join("\n");
  return createZip([
    { path: "extension/package.json", data: new Uint8Array(Buffer.from(JSON.stringify(pkg))) },
    { path: "extension/dist/extension.cjs", data: new Uint8Array(Buffer.from("// bundle")) },
    { path: "extension.vsixmanifest", data: new Uint8Array(Buffer.from(manifestXml)) },
  ]);
}

function buildSampleOrcaArchive(): Uint8Array {
  return createTarGz([
    {
      path: "orca-plugin.json",
      type: "file",
      data: new Uint8Array(
        Buffer.from(JSON.stringify({ id: "zentao-workbench", version: "0.1.6" })),
      ),
    },
    { path: "worker.mjs", type: "file", data: new Uint8Array(Buffer.from("// worker")) },
    { path: "self-update.mjs", type: "file", data: new Uint8Array(Buffer.from("// self-update")) },
    { path: "panel/index.html", type: "file", data: new Uint8Array(Buffer.from("<html/>")) },
  ]);
}

function requireEntry<T extends { path: string; data: Uint8Array }>(
  entries: readonly T[],
  path: string,
): Uint8Array {
  const found = entries.find((e) => e.path === path);
  if (!found) throw new Error(`Missing archive entry: ${path}`);
  return found.data;
}

describe("repackVsixBytes", () => {
  it("injects distribution.json, patches package defaults/identity/manifest XML, and emits sha256 latest.json", () => {
    const result = repackVsixBytes(buildSampleVsix(), {
      vscodeFeedUrl: "https://updates.example.com/vscode/latest.json",
      vscodeFilename: "custom-toolkit.vsix",
      vscodeId: "acme-tools.custom-toolkit",
      vscodeVersion: "0.1.258",
      defaultZenTaoUrl: "https://zentao.example.com",
      defaultGatewayUrl: "https://gateway.example.com/v1",
      defaultModelField: "route_name",
    });

    expect(result.filename).toBe("custom-toolkit.vsix");
    const latest = JSON.parse(result.manifestJson);
    expect(latest).toEqual({
      schemaVersion: 1,
      extensionId: "acme-tools.custom-toolkit",
      version: "0.1.258",
      engines: { vscode: "^1.96.0" },
      url: "./custom-toolkit.vsix",
      sha256: createHash("sha256").update(result.vsixBytes).digest("hex"),
    });

    const entries = parseZip(result.vsixBytes);
    const pkg = JSON.parse(
      Buffer.from(requireEntry(entries, "extension/package.json")).toString("utf8"),
    );
    expect(pkg.publisher).toBe("acme-tools");
    expect(pkg.name).toBe("custom-toolkit");
    expect(pkg.version).toBe("0.1.258");
    expect(
      pkg.contributes.configuration.properties["devToolkit.commitMessage.baseUrl"].default,
    ).toBe("https://gateway.example.com/v1");
    expect(
      pkg.contributes.configuration.properties["devToolkit.commitMessage.modelField"].default,
    ).toBe("route_name");

    const dist = JSON.parse(
      Buffer.from(requireEntry(entries, "extension/dist/distribution.json")).toString("utf8"),
    );
    expect(dist).toEqual({
      updateManifestUrl: "https://updates.example.com/vscode/latest.json",
      defaultZenTaoUrl: "https://zentao.example.com",
    });

    const xml = Buffer.from(requireEntry(entries, "extension.vsixmanifest")).toString("utf8");
    expect(xml).toContain('Id="custom-toolkit"');
    expect(xml).toContain('Publisher="acme-tools"');
    expect(xml).toContain('Version="0.1.258"');
  });

  it("rejects unsafe filenames, malformed IDs, and credentialed URLs", () => {
    const sample = buildSampleVsix();
    expect(() => repackVsixBytes(sample, { vscodeFilename: "../evil.vsix" })).toThrow(
      /Invalid --vscode-filename/,
    );
    expect(() => repackVsixBytes(sample, { vscodeId: "no-dot" })).toThrow(/Invalid --vscode-id/);
    expect(() =>
      repackVsixBytes(sample, {
        vscodeFeedUrl: "https://user:pass@updates.example.com/latest.json",
      }),
    ).toThrow(/Invalid --vscode-feed-url/);
  });
});

describe("repackOrcaArchiveBytes", () => {
  it("injects distribution.json, bumps build version, preserves self-update.mjs, and emits latest.json", () => {
    const result = repackOrcaArchiveBytes(buildSampleOrcaArchive(), {
      orcaUpdateBase: "https://updates.example.com/orca/",
      build: 312,
    });

    expect(result.versionedFilename).toBe("zentao-workbench-orca-build-312.tar.gz");
    expect(result.manifestJson).toBeDefined();
    const latest = JSON.parse(result.manifestJson ?? "{}");
    const expectedSha = createHash("sha256").update(result.archiveBytes).digest("hex");
    expect(latest).toEqual({
      schemaVersion: 1,
      version: "0.1.6",
      build: 312,
      archive: "zentao-workbench-orca-build-312.tar.gz",
      sha256: expectedSha,
      packages: {
        orca: {
          version: "0.1.312",
          build: 312,
          archive: "zentao-workbench-orca-build-312.tar.gz",
          latestArchive: "zentao-workbench-orca.tar.gz",
          sha256: expectedSha,
        },
      },
    });

    const entries = parseTarGz(result.archiveBytes);
    const manifest = JSON.parse(
      Buffer.from(requireEntry(entries, "orca-plugin.json")).toString("utf8"),
    );
    expect(manifest.version).toBe("0.1.312");
    expect(entries.some((e) => e.path === "self-update.mjs")).toBe(true);

    const dist = JSON.parse(
      Buffer.from(requireEntry(entries, "distribution.json")).toString("utf8"),
    );
    expect(dist).toEqual({
      updateBase: "https://updates.example.com/orca/",
      build: 312,
    });
  });

  it("validates trailing slash and build number", () => {
    const sample = buildSampleOrcaArchive();
    expect(() =>
      repackOrcaArchiveBytes(sample, {
        orcaUpdateBase: "https://updates.example.com/orca",
        build: 10,
      }),
    ).toThrow(/must end with/);
    expect(() =>
      repackOrcaArchiveBytes(sample, { orcaUpdateBase: "https://updates.example.com/orca/" }),
    ).toThrow(/--build/);
  });
});

describe("parseCliArgs and repackClients end-to-end", () => {
  it("parses repack flags and exports vscode, orca, and other desktop archives", async () => {
    const parsed = parseCliArgs([
      "repack",
      "--out",
      "./dist/mirror",
      "--vscode-feed-url",
      "https://updates.example.com/vscode/latest.json",
      "--orca-update-base",
      "https://updates.example.com/orca/",
      "--build",
      "42",
    ]);
    expect(parsed.command).toBe("repack");
    if (parsed.command !== "repack") return;
    expect(parsed.options.build).toBe(42);

    const dir = await mkdtemp(join(tmpdir(), "zentao-cli-repack-"));
    tempDirs.push(dir);
    const bundledDir = join(dir, "assets");
    const outDir = join(dir, "out");
    await writeFile(join(dir, ".keep"), "");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(bundledDir, { recursive: true });
    await writeFile(join(bundledDir, "zentao-workbench.vsix"), buildSampleVsix());
    await writeFile(join(bundledDir, "zentao-workbench-orca.tar.gz"), buildSampleOrcaArchive());
    for (const client of ["paseo", "dsh", "opencode"] as const) {
      const manifestName = client === "paseo" ? "paseo-plugin.json" : "package.json";
      await writeFile(
        join(bundledDir, `zentao-workbench-${client}.tar.gz`),
        createTarGz([
          {
            path: manifestName,
            type: "file",
            data: new Uint8Array(Buffer.from(JSON.stringify({ version: "0.1.6" }))),
          },
        ]),
      );
    }

    const logs: string[] = [];
    const result = await repackClients(
      {
        out: outDir,
        bundledDir,
        vscodeFeedUrl: "https://updates.example.com/vscode/latest.json",
        orcaUpdateBase: "https://updates.example.com/orca/",
        build: 42,
      },
      (line) => logs.push(line),
    );

    expect(result.written).toHaveLength(8);
    const vscodeManifest = JSON.parse(
      await readFile(join(outDir, "vscode", "latest.json"), "utf8"),
    );
    expect(vscodeManifest.extensionId).toBe("kairyou.zentao-workbench");
    const desktopManifest = JSON.parse(
      await readFile(join(outDir, "desktop", "latest.json"), "utf8"),
    );
    expect(desktopManifest.version).toBe("0.1.6");
    expect(desktopManifest.build).toBe(42);
    expect(Object.keys(desktopManifest.packages).sort()).toEqual([
      "dsh",
      "opencode",
      "orca",
      "paseo",
    ]);
    expect(desktopManifest.packages.paseo.archive).toBe("zentao-workbench-paseo.tar.gz");
    expect(desktopManifest.packages.dsh.version).toBe("0.1.6");
    expect(await readFile(join(outDir, "desktop", "zentao-workbench-orca.tar.gz"))).toBeTruthy();
    expect(await readFile(join(outDir, "desktop", "zentao-workbench-paseo.tar.gz"))).toBeTruthy();
    expect(await readFile(join(outDir, "desktop", "zentao-workbench-dsh.tar.gz"))).toBeTruthy();
    expect(
      await readFile(join(outDir, "desktop", "zentao-workbench-opencode.tar.gz")),
    ).toBeTruthy();
    expect(logs.length).toBeGreaterThanOrEqual(7);
  });
});
