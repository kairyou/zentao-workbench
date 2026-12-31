import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

function requireEntry<T extends { path: string; data: Uint8Array }>(
  entries: readonly T[],
  path: string,
): Uint8Array {
  const found = entries.find((e) => e.path === path);
  if (!found) throw new Error(`Missing archive entry: ${path}`);
  return found.data;
}

function buildSampleVsix(): Uint8Array {
  const pkg = {
    name: "zentao-workbench",
    publisher: "kairyou",
    version: "0.1.7",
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
    '    <Identity Language="en-US" Id="zentao-workbench" Version="0.1.7" Publisher="kairyou"/>',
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
        Buffer.from(JSON.stringify({ id: "zentao-workbench", version: "0.1.7" })),
      ),
    },
    { path: "worker.mjs", type: "file", data: new Uint8Array(Buffer.from("// worker")) },
    {
      path: "self-update.mjs",
      type: "file",
      data: new Uint8Array(Buffer.from("// self-update")),
    },
    { path: "panel/index.html", type: "file", data: new Uint8Array(Buffer.from("<html/>")) },
  ]);
}

describe("repackVsixBytes", () => {
  it("resolves directory updateUrl, derives <name>.vsix from --id, applies --build, and writes distribution.json", () => {
    const result = repackVsixBytes(buildSampleVsix(), {
      updateUrl: "https://updates.example.com/vscode/",
      id: "acme-tools.custom-toolkit",
      build: 258,
      zentaoUrl: "https://zentao.example.com/",
      gatewayUrl: "https://gateway.example.com/v1/",
      modelField: "route_name",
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

  it("rejects malformed IDs and credentialed URLs", () => {
    const sample = buildSampleVsix();
    expect(() => repackVsixBytes(sample, { id: "no-dot" })).toThrow(/Invalid --id/);
    expect(() =>
      repackVsixBytes(sample, {
        updateUrl: "https://user:pass@updates.example.com/latest.json",
      }),
    ).toThrow(/Invalid --update-url/);
  });
});

describe("repackOrcaArchiveBytes", () => {
  it("normalizes updateUrl trailing slash, injects distribution.json, bumps build, and emits latest.json", () => {
    const result = repackOrcaArchiveBytes(buildSampleOrcaArchive(), {
      updateUrl: "https://updates.example.com/desktop",
      build: 312,
    });

    expect(result.versionedFilename).toBe("zentao-workbench-orca-build-312.tar.gz");
    expect(result.manifestJson).toBeDefined();
    const latest = JSON.parse(result.manifestJson ?? "{}");
    const expectedSha = createHash("sha256").update(result.archiveBytes).digest("hex");
    expect(latest).toEqual({
      schemaVersion: 1,
      version: "0.1.7",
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
      updateBase: "https://updates.example.com/desktop/",
      build: 312,
    });
  });

  it("requires --build when --update-url is set for desktop", () => {
    const sample = buildSampleOrcaArchive();
    expect(() =>
      repackOrcaArchiveBytes(sample, { updateUrl: "https://updates.example.com/desktop/" }),
    ).toThrow(/--build/);
  });
});

describe("parseCliArgs and repackClients end-to-end", () => {
  it("parses space- and comma-separated clients and writes flat outputs directly into --out", async () => {
    const parsedVsCode = parseCliArgs([
      "repack",
      "vscode",
      "--out",
      "./dist/vscode",
      "--update-url",
      "https://updates.example.com/vscode/",
      "--build",
      "42",
      "--id",
      "acme.dev-toolkit",
      "--zentao-url",
      "https://zentao.example.com",
      "--gateway-url",
      "https://gw.example.com/v1",
      "--model-field",
      "route_name",
    ]);
    expect(parsedVsCode).toEqual({
      command: "repack",
      options: {
        targets: ["vscode"],
        out: "./dist/vscode",
        updateUrl: "https://updates.example.com/vscode/",
        build: 42,
        id: "acme.dev-toolkit",
        zentaoUrl: "https://zentao.example.com",
        gatewayUrl: "https://gw.example.com/v1",
        modelField: "route_name",
      },
    });

    const parsedSpace = parseCliArgs([
      "repack",
      "orca",
      "paseo",
      "dsh",
      "opencode",
      "--out",
      "./dist/desktop",
      "--update-url",
      "https://updates.example.com/desktop/",
      "--build",
      "42",
    ]);
    expect(parsedSpace).toEqual({
      command: "repack",
      options: {
        targets: ["orca", "paseo", "dsh", "opencode"],
        out: "./dist/desktop",
        updateUrl: "https://updates.example.com/desktop/",
        build: 42,
      },
    });

    const parsedComma = parseCliArgs(["repack", "orca,paseo,orca", "--out", "./dist/desktop"]);
    expect(parsedComma).toEqual({
      command: "repack",
      options: {
        targets: ["orca", "paseo"],
        out: "./dist/desktop",
      },
    });

    expect(() => parseCliArgs(["repack", "invalid", "--out", "./x"])).toThrow(
      /Unsupported repack client/,
    );
    expect(() => parseCliArgs(["repack", "vscode", "orca", "--out", "./x"])).toThrow(
      /Cannot mix "vscode"/,
    );

    const dir = await mkdtemp(join(tmpdir(), "zentao-cli-repack-"));
    tempDirs.push(dir);
    const bundledDir = join(dir, "assets");
    const vscodeOut = join(dir, "vscode");
    const desktopOut = join(dir, "desktop");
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
            data: new Uint8Array(Buffer.from(JSON.stringify({ version: "0.1.7" }))),
          },
        ]),
      );
    }

    const vsResult = await repackClients(
      {
        targets: ["vscode"],
        out: vscodeOut,
        bundledDir,
        updateUrl: "https://updates.example.com/vscode/",
        id: "acme.dev-toolkit",
        build: 42,
      },
      () => {},
    );
    expect(vsResult.written).toHaveLength(2);
    const vsManifest = JSON.parse(await readFile(join(vscodeOut, "latest.json"), "utf8"));
    expect(vsManifest.extensionId).toBe("acme.dev-toolkit");
    expect(vsManifest.url).toBe("./dev-toolkit.vsix");
    expect(await readFile(join(vscodeOut, "dev-toolkit.vsix"))).toBeTruthy();

    const desktopResult = await repackClients(
      {
        targets: ["orca", "paseo", "dsh", "opencode"],
        out: desktopOut,
        bundledDir,
        updateUrl: "https://updates.example.com/desktop/",
        build: 42,
      },
      () => {},
    );
    expect(desktopResult.written).toHaveLength(6);
    const desktopManifest = JSON.parse(await readFile(join(desktopOut, "latest.json"), "utf8"));
    expect(desktopManifest.version).toBe("0.1.7");
    expect(desktopManifest.build).toBe(42);
    expect(Object.keys(desktopManifest.packages).sort()).toEqual([
      "dsh",
      "opencode",
      "orca",
      "paseo",
    ]);
    expect(await readFile(join(desktopOut, "zentao-workbench-orca.tar.gz"))).toBeTruthy();
    expect(await readFile(join(desktopOut, "zentao-workbench-orca-build-42.tar.gz"))).toBeTruthy();
    expect(await readFile(join(desktopOut, "zentao-workbench-paseo.tar.gz"))).toBeTruthy();
    expect(await readFile(join(desktopOut, "zentao-workbench-dsh.tar.gz"))).toBeTruthy();
    expect(await readFile(join(desktopOut, "zentao-workbench-opencode.tar.gz"))).toBeTruthy();

    // Single desktop client target (e.g. orca-only or dsh-only)
    const orcaOnlyOut = join(dir, "orca-only");
    const orcaOnly = await repackClients(
      {
        targets: ["orca"],
        out: orcaOnlyOut,
        bundledDir,
        updateUrl: "https://updates.example.com/orca/",
        build: 42,
      },
      () => {},
    );
    expect(orcaOnly.written).toHaveLength(3);
    const orcaOnlyManifest = JSON.parse(await readFile(join(orcaOnlyOut, "latest.json"), "utf8"));
    expect(Object.keys(orcaOnlyManifest.packages)).toEqual(["orca"]);

    const dshOnlyOut = join(dir, "dsh-only");
    const dshOnly = await repackClients(
      {
        targets: ["dsh"],
        out: dshOnlyOut,
        bundledDir,
        updateUrl: "https://updates.example.com/dsh/",
      },
      () => {},
    );
    expect(dshOnly.written).toHaveLength(2);
    const dshManifest = JSON.parse(await readFile(join(dshOnlyOut, "latest.json"), "utf8"));
    expect(Object.keys(dshManifest.packages)).toEqual(["dsh"]);
    expect(dshManifest.packages.dsh.version).toBe("0.1.7");
  });
});
