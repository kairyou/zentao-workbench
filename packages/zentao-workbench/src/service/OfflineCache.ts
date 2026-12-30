import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ConnectionProfile,
  WorkItemDetailView,
  WorkItemKind,
  WorkItemListItem,
} from "@zentao-workbench/protocol";
import { copyDetailImages, readCachedDetail } from "./DetailFiles";

/**
 * Windows refuses a rename while antivirus or the indexer briefly holds a file
 * that was just written, reporting EPERM, EACCES or EBUSY. Retry those with a
 * short backoff (about one second in total) before giving up.
 */
const RETRYABLE_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRIES = 8;
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME.has(code) || attempt >= RENAME_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, 10 * 2 ** attempt)));
    }
  }
}

/** Best-effort removal; Node retries busy files itself, and leftovers are pruned later. */
function remove(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
    () => undefined,
  );
}

/** Work folders a save leaves behind only when the process stops mid-save. */
const LEFTOVER = /^(pending|replaced)-[0-9a-f-]{36}$/;

export interface CachedList {
  items: WorkItemListItem[];
  updatedAt: string;
}
export class OfflineCache {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    readonly root: string,
    private readonly maxBytes = 200 * 1024 * 1024,
    private readonly maxDetails = 100,
  ) {}
  private folder(profile: ConnectionProfile) {
    const identity = JSON.stringify([profile.baseUrl.replace(/\/+$/, ""), profile.account]);
    return join(this.root, createHash("sha256").update(identity).digest("hex"));
  }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => undefined).then(run);
    this.queue = next;
    return next;
  }
  async list(profile: ConnectionProfile, kind: WorkItemKind): Promise<CachedList | undefined> {
    await this.queue.catch(() => undefined);
    try {
      return JSON.parse(await readFile(join(this.folder(profile), `${kind}-list.json`), "utf8"));
    } catch {
      return undefined;
    }
  }
  saveList(profile: ConnectionProfile, kind: WorkItemKind, items: WorkItemListItem[]) {
    return this.serial(async () => {
      const directory = this.folder(profile);
      await mkdir(directory, { recursive: true });
      const temporary = join(directory, `${kind}-list.tmp`);
      await writeFile(
        temporary,
        JSON.stringify({ items, updatedAt: new Date().toISOString() }),
        "utf8",
      );
      await renameWithRetry(temporary, join(directory, `${kind}-list.json`));
      await this.prune();
    });
  }
  async detail(profile: ConnectionProfile, kind: WorkItemKind, id: number) {
    if (!Number.isSafeInteger(id) || id < 1 || !["task", "bug", "story"].includes(kind))
      return undefined;
    await this.queue.catch(() => undefined);
    const directory = join(this.folder(profile), `${kind}-${id}`);
    try {
      const detail = await readCachedDetail(directory);
      if (detail.kind !== kind || detail.id !== id) return undefined;
      const now = new Date();
      await utimes(directory, now, now);
      return detail;
    } catch {
      return undefined;
    }
  }
  saveDetail(profile: ConnectionProfile, detail: WorkItemDetailView, roots: string[]) {
    return this.serial(async () => {
      if (
        !["task", "bug", "story"].includes(detail.kind) ||
        !Number.isSafeInteger(detail.id) ||
        detail.id < 1
      )
        throw new Error("Invalid detail identity");
      const parent = this.folder(profile);
      const directory = join(parent, `${detail.kind}-${detail.id}`);
      const temporary = join(parent, `pending-${randomUUID()}`);
      const replaced = join(parent, `replaced-${randomUUID()}`);
      await mkdir(temporary, { recursive: true });
      try {
        const snapshot = await copyDetailImages(detail, temporary, roots);
        await writeFile(join(temporary, "detail.json"), JSON.stringify(snapshot.detail), "utf8");
        // Move the old snapshot aside instead of deleting it first, so a failed
        // swap can put it back rather than leaving no snapshot at all.
        const hadPrevious = await renameWithRetry(directory, replaced).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false;
            throw error;
          },
        );
        try {
          await renameWithRetry(temporary, directory);
        } catch (error) {
          if (hadPrevious) await renameWithRetry(replaced, directory).catch(() => undefined);
          throw error;
        }
        await this.prune();
      } finally {
        await remove(temporary);
        await remove(replaced);
      }
    });
  }
  clear() {
    return this.serial(() =>
      rm(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    );
  }
  async bytes() {
    await this.queue.catch(() => undefined);
    return size(this.root);
  }
  private async prune() {
    const entries = [];
    let bytes = 0;
    let detailCount = 0;
    for (const account of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
      if (!account.isDirectory() || !/^[a-f0-9]{64}$/.test(account.name)) continue;
      const directory = join(this.root, account.name);
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        // Saves run one at a time, so any work folder seen here is stale.
        if (entry.isDirectory() && LEFTOVER.test(entry.name)) {
          await remove(join(directory, entry.name));
          continue;
        }
        if (
          !(entry.isDirectory() && /^(task|bug|story)-\d+$/.test(entry.name)) &&
          !(entry.isFile() && /^(task|bug|story)-list\.json$/.test(entry.name))
        )
          continue;
        const path = join(directory, entry.name);
        const info = await stat(path).catch(() => undefined);
        if (!info) continue;
        const entryBytes = entry.isDirectory() ? await size(path) : info.size;
        bytes += entryBytes;
        if (entry.isDirectory()) detailCount += 1;
        entries.push({
          path,
          detail: entry.isDirectory(),
          bytes: entryBytes,
          touched: info.mtimeMs,
        });
      }
    }
    entries.sort((a, b) => a.touched - b.touched);
    while (entries.length && (detailCount > this.maxDetails || bytes > this.maxBytes)) {
      const index = bytes > this.maxBytes ? 0 : entries.findIndex((entry) => entry.detail);
      if (index < 0) break;
      const [entry] = entries.splice(index, 1);
      if (!entry) break;
      await rm(entry.path, { recursive: true, force: true });
      bytes -= entry.bytes;
      if (entry.detail) detailCount -= 1;
    }
  }
}
async function size(directory: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) bytes += await size(path);
    else if (entry.isFile()) bytes += (await stat(path).catch(() => undefined))?.size ?? 0;
  }
  return bytes;
}
