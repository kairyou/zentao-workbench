import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizeBaseUrl, type TlsMode } from "@zentao-workbench/client";

export interface SavedMcpCredentials {
  baseUrl: string;
  account: string;
  password: string;
  tlsMode?: TlsMode;
  timeoutMs?: number;
  dueSoonDays?: number;
  readOnly?: boolean;
}

const VALID_TLS_MODES = new Set<TlsMode>(["auto", "strict", "insecure"]);

export function defaultCredentialsPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env.ZENTAO_MCP_CONFIG?.trim();
  if (override) return resolve(override);
  return join(homedir(), ".zentao-workbench", "mcp.json");
}

export async function loadSavedCredentials(
  filePath: string,
): Promise<SavedMcpCredentials | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in saved ZenTao MCP config: ${filePath}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid saved ZenTao MCP config structure: ${filePath}`);
  }

  const record = parsed as Record<string, unknown>;
  const rawUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim() : "";
  const account = typeof record.account === "string" ? record.account.trim() : "";
  const password = typeof record.password === "string" ? record.password : "";
  if (!rawUrl || !account || !password) {
    throw new Error(
      `Saved ZenTao MCP config at ${filePath} is incomplete. Re-run 'npx @zentao-workbench/mcp login'.`,
    );
  }

  const baseUrl = normalizeBaseUrl(rawUrl).toString().replace(/\/+$/, "");
  const tlsMode =
    typeof record.tlsMode === "string" && VALID_TLS_MODES.has(record.tlsMode as TlsMode)
      ? (record.tlsMode as TlsMode)
      : undefined;
  const timeoutMs =
    typeof record.timeoutMs === "number" &&
    Number.isFinite(record.timeoutMs) &&
    record.timeoutMs > 0
      ? Math.round(record.timeoutMs)
      : undefined;
  const dueSoonDays =
    typeof record.dueSoonDays === "number" &&
    Number.isInteger(record.dueSoonDays) &&
    record.dueSoonDays >= 0 &&
    record.dueSoonDays <= 60
      ? record.dueSoonDays
      : undefined;
  const readOnly = typeof record.readOnly === "boolean" ? record.readOnly : undefined;

  return {
    baseUrl,
    account,
    password,
    ...(tlsMode ? { tlsMode } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(dueSoonDays !== undefined ? { dueSoonDays } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
  };
}

export async function saveCredentials(
  filePath: string,
  credentials: SavedMcpCredentials,
): Promise<string> {
  const normalizedUrl = normalizeBaseUrl(credentials.baseUrl).toString().replace(/\/+$/, "");
  const payload: SavedMcpCredentials = {
    baseUrl: normalizedUrl,
    account: credentials.account.trim(),
    password: credentials.password,
    ...(credentials.tlsMode ? { tlsMode: credentials.tlsMode } : {}),
    ...(credentials.timeoutMs !== undefined ? { timeoutMs: credentials.timeoutMs } : {}),
    ...(credentials.dueSoonDays !== undefined ? { dueSoonDays: credentials.dueSoonDays } : {}),
    ...(credentials.readOnly !== undefined ? { readOnly: credentials.readOnly } : {}),
  };

  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    await chmod(dir, 0o700).catch(() => undefined);
    await chmod(filePath, 0o600).catch(() => undefined);
  }
  return filePath;
}

export async function clearSavedCredentials(filePath: string): Promise<boolean> {
  try {
    await rm(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
