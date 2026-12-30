import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildHostCommand,
  installClient,
  parseCliArgs,
  quoteWindowsArg,
  resolveDownloadUrl,
  resolvePackageSource,
} from "./index.js";
import { registerOpenCodePlugin } from "./opencode.js";
import { extractTarGz, parseTarGz, sanitizeArchivePath } from "./tar.js";

function makeTarGz(entries: Array<{ path: string; content?: string; type?: string }>): Uint8Array {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content ?? "", "utf8");
    const header = Buffer.alloc(512);
    header.write(entry.path, 0, 100, "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write(entry.type ?? "0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

describe("parseCliArgs and URL resolution", () => {
  it("parses install subcommand and options", () => {
    expect(parseCliArgs(["--help"])).toEqual({ command: "help" });
    expect(parseCliArgs(["install", "dsh", "--profile", "desktop", "--version", "0.1.0"])).toEqual({
      command: "install",
      options: { client: "dsh", profile: "desktop", version: "0.1.0" },
    });
    expect(parseCliArgs(["orca", "--dry-run"])).toEqual({
      command: "install",
      options: { client: "orca", dryRun: true },
    });
    expect(parseCliArgs(["install", "orca", "--approve", "ap1-demo"])).toEqual({
      command: "install",
      options: { client: "orca", approve: "ap1-demo" },
    });
    expect(() => parseCliArgs(["install", "unknown"])).toThrow("Unsupported client");
  });

  it("builds GitHub Release and mirror download URLs", () => {
    expect(resolveDownloadUrl({ client: "orca" })).toBe(
      "https://github.com/kairyou/zentao-workbench/releases/latest/download/zentao-workbench-orca.tar.gz",
    );
    expect(resolveDownloadUrl({ client: "vscode", version: "0.1.0" })).toBe(
      "https://github.com/kairyou/zentao-workbench/releases/download/v0.1.0/zentao-workbench.vsix",
    );
    expect(resolveDownloadUrl({ client: "paseo", baseUrl: "https://mirror.example/files/" })).toBe(
      "https://mirror.example/files/zentao-workbench-paseo.tar.gz",
    );
  });

  it("builds host CLI commands per client", () => {
    expect(buildHostCommand({ client: "paseo" }, "/tmp/paseo")).toEqual({
      command: "paseo",
      args: ["plugin", "install", "/tmp/paseo"],
    });
    expect(buildHostCommand({ client: "dsh", profile: "desktop" }, "/tmp/dsh")).toEqual({
      command: "dsh",
      args: ["plugin", "--profile", "desktop", "add", "file:/tmp/dsh"],
    });
    expect(buildHostCommand({ client: "vscode", editor: "cursor" }, "/tmp/ext.vsix")).toEqual({
      command: "cursor",
      args: ["--install-extension", "/tmp/ext.vsix"],
    });
    const orcaWithApprove = buildHostCommand(
      { client: "orca", approve: "ap1-abc" },
      "/tmp/orca dir",
    );
    expect(orcaWithApprove?.args).toEqual([
      "plugin",
      "install",
      "/tmp/orca dir",
      "--environment",
      "local",
      "--approve",
      "ap1-abc",
    ]);
    expect(quoteWindowsArg("plain-arg")).toBe("plain-arg");
    expect(quoteWindowsArg("C:\\Users\\John Doe\\plugin")).toBe('"C:\\Users\\John Doe\\plugin"');
  });
});

describe("tar.gz safe extraction", () => {
  it("extracts valid archives and rejects traversal or symlinks", async () => {
    expect(() => sanitizeArchivePath("../evil.js")).toThrow();
    expect(() => sanitizeArchivePath("/etc/passwd")).toThrow();
    expect(() => sanitizeArchivePath("C:/windows/system.ini")).toThrow();
    expect(() => parseTarGz(makeTarGz([{ path: "link", type: "2" }]))).toThrow(
      "Unsupported tar entry type",
    );

    const dir = await mkdtemp(join(tmpdir(), "zentao-cli-tar-"));
    try {
      const archive = makeTarGz([
        { path: "package.json", content: '{"name":"zentao-workbench"}' },
        { path: "nested/app.js", content: "console.log(1);" },
      ]);
      expect(await extractTarGz(archive, dir)).toBe(2);
      expect(await readFile(join(dir, "package.json"), "utf8")).toBe('{"name":"zentao-workbench"}');
      expect(await readFile(join(dir, "nested", "app.js"), "utf8")).toBe("console.log(1);");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("OpenCode offline install", () => {
  it("extracts archive to target dir and registers idempotently in JSONC config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zentao-cli-opencode-"));
    try {
      const archivePath = join(dir, "zentao-workbench-opencode.tar.gz");
      const targetDir = join(dir, "installed");
      const configPath = join(dir, "opencode.jsonc");
      await writeFile(
        archivePath,
        makeTarGz([{ path: "package.json", content: '{"name":"zentao-workbench"}' }]),
      );
      await writeFile(configPath, '// comment\n{\n  "plugins": ["existing-plugin",]\n}\n', "utf8");

      const logs: string[] = [];
      await installClient(
        { client: "opencode", from: archivePath, dir: targetDir, config: configPath },
        (line) => logs.push(line),
      );
      const parsed = JSON.parse(await readFile(configPath, "utf8")) as { plugins: string[] };
      expect(parsed.plugins).toHaveLength(2);
      expect(parsed.plugins[0]).toBe("existing-plugin");
      expect(parsed.plugins[1]).toMatch(/^file:\/\/\//);

      const second = await registerOpenCodePlugin(targetDir, configPath);
      expect(second.updated).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses bundled asset by default without network, and respects --version/--base-url overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zentao-cli-bundled-"));
    try {
      const bundledDir = join(dir, "assets");
      const targetDir = join(dir, "installed");
      const configPath = join(dir, "opencode.json");
      await mkdir(bundledDir, { recursive: true });
      const bundledArchive = join(bundledDir, "zentao-workbench-opencode.tar.gz");
      await writeFile(
        bundledArchive,
        makeTarGz([{ path: "package.json", content: '{"name":"zentao-workbench"}' }]),
      );

      expect(resolvePackageSource({ client: "opencode", bundledDir })).toEqual({
        kind: "bundled",
        location: bundledArchive,
      });
      expect(resolvePackageSource({ client: "opencode", bundledDir, version: "0.1.0" })).toEqual({
        kind: "remote",
        location:
          "https://github.com/kairyou/zentao-workbench/releases/download/v0.1.0/zentao-workbench-opencode.tar.gz",
      });
      expect(
        resolvePackageSource({
          client: "opencode",
          bundledDir,
          baseUrl: "https://mirror.example/files",
        }),
      ).toEqual({
        kind: "remote",
        location: "https://mirror.example/files/zentao-workbench-opencode.tar.gz",
      });

      const logs: string[] = [];
      const result = await installClient(
        { client: "opencode", bundledDir, dir: targetDir, config: configPath },
        (line) => logs.push(line),
      );
      expect(result.source).toBe(bundledArchive);
      expect(logs[0]).toContain("bundled:");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
