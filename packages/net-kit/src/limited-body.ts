export class ResponseSizeLimitError extends Error {
  constructor() {
    super("Response body exceeds its size limit");
  }
}

export async function readLimitedBody(
  body: ReadableStream<Uint8Array>,
  limit: number,
  options: { contentLength?: string | null; signal?: AbortSignal } = {},
): Promise<Buffer> {
  const { contentLength, signal } = options;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    signal?.throwIfAborted();
    if (Number(contentLength) > limit) throw new ResponseSizeLimitError();
    for (;;) {
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new ResponseSizeLimitError();
      chunks.push(value);
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
