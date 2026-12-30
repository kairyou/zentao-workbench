import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PanelStorage } from "./panel-session";

export function draftDirectory(client: "orca" | "opencode" | "dsh" | "paseo"): string {
  return join(homedir(), ".zentao-workbench", "drafts", client);
}

export function snapshotStorage(client: "orca" | "opencode" | "dsh" | "paseo"): PanelStorage {
  return filePanelStorage(join(homedir(), ".zentao-workbench", "snapshots", client));
}

export function filePanelStorage(directory: string): PanelStorage {
  const pathFor = (key: string) => join(directory, `${encodeURIComponent(key)}.json`);
  return {
    async read(key) {
      try {
        return JSON.parse(await readFile(pathFor(key), "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return null;
      }
    },
    async write(key, value) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(value), {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, pathFor(key));
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}
