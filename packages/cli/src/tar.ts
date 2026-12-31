import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const MAX_EXTRACTED_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 500;

export interface TarEntry {
  path: string;
  type: "file" | "directory";
  data: Uint8Array;
  mode?: number;
}

function readString(buffer: Uint8Array, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return Buffer.from(zero >= 0 ? slice.subarray(0, zero) : slice).toString("utf8");
}

function readOctal(buffer: Uint8Array, start: number, length: number): number {
  const raw = readString(buffer, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal field: ${raw}`);
  return Number.parseInt(raw, 8);
}

/** Validates an archive path against traversal, absolute paths, and drive letters. */
export function sanitizeArchivePath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleaned || cleaned.includes("\0")) throw new Error(`Unsafe archive path: ${rawPath}`);
  if (cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`Absolute archive path is not allowed: ${rawPath}`);
  }
  const parts = cleaned.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe archive path segment: ${rawPath}`);
  }
  return parts.join("/");
}

/** Parses a gzipped POSIX ustar tar archive into regular file and directory entries. */
export function parseTarGz(archiveBytes: Uint8Array): TarEntry[] {
  const tar = gunzipSync(archiveBytes, { maxOutputLength: MAX_EXTRACTED_BYTES });
  const entries: TarEntry[] = [];
  let offset = 0;
  let totalBytes = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;

    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = readOctal(header, 124, 12);
    const typeFlag = readString(header, 156, 1) || "0";

    offset += 512;
    if (offset + size > tar.length) throw new Error(`Truncated tar entry: ${fullName}`);

    const dataStart = offset;
    const dataEnd = offset + size;
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === "x" || typeFlag === "g") continue;
    if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
      throw new Error(`Unsupported tar entry type "${typeFlag}" for ${fullName}`);
    }

    const mode = readOctal(header, 100, 8) || (typeFlag === "5" ? 0o755 : 0o644);
    const safePath = sanitizeArchivePath(fullName);
    entries.push({
      path: safePath,
      type: typeFlag === "5" ? "directory" : "file",
      data: typeFlag === "5" ? new Uint8Array(0) : tar.subarray(dataStart, dataEnd),
      mode,
    });

    totalBytes += size;
    if (entries.length > MAX_ENTRIES) throw new Error("Archive contains too many entries");
    if (totalBytes > MAX_EXTRACTED_BYTES) throw new Error("Archive exceeds maximum extracted size");
  }

  return entries;
}

/** Extracts a gzipped tar archive into destination directory with path-containment checks. */
export async function extractTarGz(archiveBytes: Uint8Array, destination: string): Promise<number> {
  const entries = parseTarGz(archiveBytes);
  const root = normalize(destination);
  await mkdir(root, { recursive: true });
  let written = 0;

  for (const entry of entries) {
    const target = normalize(join(root, entry.path));
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw new Error(`Archive entry escapes destination: ${entry.path}`);
    }
    if (entry.type === "directory") {
      await mkdir(target, { recursive: true });
    } else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, entry.data);
      written += 1;
    }
  }

  return written;
}

/** Creates a gzipped POSIX ustar tar archive from file entries. */
export function createTarGz(entries: readonly TarEntry[], mtime = new Date()): Uint8Array {
  const blocks: Buffer[] = [];
  const octal = (value: number, length: number) =>
    `${value.toString(8).padStart(length - 1, "0")}\0`;

  for (const entry of entries) {
    if (entry.type === "directory") continue;
    const safePath = sanitizeArchivePath(entry.path);
    const header = Buffer.alloc(512);
    let name = safePath;
    let prefix = "";
    if (Buffer.byteLength(name, "utf8") > 100) {
      const cut = name.lastIndexOf("/");
      if (cut < 0) throw new Error(`Tar path too long: ${safePath}`);
      prefix = name.slice(0, cut);
      name = name.slice(cut + 1);
      if (Buffer.byteLength(name, "utf8") > 100 || Buffer.byteLength(prefix, "utf8") > 155) {
        throw new Error(`Tar path too long: ${safePath}`);
      }
    }
    const mode = entry.mode ?? (safePath.endsWith(".sh") ? 0o755 : 0o644);
    const data = Buffer.from(entry.data);
    header.write(name, 0, 100, "utf8");
    header.write(octal(mode, 8), 100, "ascii");
    header.write(octal(0, 8), 108, "ascii");
    header.write(octal(0, 8), 116, "ascii");
    header.write(octal(data.length, 12), 124, "ascii");
    header.write(octal(Math.floor(mtime.getTime() / 1000), 12), 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write("0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    if (prefix) header.write(prefix, 345, 155, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }

  blocks.push(Buffer.alloc(1024));
  return new Uint8Array(gzipSync(Buffer.concat(blocks)));
}
