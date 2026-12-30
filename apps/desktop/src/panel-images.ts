import { ZenTaoError } from "@zentao-workbench/client";
import type { WorkItemDetailView } from "@zentao-workbench/protocol";
import type { WorkbenchService } from "@zentao-workbench/workbench/service";
import { IMAGE_CHUNK_BYTES, type PanelEvent, type PanelImageRequest } from "./panel-protocol";

const MAX_TRANSFERS = 4;
type LoadImage = WorkbenchService["loadDetailImage"];
type ImageFile = Awaited<ReturnType<LoadImage>>;
type Transfer = {
  imageId: string;
  controller: AbortController;
  chunks: AsyncGenerator<{ mime: string; bytes: Buffer }, { mime: string; bytes: Buffer }>;
  index: number;
  reading: boolean;
};

async function* imageChunks(file: Promise<ImageFile>, signal: AbortSignal) {
  const { stream, mime } = await file;
  signal.throwIfAborted();
  let bytes = Buffer.allocUnsafe(IMAGE_CHUNK_BYTES);
  let used = 0;
  for await (const chunk of stream) {
    let offset = 0;
    while (offset < chunk.byteLength) {
      const count = Math.min(bytes.length - used, chunk.byteLength - offset);
      bytes.set(chunk.subarray(offset, offset + count), used);
      used += count;
      offset += count;
      if (used === bytes.length) {
        yield { mime, bytes };
        bytes = Buffer.allocUnsafe(IMAGE_CHUNK_BYTES);
        used = 0;
      }
    }
  }
  return { mime, bytes: bytes.subarray(0, used) };
}

export class PanelImages {
  private detail?: WorkItemDetailView;
  private readonly transfers = new Map<string, Transfer>();

  constructor(private readonly load: LoadImage) {}

  select(detail: WorkItemDetailView | undefined): void {
    if (this.detail === detail) return;
    this.detail = detail;
    for (const id of this.transfers.keys()) this.cancel(id);
  }

  cancel(transferId: string): void {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return;
    this.transfers.delete(transferId);
    transfer.controller.abort();
  }

  async read({
    imageId,
    transferId,
    index,
  }: Extract<PanelImageRequest, { type: "desktop/read-image" }>): Promise<PanelEvent> {
    const detail = this.detail;
    if (
      !detail ||
      typeof imageId !== "string" ||
      typeof transferId !== "string" ||
      !transferId.length ||
      transferId.length > 64 ||
      !Number.isSafeInteger(index) ||
      index < 0
    )
      throw new ZenTaoError("validation_error", "图片请求无效");

    const transfer =
      this.transfers.get(transferId) ?? this.start(detail, imageId, transferId, index);
    if (transfer.imageId !== imageId || transfer.index !== index || transfer.reading)
      throw new ZenTaoError("validation_error", "图片请求顺序无效, 请重试");
    transfer.reading = true;
    try {
      const { value, done } = await transfer.chunks.next();
      transfer.controller.signal.throwIfAborted();
      if (index === 0 && !value.bytes.length)
        throw new ZenTaoError("response_error", "禅道返回的图片为空");
      transfer.index += 1;
      if (done) this.transfers.delete(transferId);
      return {
        type: "desktop/image-chunk",
        index,
        mime: value.mime,
        data: value.bytes.toString("base64"),
        done: done === true,
      };
    } catch (error) {
      if (this.transfers.get(transferId) === transfer) this.cancel(transferId);
      throw error;
    } finally {
      transfer.reading = false;
    }
  }

  private start(detail: WorkItemDetailView, imageId: string, transferId: string, index: number) {
    if (index !== 0 || !detail.images.some((image) => image.imageId === imageId))
      throw new ZenTaoError("validation_error", "图片请求已失效, 请重试");
    if (this.transfers.size >= MAX_TRANSFERS) {
      const idle = [...this.transfers].find(([, transfer]) => !transfer.reading);
      if (!idle) throw new ZenTaoError("validation_error", "正在加载其他图片, 请重试");
      this.cancel(idle[0]);
    }
    const controller = new AbortController();
    const transfer = {
      imageId,
      controller,
      chunks: imageChunks(this.load(detail, imageId, controller.signal), controller.signal),
      index: 0,
      reading: false,
    };
    this.transfers.set(transferId, transfer);
    return transfer;
  }
}
