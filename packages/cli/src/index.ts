import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerOpenCodePlugin } from "./opencode.js";
import { extractTarGz } from "./tar.js";

export const REPO = "kairyou/zentao-workbench";
export const SUPPORTED_CLIENTS = ["orca", "paseo", "dsh", "opencode", "vscode"] as const;
export type ClientTarget = (typeof SUPPORTED_CLIENTS)[number];

export interface InstallOptions {
  client: ClientTarget;
  version?: string;
  from?: string;
  baseUrl?: string;
  dir?: string;
  profile?: string;
  config?: string;
  editor?: string;
  dryRun?: boolean;
  /** Internal override for unit tests. */
  bundledDir?: string;
}

export type PackageSource =
  | { kind: "local"; location: string }
  | { kind: "bundled"; location: string }
  | { kind: "remote"; location: string };

export function assetFilename(client: ClientTarget): string {
  return client === "vscode" ? "zentao-workbench.vsix" : `zentao-workbench-${client}.tar.gz`;
}

export function bundledAssetPath(client: ClientTarget, bundledDir?: string): string {
  const dir = bundledDir ?? fileURLToPath(new URL("../assets", import.meta.url));
  return join(dir, assetFilename(client));
}

export function resolvePackageSource(options: InstallOptions): PackageSource {
  if (options.from) {
    return { kind: "local", location: resolve(options.from) };
  }
  if (!options.version && !options.baseUrl) {
    const bundled = bundledAssetPath(options.client, options.bundledDir);
    if (existsSync(bundled)) {
      return { kind: "bundled", location: bundled };
    }
  }
  return { kind: "remote", location: resolveDownloadUrl(options) };
}

export function resolveDownloadUrl(
  options: Pick<InstallOptions, "client" | "version" | "baseUrl">,
): string {
  const filename = assetFilename(options.client);
  if (options.baseUrl) {
    const base = options.baseUrl.replace(/\/+$/, "");
    return `${base}/${filename}`;
  }
  if (options.version && options.version !== "latest") {
    const tag = options.version.startsWith("v") ? options.version : `v${options.version}`;
    return `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}/${filename}`;
  }
  return `https://github.com/${REPO}/releases/latest/download/${filename}`;
}

export function defaultInstallDir(client: Exclude<ClientTarget, "vscode">): string {
  return join(homedir(), ".zentao-workbench", "plugins", client);
}

export function parseCliArgs(
  argv: readonly string[],
): { command: "help" } | { command: "install"; options: InstallOptions } {
  const args = [...argv];
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    return { command: "help" };
  }
  if (args[0] === "install") args.shift();
  const rawClient = args.shift();
  if (!rawClient || !(SUPPORTED_CLIENTS as readonly string[]).includes(rawClient)) {
    throw new Error(
      `Unsupported client "${rawClient ?? ""}". Choose one of: ${SUPPORTED_CLIENTS.join(", ")}`,
    );
  }
  const options: InstallOptions = { client: rawClient as ClientTarget };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const takeValue = () => {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`Missing value for ${flag}`);
      return value;
    };
    if (flag === "--version" || flag === "-v") options.version = takeValue();
    else if (flag === "--from") options.from = takeValue();
    else if (flag === "--base-url") options.baseUrl = takeValue();
    else if (flag === "--dir") options.dir = takeValue();
    else if (flag === "--profile") options.profile = takeValue();
    else if (flag === "--config") options.config = takeValue();
    else if (flag === "--editor") options.editor = takeValue();
    else if (flag === "--dry-run") options.dryRun = true;
    else throw new Error(`Unknown option: ${flag}`);
  }
  return { command: "install", options };
}

export function formatHelp(): string {
  return [
    "ZenTao Workbench Installer CLI",
    "",
    "Usage:",
    "  npx @zentao-workbench/cli install <client> [options]",
    "",
    "Clients:",
    "  orca       Install ZenTao Workbench plugin into Orca",
    "  paseo      Install ZenTao Workbench plugin into Paseo",
    "  dsh        Install ZenTao Workbench plugin into DSH / DataElement Desktop",
    "  opencode   Register ZenTao Workbench plugin in OpenCode Desktop",
    "  vscode     Install ZenTao Workbench VSIX into VS Code / Cursor / Windsurf",
    "",
    "Options:",
    "  --version <tag>    Release tag (default: latest)",
    "  --from <file>      Install from local .tar.gz or .vsix file (offline)",
    "  --base-url <url>   Custom release download mirror base URL",
    "  --dir <path>       Custom desktop plugin directory (default: ~/.zentao-workbench/plugins/<client>)",
    "  --profile <name>   DSH profile name (for dsh)",
    "  --config <path>    OpenCode config file path (for opencode)",
    "  --editor <cmd>     Editor CLI command (default: code; e.g., cursor, windsurf)",
    "  --dry-run          Show planned actions without writing files or running host CLI",
  ].join("\n");
}

async function loadPackageBytes(
  source: PackageSource,
): Promise<{ bytes: Uint8Array; source: string }> {
  if (source.kind === "local" || source.kind === "bundled") {
    return { bytes: new Uint8Array(await readFile(source.location)), source: source.location };
  }
  const response = await fetch(source.location, {
    redirect: "follow",
    headers: { "User-Agent": "@zentao-workbench/cli" },
  });
  if (!response.ok) {
    throw new Error(`Failed to download ${source.location} (HTTP ${response.status})`);
  }
  return { bytes: new Uint8Array(await response.arrayBuffer()), source: source.location };
}

function runHostCommand(command: string, args: readonly string[]): void {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) {
    throw new Error(`Could not run "${command}": ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Command "${command} ${args.join(" ")}" exited with code ${result.status}`);
  }
}

export function buildHostCommand(
  options: InstallOptions,
  targetPath: string,
): { command: string; args: string[] } | undefined {
  if (options.client === "vscode") {
    return { command: options.editor || "code", args: ["--install-extension", targetPath] };
  }
  if (options.client === "orca") {
    const orca =
      process.env.ORCA_CLI_COMMAND || (process.platform === "linux" ? "orca-ide" : "orca");
    return { command: orca, args: ["plugin", "install", targetPath, "--environment", "local"] };
  }
  if (options.client === "paseo") {
    return { command: "paseo", args: ["plugin", "install", targetPath] };
  }
  if (options.client === "dsh") {
    const profileArgs = options.profile ? ["--profile", options.profile] : [];
    return { command: "dsh", args: ["plugin", ...profileArgs, "add", `file:${targetPath}`] };
  }
  return undefined;
}

async function swapDirectory(staging: string, target: string): Promise<void> {
  const backup = `${target}.prev-${randomUUID()}`;
  let backedUp = false;
  try {
    await rename(target, backup);
    backedUp = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(staging, target);
  } catch (error) {
    if (backedUp) await rename(backup, target).catch(() => undefined);
    throw error;
  }
  if (backedUp) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
}

export async function installClient(
  options: InstallOptions,
  log: (line: string) => void = console.log,
): Promise<{ source: string; targetPath: string }> {
  const resolvedSource = resolvePackageSource(options);
  const sourceLabel = `${resolvedSource.kind}: ${resolvedSource.location}`;

  if (options.client === "vscode") {
    if (options.dryRun) {
      const cmd = buildHostCommand(options, "<temp>/zentao-workbench.vsix");
      log(`[dry-run] source (${resolvedSource.kind}): ${resolvedSource.location}`);
      if (cmd) log(`[dry-run] command: ${cmd.command} ${cmd.args.join(" ")}`);
      return { source: resolvedSource.location, targetPath: "<temp>/zentao-workbench.vsix" };
    }
    log(
      resolvedSource.kind === "remote"
        ? `Downloading ${resolvedSource.location}...`
        : `Using ${sourceLabel}`,
    );
    const loaded = await loadPackageBytes(resolvedSource);
    const workdir = await mkdtemp(join(tmpdir(), "zentao-workbench-vsix-"));
    const vsixPath = join(workdir, "zentao-workbench.vsix");
    try {
      await writeFile(vsixPath, loaded.bytes);
      const cmd = buildHostCommand(options, vsixPath);
      if (cmd) runHostCommand(cmd.command, cmd.args);
      log(`Installed ZenTao Workbench into ${options.editor || "code"}.`);
      return { source: loaded.source, targetPath: vsixPath };
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  }

  const targetDir = resolve(options.dir || defaultInstallDir(options.client));
  if (options.dryRun) {
    const cmd = buildHostCommand(options, targetDir);
    log(`[dry-run] source (${resolvedSource.kind}): ${resolvedSource.location}`);
    log(`[dry-run] target: ${targetDir}`);
    if (cmd) log(`[dry-run] command: ${cmd.command} ${cmd.args.join(" ")}`);
    else log(`[dry-run] opencode config: register file:// URL for ${targetDir}`);
    return { source: resolvedSource.location, targetPath: targetDir };
  }

  log(
    resolvedSource.kind === "remote"
      ? `Downloading ${resolvedSource.location}...`
      : `Using ${sourceLabel}`,
  );
  const loaded = await loadPackageBytes(resolvedSource);
  await mkdir(dirname(targetDir), { recursive: true });
  const staging = `${targetDir}.stage-${randomUUID()}`;
  try {
    const count = await extractTarGz(loaded.bytes, staging);
    if (count === 0) throw new Error("Downloaded archive did not contain any files");
    await swapDirectory(staging, targetDir);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  if (options.client === "opencode") {
    const result = await registerOpenCodePlugin(targetDir, options.config);
    log(
      result.updated
        ? `Registered ZenTao Workbench in ${result.configPath} (${result.entry}).`
        : `ZenTao Workbench is already registered in ${result.configPath}.`,
    );
    return { source: loaded.source, targetPath: targetDir };
  }

  const cmd = buildHostCommand(options, targetDir);
  if (cmd) runHostCommand(cmd.command, cmd.args);
  log(`Installed ZenTao Workbench for ${options.client} (${targetDir}).`);
  return { source: loaded.source, targetPath: targetDir };
}
