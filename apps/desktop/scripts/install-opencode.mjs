import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { applyEdits, modify, parse } from "jsonc-parser";

async function defaultConfigPath() {
  const directory =
    process.env.OPENCODE_CONFIG_DIR ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  const paths = [
    "opencode.json",
    "opencode.jsonc",
    ".opencode/opencode.json",
    ".opencode/opencode.jsonc",
  ];
  for (const name of paths) {
    const path = join(directory, name);
    if (
      await stat(path)
        .then((info) => info.isFile())
        .catch((error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        })
    )
      return path;
  }
  return join(directory, paths[0]);
}

export async function installOpenCode(directory, args) {
  const [flag, filename] = args;
  if (args.length && (args.length !== 2 || flag !== "--config" || !filename)) {
    throw new Error("OpenCode installer options: [--config <opencode.json or opencode.jsonc>]");
  }
  const requestedPath = filename ? resolve(filename) : await defaultConfigPath();
  const configPath = await realpath(requestedPath).catch((error) => {
    if (error.code === "ENOENT") return requestedPath;
    throw error;
  });
  const readConfig = () =>
    readFile(configPath, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "{}\n";
      throw error;
    });
  const content = await readConfig();
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = content.slice(bom.length);
  const errors = [];
  const config = parse(text, errors, { allowTrailingComma: true });
  if (
    errors.length ||
    !config ||
    typeof config !== "object" ||
    Array.isArray(config) ||
    (config.plugins !== undefined && !Array.isArray(config.plugins))
  ) {
    throw new Error(`Invalid OpenCode config: ${configPath}`);
  }
  const entry = pathToFileURL(directory).href;
  if (config.plugins?.some((plugin) => plugin === entry || plugin?.package === entry)) {
    console.log(`ZenTao workbench already configured in ${configPath}`);
    return;
  }
  const options = {
    formattingOptions: {
      insertSpaces: true,
      tabSize: 2,
      eol: text.includes("\r\n") ? "\r\n" : "\n",
    },
  };
  const edits =
    config.plugins === undefined
      ? modify(text, ["plugins"], [entry], options)
      : modify(text, ["plugins", -1], entry, { ...options, isArrayInsertion: true });
  await mkdir(dirname(configPath), { recursive: true });
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bom + applyEdits(text, edits), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    if ((await readConfig()) !== content)
      throw new Error(`Configuration changed during install: ${configPath}`);
    await rename(temporary, configPath);
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(
    `ZenTao workbench configured in ${configPath}. Open a session in OpenCode Desktop 2.4.3.`,
  );
}
