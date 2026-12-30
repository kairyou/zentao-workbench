import { ARCHIVE_CHUNK_BYTES, type ExportArchive } from "../panel-protocol";

export function validateArchive({ name, bytes }: ExportArchive, maxBytes = Infinity): void {
  if (
    !/^(?:task|bug|story)-[1-9]\d*\.zip$/.test(name) ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    bytes > maxBytes
  )
    throw new Error("Invalid archive metadata");
}

export async function* archiveChunks(
  { bytes }: ExportArchive,
  read: (offset: number) => Promise<Uint8Array<ArrayBuffer>>,
  signal: AbortSignal,
) {
  for (let offset = 0; offset < bytes; offset += ARCHIVE_CHUNK_BYTES) {
    signal.throwIfAborted();
    const chunk = await read(offset);
    signal.throwIfAborted();
    if (chunk.byteLength !== Math.min(ARCHIVE_CHUNK_BYTES, bytes - offset))
      throw new Error("Incomplete archive");
    yield { chunk, offset };
  }
}
