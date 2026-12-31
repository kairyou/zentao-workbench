import { deflateRawSync, inflateRawSync } from "node:zlib";
import { sanitizeArchivePath } from "./tar.js";

const MAX_ZIP_ENTRIES = 2000;
const MAX_ZIP_BYTES = 64 * 1024 * 1024;

export interface ZipEntry {
  path: string;
  data: Uint8Array;
  mode?: number;
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === 0x06054b50) {
      return offset;
    }
  }
  throw new Error("Invalid ZIP archive: End of Central Directory not found");
}

/** Parses a standard ZIP archive (store & deflate) into normalized file entries. */
export function parseZip(archiveBytes: Uint8Array): ZipEntry[] {
  const buf = Buffer.from(archiveBytes);
  const eocdOffset = findEocdOffset(buf);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive contains too many entries (${entryCount})`);
  }
  if (centralOffset + centralSize > buf.length) {
    throw new Error("Invalid ZIP archive: Central Directory out of bounds");
  }

  const entries: ZipEntry[] = [];
  let cursor = centralOffset;
  let totalBytes = 0;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: malformed Central Directory header");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith("/")) continue;
    const safePath = sanitizeArchivePath(rawName);

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP archive: malformed local header for ${safePath}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Truncated ZIP entry: ${safePath}`);
    }
    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === 0) {
      data = new Uint8Array(compressed);
    } else if (method === 8) {
      data = new Uint8Array(inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_BYTES }));
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${safePath}`);
    }
    if (data.byteLength !== uncompressedSize) {
      throw new Error(`ZIP size mismatch for ${safePath}`);
    }
    totalBytes += data.byteLength;
    if (totalBytes > MAX_ZIP_BYTES) {
      throw new Error("ZIP archive exceeds maximum extracted size");
    }
    const unixMode = (externalAttr >>> 16) & 0o777;
    entries.push({
      path: safePath,
      data,
      mode: unixMode || 0o644,
    });
  }

  return entries;
}

/** Creates a standard UTF-8 deflated ZIP archive (compatible with VS Code VSIX). */
export function createZip(entries: readonly ZipEntry[], mtime = new Date()): Uint8Array {
  const time =
    ((mtime.getHours() << 11) | (mtime.getMinutes() << 5) | (mtime.getSeconds() >> 1)) & 0xffff;
  const date =
    (((mtime.getFullYear() - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate()) &
    0xffff;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safePath = sanitizeArchivePath(entry.path);
    const nameBytes = Buffer.from(safePath, "utf8");
    const raw = Buffer.from(entry.data);
    const body = deflateRawSync(raw);
    const crc = crc32(raw);
    const mode = entry.mode ?? 0o644;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }

  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, end]));
}
