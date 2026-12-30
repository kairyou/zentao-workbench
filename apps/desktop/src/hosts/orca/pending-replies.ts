import { randomUUID } from "node:crypto";
import { setTimeout } from "../../node-timers";
import { PANEL_REPLY_BYTES, type PanelReplyTransfer } from "./panel-reply";

const IDLE_MS = 60_000;

interface Reply {
  data: Buffer;
  caller?: string;
  offset: number;
  expires: number;
  timer: NodeJS.Timeout;
}

export class PendingReplies {
  readonly #entries = new Map<string, Reply>();
  #bytes = 0;
  #closed = false;
  constructor(
    private readonly maxBytes = 32 * 1024 * 1024,
    private readonly maxCount = 16,
  ) {}

  encode<T>(
    events: T,
    context?: { signal: AbortSignal; panel?: { id: string } },
  ): T | PanelReplyTransfer {
    context?.signal.throwIfAborted();
    if (this.#closed) throw new Error("Panel closed");
    const json = JSON.stringify(events);
    const bytes = Buffer.byteLength(json);
    if (bytes <= PANEL_REPLY_BYTES) return events;
    const now = Date.now();
    for (const [id, reply] of this.#entries) if (reply.expires <= now) this.#delete(id);
    if (bytes > this.maxBytes) throw new Error("面板响应过大, 无法显示. 请先核对操作结果");
    if (this.#entries.size >= this.maxCount || this.#bytes + bytes > this.maxBytes)
      throw new Error("面板传输繁忙, 请稍后刷新查看操作结果");
    const transferId = randomUUID();
    const data = Buffer.from(json);
    const timer = setTimeout(() => this.#delete(transferId), IDLE_MS);
    timer.unref();
    this.#entries.set(transferId, {
      data,
      caller: context?.panel?.id,
      offset: PANEL_REPLY_BYTES,
      expires: now + IDLE_MS,
      timer,
    });
    this.#bytes += bytes;
    return { transferId, bytes, first: data.subarray(0, PANEL_REPLY_BYTES).toString("base64") };
  }

  read(transferId: string, offset: number, caller?: string) {
    const entry = this.#entries.get(transferId);
    if (!entry || entry.caller !== caller || entry.expires <= Date.now() || entry.offset !== offset)
      throw new Error("Panel reply no longer available");
    const end = offset + PANEL_REPLY_BYTES;
    if (end >= entry.data.length) this.#delete(transferId);
    else {
      entry.offset = end;
      entry.expires = Date.now() + IDLE_MS;
      entry.timer.refresh();
    }
    return entry.data.subarray(offset, end).toString("base64");
  }

  #delete(id: string) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.#bytes -= entry.data.length;
    this.#entries.delete(id);
  }

  dispose() {
    this.#closed = true;
    for (const id of this.#entries.keys()) this.#delete(id);
  }
}
