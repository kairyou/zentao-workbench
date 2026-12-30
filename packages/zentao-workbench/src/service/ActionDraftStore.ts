import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type DraftReply,
  type DraftRequest,
  type DraftScope,
  WORK_ITEM_ACTION_LABELS,
  type WorkItemAction,
} from "@zentao-workbench/protocol";
import { z } from "zod";

const IDLE_MS = 24 * 60 * 60_000;
const MAX_DRAFTS = 20;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const MAX_IMAGE_BYTES = 60 * 1024 * 1024;
const MAX_TEXT = 256 * 1024;
const keyPattern = /^[a-f0-9]{64}$/;
const mediaPattern = /^[a-f0-9-]{36}\.images$/;
const draftIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
const scopeSchema = z.object({
  baseUrl: z.string(),
  account: z.string(),
  kind: z.enum(["task", "bug", "story"]),
  id: z.number().int().positive(),
});
const text = z.string().max(MAX_TEXT);
const number = z.number().optional();
const field = z.string().max(1024).optional();
const metadata = z.object({
  draftId: draftIdSchema,
  action: z.enum(Object.keys(WORK_ITEM_ACTION_LABELS) as WorkItemAction[]),
  values: z.object({
    comment: text,
    resolution: z.string().max(1024),
    startDate: field,
    startTime: field,
    finishDate: field,
    finishTime: field,
    left: number,
    currentConsumed: number,
    resolvedBuild: field,
    duplicateBugId: number,
    assignedTo: field,
  }),
  content: z
    .array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text }),
        z.object({ type: z.literal("image"), imageIndex: z.number().int().nonnegative() }),
      ]),
    )
    .max(1024),
});
const imagesSchema = z
  .array(
    z.object({
      dataUrl: z
        .string()
        .max(MAX_IMAGE_BYTES)
        .regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/),
    }),
  )
  .max(100)
  .refine(
    (images) => images.reduce((bytes, image) => bytes + image.dataUrl.length, 0) <= MAX_IMAGE_BYTES,
  );
const savedSchema = metadata.extend({
  version: z.union([z.literal(1), z.literal(2)]),
  media: z.string().regex(mediaPattern).optional(),
  imageCount: z.number().int().nonnegative(),
});
const saveSchema = metadata.extend({
  images: imagesSchema.optional(),
  imageRevision: z.string().max(43).optional(),
});

function scopeKey({ baseUrl, account, kind, id }: DraftScope): string {
  return createHash("sha256")
    .update(JSON.stringify([baseUrl, account, kind, id]))
    .digest("hex");
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readRecord(path: string) {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return undefined;
    const result = savedSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
    return result.success ? { record: result.data, at: info.mtimeMs } : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT")
      return undefined;
    throw error;
  }
}

/** Drafts live on the host. Media is replaced only when the attached images change. */
export class ActionDraftStore {
  private pending: Promise<unknown> = Promise.resolve();
  private sweptAt = -Infinity;

  constructor(private readonly root: string) {}

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pending.then(operation);
    this.pending = next.catch(() => undefined);
    return next;
  }

  async handle(
    request: DraftRequest,
    profile: Pick<DraftScope, "baseUrl" | "account"> | undefined,
  ): Promise<DraftReply> {
    const reply = { type: "workbench/draft-result" as const, requestId: request.requestId };
    try {
      const scope = scopeSchema.parse(request.scope);
      if (
        !profile?.account ||
        scope.baseUrl !== profile.baseUrl ||
        scope.account !== profile.account
      )
        return { ...reply, error: true };
      const directory = join(this.root, scopeKey(scope));
      const path = join(directory, "draft.json");
      return await this.serial(async () => {
        const stored = await readRecord(path);
        if (request.operation === "clear") {
          await this.remove(path, directory, draftIdSchema.parse(request.draftId));
          return reply;
        }
        if (request.operation === "read") {
          const now = Date.now();
          if (now - this.sweptAt >= 60_000)
            await this.sweep(stored && now - stored.at < IDLE_MS ? directory : undefined);
          if (!stored || now - stored.at >= IDLE_MS) return reply;
          const { media, version, imageCount, ...draft } = stored.record;
          // Old finish drafts saved hidden planned dates, not an actual start chosen by the user.
          if (version === 1 && draft.action === "finish-task") {
            delete draft.values.startDate;
            delete draft.values.startTime;
          }
          const images = [];
          if (media) {
            const path = join(directory, media);
            if ((await stat(path)).size > MAX_IMAGE_BYTES + 4096) return { ...reply, error: true };
            images.push(...imagesSchema.parse(JSON.parse(await readFile(path, "utf8"))));
          }
          if (imageCount !== images.length) return { ...reply, error: true };
          await utimes(path, new Date(now), new Date(now));
          return { ...reply, draft: { ...draft, images }, imageRevision: media ?? "" };
        }
        if (request.operation !== "save") return { ...reply, error: true };
        const { images, imageRevision, ...draft } = saveSchema.parse(request.draft);
        if (Buffer.byteLength(JSON.stringify(draft)) > 1024 * 1024)
          return { ...reply, error: true };
        if (images === undefined && (!stored || (stored.record.media ?? "") !== imageRevision))
          return { ...reply, needsImages: true };
        const imageCount = images?.length ?? stored?.record.imageCount ?? 0;
        if (draft.content.some((block) => block.type === "image" && block.imageIndex >= imageCount))
          return { ...reply, error: true };
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const media =
          images === undefined
            ? stored?.record.media
            : images.length
              ? `${randomUUID()}.images`
              : undefined;
        if (media && images) await atomicWrite(join(directory, media), images);
        await atomicWrite(path, {
          ...draft,
          version: draft.action === "finish-task" ? 2 : 1,
          media,
          imageCount,
        });
        if (images !== undefined || Date.now() - this.sweptAt >= 60_000)
          await this.sweep(directory);
        return { ...reply, imageRevision: media ?? "" };
      });
    } catch {
      return { ...reply, error: true };
    }
  }

  async clear(scope: DraftScope, draftId: string): Promise<void> {
    if (!draftIdSchema.safeParse(draftId).success) return;
    const directory = join(this.root, scopeKey(scope));
    await this.serial(() => this.remove(join(directory, "draft.json"), directory, draftId));
  }

  private async remove(path: string, directory: string, draftId: string): Promise<void> {
    const stored = await readRecord(path);
    if (stored?.record.draftId !== draftId) return;
    await rm(directory, { recursive: true, force: true });
  }

  private async sweep(active?: string): Promise<void> {
    const now = Date.now();
    const roots = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const entries: Array<{ directory: string; at: number; bytes: number; hasDraft: boolean }> = [];
    for (const entry of roots) {
      if (!entry.isDirectory() || !keyPattern.test(entry.name)) continue;
      const directory = join(this.root, entry.name);
      const stored = await readRecord(join(directory, "draft.json"));
      const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
      let bytes = 0;
      let latest = stored?.at ?? 0;
      for (const file of files) {
        if (!file.isFile()) continue;
        const path = join(directory, file.name);
        const info = await stat(path).catch(() => undefined);
        if (!info) continue;
        if (
          file.name !== "draft.json" &&
          file.name !== stored?.record.media &&
          now - info.mtimeMs >= 60 * 60_000
        ) {
          await rm(path, { force: true }).catch(() => undefined);
          continue;
        }
        latest = Math.max(latest, info.mtimeMs);
        bytes += info.size;
      }
      entries.push({ directory, bytes, at: stored?.at ?? latest, hasDraft: Boolean(stored) });
    }
    let total = entries.reduce((sum, item) => sum + item.bytes, 0);
    let count = entries.filter(({ hasDraft }) => hasDraft).length;
    for (const item of entries.sort((a, b) => a.at - b.at)) {
      if (item.directory === active || (!item.hasDraft && now - item.at < 60 * 60_000)) continue;
      if (now - item.at < IDLE_MS && total <= MAX_TOTAL_BYTES && count <= MAX_DRAFTS) continue;
      await rm(item.directory, { recursive: true, force: true }).catch(() => undefined);
      total -= item.bytes;
      if (item.hasDraft) count--;
    }
    this.sweptAt = now;
  }
}
