import { resolve } from "node:path";
import { normalizeBaseUrl, type TlsMode } from "@zentao-workbench/client";
import {
  defaultCredentialsPath,
  loadSavedCredentials,
  type SavedMcpCredentials,
} from "./credentials.js";

export type ConfigCredentialSource = "env" | "file" | "mixed";

export interface ZenTaoMcpConfig {
  baseUrl: string;
  account: string;
  password: string;
  tlsMode: TlsMode;
  timeoutMs: number;
  readOnly: boolean;
  dueSoonDays: number;
  credentialSource: ConfigCredentialSource;
  configPath?: string;
}

export type McpCliCommand =
  | { command: "help" }
  | { command: "version" }
  | { command: "login"; configPath?: string; tlsMode?: TlsMode }
  | { command: "logout"; configPath?: string }
  | { command: "print-config"; readOnly: boolean; withEnv: boolean; configPath?: string }
  | { command: "check"; readOnly: boolean; configPath?: string }
  | { command: "serve"; readOnly: boolean; configPath?: string };

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);
const FALSY_ENV = new Set(["0", "false", "no", "off", ""]);
const VALID_TLS_MODES = new Set<TlsMode>(["auto", "strict", "insecure"]);

export function parseBooleanEnv(value: string | undefined, defaultValue = false): boolean {
  if (value === undefined) return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (TRUTHY_ENV.has(normalized)) return true;
  if (FALSY_ENV.has(normalized)) return false;
  throw new Error(`Invalid boolean value "${value}". Expected 1/true or 0/false.`);
}

export function parseTlsMode(value: string): TlsMode {
  const normalized = value.trim().toLowerCase() as TlsMode;
  if (!VALID_TLS_MODES.has(normalized)) {
    throw new Error(`Invalid ZENTAO_TLS_MODE "${value}". Expected auto, strict, or insecure.`);
  }
  return normalized;
}

export function resolveRuntimeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: {
    saved?: SavedMcpCredentials;
    configPath?: string;
    readOnly?: boolean;
  } = {},
): ZenTaoMcpConfig {
  const saved = options.saved;
  const envRawUrl = env.ZENTAO_URL?.trim();
  const rawUrl = envRawUrl || saved?.baseUrl;
  if (!rawUrl) {
    throw new Error(
      "Missing ZenTao configuration. Run 'npx -y @zentao-workbench/mcp login' or set ZENTAO_URL, ZENTAO_ACCOUNT, and ZENTAO_PASSWORD.",
    );
  }
  const baseUrl = normalizeBaseUrl(rawUrl).toString().replace(/\/+$/, "");

  // Never reuse saved credentials when env explicitly targets a different ZenTao server.
  const sameServer = saved !== undefined && baseUrl === saved.baseUrl;
  const envAccount = env.ZENTAO_ACCOUNT?.trim();
  const account = envAccount || (sameServer ? saved.account : undefined);
  if (!account) {
    throw new Error(
      saved && !sameServer
        ? "Missing ZENTAO_ACCOUNT environment variable (saved credentials belong to a different ZenTao URL)."
        : "Missing ZENTAO_ACCOUNT environment variable (or run 'npx -y @zentao-workbench/mcp login').",
    );
  }

  // Never reuse a saved password when env explicitly selects a different account.
  const sameAccount = sameServer && account.toLowerCase() === saved.account.toLowerCase();
  const envPassword = env.ZENTAO_PASSWORD;
  const password =
    envPassword !== undefined && envPassword !== ""
      ? envPassword
      : sameAccount
        ? saved.password
        : "";
  if (!password) {
    throw new Error(
      sameServer && !sameAccount
        ? "Missing ZENTAO_PASSWORD environment variable (saved credentials belong to a different account)."
        : "Missing ZENTAO_PASSWORD environment variable (or run 'npx -y @zentao-workbench/mcp login').",
    );
  }

  const tlsMode = env.ZENTAO_TLS_MODE?.trim()
    ? parseTlsMode(env.ZENTAO_TLS_MODE)
    : (saved?.tlsMode ?? "auto");

  let timeoutMs = saved?.timeoutMs ?? 15_000;
  if (env.ZENTAO_TIMEOUT_MS?.trim()) {
    const parsed = Number(env.ZENTAO_TIMEOUT_MS.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(
        `Invalid ZENTAO_TIMEOUT_MS "${env.ZENTAO_TIMEOUT_MS}". Expected positive ms.`,
      );
    }
    timeoutMs = Math.round(parsed);
  }

  let dueSoonDays = saved?.dueSoonDays ?? 3;
  if (env.ZENTAO_DUE_SOON_DAYS?.trim()) {
    const parsed = Number(env.ZENTAO_DUE_SOON_DAYS.trim());
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 60) {
      throw new Error(
        `Invalid ZENTAO_DUE_SOON_DAYS "${env.ZENTAO_DUE_SOON_DAYS}". Expected integer 0..60.`,
      );
    }
    dueSoonDays = parsed;
  }

  const readOnly =
    options.readOnly === true || parseBooleanEnv(env.ZENTAO_READ_ONLY, saved?.readOnly ?? false);

  const usedEnvCreds = Boolean(envRawUrl || envAccount || envPassword);
  const usedSavedCreds =
    (!envRawUrl && Boolean(saved?.baseUrl)) ||
    (!envAccount && sameServer) ||
    (!envPassword && sameAccount);
  const credentialSource: ConfigCredentialSource =
    usedEnvCreds && usedSavedCreds ? "mixed" : usedSavedCreds ? "file" : "env";

  return {
    baseUrl,
    account,
    password,
    tlsMode,
    timeoutMs,
    readOnly,
    dueSoonDays,
    credentialSource,
    ...(usedSavedCreds && options.configPath ? { configPath: options.configPath } : {}),
  };
}

export function parseConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: { readOnly?: boolean } = {},
): ZenTaoMcpConfig {
  return resolveRuntimeConfig(env, overrides);
}

export async function loadRuntimeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { readOnly?: boolean; configPath?: string } = {},
): Promise<ZenTaoMcpConfig> {
  const filePath = options.configPath ? resolve(options.configPath) : defaultCredentialsPath(env);
  const allEnvCredsSet = Boolean(
    env.ZENTAO_URL?.trim() && env.ZENTAO_ACCOUNT?.trim() && env.ZENTAO_PASSWORD,
  );
  // Skip reading disk when all 3 credentials are explicitly provided via env.
  const saved = allEnvCredsSet ? undefined : await loadSavedCredentials(filePath);
  return resolveRuntimeConfig(env, {
    saved,
    configPath: filePath,
    readOnly: options.readOnly,
  });
}

export function parseMcpCliArgs(argv: readonly string[]): McpCliCommand {
  const args = [...argv];
  if (args.includes("-h") || args.includes("--help")) return { command: "help" };
  if (args.includes("-v") || args.includes("--version")) return { command: "version" };

  let subcommand: "serve" | "login" | "logout" = "serve";
  if (args[0] === "login" || args[0] === "logout") {
    subcommand = args.shift() as "login" | "logout";
  }

  let readOnly = false;
  let withEnv = false;
  let check = false;
  let printConfig = false;
  let configPath: string | undefined;
  let tlsMode: TlsMode | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const takeValue = () => {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    if (arg === "--read-only") readOnly = true;
    else if (arg === "--with-env") withEnv = true;
    else if (arg === "--check") check = true;
    else if (arg === "--print-config") printConfig = true;
    else if (arg === "--config") configPath = takeValue();
    else if (arg === "--tls-mode") tlsMode = parseTlsMode(takeValue());
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (subcommand === "login") {
    return {
      command: "login",
      ...(configPath ? { configPath } : {}),
      ...(tlsMode ? { tlsMode } : {}),
    };
  }
  if (subcommand === "logout") {
    return {
      command: "logout",
      ...(configPath ? { configPath } : {}),
    };
  }
  if (check) {
    return {
      command: "check",
      readOnly,
      ...(configPath ? { configPath } : {}),
    };
  }
  if (printConfig) {
    return {
      command: "print-config",
      readOnly,
      withEnv,
      ...(configPath ? { configPath } : {}),
    };
  }
  return {
    command: "serve",
    readOnly,
    ...(configPath ? { configPath } : {}),
  };
}

export function formatSampleClientConfig(
  options: { readOnly?: boolean; withEnv?: boolean } = {},
): string {
  const readOnly = options.readOnly ?? false;
  const withEnv = options.withEnv ?? false;
  const args = ["-y", "@zentao-workbench/mcp"];
  const serverConfig: Record<string, unknown> = {
    command: "npx",
    args,
  };

  if (withEnv) {
    const env: Record<string, string> = {
      ZENTAO_URL: "https://zentao.example.com/zentao",
      ZENTAO_ACCOUNT: "your-account",
      ZENTAO_PASSWORD: "your-password",
    };
    if (readOnly) env.ZENTAO_READ_ONLY = "1";
    serverConfig.env = env;
  } else if (readOnly) {
    args.push("--read-only");
  }

  return JSON.stringify(
    {
      mcpServers: {
        zentao: serverConfig,
      },
    },
    null,
    2,
  );
}

export function formatMcpHelp(): string {
  return [
    "ZenTao Workbench MCP Server (@zentao-workbench/mcp)",
    "",
    "Usage:",
    "  npx -y @zentao-workbench/mcp [command] [options]",
    "",
    "Commands:",
    "  (default)        Start the MCP server over stdio",
    "  login            Sign in interactively and save credentials to ~/.zentao-workbench/mcp.json (0600)",
    "  logout           Remove saved credentials file",
    "",
    "Options:",
    "  --read-only      Disable write tools (comments, work hours, transitions)",
    "  --check          Verify ZenTao connection (env or saved login) and exit",
    "  --print-config   Print sample MCP client JSON configuration (add --with-env for env vars)",
    "  --config <path>  Custom saved credentials file path (default: ~/.zentao-workbench/mcp.json)",
    "  --tls-mode <m>   TLS mode for login: auto | strict | insecure (default: auto)",
    "  -v, --version    Show version and exit",
    "  -h, --help       Show this help message",
    "",
    "Environment variables (override saved login when set):",
    "  ZENTAO_URL             ZenTao base URL (e.g. https://zentao.example.com/zentao)",
    "  ZENTAO_ACCOUNT         ZenTao account name",
    "  ZENTAO_PASSWORD        ZenTao password",
    "  ZENTAO_MCP_CONFIG      Custom saved credentials file path",
    "  ZENTAO_READ_ONLY       Set to 1/true to disable all write tools (default: 0)",
    "  ZENTAO_TLS_MODE        auto | strict | insecure (default: auto)",
    "  ZENTAO_TIMEOUT_MS      Request timeout in ms (default: 15000)",
    "  ZENTAO_DUE_SOON_DAYS   Days threshold for due-soon classification (default: 3)",
    "",
    "Quick setup (no plaintext password in mcp.json):",
    "  1. npx -y @zentao-workbench/mcp login",
    "  2. Add to Claude Code / Cursor / Windsurf / OpenCode:",
    formatSampleClientConfig({ withEnv: false }),
  ].join("\n");
}
