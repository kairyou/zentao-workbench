import type { JSONContent } from "@tiptap/react";
import type {
  ActionFormData,
  CommentImageDraft,
  DraftOperation,
  DraftReply,
  DraftRequest,
  WorkItemAction,
  WorkItemDraft,
  WorkItemKind,
} from "@zentao-workbench/protocol";

export type { ActionFormData };
export interface ActionDraft extends Omit<WorkItemDraft, "draftId"> {
  document?: JSONContent;
}

const DRAFT_IDLE_MS = 24 * 60 * 60_000;
const MAX_DRAFTS = 20;
const SAVE_DELAY_MS = 300;

export type RequestDraft = (request: DraftRequest) => Promise<DraftReply>;

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

interface DraftEntry {
  draft: ActionDraft;
  draftId?: string;
  usedAt: number;
  storedImages?: CommentImageDraft[];
  imageRevision?: string;
}

/** Memory drafts keep the editor document. The host stores only fields, blocks and images. */
export class ActionDrafts {
  private entries = new Map<string, DraftEntry>();
  private saves = new Map<string, ReturnType<typeof setTimeout>>();
  private pending: Promise<void> = Promise.resolve();
  private activeKey?: string;
  private claimedRequest = 0;

  constructor(
    private readonly request?: RequestDraft,
    private readonly baseUrl = "",
    private readonly account = "",
    private readonly report: (error?: "read" | "save") => void = () => {},
  ) {}

  get persistent(): boolean {
    return Boolean(this.request);
  }

  private send(key: string, operation: DraftOperation): Promise<DraftReply> | undefined {
    const [kind, id] = key.split(":");
    return this.request?.({
      type: "workbench/draft",
      requestId: newId(),
      scope: {
        baseUrl: this.baseUrl,
        account: this.account,
        kind: kind as WorkItemKind,
        id: Number(id),
      },
      ...operation,
    });
  }

  async load(key: string): Promise<void> {
    if (!this.persistent || this.get(key)) return;
    await this.pending;
    try {
      const reply = await this.send(key, { operation: "read" });
      if (reply?.error) throw new Error("Could not restore draft");
      if (reply?.draft && !this.entries.has(key)) {
        const { draftId, ...draft } = reply.draft;
        this.entries.set(key, {
          draftId,
          draft,
          storedImages: draft.images,
          imageRevision: reply.imageRevision,
          usedAt: Date.now(),
        });
        this.prune();
      }
      this.report();
    } catch {
      this.report("read");
    }
  }

  id(key: string): string | undefined {
    return this.entries.get(key)?.draftId;
  }

  /** True the first time a Host form request is seen; later state posts repeat it. */
  claimRequest(seq: number): boolean {
    if (seq <= this.claimedRequest) return false;
    this.claimedRequest = seq;
    return true;
  }

  get(key: string): ActionDraft | undefined {
    this.prune();
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.touch(key);
    return entry.draft;
  }

  set(key: string, draft: ActionDraft): void {
    const existing = this.entries.get(key);
    const entry = existing ?? {
      draft,
      usedAt: Date.now(),
      draftId: this.persistent ? newId() : undefined,
    };
    entry.draft = draft;
    entry.usedAt = Date.now();
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.prune();
    if (!entry.draftId) return;
    clearTimeout(this.saves.get(key));
    this.saves.set(
      key,
      setTimeout(() => void this.flush(key), SAVE_DELAY_MS),
    );
  }

  delete(key: string, clearSaved = true): void {
    const draftId = this.id(key);
    this.entries.delete(key);
    clearTimeout(this.saves.get(key));
    this.saves.delete(key);
    if (clearSaved && draftId)
      this.enqueue(async () => {
        if ((await this.send(key, { operation: "clear", draftId }))?.error)
          throw new Error("Could not clear draft");
      });
  }

  flush(key?: string): Promise<void> {
    for (const [target, timer] of this.saves) {
      if (key !== undefined && key !== target) continue;
      clearTimeout(timer);
      this.saves.delete(target);
      const entry = this.entries.get(target);
      const draftId = entry?.draftId;
      if (!entry || !draftId) continue;
      const { images, action, values, content } = entry.draft;
      this.enqueue(async () => {
        const unchanged =
          entry.imageRevision !== undefined &&
          entry.storedImages?.length === images.length &&
          images.every((image, index) => image.dataUrl === entry.storedImages?.[index]?.dataUrl);
        const draft = { draftId, action, values, content };
        let reply = await this.send(target, {
          operation: "save",
          draft: {
            ...draft,
            images: unchanged ? undefined : images,
            imageRevision: unchanged ? entry.imageRevision : undefined,
          },
        });
        if (reply?.needsImages)
          reply = await this.send(target, { operation: "save", draft: { ...draft, images } });
        if (reply?.error || reply?.needsImages) throw new Error("Could not save draft");
        entry.storedImages = images;
        entry.imageRevision = reply?.imageRevision;
      });
    }
    return this.pending;
  }

  private enqueue(operation: () => Promise<void>): void {
    this.pending = this.pending.then(operation).then(
      () => this.report(),
      () => this.report("save"),
    );
  }

  activate(key: string | undefined): void {
    if (key !== this.activeKey) {
      // A detail may stay open for days. Start its idle period only when leaving it.
      if (this.activeKey) {
        void this.flush(this.activeKey);
        this.touch(this.activeKey);
      }
      this.prune();
      this.activeKey = key;
      if (key) this.touch(key);
    }
    this.prune();
  }

  prune(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (key !== this.activeKey && now - entry.usedAt >= DRAFT_IDLE_MS) this.evict(key);
    }
    // Map order follows the last edit/visit, even when several operations share a timestamp.
    for (const key of this.entries.keys()) {
      if (this.entries.size <= MAX_DRAFTS) break;
      if (key !== this.activeKey) this.evict(key);
    }
  }

  private touch(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.usedAt = Date.now();
    this.entries.set(key, entry);
  }

  private evict(key: string): void {
    void this.flush(key);
    this.entries.delete(key);
  }
}

export function isPersistableAction(action: WorkItemAction): boolean {
  return action !== "log-hours" && action !== "edit-hours" && action !== "edit-comment";
}
