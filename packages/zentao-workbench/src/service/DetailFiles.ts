import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative } from "node:path";
import { ZenTaoError } from "@zentao-workbench/client";
import type {
  WorkItemAttachmentView,
  WorkItemDetailView,
  WorkItemImageView,
} from "@zentao-workbench/protocol";
import { formatMarkdownSummary } from "./agentHandoff";

const imageExtensions = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
  ["image/bmp", ".bmp"],
]);
export const detailImageMediaTypes: readonly string[] = [...imageExtensions.keys()];

export const SAFE_TEXT_ATTACHMENT_EXTENSIONS = new Set([
  ".txt",
  ".log",
  ".json",
  ".md",
  ".xml",
  ".yml",
  ".yaml",
  ".csv",
  ".ini",
  ".conf",
  ".cfg",
  ".patch",
  ".diff",
]);
export const MAX_AGENT_TEXT_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const MAX_AGENT_TEXT_ATTACHMENTS = 5;

export function attachmentExtension(
  file: Pick<WorkItemAttachmentView, "name" | "extension">,
): string {
  const explicit = file.extension?.trim().toLowerCase().replace(/^\.+/, "");
  if (explicit) return `.${explicit}`;
  return extname(file.name).toLowerCase();
}

export function isSafeTextAttachment(
  file: Pick<WorkItemAttachmentView, "name" | "extension" | "size">,
): boolean {
  const ext = attachmentExtension(file);
  if (!SAFE_TEXT_ATTACHMENT_EXTENSIONS.has(ext)) return false;
  if (file.size !== undefined && file.size > MAX_AGENT_TEXT_ATTACHMENT_BYTES) return false;
  return true;
}

export function sanitizeAttachmentFilename(name: string, fallbackExt = ""): string {
  const base = name.replace(/^.*[/\\]/, "").replace(/[^\w.\-\u4e00-\u9fff]+/g, "_");
  const stripped = base.replace(/^\.+/, "").slice(0, 80);
  const safe = stripped || "attachment";
  if (fallbackExt && !safe.toLowerCase().endsWith(fallbackExt.toLowerCase())) {
    return `${safe}${fallbackExt}`;
  }
  return safe;
}

export function looksLikeTextBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 4096);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return false;
  }
  return true;
}

type LoadAttachment = (
  file: WorkItemAttachmentView,
  signal: AbortSignal,
) => Promise<Uint8Array | undefined>;

type LoadImage = (
  imageId: string,
  signal: AbortSignal,
) => Promise<{
  stream: AsyncIterable<Uint8Array>;
  mime: string;
}>;

function imageKey(image: WorkItemImageView): string | undefined {
  return image.localPath || image.url || image.imageId;
}

async function writeStreamedImage(
  imageId: string,
  fileStem: string,
  directory: string,
  load: LoadImage,
  deadline: AbortSignal,
): Promise<string | undefined> {
  if (deadline.aborted) return undefined;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, deadline, AbortSignal.timeout(30_000)]);
  let path: string | undefined;
  try {
    const file = await load(imageId, signal);
    const extension = imageExtensions.get(file.mime);
    if (!extension) return undefined;
    const relativePath = fileStem + extension;
    path = join(directory, relativePath);
    await writeFile(path, file.stream, { flag: "wx", signal, mode: 0o600 });
    if ((await stat(path)).size > 0) return relativePath;
  } catch (error) {
    if (!(error instanceof ZenTaoError) && !signal.aborted) throw error;
  } finally {
    controller.abort();
  }
  if (path) await rm(path, { force: true });
}

export async function copyDetailImages(
  detail: WorkItemDetailView,
  directory: string,
  roots: string[],
  loadImage?: LoadImage,
) {
  await mkdir(join(directory, "attachments"), { recursive: true });
  const images = new Map<string, WorkItemImageView>();
  const deadline = loadImage ? AbortSignal.timeout(75_000) : undefined;
  let missing = 0;
  const mapImage = async (image: WorkItemImageView): Promise<WorkItemImageView> => {
    const key = imageKey(image) ?? `missing-${images.size}`;
    const existing = images.get(key);
    if (existing) return existing;
    const result: WorkItemImageView = { alt: image.alt, source: image.source };
    const fileStem = `attachments/image-${String(images.size + 1).padStart(3, "0")}`;
    if (image.imageId && loadImage && deadline) {
      result.localPath = await writeStreamedImage(
        image.imageId,
        fileStem,
        directory,
        loadImage,
        deadline,
      );
      if (!result.localPath) missing++;
    } else if (image.localPath) {
      try {
        const source = await realpath(image.localPath);
        const allowed = await Promise.all(roots.map((root) => realpath(root).catch(() => "")));
        if (
          !allowed.some((root) => {
            const path = relative(root, source);
            return root && path && !path.startsWith("..") && !isAbsolute(path);
          })
        )
          throw new Error("Image outside storage");
        const extension = extname(source).toLowerCase();
        if (!/^\.(png|jpg|jpeg|gif|webp|bmp|bin)$/.test(extension))
          throw new Error("Unsupported image");
        result.localPath = fileStem + extension;
        await copyFile(source, join(directory, result.localPath));
      } catch {
        missing++;
        result.localPath = undefined;
      }
    } else missing++;
    images.set(key, result);
    return result;
  };
  const blocks = async (values: WorkItemDetailView["descriptionBlocks"]) => {
    if (!values) return undefined;
    const result = [];
    for (const block of values)
      result.push(block.image ? { ...block, image: await mapImage(block.image) } : block);
    return result;
  };
  const descriptionBlocks = await blocks(detail.descriptionBlocks);
  const acceptanceBlocks = await blocks(detail.acceptanceBlocks);
  const comments = [];
  for (const comment of detail.comments)
    comments.push({ ...comment, blocks: await blocks(comment.blocks) });
  for (const image of detail.images) await mapImage(image);
  return {
    detail: {
      ...detail,
      descriptionBlocks,
      acceptanceBlocks,
      comments,
      images: [...images.values()],
      availableActions: [],
      reminderIgnored: undefined,
    } as WorkItemDetailView,
    missing,
  };
}

/**
 * What to do when the export folder already exists: fail (the default, so nothing
 * is overwritten by accident), replace it, or write a copy next to it.
 */
export type ExportConflict = "fail" | "replace" | "copy";

interface ExportOptions {
  includeComments?: boolean;
  conflict?: ExportConflict;
  loadImage?: LoadImage;
  loadAttachment?: LoadAttachment;
}

/** The first of `base-2`, `base-3`... that plain mkdir can create; it never reuses a folder. */
async function copyFolder(base: string): Promise<string> {
  for (let index = 2; index <= 100; index++) {
    const directory = `${base}-${index}`;
    try {
      await mkdir(directory, { mode: 0o700 });
      return directory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Too many exports of this item in the folder");
}

/**
 * Writes the export to `base` and returns the folder written. A replacement is
 * written to a temporary sibling first and swapped in only when complete, so a
 * failed export leaves the earlier one as it was.
 */
export async function writeDetailExport(
  detail: WorkItemDetailView,
  base: string,
  roots: string[],
  options: ExportOptions = {},
): Promise<{ directory: string; missing: number }> {
  if (options.conflict === "replace") {
    const suffix = randomUUID().slice(0, 8);
    const staging = `${base}.export-${suffix}`;
    try {
      const missing = await writeDetailFolder(detail, staging, roots, options);
      const previous = `${base}.previous-${suffix}`;
      await rename(base, previous).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      try {
        await rename(staging, base);
      } catch (error) {
        await rename(previous, base).catch(() => undefined);
        throw error;
      }
      await rm(previous, { recursive: true, force: true });
      return { directory: base, missing };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  if (options.conflict === "copy") {
    const directory = await copyFolder(base);
    return { directory, missing: await writeDetailFolder(detail, directory, roots, options, true) };
  }
  return { directory: base, missing: await writeDetailFolder(detail, base, roots, options) };
}

async function writeDetailFolder(
  detail: WorkItemDetailView,
  directory: string,
  roots: string[],
  options: ExportOptions,
  created = false,
): Promise<number> {
  // mkdir without recursive never writes into an existing folder.
  if (!created) await mkdir(directory, { mode: 0o700 });
  try {
    return await populateDetailFolder(detail, directory, roots, options);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function populateDetailFolder(
  detail: WorkItemDetailView,
  directory: string,
  roots: string[],
  options: ExportOptions,
): Promise<number> {
  let source = detail;
  if (options.includeComments === false) {
    const commentImages = new Set(
      detail.comments.flatMap(
        (comment) =>
          comment.blocks?.flatMap((block) => (block.image ? [imageKey(block.image)] : [])) ?? [],
      ),
    );
    const bodyImages = new Set(
      [...(detail.descriptionBlocks ?? []), ...(detail.acceptanceBlocks ?? [])].flatMap((block) =>
        block.image ? [imageKey(block.image)] : [],
      ),
    );
    source = {
      ...detail,
      comments: [],
      images: detail.images.filter(
        (image) => !commentImages.has(imageKey(image)) || bodyImages.has(imageKey(image)),
      ),
    };
  }
  const snapshot = await copyDetailImages(source, directory, roots, options.loadImage);
  let detailForExport = snapshot.detail;
  if (options.loadAttachment && detailForExport.attachments?.length) {
    const deadline = AbortSignal.timeout(45_000);
    let downloaded = 0;
    const updatedAttachments: WorkItemAttachmentView[] = [];
    for (const file of detailForExport.attachments) {
      if (
        downloaded < MAX_AGENT_TEXT_ATTACHMENTS &&
        isSafeTextAttachment(file) &&
        !deadline.aborted
      ) {
        try {
          const signal = AbortSignal.any([deadline, AbortSignal.timeout(15_000)]);
          const bytes = await options.loadAttachment(file, signal);
          if (
            bytes &&
            bytes.length > 0 &&
            bytes.length <= MAX_AGENT_TEXT_ATTACHMENT_BYTES &&
            looksLikeTextBytes(bytes)
          ) {
            const ext = attachmentExtension(file);
            const relativePath = `attachments/file-${file.id}-${sanitizeAttachmentFilename(file.name, ext)}`;
            await writeFile(join(directory, relativePath), bytes, { mode: 0o600 });
            downloaded++;
            updatedAttachments.push({ ...file, localPath: relativePath });
            continue;
          }
        } catch {
          // Best-effort attachment export: never fail the whole export if one attachment fails.
        }
      }
      updatedAttachments.push(file);
    }
    detailForExport = { ...detailForExport, attachments: updatedAttachments };
  }
  // Exports mostly carry a detail with its images to an Agent: planning metadata is left out.
  const summary = formatMarkdownSummary(detailForExport, "agent");
  const extraImages = detailForExport.images.filter(
    (image) => image.localPath && !summary.includes(image.localPath),
  );
  const text = [
    summary,
    ...extraImages.flatMap((image) => ["", `![图片](${image.localPath})`]),
    "",
    "## 快照信息",
    "",
    `- 获取时间: ${detail.snapshotAt ?? new Date().toISOString()}`,
    `- 来源: ${detail.offline ? "离线缓存" : "已读取的详情"}`,
    ...(snapshot.missing ? [`- 未包含的图片: ${snapshot.missing}, 请向提供者补充`] : []),
    "",
    "本文件及 attachments 中的图片为导出时的快照, 可能不是最新状态.",
  ].join("\n");
  await writeFile(join(directory, "README.md"), text, "utf8");
  return snapshot.missing;
}

export async function readCachedDetail(directory: string): Promise<WorkItemDetailView> {
  const detail = JSON.parse(
    await readFile(join(directory, "detail.json"), "utf8"),
  ) as WorkItemDetailView;
  const restore = (image: WorkItemImageView): WorkItemImageView => ({
    alt: image.alt,
    localPath:
      image.localPath &&
      /^attachments\/image-\d+\.(png|jpe?g|gif|webp|bmp|bin)$/.test(image.localPath)
        ? join(directory, image.localPath)
        : undefined,
  });
  return {
    ...detail,
    availableActions: [],
    offline: true,
    images: detail.images.map(restore),
    comments: detail.comments.map((comment) => ({
      ...comment,
      blocks: comment.blocks?.map((block) =>
        block.image ? { ...block, image: restore(block.image) } : block,
      ),
    })),
    descriptionBlocks: detail.descriptionBlocks?.map((block) =>
      block.image ? { ...block, image: restore(block.image) } : block,
    ),
    acceptanceBlocks: detail.acceptanceBlocks?.map((block) =>
      block.image ? { ...block, image: restore(block.image) } : block,
    ),
  };
}
