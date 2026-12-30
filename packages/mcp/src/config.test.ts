import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatMcpHelp,
  formatSampleClientConfig,
  loadRuntimeConfig,
  parseBooleanEnv,
  parseConfigFromEnv,
  parseMcpCliArgs,
  resolveRuntimeConfig,
} from "./config.js";
import { clearSavedCredentials, loadSavedCredentials, saveCredentials } from "./credentials.js";

const VALID_ENV = {
  ZENTAO_URL: "https://zentao.example.com/zentao/",
  ZENTAO_ACCOUNT: "demo",
  ZENTAO_PASSWORD: "secret-test-password",
};

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("parseBooleanEnv", () => {
  it("parses truthy and falsy strings", () => {
    expect(parseBooleanEnv(undefined, false)).toBe(false);
    expect(parseBooleanEnv(undefined, true)).toBe(true);
    expect(parseBooleanEnv("1")).toBe(true);
    expect(parseBooleanEnv("true")).toBe(true);
    expect(parseBooleanEnv("YES")).toBe(true);
    expect(parseBooleanEnv("0")).toBe(false);
    expect(parseBooleanEnv("false")).toBe(false);
    expect(parseBooleanEnv("")).toBe(false);
  });

  it("rejects unrecognized values", () => {
    expect(() => parseBooleanEnv("maybe")).toThrow(/Invalid boolean value/);
  });
});

describe("parseConfigFromEnv & resolveRuntimeConfig", () => {
  it("defaults to read-write auto TLS and trims trailing slashes", () => {
    const config = parseConfigFromEnv(VALID_ENV);
    expect(config).toEqual({
      baseUrl: "https://zentao.example.com/zentao",
      account: "demo",
      password: "secret-test-password",
      tlsMode: "auto",
      timeoutMs: 15_000,
      readOnly: false,
      dueSoonDays: 3,
      credentialSource: "env",
    });
  });

  it("supports read-only mode via env or CLI override and custom numeric options", () => {
    const fromEnv = parseConfigFromEnv({
      ...VALID_ENV,
      ZENTAO_READ_ONLY: "1",
      ZENTAO_TLS_MODE: "strict",
      ZENTAO_TIMEOUT_MS: "25000",
      ZENTAO_DUE_SOON_DAYS: "5",
    });
    expect(fromEnv.readOnly).toBe(true);
    expect(fromEnv.tlsMode).toBe("strict");
    expect(fromEnv.timeoutMs).toBe(25_000);
    expect(fromEnv.dueSoonDays).toBe(5);

    const fromOverride = parseConfigFromEnv(VALID_ENV, { readOnly: true });
    expect(fromOverride.readOnly).toBe(true);
  });

  it("validates required and optional fields without leaking password", () => {
    expect(() => parseConfigFromEnv({})).toThrow(/login/);
    expect(() => parseConfigFromEnv({ ZENTAO_URL: "https://zentao.example.com" })).toThrow(
      /ZENTAO_ACCOUNT/,
    );
    expect(() =>
      parseConfigFromEnv({ ZENTAO_URL: "https://zentao.example.com", ZENTAO_ACCOUNT: "demo" }),
    ).toThrow(/ZENTAO_PASSWORD/);
    expect(() => parseConfigFromEnv({ ...VALID_ENV, ZENTAO_TLS_MODE: "invalid" })).toThrow(
      /ZENTAO_TLS_MODE/,
    );
    expect(() => parseConfigFromEnv({ ...VALID_ENV, ZENTAO_TIMEOUT_MS: "-1" })).toThrow(
      /ZENTAO_TIMEOUT_MS/,
    );
    expect(() => parseConfigFromEnv({ ...VALID_ENV, ZENTAO_DUE_SOON_DAYS: "99" })).toThrow(
      /ZENTAO_DUE_SOON_DAYS/,
    );

    try {
      parseConfigFromEnv({ ...VALID_ENV, ZENTAO_TLS_MODE: "bad" });
    } catch (error) {
      expect(String(error)).not.toContain("secret-test-password");
    }
  });

  it("never reuses saved credentials across a different ZenTao server or account", () => {
    const saved = {
      baseUrl: "https://a.example.com/zentao",
      account: "alice",
      password: "alice-password",
    };

    // Different server in env must NOT receive alice's saved account/password
    expect(() =>
      resolveRuntimeConfig({ ZENTAO_URL: "https://b.example.com/zentao" }, { saved }),
    ).toThrow(/different ZenTao URL/);

    // Different account in env must NOT receive alice's saved password
    expect(() => resolveRuntimeConfig({ ZENTAO_ACCOUNT: "bob" }, { saved })).toThrow(
      /different account/,
    );

    // Same server + omitted account/password safely reuses saved credentials
    const sameServer = resolveRuntimeConfig(
      { ZENTAO_URL: "https://a.example.com/zentao/" },
      { saved, configPath: "/tmp/mcp.json" },
    );
    expect(sameServer.account).toBe("alice");
    expect(sameServer.password).toBe("alice-password");
    expect(sameServer.credentialSource).toBe("mixed");
  });
});

describe("saved credentials store and loadRuntimeConfig", () => {
  it("saves, loads, falls back, overrides via env, and clears credentials", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zentao-mcp-test-"));
    tempDirs.push(dir);
    const filePath = join(dir, "mcp.json");

    expect(await loadSavedCredentials(filePath)).toBeUndefined();
    expect(await clearSavedCredentials(filePath)).toBe(false);

    await saveCredentials(filePath, {
      baseUrl: "https://zentao.example.com/zentao/",
      account: "alice",
      password: "saved-password",
      tlsMode: "strict",
    });

    const loaded = await loadSavedCredentials(filePath);
    expect(loaded).toEqual({
      baseUrl: "https://zentao.example.com/zentao",
      account: "alice",
      password: "saved-password",
      tlsMode: "strict",
    });

    // Empty env falls back to saved file
    const fromFile = await loadRuntimeConfig({}, { configPath: filePath });
    expect(fromFile.baseUrl).toBe("https://zentao.example.com/zentao");
    expect(fromFile.account).toBe("alice");
    expect(fromFile.password).toBe("saved-password");
    expect(fromFile.tlsMode).toBe("strict");
    expect(fromFile.credentialSource).toBe("file");
    expect(fromFile.configPath).toBe(filePath);

    // Explicit env overrides saved file completely (even if saved file is corrupted)
    await writeFile(filePath, "{broken-json", "utf8");
    const fromEnv = await loadRuntimeConfig(VALID_ENV, { configPath: filePath });
    expect(fromEnv.account).toBe("demo");
    expect(fromEnv.credentialSource).toBe("env");

    // Corrupted saved file fails cleanly when env is missing
    await expect(loadRuntimeConfig({}, { configPath: filePath })).rejects.toThrow(/Invalid JSON/);

    expect(await clearSavedCredentials(filePath)).toBe(true);
    expect(await loadSavedCredentials(filePath)).toBeUndefined();
  });
});

describe("parseMcpCliArgs and formatting", () => {
  it("parses serve, login, logout, check, print-config, help, and version modes", () => {
    expect(parseMcpCliArgs([])).toEqual({ command: "serve", readOnly: false });
    expect(parseMcpCliArgs(["--read-only"])).toEqual({ command: "serve", readOnly: true });
    expect(parseMcpCliArgs(["login", "--tls-mode", "strict", "--config", "/tmp/c.json"])).toEqual({
      command: "login",
      tlsMode: "strict",
      configPath: "/tmp/c.json",
    });
    expect(parseMcpCliArgs(["logout", "--config", "/tmp/c.json"])).toEqual({
      command: "logout",
      configPath: "/tmp/c.json",
    });
    expect(parseMcpCliArgs(["--check", "--read-only"])).toEqual({
      command: "check",
      readOnly: true,
    });
    expect(parseMcpCliArgs(["--print-config", "--with-env"])).toEqual({
      command: "print-config",
      readOnly: false,
      withEnv: true,
    });
    expect(parseMcpCliArgs(["--help"])).toEqual({ command: "help" });
    expect(parseMcpCliArgs(["-v"])).toEqual({ command: "version" });
    expect(() => parseMcpCliArgs(["--unknown"])).toThrow(/Unknown option/);
    expect(() => parseMcpCliArgs(["login", "--config"])).toThrow(/Missing value/);
  });

  it("renders valid minimal and env-based JSON sample client configs and help text", () => {
    const minimal = JSON.parse(formatSampleClientConfig());
    expect(minimal.mcpServers.zentao).toEqual({
      command: "npx",
      args: ["-y", "@zentao-workbench/mcp"],
    });

    const minimalReadOnly = JSON.parse(formatSampleClientConfig({ readOnly: true }));
    expect(minimalReadOnly.mcpServers.zentao.args).toEqual([
      "-y",
      "@zentao-workbench/mcp",
      "--read-only",
    ]);

    const withEnv = JSON.parse(formatSampleClientConfig({ withEnv: true, readOnly: true }));
    expect(withEnv.mcpServers.zentao.env.ZENTAO_URL).toBeDefined();
    expect(withEnv.mcpServers.zentao.env.ZENTAO_READ_ONLY).toBe("1");

    const help = formatMcpHelp();
    expect(help).toContain("login");
    expect(help).toContain("ZENTAO_READ_ONLY");
    expect(help).toContain("@zentao-workbench/mcp");
  });
});
