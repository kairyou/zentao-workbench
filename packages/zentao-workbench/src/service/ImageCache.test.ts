import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageCache } from "./ImageCache";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function fixture(maxBytes = 20) {
  const directory = await mkdtemp(join(tmpdir(), "toolkit-cache-"));
  directories.push(directory);
  let now = 1_800_000_000_000;
  const cache = new ImageCache(directory, { maxBytes, maxAgeMs: 1000 }, () => now);
  const download = vi.fn(async () => ({ bytes: Buffer.from("image"), contentType: "image/png" }));
  return {
    cache,
    directory,
    download,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("ImageCache", () => {
  it("deduplicates concurrent downloads and isolates accounts, instances and URLs", async () => {
    const { cache, download } = await fixture();
    const paths = await Promise.all([
      cache.get("server-a:user-a", "/image", download),
      cache.get("server-a:user-a", "/image", download),
    ]);
    expect(paths[0]).toBe(paths[1]);
    await cache.get("server-a:user-a", "/image", download);
    expect(download).toHaveBeenCalledTimes(1);
    const other = await cache.get("server-a:user-b", "/image", download);
    const server = await cache.get("server-b:user-a", "/image", download);
    expect(new Set([paths[0], other, server]).size).toBe(3);
    const refreshed = await cache.get(
      "server-a:user-a",
      "/image",
      async () => ({ bytes: Buffer.from("new"), contentType: "image/png" }),
      true,
    );
    expect(await readFile(refreshed, "utf8")).toBe("new");
  });

  it("expires by last access and preserves displayed images even over the size limit", async () => {
    const { cache, download, advance } = await fixture(5);
    const oldest = await cache.get("a", "old", download);
    advance(600);
    const current = await cache.get("a", "current", download);
    cache.protect([current]);
    expect(await cache.sweep()).toBe(5);
    await expect(stat(oldest)).rejects.toMatchObject({ code: "ENOENT" });
    advance(1500);
    expect(await cache.sweep()).toBe(5);
    // A displayed image counts as accessed at each sweep, so other windows keep it;
    // once nothing displays it, it expires like any other copy.
    cache.protect([]);
    expect(await cache.sweep()).toBe(5);
    advance(1500);
    expect(await cache.sweep()).toBe(0);
  });

  it("renews last access and cleans legacy files without touching unrelated files", async () => {
    const { cache, directory, download, advance } = await fixture();
    const path = await cache.get("a", "image", download);
    advance(800);
    await cache.get("a", "image", download);
    advance(800);
    cache.protect([]);
    expect(await cache.sweep()).toBe(5);
    await writeFile(join(directory, "bug-12-0.png"), "old");
    await utimes(join(directory, "bug-12-0.png"), new Date(0), new Date(0));
    await writeFile(join(directory, "settings.json"), "keep");
    await cache.sweep();
    expect(await readdir(directory)).toContain("settings.json");
    expect(await readFile(path, "utf8")).toBe("image");
    expect(await cache.sweep(true)).toBe(0);
    expect(await readFile(join(directory, "settings.json"), "utf8")).toBe("keep");
  });

  it("keeps the previous file if a forced download fails", async () => {
    const { cache, download } = await fixture();
    const path = await cache.get("a", "image", download);
    await expect(
      cache.get(
        "a",
        "image",
        async () => {
          throw new Error("offline");
        },
        true,
      ),
    ).rejects.toThrow("offline");
    expect(await readFile(path, "utf8")).toBe("image");
  });

  it("keeps another host's in-progress write out of the quota and removes abandoned writes", async () => {
    const { cache, directory, download, advance } = await fixture(5);
    const current = await cache.get("a", "image", download);
    cache.protect([]);
    const temporary = join(directory, "download.tmp");
    await writeFile(temporary, "in-progress");
    const lastUsed = (await stat(current)).mtime;
    await utimes(temporary, lastUsed, lastUsed);

    expect(await cache.sweep()).toBe(5);
    expect(await readdir(directory)).toHaveLength(2);
    advance(1000);
    await cache.get("a", "image", download);
    expect(await cache.sweep()).toBe(5);
    expect(await readdir(directory)).toHaveLength(1);
  });
  it("uses the refreshed image if its MIME type changes at the same URL", async () => {
    const { cache, download } = await fixture();
    await cache.get("a", "image", download);
    const refreshed = await cache.get(
      "a",
      "image",
      async () => ({ bytes: Buffer.from("jpeg"), contentType: "image/jpeg" }),
      true,
    );
    expect(await cache.get("a", "image", download)).toBe(refreshed);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("sniffs JPEG magic bytes and normalizes image/jpg instead of saving .bin", async () => {
    const { cache } = await fixture();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x06, 0x6a, 0x45, 0x78, 0x69, 0x66]);
    const octetPath = await cache.get("a", "octet-jpeg", async () => ({
      bytes: jpeg,
      contentType: "application/octet-stream",
    }));
    expect(octetPath.endsWith(".jpg")).toBe(true);
    const aliasPath = await cache.get("a", "alias-jpg", async () => ({
      bytes: jpeg,
      contentType: "image/jpg",
    }));
    expect(aliasPath.endsWith(".jpg")).toBe(true);
  });

  it("prunes and clears cached .bmp images and downloaded agent text attachments", async () => {
    const { cache, directory, advance } = await fixture(20);
    const bmpPath = await cache.get("a", "bmp-image", async () => ({
      bytes: Buffer.from("bmpdata"),
      contentType: "image/bmp",
    }));
    expect(bmpPath.endsWith(".bmp")).toBe(true);
    cache.protect([]);

    const attachmentsDir = join(directory, "attachments");
    await mkdir(attachmentsDir, { recursive: true });
    const attachmentPath = join(attachmentsDir, "bug-12-trace.log");
    await writeFile(attachmentPath, "log-content");
    const mtime = new Date((await stat(bmpPath)).mtimeMs);
    await utimes(attachmentPath, mtime, mtime);

    expect(await cache.sweep()).toBe(
      Buffer.byteLength("bmpdata") + Buffer.byteLength("log-content"),
    );
    advance(1500);
    expect(await cache.sweep()).toBe(0);
    await expect(stat(bmpPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(attachmentPath)).rejects.toMatchObject({ code: "ENOENT" });

    // Clear also removes fresh attachments and .bmp files immediately.
    const freshBmp = await cache.get("a", "bmp-fresh", async () => ({
      bytes: Buffer.from("bmp"),
      contentType: "image/bmp",
    }));
    cache.protect([]);
    await writeFile(attachmentPath, "fresh-log");
    expect(await cache.sweep(true)).toBe(0);
    await expect(stat(freshBmp)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(attachmentPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
