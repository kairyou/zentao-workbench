import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerOpenCodePlugin } from "./opencode.js";
import {
  type DesktopPackageEntry,
  type DesktopUpdateManifest,
  type RepackOptions,
  type RepackResult,
  type RepackTarget,
  repackOrcaArchiveBytes,
  repackVsixBytes,
  runRepack,
} from "./repack.js";
import { extractTarGz } from "./tar.js";

export {
  type DesktopPackageEntry,
  type DesktopUpdateManifest,
  type RepackOptions,
  type RepackResult,
  type RepackTarget,
  repackOrcaArchiveBytes,
  repackVsixBytes,
};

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
  approve?: string;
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

const VALID_REPACK_TARGETS = new Set<RepackTarget>(["all", "vscode", "orca", "desktop"]);

export function parseCliArgs(
  argv: readonly string[],
):
  | { command: "help" }
  | { command: "install"; options: InstallOptions }
  | { command: "repack"; options: RepackOptions } {
  const args = [...argv];
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    return { command: "help" };
  }
  if (args[0] === "repack") {
    args.shift();
    let out = "";
    const options: Omit<RepackOptions, "out"> = {};
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      const takeValue = () => {
        const value = args[++i];
        if (!value || value.startsWith("-")) throw new Error(`Missing value for ${flag}`);
        return value;
      };
      if (flag === "--out" || flag === "-o") out = takeValue();
      else if (flag === "--only") {
        const target = takeValue() as RepackTarget;
        if (!VALID_REPACK_TARGETS.has(target)) {
          throw new Error(
            `Unsupported --only target "${target}". Choose one of: all, vscode, orca, desktop`,
          );
        }
        options.only = target;
      } else if (flag === "--version" || flag === "-v") options.version = takeValue();
      else if (flag === "--base-url") options.baseUrl = takeValue();
      else if (flag === "--vscode-feed-url") options.vscodeFeedUrl = takeValue();
      else if (flag === "--vscode-filename") options.vscodeFilename = takeValue();
      else if (flag === "--vscode-id") options.vscodeId = takeValue();
      else if (flag === "--vscode-version") options.vscodeVersion = takeValue();
      else if (flag === "--default-zentao-url") options.defaultZenTaoUrl = takeValue();
      else if (flag === "--default-gateway-url") options.defaultGatewayUrl = takeValue();
      else if (flag === "--default-model-field") options.defaultModelField = takeValue();
      else if (flag === "--orca-update-base") options.orcaUpdateBase = takeValue();
      else if (flag === "--build") {
        const raw = takeValue();
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw new Error(`Invalid --build "${raw}". Expected a positive integer.`);
        }
        options.build = parsed;
      } else throw new Error(`Unknown option: ${flag}`);
    }
    if (!out) throw new Error("Missing required option: --out <dir>");
    return { command: "repack", options: { out, ...options } };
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
    else if (flag === "--approve") options.approve = takeValue();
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
    "  npx @zentao-workbench/cli repack --out <dir> [options]",
    "",
    "Clients:",
    "  orca       Install ZenTao Workbench plugin into Orca",
    "  paseo      Install ZenTao Workbench plugin into Paseo",
    "  dsh        Install ZenTao Workbench plugin into DSH / DataElement Desktop",
    "  opencode   Register ZenTao Workbench plugin in OpenCode Desktop",
    "  vscode     Install ZenTao Workbench VSIX into VS Code / Cursor / Windsurf",
    "",
    "Install options:",
    "  --version <tag>    Release tag (default: bundled package, or latest)",
    "  --from <file>      Install from local .tar.gz or .vsix file (offline)",
    "  --base-url <url>   Custom release download mirror base URL",
    "  --dir <path>       Custom desktop plugin directory (default: ~/.zentao-workbench/plugins/<client>)",
    "  --profile <name>   DSH profile name (for dsh)",
    "  --approve <code>   Orca permission approval fingerprint (for orca)",
    "  --config <path>    OpenCode config file path (for opencode)",
    "  --editor <cmd>     Editor CLI command (default: code; e.g., cursor, windsurf)",
    "  --dry-run          Show planned actions without writing files or running host CLI",
    "",
    "Repack options (repackage bundled artifacts with custom update feed & defaults):",
    "  --out <dir>                 Output directory (required)",
    "  --only <target>             all | vscode | orca | desktop (default: all)",
    "  --vscode-feed-url <url>     Custom VS Code latest.json URL injected into dist/distribution.json",
    "  --vscode-filename <name>    Output VSIX filename (default: zentao-workbench.vsix)",
    "  --vscode-id <pub.name>      Override VS Code extension publisher.name",
    "  --vscode-version <x.y.z>    Override VS Code extension version",
    "  --default-zentao-url <url>  Default ZenTao URL injected into VS Code extension",
    "  --default-gateway-url <url> Default AI commit gateway URL in VS Code package.json",
    "  --default-model-field <f>   Default model field name in VS Code package.json",
    "  --orca-update-base <url/>   Custom Orca update base URL (must end with '/')",
    "  --build <n>                 Monotonic build number for Orca updates",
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

export function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export interface HostCommandOutcome {
  status: number | null;
  notFound: boolean;
  errorMessage?: string;
}

function runHostCommand(command: string, args: readonly string[]): HostCommandOutcome {
  const direct = spawnSync(command, args, { stdio: "inherit", windowsHide: false });
  if (!direct.error) {
    return { status: direct.status, notFound: direct.status === 127 };
  }
  const code = (direct.error as NodeJS.ErrnoException).code;
  if (process.platform === "win32" && code === "ENOENT") {
    const commandLine = [quoteWindowsArg(command), ...args.map(quoteWindowsArg)].join(" ");
    const viaCmd = spawnSync("cmd.exe", ["/d", "/s", "/c", `"${commandLine}"`], {
      stdio: "inherit",
      windowsVerbatimArguments: true,
    });
    if (!viaCmd.error) {
      return { status: viaCmd.status, notFound: viaCmd.status === 9009 };
    }
    return { status: null, notFound: true, errorMessage: viaCmd.error.message };
  }
  return {
    status: null,
    notFound: code === "ENOENT",
    errorMessage: direct.error.message,
  };
}

const MACOS_EDITOR_PATHS: Readonly<Record<string, string>> = {
  code: "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
  cursor: "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
  windsurf: "/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf",
};

export function buildHostCommand(
  options: InstallOptions,
  targetPath: string,
): { command: string; args: string[] } | undefined {
  if (options.client === "vscode") {
    const editor = options.editor || "code";
    return { command: editor, args: ["--install-extension", targetPath] };
  }
  if (options.client === "orca") {
    const orca =
      process.env.ORCA_CLI_COMMAND || (process.platform === "linux" ? "orca-ide" : "orca");
    const approveArgs = options.approve ? ["--approve", options.approve] : [];
    return {
      command: orca,
      args: ["plugin", "install", targetPath, "--environment", "local", ...approveArgs],
    };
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

async function swapDirectory(staging: string, target: string, client: string): Promise<void> {
  const backup = `${target}.prev-${randomUUID()}`;
  let backedUp = false;
  try {
    await rename(target, backup);
    backedUp = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EBUSY") {
      throw new Error(
        `Target directory "${target}" is locked by a running process. Close ${client} and retry.`,
      );
    }
    if (code !== "ENOENT") throw error;
  }
  try {
    await rename(staging, target);
  } catch (error) {
    if (backedUp) await rename(backup, target).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EBUSY") {
      throw new Error(
        `Target directory "${target}" is locked by a running process. Close ${client} and retry.`,
      );
    }
    throw error;
  }
  if (backedUp) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
}

export function postInstallHint(client: ClientTarget, targetPath: string): string {
  switch (client) {
    case "vscode":
      return "Done. If upgrading an existing install, run 'Developer: Reload Window' in your editor.";
    case "orca":
      return "Done. Open 'ZenTao' (禅道) from Orca's right sidebar.";
    case "paseo":
      return "Done. Open 'ZenTao' (禅道) in Paseo Workspace or Explorer.";
    case "dsh":
      return `Done. Add 'ZenTao' (禅道) in DSH's right sidebar (installed from ${targetPath}).`;
    case "opencode":
      return "Done. Open a session in OpenCode Desktop and add 'ZenTao' (禅道) from the '+' sidebar menu.";
  }
}

export async function installClient(
  options: InstallOptions,
  log: (line: string) => void = console.log,
): Promise<{ source: string; targetPath: string; approvalRequired?: boolean }> {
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
      if (cmd) {
        let outcome = runHostCommand(cmd.command, cmd.args);
        if (outcome.notFound && process.platform === "darwin") {
          const fallback = MACOS_EDITOR_PATHS[cmd.command];
          if (fallback && existsSync(fallback)) {
            outcome = runHostCommand(fallback, cmd.args);
          }
        }
        if (outcome.notFound) {
          const savedDir = join(homedir(), ".zentao-workbench");
          const savedVsix = join(savedDir, "zentao-workbench.vsix");
          await mkdir(savedDir, { recursive: true });
          await writeFile(savedVsix, loaded.bytes);
          throw new Error(
            `Editor CLI "${cmd.command}" was not found in PATH.\n` +
              `Saved VSIX to: ${savedVsix}\n` +
              `Install it manually via 'Extensions: Install from VSIX...', or install '${cmd.command}' in PATH and retry.`,
          );
        }
        if (outcome.status !== 0) {
          throw new Error(
            `Command "${cmd.command} ${cmd.args.join(" ")}" failed (exit code ${outcome.status ?? "unknown"}).`,
          );
        }
      }
      log(`Installed ZenTao Workbench into ${options.editor || "code"}.`);
      log(postInstallHint("vscode", vsixPath));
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
    await swapDirectory(staging, targetDir, options.client);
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
    log(postInstallHint("opencode", targetDir));
    return { source: loaded.source, targetPath: targetDir };
  }

  const cmd = buildHostCommand(options, targetDir);
  if (cmd) {
    const outcome = runHostCommand(cmd.command, cmd.args);
    if (options.client === "orca" && outcome.status === 3) {
      log("");
      log("Orca requires your permission approval before enabling this plugin.");
      log(
        "Review the permissions printed above, then re-run the exact --approve command from Orca, or run:",
      );
      log("  npx @zentao-workbench/cli install orca --approve <fingerprint>");
      return { source: loaded.source, targetPath: targetDir, approvalRequired: true };
    }
    if (outcome.notFound) {
      throw new Error(
        `Host CLI "${cmd.command}" was not found in PATH.\n` +
          `Plugin files have already been extracted to: ${targetDir}\n` +
          `You can import that directory directly in ${options.client} or add "${cmd.command}" to PATH and retry.`,
      );
    }
    if (outcome.status !== 0) {
      const extra =
        options.client === "dsh" && !options.profile
          ? "\nHint: DSH desktop often requires '--profile desktop'."
          : "";
      throw new Error(
        `Command "${cmd.command} ${cmd.args.join(" ")}" failed (exit code ${outcome.status ?? "unknown"}).` +
          `\nExtracted files remain at: ${targetDir}${extra}`,
      );
    }
  }
  log(`Installed ZenTao Workbench for ${options.client} (${targetDir}).`);
  log(postInstallHint(options.client, targetDir));
  return { source: loaded.source, targetPath: targetDir };
}

export async function repackClients(
  options: RepackOptions,
  log: (line: string) => void = console.log,
): Promise<RepackResult> {
  return runRepack(
    options,
    async (client) => {
      const source = resolvePackageSource({
        client,
        version: options.version,
        baseUrl: options.baseUrl,
        bundledDir: options.bundledDir,
      });
      const loaded = await loadPackageBytes(source);
      return loaded.bytes;
    },
    log,
  );
}
