#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { normalizeBaseUrl, type TlsMode, ZenTaoClient } from "@zentao-workbench/client";
import {
  formatMcpHelp,
  formatSampleClientConfig,
  loadRuntimeConfig,
  parseMcpCliArgs,
} from "./config.js";
import {
  clearSavedCredentials,
  defaultCredentialsPath,
  loadSavedCredentials,
  saveCredentials,
} from "./credentials.js";
import { formatErrorMessage } from "./format.js";
import { createZenTaoMcpServer } from "./server.js";

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

async function promptLine(label: string, defaultValue?: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    const answer = (await rl.question(`${label}${suffix}: `)).trim();
    return answer || defaultValue || "";
  } finally {
    rl.close();
  }
}

async function promptSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return promptLine(label);
  }
  return new Promise<string>((resolveSecret, rejectSecret) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    stderr.write(`${label}: `);
    let value = "";
    const previousRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(Boolean(previousRaw));
      stdin.pause();
    };

    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup();
          stderr.write("\n");
          rejectSecret(new Error("Canceled."));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          stderr.write("\n");
          resolveSecret(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };

    stdin.on("data", onData);
  });
}

async function runLogin(options: { configPath?: string; tlsMode?: TlsMode }): Promise<void> {
  const filePath = options.configPath
    ? resolve(options.configPath)
    : defaultCredentialsPath(process.env);
  const existing = await loadSavedCredentials(filePath).catch(() => undefined);

  const rawUrl = await promptLine(
    "ZenTao URL (e.g. https://zentao.example.com/zentao)",
    existing?.baseUrl,
  );
  if (!rawUrl) throw new Error("ZenTao URL is required.");
  const baseUrl = normalizeBaseUrl(rawUrl).toString().replace(/\/+$/, "");

  const account = await promptLine("ZenTao account", existing?.account);
  if (!account) throw new Error("ZenTao account is required.");

  const password = await promptSecret("ZenTao password");
  if (!password) throw new Error("ZenTao password is required.");

  const tlsMode = options.tlsMode ?? existing?.tlsMode ?? "auto";
  process.stderr.write(`Verifying connection to ${baseUrl}...\n`);
  const client = new ZenTaoClient({ baseUrl, account, password, tlsMode });
  const connection = await client.connect();

  await saveCredentials(filePath, { baseUrl, account, password, tlsMode });
  process.stdout.write(
    [
      `Signed in as ${connection.user.displayName} (${connection.user.account}) via ZenTao API ${connection.capabilities.apiVersion}.`,
      `Saved credentials to: ${filePath}`,
      "",
      "Add this to your MCP client config (no password needed in mcp.json):",
      formatSampleClientConfig({ withEnv: false }),
      "",
    ].join("\n"),
  );
}

async function runLogout(configPath?: string): Promise<void> {
  const filePath = configPath ? resolve(configPath) : defaultCredentialsPath(process.env);
  const removed = await clearSavedCredentials(filePath);
  process.stdout.write(
    removed
      ? `Removed saved ZenTao MCP credentials: ${filePath}\n`
      : `No saved ZenTao MCP credentials found at: ${filePath}\n`,
  );
}

async function main(): Promise<void> {
  const version = readPackageVersion();
  const parsed = parseMcpCliArgs(process.argv.slice(2));

  if (parsed.command === "help") {
    process.stdout.write(`${formatMcpHelp()}\n`);
    return;
  }

  if (parsed.command === "version") {
    process.stdout.write(`${version}\n`);
    return;
  }

  if (parsed.command === "login") {
    await runLogin({ configPath: parsed.configPath, tlsMode: parsed.tlsMode });
    return;
  }

  if (parsed.command === "logout") {
    await runLogout(parsed.configPath);
    return;
  }

  if (parsed.command === "print-config") {
    process.stdout.write(
      `${formatSampleClientConfig({ readOnly: parsed.readOnly, withEnv: parsed.withEnv })}\n`,
    );
    return;
  }

  const config = await loadRuntimeConfig(process.env, {
    readOnly: parsed.readOnly,
    configPath: parsed.configPath,
  });
  const createClient = () =>
    new ZenTaoClient({
      baseUrl: config.baseUrl,
      account: config.account,
      password: config.password,
      tlsMode: config.tlsMode,
      timeoutMs: config.timeoutMs,
    });

  if (parsed.command === "check") {
    const client = createClient();
    const connection = await client.connect();
    const mode = config.readOnly ? "read-only" : "read-write";
    const source = config.configPath
      ? `${config.credentialSource} (${config.configPath})`
      : config.credentialSource;
    process.stdout.write(
      `Connected to ${config.baseUrl} as ${connection.user.displayName} (${connection.user.account}) via ZenTao API ${connection.capabilities.apiVersion} [mode: ${mode}, auth: ${source}]\n`,
    );
    return;
  }

  const server = createZenTaoMcpServer({
    client: createClient,
    readOnly: config.readOnly,
    dueSoonDays: config.dueSoonDays,
    version,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  process.stderr.write(`${formatErrorMessage(error)}\n`);
  process.exitCode = 1;
});
