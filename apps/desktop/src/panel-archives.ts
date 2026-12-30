import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Zip, ZipPassThrough } from "fflate";
import { logWorkbench } from "./logging";
import { setTimeout } from "./node-timers";
import { ARCHIVE_CHUNK_BYTES, type ExportArchive, type PanelEvent } from "./panel-protocol";

type PreparedFolder = { directory: string; missing: number };
type DirectoryExport = Extract<PanelEvent, { type: "desktop/export" }>;
type ArchiveLimit = {
  bytes: number;
  exportFolder(folder: PreparedFolder): Promise<DirectoryExport>;
};
interface Archive {
  root: string;
  path: string;
  bytes: number;
  current(): boolean;
  timeout?: NodeJS.Timeout;
  reading?: Promise<Uint8Array<ArrayBuffer>>;
}

/** PNG, JPEG and WebP are already compressed. Store their original bytes in the ZIP. */
async function* zipFolder(directory: string) {
  const attachments = await readdir(join(directory, "attachments"), { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const files = [
    "README.md",
    ...attachments.filter((file) => file.isFile()).map((file) => `attachments/${file.name}`),
  ];
  const output: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    output.push(chunk);
  });
  try {
    for (const file of files) {
      const entry = new ZipPassThrough(`${basename(directory)}/${file}`);
      zip.add(entry);
      for await (const bytes of createReadStream(join(directory, file))) {
        entry.push(bytes);
        yield* output.splice(0);
      }
      entry.push(new Uint8Array(), true);
      yield* output.splice(0);
    }
    zip.end();
    yield* output.splice(0);
  } finally {
    zip.terminate();
  }
}

async function writeArchive(directory: string, path: string, limit = Infinity): Promise<number> {
  let bytes = 0;
  async function* chunks() {
    for await (const chunk of zipFolder(directory)) {
      bytes += chunk.byteLength;
      if (bytes > limit) return;
      yield chunk;
    }
  }
  await pipeline(Readable.from(chunks()), createWriteStream(path, { mode: 0o600 }));
  return bytes;
}

async function readChunk(path: string, length: number, offset: number) {
  const file = await open(path, "r");
  try {
    const chunk = new Uint8Array(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await file.read(chunk, read, length - read, offset + read);
      if (!bytesRead) throw new Error("Incomplete archive chunk");
      read += bytesRead;
    }
    return chunk;
  } finally {
    await file.close();
  }
}

export class PanelArchives {
  private readonly archives = new Map<string, Archive>();
  private preparing = 0;
  private disposed = false;

  async create(
    prepare: (root: string) => Promise<PreparedFolder>,
    current: () => boolean,
    limit?: ArchiveLimit,
  ): Promise<ExportArchive | DirectoryExport> {
    if (this.disposed || this.preparing + this.archives.size >= 2)
      throw new Error("Archive capacity exceeded");
    this.preparing++;
    let root: string | undefined;
    try {
      root = await mkdtemp(join(tmpdir(), "zentao-workbench-export-"));
      const { directory, missing } = await prepare(root);
      if (this.disposed || !current()) throw new Error("Export connection changed");
      const name = `${basename(directory)}.zip`;
      const path = join(root, name);
      const bytes = await writeArchive(directory, path, limit?.bytes);
      if (this.disposed || !current()) throw new Error("Export connection changed");
      if (limit && bytes > limit.bytes) return await limit.exportFolder({ directory, missing });
      await rm(directory, { recursive: true, force: true });
      if (this.disposed || !current()) throw new Error("Export connection changed");
      const id = randomUUID();
      const archive = { root, path, bytes, current };
      this.archives.set(id, archive);
      this.keepAlive(id, archive);
      root = undefined; // The release path now owns the temp directory.
      return { type: "desktop/export-archive", id, name, bytes, missing };
    } finally {
      this.preparing--;
      if (root) await rm(root, { recursive: true, force: true });
    }
  }

  async read(id: string, offset: number): Promise<Uint8Array<ArrayBuffer>> {
    const archive = this.archives.get(id);
    if (
      !archive?.current() ||
      archive.reading ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= archive.bytes ||
      offset % ARCHIVE_CHUNK_BYTES !== 0
    )
      throw new Error("Archive transfer no longer available");
    this.keepAlive(id, archive);
    const reading = readChunk(
      archive.path,
      Math.min(ARCHIVE_CHUNK_BYTES, archive.bytes - offset),
      offset,
    );
    archive.reading = reading;
    try {
      const chunk = await reading;
      if (this.archives.get(id) !== archive || !archive.current())
        throw new Error("Archive transfer no longer available");
      return chunk;
    } finally {
      archive.reading = undefined;
    }
  }

  async release(id: string): Promise<void> {
    const archive = this.archives.get(id);
    if (!archive) return;
    this.archives.delete(id);
    clearTimeout(archive.timeout);
    await archive.reading?.catch(() => {});
    await rm(archive.root, { recursive: true, force: true });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.archives.keys()].map((id) => this.release(id)));
  }

  private keepAlive(id: string, archive: Archive): void {
    clearTimeout(archive.timeout);
    archive.timeout = setTimeout(() => {
      void this.release(id).catch(() => logWorkbench("error", "[export] staging cleanup failed"));
    }, 120_000);
    archive.timeout.unref();
  }
}
