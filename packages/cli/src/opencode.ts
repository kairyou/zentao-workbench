import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function resolveOpenCodeConfigPath(explicitPath?: string): Promise<string> {
  if (explicitPath) {
    const requested = resolve(explicitPath);
    return realpath(requested).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return requested;
      throw error;
    });
  }
  const directory =
    process.env.OPENCODE_CONFIG_DIR ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  const candidates = [
    "opencode.json",
    "opencode.jsonc",
    ".opencode/opencode.json",
    ".opencode/opencode.jsonc",
  ];
  for (const name of candidates) {
    const candidate = join(directory, name);
    const exists = await stat(candidate)
      .then((info) => info.isFile())
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
    if (exists) {
      return realpath(candidate).catch(() => candidate);
    }
  }
  return join(directory, "opencode.json");
}

/** Strips JSONC line/block comments and trailing commas for safe read-only parsing. */
function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

/**
 * Adds a file:// plugin entry to opencode.json(c) idempotently.
 * Returns { configPath, updated } without modifying if already present.
 */
export async function registerOpenCodePlugin(
  pluginDirectory: string,
  explicitConfigPath?: string,
): Promise<{ configPath: string; entry: string; updated: boolean }> {
  const configPath = await resolveOpenCodeConfigPath(explicitConfigPath);
  const entry = pathToFileURL(resolve(pluginDirectory)).href;

  const existing = await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}\n";
    throw error;
  });
  const bom = existing.startsWith("\uFEFF") ? "\uFEFF" : "";
  const raw = existing.slice(bom.length).trim() || "{}";
  const parsed = parseJsonc(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid OpenCode config (expected JSON object): ${configPath}`);
  }
  const record = parsed as Record<string, unknown>;
  if (record.plugins !== undefined && !Array.isArray(record.plugins)) {
    throw new Error(`Invalid OpenCode config ("plugins" must be an array): ${configPath}`);
  }
  const plugins = (record.plugins as unknown[] | undefined) ?? [];
  const alreadyPresent = plugins.some(
    (item) =>
      item === entry ||
      (typeof item === "object" &&
        item !== null &&
        (item as { package?: unknown }).package === entry),
  );
  if (alreadyPresent) {
    return { configPath, entry, updated: false };
  }

  const next = { ...record, plugins: [...plugins, entry] };
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const serialized = `${JSON.stringify(next, null, 2).replace(/\n/g, eol)}${eol}`;

  await mkdir(dirname(configPath), { recursive: true });
  const tempPath = `${configPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, bom + serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(tempPath, configPath);
  } finally {
    await rm(tempPath, { force: true });
  }
  return { configPath, entry, updated: true };
}
