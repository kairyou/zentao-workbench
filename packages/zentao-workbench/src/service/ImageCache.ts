import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  rename,
  rm,
  lstat as stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { normalizeImageMime, sniffImageMime } from "@zentao-workbench/client";

const DAY = 24 * 60 * 60_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * Disposable local copies only. mtime tracks explicit access, not OS atime.
 * The folder is shared by every VS Code window, and each window only knows the
 * images it displays, so cleanup goes by last access rather than clearing
 * everything another window may still show.
 */
export class ImageCache {
  private protectedPaths = new Set<string>();
  private readonly pending = new Map<string, Promise<string>>();
  private maintenance: Promise<number> = Promise.resolve(0);

  constructor(
    readonly directory: string,
    private readonly limits = { maxAgeMs: DAY, maxBytes: 200 * 1024 * 1024 },
    private readonly now = () => Date.now(),
  ) {}

  protect(paths: string[]): void {
    this.protectedPaths = new Set(paths);
  }

  async touch(path: string): Promise<boolean> {
    try {
      if (!(await stat(path)).isFile()) return false;
      const time = new Date(this.now());
      await utimes(path, time, time);
      return true;
    } catch {
      return false;
    }
  }

  async get(
    identity: string,
    url: string,
    download: () => Promise<{
      bytes: Uint8Array | AsyncIterable<Uint8Array>;
      contentType?: string;
    }>,
    refresh = false,
  ): Promise<string> {
    const key = `${hash(identity)}-${hash(url)}`;
    const existing = this.pending.get(key);
    if (existing) return existing;
    const operation = this.load(key, download, refresh);
    this.pending.set(key, operation);
    try {
      return await operation;
    } finally {
      this.pending.delete(key);
    }
  }

  private async load(
    key: string,
    download: () => Promise<{
      bytes: Uint8Array | AsyncIterable<Uint8Array>;
      contentType?: string;
    }>,
    refresh: boolean,
  ): Promise<string> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const extensions: Record<string, string> = {
      "image/png": ".png",
      "image/jpeg": ".jpg",
      "image/gif": ".gif",
      "image/webp": ".webp",
      "image/bmp": ".bmp",
    };
    const candidates: Array<{ path: string; touched: number }> = [];
    for (const extension of [...Object.values(extensions), ".bin"]) {
      const path = join(this.directory, key + extension);
      try {
        const info = await stat(path);
        if (!info.isFile()) continue;
        candidates.push({ path, touched: info.mtimeMs });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    candidates.sort((a, b) => b.touched - a.touched);
    const latest = candidates[0];
    if (!refresh && latest) {
      this.protectedPaths.add(latest.path);
      const now = new Date(Math.max(this.now(), latest.touched));
      await utimes(latest.path, now, now);
      return latest.path;
    }
    const file = await download();
    const headerMime = normalizeImageMime(file.contentType);
    let extension = headerMime ? extensions[headerMime] : undefined;
    const temporary = join(this.directory, `${key}-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, file.bytes, { flag: "wx", mode: 0o600 });
      if (!(await stat(temporary)).size) throw new Error("Empty cached image");
      if (!extension) {
        let head: Uint8Array;
        if (file.bytes instanceof Uint8Array) {
          head = file.bytes.subarray(0, 16);
        } else {
          const handle = await open(temporary, "r");
          try {
            const buffer = Buffer.alloc(16);
            const { bytesRead } = await handle.read(buffer, 0, 16, 0);
            head = buffer.subarray(0, bytesRead);
          } finally {
            await handle.close();
          }
        }
        const sniffed = sniffImageMime(head);
        extension = (sniffed ? extensions[sniffed] : undefined) ?? ".bin";
      }
      const path = join(this.directory, key + extension);
      await rename(temporary, path);
      // A server can change an attachment's MIME type without changing its URL.
      const now = new Date(Math.max(this.now(), (latest?.touched ?? 0) + 1));
      await utimes(path, now, now);
      this.protectedPaths.add(path);
      return path;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  sweep(clear = false): Promise<number> {
    const run = this.maintenance.catch(() => 0).then(() => this.prune(clear));
    this.maintenance = run;
    return run;
  }

  private async prune(clear: boolean): Promise<number> {
    // Displayed images count as accessed, so other windows' cleanups keep them.
    const now = new Date(this.now());
    for (const path of this.protectedPaths) await utimes(path, now, now).catch(() => undefined);
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(png|jpe?g|gif|webp|bmp|bin|tmp)$/i.test(entry.name)) continue;
      const path = join(this.directory, entry.name);
      const info = await stat(path).catch(() => undefined);
      if (info)
        files.push({
          path,
          name: entry.name,
          size: info.size,
          touched: info.mtimeMs,
          temporary: entry.name.endsWith(".tmp"),
        });
    }
    // Agent text attachments are stored under `<directory>/attachments/`; include them in quota, expiry, and clear.
    const attachmentsDir = join(this.directory, "attachments");
    const attachmentEntries = await readdir(attachmentsDir, { withFileTypes: true }).catch(
      (error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      },
    );
    for (const entry of attachmentEntries) {
      if (!entry.isFile()) continue;
      const path = join(attachmentsDir, entry.name);
      const info = await stat(path).catch(() => undefined);
      if (info)
        files.push({
          path,
          name: entry.name,
          size: info.size,
          touched: info.mtimeMs,
          temporary: entry.name.endsWith(".tmp"),
        });
    }
    files.sort((a, b) => a.touched - b.touched);
    let total = files.reduce((sum, file) => sum + (file.temporary ? 0 : file.size), 0);
    for (const file of files) {
      const expired = now.getTime() - file.touched >= this.limits.maxAgeMs;
      if (
        this.protectedPaths.has(file.path) ||
        (file.temporary && !expired) ||
        [...this.pending.keys()].some((key) => file.name.startsWith(key))
      )
        continue;
      if (!clear && !expired && total <= this.limits.maxBytes) continue;
      // A cache hit may have touched this file while directory metadata was being collected.
      const current = await stat(file.path).catch(() => undefined);
      if (
        !current ||
        current.mtimeMs !== file.touched ||
        this.protectedPaths.has(file.path) ||
        [...this.pending.keys()].some((key) => file.name.startsWith(key))
      )
        continue;
      await rm(file.path, { force: true });
      if (!file.temporary) total -= file.size;
    }
    return total;
  }
}
