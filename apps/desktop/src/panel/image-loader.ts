import type { WorkItemImageView } from "@zentao-workbench/protocol";
import type { PanelTransport } from "../panel-protocol";
import { transferPanelImage } from "./image-transfer";

type Image = { pending: Promise<string>; url?: string };

/** Matches `PanelImages.MAX_TRANSFERS` on the worker side so detail screenshots load in parallel. */
const MAX_CONCURRENT = 4;

// A cancelled RPC can still be in flight. Its slot belongs only to its original detail.
class ImageSelection extends AbortController {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  override abort(): void {
    super.abort();
    for (const resume of this.queue.splice(0)) resume();
  }

  async withSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_CONCURRENT) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
      this.signal.throwIfAborted();
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

export class PanelImageLoader {
  private ids = new Set<string>();
  private readonly images = new Map<string, Image>();
  private selection = new ImageSelection();

  constructor(private readonly transport: Pick<PanelTransport, "request">) {}

  retain(images: WorkItemImageView[]): boolean {
    const ids = new Set(images.flatMap(({ imageId }) => (imageId ? [imageId] : [])));
    if (this.ids.size === ids.size && [...ids].every((id) => this.ids.has(id))) return false;
    this.ids = ids;
    this.selection.abort();
    this.selection = new ImageSelection();
    for (const [id, image] of this.images) {
      if (ids.has(id) && image.url) continue;
      if (image.url) URL.revokeObjectURL(image.url);
      this.images.delete(id);
    }
    return true;
  }

  load(imageId: string): Promise<string> {
    if (!this.ids.has(imageId)) return Promise.reject(new Error("Image is no longer selected"));
    const existing = this.images.get(imageId);
    if (existing) return existing.pending;
    const { signal } = this.selection;
    const image: Image = {
      pending: this.selection.withSlot(async () => {
        signal.throwIfAborted();
        const blob = await this.read(imageId, signal);
        signal.throwIfAborted();
        image.url = URL.createObjectURL(blob);
        return image.url;
      }),
    };
    this.images.set(imageId, image);
    void image.pending.catch(() => {
      if (this.images.get(imageId) === image) this.images.delete(imageId);
    });
    return image.pending;
  }

  private async read(imageId: string, signal: AbortSignal): Promise<Blob> {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const mime = await transferPanelImage(
      (message) => this.transport.request(message),
      imageId,
      signal,
      (data) => {
        const decoded = atob(data);
        const bytes = new Uint8Array(decoded.length);
        for (let offset = 0; offset < bytes.length; offset += 1)
          bytes[offset] = decoded.charCodeAt(offset);
        chunks.push(bytes);
      },
    );
    return new Blob(chunks, { type: mime });
  }
}
