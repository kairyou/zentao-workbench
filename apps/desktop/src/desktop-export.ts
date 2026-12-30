import { execFile, spawn } from "node:child_process";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

export function localExportRoot(): string {
  return join(homedir(), "Downloads", "ZenTao");
}

export async function copyPreparedExport(source: string, root: string, current: () => boolean) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const base = join(root, basename(source));
  for (let index = 1; index <= 100; index++) {
    if (!current()) throw new Error("Export connection changed");
    const directory = index === 1 ? base : `${base}-${index}`;
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      // Copy children individually so `errorOnExist: true` does not reject the newly created empty directory on Node 24.13+.
      for (const entry of await readdir(source)) {
        await cp(join(source, entry), join(directory, entry), {
          recursive: true,
          force: false,
          errorOnExist: true,
        });
      }
      if (!current()) throw new Error("Export connection changed");
      return directory;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  throw new Error("Too many exports of this item in the folder");
}

function openInExplorer(directory: string): Promise<void> {
  const executable = join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [directory], { env, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      // Explorer can exit with code 1 after delegating to a running window.
      child.unref();
      resolve();
    });
  });
}

async function openInFinder(directory: string): Promise<void> {
  await promisify(execFile)("/usr/bin/open", [directory], { timeout: 10_000 });
}

export function localFolderExport() {
  return {
    exportRoot: localExportRoot(),
    agentImageCacheDirectory: join(tmpdir(), "zentao-workbench-images"),
    openExportDirectory:
      process.platform === "win32"
        ? openInExplorer
        : process.platform === "darwin"
          ? openInFinder
          : undefined,
  };
}
