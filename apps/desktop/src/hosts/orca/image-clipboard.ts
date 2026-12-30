import { z } from "zod";
import { setTimeout } from "../../node-timers";
import { IMAGE_CLIPBOARD_CHUNK_BYTES, IMAGE_CLIPBOARD_MAX_BYTES } from "./image-clipboard-protocol";
import { writeNativeImageClipboard } from "./native-image-clipboard";

const id = z.string().regex(/^[a-f0-9]{32}$/);
const requestSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("stage"),
    id,
    offset: z.number().int().nonnegative(),
    data: z
      .string()
      .min(1)
      .max((IMAGE_CLIPBOARD_CHUNK_BYTES / 3) * 4),
  }),
  z.object({
    type: z.literal("copy"),
    id,
    bytes: z.number().int().positive().max(IMAGE_CLIPBOARD_MAX_BYTES),
  }),
  z.object({ type: z.literal("discard"), id }),
]);
type Transfer = {
  caller: string;
  chunks: Buffer[];
  bytes: number;
  expires: number;
  timer?: NodeJS.Timeout;
};

export class OrcaImageClipboard {
  private readonly transfers = new Map<string, Transfer>();
  constructor(private readonly write = writeNativeImageClipboard) {}

  async request(input: unknown, caller?: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const message = requestSchema.parse(input);
    const now = Date.now();
    for (const [key, value] of this.transfers) if (value.expires < now) this.discard(key);
    if (!caller) throw new Error("Image clipboard requires a panel");
    let transfer = this.transfers.get(message.id);
    if (transfer && transfer.caller !== caller) throw new Error("Invalid image clipboard owner");
    if (message.type === "discard") {
      this.discard(message.id);
      return;
    }
    if (message.type === "stage") {
      const chunk = Buffer.from(message.data, "base64");
      if (chunk.toString("base64") !== message.data) throw new Error("Invalid image chunk");
      if (!transfer && message.offset === 0 && this.transfers.size < 4) {
        transfer = { caller, chunks: [], bytes: 0, expires: now + 60_000 };
        this.transfers.set(message.id, transfer);
      }
      const retained = [...this.transfers.values()].reduce(
        (total, value) => total + value.bytes,
        0,
      );
      if (
        !transfer ||
        message.offset !== transfer.bytes ||
        retained + chunk.length > IMAGE_CLIPBOARD_MAX_BYTES
      )
        throw new Error("Image clipboard transfer is invalid or too large");
      transfer.chunks.push(chunk);
      transfer.bytes += chunk.length;
      transfer.expires = now + 60_000;
      clearTimeout(transfer.timer);
      transfer.timer = setTimeout(() => this.discard(message.id), 60_000);
      transfer.timer.unref();
      return;
    }
    this.discard(message.id);
    if (!transfer || message.bytes !== transfer.bytes)
      throw new Error("Incomplete clipboard image");
    const png = Buffer.concat(transfer.chunks, transfer.bytes);
    if (
      png.length < 33 ||
      png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      png.toString("ascii", 12, 16) !== "IHDR"
    )
      throw new Error("Clipboard image must be PNG");
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (!width || !height || width > 32768 || height > 32768 || width * height > 64 * 1024 * 1024)
      throw new Error("Clipboard image dimensions are invalid or too large");
    await this.write(png, signal);
  }

  private discard(id: string): void {
    clearTimeout(this.transfers.get(id)?.timer);
    this.transfers.delete(id);
  }

  dispose(): void {
    for (const id of this.transfers.keys()) this.discard(id);
  }
}
