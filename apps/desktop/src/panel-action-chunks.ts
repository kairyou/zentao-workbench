import { ZenTaoError } from "@zentao-workbench/client";
import { setTimeout } from "./node-timers";
import { ACTION_CHUNK_BYTES, MAX_CHUNKED_ACTION_BYTES } from "./panel-protocol";

interface Draft {
  chunks: Buffer[];
  bytes: number;
  current(): boolean;
  timeout?: NodeJS.Timeout;
}

function validTransferId(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
}

function invalidDraft(): never {
  throw new ZenTaoError("validation_error", "截图传输已失效, 请重新提交");
}

export class PanelActionChunks {
  private readonly drafts = new Map<string, Draft>();

  append(id: unknown, offset: unknown, data: unknown, current: () => boolean): void {
    if (
      !validTransferId(id) ||
      typeof data !== "string" ||
      !data.length ||
      data.length > (ACTION_CHUNK_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    )
      invalidDraft();
    const chunk = Buffer.from(data, "base64");
    if (!chunk.length || chunk.toString("base64") !== data) invalidDraft();
    let draft = this.drafts.get(id);
    if (!draft && offset === 0 && current() && this.drafts.size < 4) {
      draft = { chunks: [], bytes: 0, current };
      this.drafts.set(id, draft);
    }
    if (!draft || offset !== draft.bytes || !draft.current()) invalidDraft();
    if (draft.bytes + chunk.length > MAX_CHUNKED_ACTION_BYTES) {
      this.discard(id);
      throw new ZenTaoError("validation_error", "截图和备注太大, 请分次提交");
    }
    draft.chunks.push(chunk);
    draft.bytes += chunk.length;
    clearTimeout(draft.timeout);
    draft.timeout = setTimeout(() => this.discard(id), 60_000);
    draft.timeout.unref();
  }

  consume(id: unknown, bytes: unknown): unknown {
    if (!validTransferId(id)) invalidDraft();
    const draft = this.drafts.get(id);
    this.discard(id);
    if (!draft || bytes !== draft.bytes || !draft.current()) invalidDraft();
    try {
      return JSON.parse(Buffer.concat(draft.chunks, draft.bytes).toString("utf8"));
    } catch {
      invalidDraft();
    }
  }

  discard(id: unknown): void {
    if (!validTransferId(id)) return;
    clearTimeout(this.drafts.get(id)?.timeout);
    this.drafts.delete(id);
  }

  discardStale(): void {
    for (const [id, draft] of this.drafts) {
      if (!draft.current()) this.discard(id);
    }
  }

  dispose(): void {
    for (const draft of this.drafts.values()) clearTimeout(draft.timeout);
    this.drafts.clear();
  }
}
