import { IMAGE_CHUNK_BYTES, type PanelEvent, type PanelImageRequest } from "../panel-protocol";

const BASE64_CHUNK_LENGTH = (IMAGE_CHUNK_BYTES * 4) / 3;
type ImageChunk = Extract<PanelEvent, { type: "desktop/image-chunk" }>;
export type ImageRequest = (message: PanelImageRequest) => Promise<unknown>;
let lastTransfer = 0;

function requireActive(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Image is no longer selected");
}

/** Full chunks have no Base64 padding, so renderers can join them or decode them individually. */
export async function transferPanelImage(
  request: ImageRequest,
  imageId: string,
  signal: AbortSignal,
  append: (data: string) => void,
): Promise<string> {
  requireActive(signal);
  // The identifier routes chunks. Access is checked against the backend's selected detail.
  const transferId = `${Date.now().toString(36)}-${++lastTransfer}-${Math.random().toString(36).slice(2)}`;
  const cancel = async () => {
    try {
      await request({ type: "desktop/cancel-image", transferId });
    } catch {
      // The host may already have closed the panel.
    }
  };
  let mime: string | undefined;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (let index = 0; ; index += 1) {
      const result = await request({ type: "desktop/read-image", imageId, transferId, index });
      requireActive(signal);
      const chunk = imageChunk(result, index, mime);
      mime = chunk.mime;
      if (chunk.data) append(chunk.data);
      if (chunk.done) return mime;
    }
  } catch (error) {
    if (!signal.aborted) void cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function readPanelImageDataUri(
  request: ImageRequest,
  imageId: string,
  signal: AbortSignal,
): Promise<string> {
  const chunks: string[] = [];
  const mime = await transferPanelImage(request, imageId, signal, (data) => chunks.push(data));
  return `data:${mime};base64,${chunks.join("")}`;
}

function imageChunk(events: unknown, index: number, mime: string | undefined): ImageChunk {
  const first = Array.isArray(events) && events.length === 1 ? events[0] : undefined;
  if (
    first &&
    typeof first === "object" &&
    "type" in first &&
    first.type === "desktop/image-error" &&
    "message" in first &&
    typeof first.message === "string" &&
    first.message.trim()
  ) {
    throw new Error(first.message.trim());
  }
  const chunk: Partial<ImageChunk> | undefined = first as Partial<ImageChunk> | undefined;
  if (
    chunk?.type !== "desktop/image-chunk" ||
    chunk.index !== index ||
    typeof chunk.mime !== "string" ||
    !/^image\/(?:png|jpeg|webp|gif|bmp)$/.test(chunk.mime) ||
    (mime !== undefined && chunk.mime !== mime) ||
    typeof chunk.data !== "string" ||
    chunk.data.length > BASE64_CHUNK_LENGTH ||
    chunk.data.length % 4 !== 0 ||
    typeof chunk.done !== "boolean" ||
    (!chunk.done && (chunk.data.length !== BASE64_CHUNK_LENGTH || chunk.data.endsWith("="))) ||
    (chunk.data ? !/^[A-Za-z0-9+/]+={0,2}$/.test(chunk.data) : index === 0)
  )
    throw new Error("图片加载失败");
  return chunk as ImageChunk;
}
