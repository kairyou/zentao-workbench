import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  RELATED_SCOPES,
  type SerializedCapabilityCache,
  type WorkItemDetail,
  type WorkItemImage,
  type WorkItemSummary,
  type WorkRelation,
  ZenTaoClient,
  ZenTaoError,
} from "@zentao-workbench/client";
import { htmlToPlainText } from "@zentao-workbench/client/html";
import {
  type ConnectionProfile,
  type DescriptionBlock,
  type DueState,
  type ProgramView,
  type SubmitActionPayload,
  supportsCommentImages,
  type WorkItemAction,
  type WorkItemAttachmentView,
  type WorkItemDetailView,
  type WorkItemImageView,
  type WorkItemKind,
  type WorkItemListItem,
  type WorkMember,
} from "@zentao-workbench/protocol";
import { classifyDeadline } from "@zentao-workbench/reminder-core";
import { mapDetailImages } from "./agentHandoff";
import {
  attachmentExtension,
  detailImageMediaTypes,
  type ExportConflict,
  isSafeTextAttachment,
  looksLikeTextBytes,
  MAX_AGENT_TEXT_ATTACHMENT_BYTES,
  MAX_AGENT_TEXT_ATTACHMENTS,
  sanitizeAttachmentFilename,
  writeDetailExport,
} from "./DetailFiles";
import { zenTaoFailure } from "./http-diagnostics";
import { ImageCache } from "./ImageCache";
import { OfflineCache } from "./OfflineCache";

const CAPABILITY_CACHE_KEY = "zentao.capabilities.v1";
const WORK_ITEM_CACHE_KEY = "zentao.workItems.v1";
/**
 * The signed-in session Token, shared by every IDE window through SecretStorage
 * so each window does not sign in on its own. Bound to server and account.
 */
export const SESSION_SECRET_KEY = "zentao.session";

/**
 * How long an "assigned to" read is reused by the other consumer: personal
 * reminders and the related list run the same query.
 */
const ASSIGNED_SHARE_MS = 60_000;
/**
 * Background list refreshes reread only assignment. History relations
 * (created, finished, resolved, reviewed, closed, canceled) are reread on a
 * full load or once they are this old.
 */
const HISTORY_REFRESH_MS = 30 * 60_000;
/** Kinds times browsed members kept in memory for the session. */
const RELATION_CACHE_LIMIT = 16;

interface AssignedRead {
  generation: number;
  /** Completion time; undefined while the request is in flight. */
  at?: number;
  request: Promise<WorkItemSummary[]>;
}

interface HistoryRead {
  generation: number;
  at: number;
  lists: Array<[WorkRelation, WorkItemSummary[]]>;
  /** Every history relation was read completely, not just its newest page. */
  complete: boolean;
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > RELATION_CACHE_LIMIT) map.delete(map.keys().next().value ?? "");
}

/** Unions relation lists in precedence order, recording which relations matched each item. */
function mergeRelated(lists: Array<[WorkRelation, WorkItemSummary[]]>): WorkItemSummary[] {
  const result = new Map<number, WorkItemSummary>();
  for (const [scope, items] of lists)
    for (const item of items) {
      const existing = result.get(item.id);
      if (existing) existing.relations?.push(scope);
      else result.set(item.id, { ...item, relations: [scope] });
    }
  return [...result.values()].sort((a, b) => b.id - a.id);
}

interface SharedSession {
  baseUrl: string;
  account: string;
  token: string;
}

export function imageCacheDirectory(storage: string): string {
  return join(storage, "zentao-images");
}

export interface WorkbenchServiceStorage {
  globalStorageUri?: { fsPath: string };
  globalState: {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): PromiseLike<void>;
  };
  secrets: {
    get(key: string): PromiseLike<string | undefined>;
    store(key: string, value: string): PromiseLike<void>;
    delete(key: string): PromiseLike<void>;
  };
}

interface ServiceOptions {
  prefetch(): boolean;
  includeComments(): boolean;
  log(level: "info" | "error", message: string): void;
  clientOptions(): Pick<ConstructorParameters<typeof ZenTaoClient>[0], "tlsMode" | "transport">;
}

interface WorkItemCache {
  version: 1;
  baseUrl: string;
  account: string;
  tasks: WorkItemListItem[];
  bugs: WorkItemListItem[];
  updatedAt: string;
}

const ACTION_MAP: Record<string, WorkItemAction> = {
  comment: "comment",
  start: "start-task",
  pause: "pause-task",
  resume: "resume-task",
  finish: "finish-task",
  resolve: "resolve-bug",
  activate: "activate-bug",
  close: "close-bug",
  confirm: "confirm-bug",
  assign: "assign-bug",
  logHours: "log-hours",
};

/**
 * Splits description HTML into text and image blocks in document order.
 * Images are matched by src rather than position so a skipped download or a
 * src-less tag cannot shift later images onto the wrong paragraph.
 */
export function descriptionBlocks(
  value: string,
  images: ReadonlyMap<string, WorkItemImageView>,
  keepImageUrls = true,
): DescriptionBlock[] {
  const blocks: DescriptionBlock[] = [];
  let textStart = 0;
  for (const match of value.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const text = htmlToPlainText(value.slice(textStart, match.index));
    if (text) blocks.push({ type: "text", content: text });
    const src = tag.match(/\bsrc=["']([^"']+)["']/i)?.[1]?.replace(/&amp;/gi, "&");
    const alt = tag.match(/\balt=["']([^"']*)["']/i)?.[1]?.trim() || undefined;
    blocks.push({
      type: "image",
      image: (src && images.get(src)) || { alt, ...(keepImageUrls ? { url: src } : {}) },
    });
    textStart = match.index + tag.length;
  }
  const text = htmlToPlainText(value.slice(textStart));
  if (text) blocks.push({ type: "text", content: text });
  return blocks;
}

function classifyDueState(
  deadline: string | undefined,
  dueSoonDays: number,
): Exclude<DueState, "all"> {
  switch (classifyDeadline(deadline, new Date(), dueSoonDays).state) {
    case "overdue":
      return "overdue";
    case "due-today":
      return "today";
    case "due-soon":
      return "soon";
    default:
      return "none";
  }
}

function toListItem(
  item: WorkItemSummary | WorkItemDetail,
  dueSoonDays: number,
  client: ZenTaoClient,
): WorkItemListItem {
  return {
    kind: item.kind,
    product: item.product ? htmlToPlainText(item.product) : undefined,
    productId: item.productId,
    id: item.id,
    title: htmlToPlainText(item.title),
    status: item.statusLabel,
    statusKey: item.status,
    stageKey: item.stage,
    stage: item.stageLabel ? htmlToPlainText(item.stageLabel) : undefined,
    assignee: htmlToPlainText(client.assigneeDisplayName(item) ?? ""),
    assigneeAccount: item.assignedAccount,
    priority: item.priority,
    severity: item.severity,
    type: item.type,
    typeLabel: item.typeLabel ? htmlToPlainText(item.typeLabel) : undefined,
    confirmed: item.confirmed,
    startDate: item.startDate,
    deadline: item.deadline,
    ...(item.estimateHours !== undefined ? { estimateHours: item.estimateHours } : {}),
    ...(item.consumedHours !== undefined ? { consumedHours: item.consumedHours } : {}),
    ...(item.remainingHours !== undefined ? { remainingHours: item.remainingHours } : {}),
    historyAt: item.historyAt,
    dueState: item.kind === "story" ? "none" : classifyDueState(item.deadline, dueSoonDays),
    terminal: item.isTerminal,
    url: item.canonicalUrl,
  };
}

export class WorkbenchService {
  #offline?: OfflineCache;
  readonly #detailImages = new WeakMap<
    WorkItemDetailView,
    { client: ZenTaoClient; sources: Map<string, string> }
  >();
  readonly #editableCommentImages = new Map<
    string,
    { client: ZenTaoClient; comments: Map<number, Map<string, string>> }
  >();
  #generation = 0;
  #prefetching = false;
  #imagesReady?: Promise<unknown>;
  private get offline(): OfflineCache | undefined {
    if (!this.context.globalStorageUri) return undefined;
    this.#offline ??= new OfflineCache(join(this.storagePath, "zentao-offline"));
    return this.#offline;
  }
  cachedBrowse(profile: ConnectionProfile, kind: WorkItemKind) {
    return this.offline?.list(profile, kind) ?? Promise.resolve(undefined);
  }
  cachedDetail(profile: ConnectionProfile, kind: WorkItemKind, id: number) {
    return this.offline?.detail(profile, kind, id) ?? Promise.resolve(undefined);
  }
  offlineBytes() {
    return this.offline?.bytes() ?? Promise.resolve(0);
  }
  async clearOffline() {
    this.#generation++;
    await this.offline?.clear();
    await this.invalidateCache();
  }
  isOfflineError(error: unknown) {
    return (
      error instanceof ZenTaoError &&
      (error.code === "network_error" ||
        error.code === "timeout" ||
        (error.code === "http_error" && (error.status ?? 0) >= 500))
    );
  }
  async savePersonalDetail(
    profile: ConnectionProfile,
    detail: WorkItemDetailView,
    generation = this.#generation,
  ) {
    if (generation !== this.#generation || detail.offline) return;
    const lists = await Promise.all(
      (["task", "bug", "story"] as const).map((kind) => this.cachedBrowse(profile, kind)),
    );
    const personal = this.cached(profile);
    if (
      ![
        ...lists.flatMap((list) => list?.items ?? []),
        ...(personal?.tasks ?? []),
        ...(personal?.bugs ?? []),
      ].some((item) => item.kind === detail.kind && item.id === detail.id)
    )
      return;
    if (generation !== this.#generation) return;
    await this.offline?.saveDetail(profile, detail, [imageCacheDirectory(this.storagePath)]);
  }
  async prefetch(items: WorkItemListItem[]) {
    if (this.#prefetching || !this.#profile || !this.offline || !this.options.prefetch()) return;
    this.#prefetching = true;
    const profile = this.#profile;
    const generation = this.#generation;
    try {
      for (const item of items
        .filter((item) =>
          item.kind === "task"
            ? !item.terminal
            : item.kind === "bug" && item.statusKey === "active",
        )
        .slice(0, 30)) {
        if (generation !== this.#generation) break;
        const cached = await this.cachedDetail(profile, item.kind, item.id);
        if (generation !== this.#generation || !this.options.prefetch()) break;
        if (cached?.snapshotAt && Date.now() - Date.parse(cached.snapshotAt) < 60 * 60_000)
          continue;
        try {
          const detail = await this.detail(item.kind, item.id);
          await this.savePersonalDetail(profile, detail, generation);
        } catch (error) {
          if (
            !(error instanceof ZenTaoError) ||
            this.isOfflineError(error) ||
            this.isAuthenticationError(error)
          )
            break;
        }
      }
    } finally {
      this.#prefetching = false;
    }
  }
  /** Returns the folder written: `base`, or `base-2`... for a copy. */
  async exportDetail(
    detail: WorkItemDetailView,
    base: string,
    conflict: ExportConflict = "fail",
  ): Promise<string> {
    const loadAttachment = (file: WorkItemAttachmentView) => this.#downloadSafeTextAttachment(file);
    const result = await writeDetailExport(
      detail,
      base,
      [imageCacheDirectory(this.storagePath), join(this.storagePath, "zentao-offline")],
      {
        includeComments: this.options.includeComments(),
        conflict,
        loadAttachment,
      },
    );
    return result.directory;
  }

  async exportStreamedDetail(detail: WorkItemDetailView, root: string) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const base = join(root, `${detail.kind}-${detail.id}`);
    const loadImage = (imageId: string, signal: AbortSignal) =>
      this.loadDetailImage(detail, imageId, signal);
    const loadAttachment = (file: WorkItemAttachmentView) => this.#downloadSafeTextAttachment(file);
    try {
      return await writeDetailExport(detail, base, [], { loadImage, loadAttachment });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return writeDetailExport(detail, base, [], {
        loadImage,
        loadAttachment,
        conflict: "copy",
      });
    }
  }

  async #downloadSafeTextAttachment(file: WorkItemAttachmentView): Promise<Uint8Array | undefined> {
    if (!this.#client || !isSafeTextAttachment(file)) return undefined;
    try {
      const downloaded = await this.#client.downloadFile(file.url);
      if (
        !downloaded.bytes.length ||
        downloaded.bytes.length > MAX_AGENT_TEXT_ATTACHMENT_BYTES ||
        !looksLikeTextBytes(downloaded.bytes)
      )
        return undefined;
      return downloaded.bytes;
    } catch {
      return undefined;
    }
  }

  async prepareAgentImages(
    detail: WorkItemDetailView,
    cache?: ImageCache,
    signal?: AbortSignal,
  ): Promise<{ detail: WorkItemDetailView; missing: number }> {
    const hasSafeAttachments = Boolean(detail.attachments?.some(isSafeTextAttachment));
    if (!detail.images.length && !hasSafeAttachments) return { detail, missing: 0 };
    const workspaceCache = this.context.globalStorageUri ? this.images : undefined;
    const imageSources = this.#detailImages.get(detail);
    const profile = this.#profile;
    const keyFor = (image: WorkItemImageView) =>
      image.imageId ?? image.source ?? image.url ?? image.localPath ?? image;
    const images = new Map<string | WorkItemImageView, WorkItemImageView>();
    mapDetailImages(detail, (image) => {
      const key = keyFor(image);
      if (!images.has(key) || image.localPath) images.set(key, image);
      return image;
    });
    let missing = 0;
    const deadline = AbortSignal.timeout(75_000);
    const identity = profile && JSON.stringify([profile.baseUrl, profile.account]);
    for (const [key, image] of images) {
      signal?.throwIfAborted();
      let localPath = image.localPath;
      if (localPath && workspaceCache && !(await workspaceCache.touch(localPath)))
        localPath = undefined;
      const { imageId } = image;
      const url = imageId && imageSources?.sources.get(imageId);
      if (!localPath && cache && identity && imageId && url && !deadline.aborted) {
        const limits = [deadline, AbortSignal.timeout(30_000)];
        if (signal) limits.push(signal);
        localPath = await cache
          .get(identity, url, async () => {
            const file = await this.loadDetailImage(detail, imageId, AbortSignal.any(limits));
            return { bytes: file.stream, contentType: file.mime };
          })
          .catch(() => undefined);
      }
      if (!localPath) missing++;
      images.set(key, { ...image, localPath });
    }
    signal?.throwIfAborted();
    let nextDetail = mapDetailImages(detail, (image) => images.get(keyFor(image)) ?? image);
    const targetCacheDir = cache?.directory ?? workspaceCache?.directory;
    if (hasSafeAttachments && targetCacheDir && identity && this.#client && !deadline.aborted) {
      const attachmentDir = join(targetCacheDir, "attachments");
      let downloaded = 0;
      const nextAttachments: WorkItemAttachmentView[] = [];
      for (const file of nextDetail.attachments ?? []) {
        signal?.throwIfAborted();
        if (
          downloaded < MAX_AGENT_TEXT_ATTACHMENTS &&
          isSafeTextAttachment(file) &&
          !deadline.aborted
        ) {
          const bytes = await this.#downloadSafeTextAttachment(file);
          if (bytes) {
            try {
              await mkdir(attachmentDir, { recursive: true, mode: 0o700 });
              const keyHash = createHash("sha256")
                .update(`${identity}\0${file.url}`)
                .digest("hex")
                .slice(0, 16);
              const ext = attachmentExtension(file);
              const filePath = join(
                attachmentDir,
                `${keyHash}-${sanitizeAttachmentFilename(file.name, ext)}`,
              );
              await writeFile(filePath, bytes, { mode: 0o600 });
              downloaded++;
              nextAttachments.push({ ...file, localPath: filePath });
              continue;
            } catch {
              // Fall back to remote URL if writing to local cache fails.
            }
          }
        }
        nextAttachments.push(file);
      }
      nextDetail = { ...nextDetail, attachments: nextAttachments };
    }
    return { detail: nextDetail, missing };
  }
  #images?: ImageCache;
  #members?: { generation: number; request: Promise<WorkMember[]> };
  private get images(): ImageCache {
    this.#images ??= new ImageCache(imageCacheDirectory(this.storagePath));
    return this.#images;
  }

  protectImages(paths: string[]): void {
    this.images.protect(paths);
  }
  cleanImages(clear = false): Promise<number> {
    return this.images.sweep(clear);
  }

  /** The member directory, read once per connection and shared by the member picker and assign. */
  async members(): Promise<WorkMember[]> {
    const generation = this.#generation;
    if (this.#members?.generation !== generation) {
      const request = this.#requireClient()
        .listMembers()
        .then((members) =>
          members.map((member) => ({
            ...member,
            displayName: htmlToPlainText(member.displayName),
          })),
        );
      this.#members = { generation, request };
      // A failed read is not cached, so the next open retries.
      request.catch(() => {
        if (this.#members?.request === request) this.#members = undefined;
      });
    }
    return this.#members.request;
  }

  /** Accounts ZenTao's own assign dialog offers for this Bug. */
  async bugAssignees(id: number): Promise<Array<{ account: string; displayName: string }>> {
    return (await this.#requireClient().bugAssignees(id)).map((user) => ({
      account: user.account,
      displayName: htmlToPlainText(user.displayName),
    }));
  }

  /** Accounts ZenTao's own assign dialog offers for this Task. */
  async taskAssignees(id: number): Promise<Array<{ account: string; displayName: string }>> {
    return (await this.#requireClient().taskAssignees(id)).map((user) => ({
      account: user.account,
      displayName: htmlToPlainText(user.displayName),
    }));
  }

  /** Available builds ZenTao's resolve dialog offers for this Bug. */
  async bugResolveBuilds(id: number): Promise<Array<{ value: string; label: string }>> {
    return (await this.#requireClient().bugResolveBuilds(id)).map((build) => {
      const name = htmlToPlainText(build.name);
      return {
        value: build.id,
        label: build.id === "trunk" && !name.includes("trunk") ? `${name} (trunk)` : name,
      };
    });
  }

  /** Downloads a same-origin ZenTao attachment using the current authenticated session. */
  async downloadAttachment(
    url: string,
    maxBytes = 50 * 1024 * 1024,
  ): Promise<{ bytes: Uint8Array; contentType?: string }> {
    const file = await this.#requireClient().downloadFile(url);
    if (file.bytes.length > maxBytes) {
      throw new ZenTaoError("response_error", "附件体积过大, 请改为在禅道浏览器中下载");
    }
    return file;
  }

  readonly #assigned = new Map<string, AssignedRead>();
  readonly #history = new Map<string, HistoryRead>();
  /** Lists whose user asked for all history this session; kept across writes. */
  readonly #allHistory = new Set<string>();

  /**
   * One "assigned to" read per kind and member, shared by reminders and the
   * related list. A read in flight is always joined; a finished one is reused
   * while younger than `maxAgeMs`.
   */
  #assignedItems(
    kind: WorkItemKind,
    memberId: number | undefined,
    maxAgeMs: number,
    reuseSince = Infinity,
  ): Promise<WorkItemSummary[]> {
    const key = `${kind}:${memberId ?? ""}`;
    const generation = this.#generation;
    const cached = this.#assigned.get(key);
    if (
      cached?.generation === generation &&
      (cached.at === undefined || cached.at >= reuseSince || Date.now() - cached.at < maxAgeMs)
    )
      return cached.request;
    const read: AssignedRead = {
      generation,
      request: this.#requireClient()
        .listWorkItems(kind, memberId, "assignedTo")
        .then(
          (items) => {
            read.at = Date.now();
            return items;
          },
          (error: unknown) => {
            if (this.#assigned.get(key) === read) this.#assigned.delete(key);
            throw error;
          },
        ),
    };
    remember(this.#assigned, key, read);
    return read.request;
  }

  /**
   * The related list: assignment plus history relations. `full` rereads every
   * relation; otherwise only assignment is reread and history comes from this
   * session's read until it is 30 minutes old. Assignment is always read
   * completely. History relations grow without bound, so each reads only its
   * newest 100 items unless `allHistory` asks for everything, which then holds
   * for this list for the rest of the session.
   */
  async browseItems(
    kind: WorkItemKind,
    memberId?: number,
    { full = true, allHistory = false }: { full?: boolean; allHistory?: boolean } = {},
  ): Promise<WorkItemListItem[]> {
    const profile = this.#requireProfile();
    const client = this.#requireClient();
    const generation = this.#generation;
    const key = `${kind}:${memberId ?? ""}`;
    const assigned = await this.#assignedItems(kind, memberId, full ? 0 : ASSIGNED_SHARE_MS);
    if (allHistory) this.#allHistory.add(key);
    const everything = this.#allHistory.has(key);
    let history = this.#history.get(key);
    if (
      full ||
      history?.generation !== generation ||
      Date.now() - history.at >= HISTORY_REFRESH_MS ||
      (everything && !history.complete)
    ) {
      const lists: HistoryRead["lists"] = [];
      let complete = true;
      // Sequential, like the scopes of one list, to bound concurrent requests.
      for (const scope of RELATED_SCOPES[kind].filter((scope) => scope !== "assignedTo")) {
        if (everything) lists.push([scope, await client.listWorkItems(kind, memberId, scope)]);
        else {
          const recent = await client.recentWorkItems(kind, memberId, scope);
          lists.push([scope, recent.items]);
          complete &&= recent.complete;
        }
      }
      history = { generation, at: Date.now(), lists, complete };
      if (generation === this.#generation) remember(this.#history, key, history);
    }
    const items = mergeRelated([["assignedTo", assigned], ...history.lists]);
    const result = items.map((item) => ({
      ...toListItem(item, this.#requireProfile().dueSoonDays, client),
      relations: item.relations,
    }));
    if (memberId === undefined && generation === this.#generation) {
      try {
        await this.offline?.saveList(profile, kind, result);
      } catch {
        this.options.log("error", "Personal list could not be saved for offline use");
      }
    }
    return result;
  }

  async browsePrograms(): Promise<ProgramView[]> {
    return (await this.#requireClient().browsePrograms()).map((program) => ({
      id: program.id,
      name: htmlToPlainText(program.name),
      parentId: program.parent || undefined,
    }));
  }

  async browseProjects(programId: number) {
    return (await this.#requireClient().browseProjects(programId)).map((project) => ({
      ...project,
      name: htmlToPlainText(project.name),
    }));
  }

  async projectExecutions(id: number) {
    return (await this.#requireClient().projectExecutions(id)).map((execution) => ({
      ...execution,
      name: htmlToPlainText(execution.name),
    }));
  }

  async projectTasks(id: number): Promise<WorkItemListItem[]> {
    const days = this.#requireProfile().dueSoonDays;
    const client = this.#requireClient();
    return (await client.browseExecutionTasks(id)).map((item) => toListItem(item, days, client));
  }

  /** Bugs or requirements of one project scope: an execution, or a non-iterative project. */
  async projectScopeItems(
    kind: "bug" | "story",
    scope: { executionId?: number; projectId: number },
  ): Promise<WorkItemListItem[]> {
    const days = this.#requireProfile().dueSoonDays;
    const client = this.#requireClient();
    const items =
      kind === "bug" ? await client.browseScopeBugs(scope) : await client.browseScopeStories(scope);
    return items.map((item) => toListItem(item, days, client));
  }

  #client?: ZenTaoClient;
  #profile?: ConnectionProfile;
  #userDisplayName?: string;

  constructor(
    private readonly context: WorkbenchServiceStorage,
    private readonly options: ServiceOptions,
  ) {}

  private get storagePath(): string {
    const path = this.context.globalStorageUri?.fsPath;
    if (!path) throw new Error("Workbench storage is unavailable");
    return path;
  }

  /**
   * Connects with the shared session Token when one exists for this server and
   * account, signing in only when the server rejects it. `reuseSession: false`
   * always signs in, so a password the user just entered is checked.
   */
  async connect(
    profile: ConnectionProfile,
    password: string,
    { reuseSession = true }: { reuseSession?: boolean } = {},
  ) {
    const generation = ++this.#generation;
    const capabilityCache =
      this.context.globalState.get<SerializedCapabilityCache>(CAPABILITY_CACHE_KEY);
    const token = reuseSession ? await this.#sharedToken(profile) : undefined;
    const client = new ZenTaoClient({
      baseUrl: profile.baseUrl,
      account: profile.account,
      password,
      ...this.options.clientOptions(),
      capabilityCache,
      token,
      onToken: (next) => {
        if (generation === this.#generation) void this.#shareToken(profile, next);
      },
    });
    const connection = await client.connect();
    if (generation !== this.#generation)
      throw new ZenTaoError("config_error", "连接已变更, 已丢弃旧请求");
    this.#client = client;
    this.#profile = profile;
    this.#userDisplayName = connection.user.displayName?.trim() || undefined;
    this.#editableCommentImages.clear();
    this.#assigned.clear();
    this.#history.clear();
    this.#allHistory.clear();
    await this.context.globalState.update(CAPABILITY_CACHE_KEY, client.serializeCapabilityCache());
    return connection;
  }

  async refresh(
    force = false,
    reuseAssignmentsSince?: number,
  ): Promise<{
    tasks: WorkItemListItem[];
    bugs: WorkItemListItem[];
    updatedAt: string;
    /** False for persisted list reuse; assignment detection requires a complete live read. */
    live?: boolean;
  }> {
    const client = this.#requireClient();
    const profile = this.#requireProfile();
    const generation = this.#generation;
    const cached = this.cached(profile);
    if (!force && cached && Date.now() - Date.parse(cached.updatedAt) < 60_000) {
      this.options.log(
        "info",
        `[list refresh] source=cache, tasks=${cached.tasks.length}, bugs=${cached.bugs.length}`,
      );
      return {
        tasks: cached.tasks,
        bugs: cached.bugs,
        updatedAt: cached.updatedAt,
        live: false,
      };
    }
    this.options.log("info", `[list refresh] source=network, force=${force}`);
    // A manual refresh also accepts assignment reads completed during that same action.
    const maxAge = force ? 0 : ASSIGNED_SHARE_MS;
    const [tasks, bugs] = await Promise.all([
      this.#assignedItems("task", undefined, maxAge, reuseAssignmentsSince),
      this.#assignedItems("bug", undefined, maxAge, reuseAssignmentsSince),
    ]);
    if (generation !== this.#generation)
      throw new ZenTaoError("config_error", "连接已变更, 已丢弃旧请求");
    const updatedAt = new Date().toISOString();
    const result = {
      tasks: tasks
        .filter((item) => !item.isTerminal)
        .map((item) => toListItem(item, profile.dueSoonDays, client)),
      bugs: bugs
        .filter((item) => !item.isTerminal)
        .map((item) => toListItem(item, profile.dueSoonDays, client)),
      updatedAt,
    } satisfies Omit<WorkItemCache, "version" | "baseUrl" | "account">;
    await this.context.globalState.update(WORK_ITEM_CACHE_KEY, {
      version: 1,
      baseUrl: profile.baseUrl,
      account: profile.account,
      ...result,
    } satisfies WorkItemCache);
    void this.prefetch([...result.tasks, ...result.bugs]);
    return { ...result, live: true };
  }

  /** Switches to the Token another window signed in with, for the same server and account. */
  async adoptSharedSession(): Promise<void> {
    const client = this.#client;
    const profile = this.#profile;
    if (!client || !profile) return;
    const token = await this.#sharedToken(profile);
    if (token && client === this.#client) client.adoptToken(token);
  }

  /** Drops the shared Token on sign-out or a rejected password. */
  async forgetSession(): Promise<void> {
    try {
      await this.context.secrets.delete(SESSION_SECRET_KEY);
    } catch {
      this.options.log("error", "Shared session could not be removed");
    }
  }

  // A keychain failure only costs a sign-in, so it never blocks connecting.
  async #sharedToken(profile: ConnectionProfile): Promise<string | undefined> {
    try {
      const stored = await this.context.secrets.get(SESSION_SECRET_KEY);
      const session = stored ? (JSON.parse(stored) as Partial<SharedSession>) : undefined;
      return session?.baseUrl === profile.baseUrl &&
        session.account === profile.account &&
        typeof session.token === "string" &&
        session.token
        ? session.token
        : undefined;
    } catch {
      return undefined;
    }
  }

  async #shareToken(profile: ConnectionProfile, token: string): Promise<void> {
    try {
      await this.context.secrets.store(
        SESSION_SECRET_KEY,
        JSON.stringify({
          baseUrl: profile.baseUrl,
          account: profile.account,
          token,
        } satisfies SharedSession),
      );
    } catch {
      this.options.log("error", "Shared session could not be saved");
    }
  }

  /** Whether the last related list read left out older history, for the "load all" hint. */
  historyLimited(kind: WorkItemKind, memberId?: number): boolean {
    const history = this.#history.get(`${kind}:${memberId ?? ""}`);
    return history?.generation === this.#generation && !history.complete;
  }

  /** Before a write and when offline data is cleared: the next reads go to the server. */
  invalidateCache(): PromiseLike<void> {
    this.#assigned.clear();
    this.#history.clear();
    return this.context.globalState.update(WORK_ITEM_CACHE_KEY, undefined);
  }

  cached(profile: ConnectionProfile): WorkItemCache | undefined {
    const cache = this.context.globalState.get<WorkItemCache>(WORK_ITEM_CACHE_KEY);
    return cache?.version === 1 &&
      cache.baseUrl === profile.baseUrl &&
      cache.account === profile.account
      ? cache
      : undefined;
  }

  /** A Bug's current title, status and assignee, without downloading its images. */
  async bugState(
    id: number,
  ): Promise<{ title: string; statusKey: string; assigneeAccount?: string }> {
    const bug = await this.#requireClient().getBug(id);
    return {
      title: htmlToPlainText(bug.title),
      statusKey: bug.status,
      assigneeAccount: bug.assignedAccount,
    };
  }

  async detail(kind: WorkItemKind, id: number, refreshImages = false): Promise<WorkItemDetailView> {
    if (!["task", "bug", "story"].includes(kind))
      throw new ZenTaoError("validation_error", "不支持的工作项类型");
    const profile = this.#requireProfile();
    const client = this.#requireClient();
    const detail =
      kind === "story"
        ? await client.getStory(id)
        : kind === "task"
          ? await client.getTask(id)
          : await client.getBug(id);
    const keepImageUrls = Boolean(this.context.globalStorageUri);
    const imageSources = new Map<string, string>();
    const [images, efforts] = await Promise.all([
      keepImageUrls
        ? this.#downloadImages(detail.images, refreshImages, client, profile)
        : this.#deferImages(detail.images, imageSources),
      // Records are optional context: a failure (old ZenTao without the
      // work-hour form, network) must not block the detail view.
      kind === "task" ? client.listTaskEfforts(id).catch(() => undefined) : undefined,
    ]);
    const blocks = (value: string) => descriptionBlocks(value, images, keepImageUrls);
    const asText = (value: string) =>
      htmlToPlainText(keepImageUrls ? value : value.replace(/<img\b[^>]*>/gi, "[图片]"));
    const view: WorkItemDetailView = {
      ...toListItem(detail, profile.dueSoonDays, client),
      snapshotAt: new Date().toISOString(),
      story: detail.story
        ? { ...detail.story, title: htmlToPlainText(detail.story.title) }
        : undefined,
      task: detail.task ? { ...detail.task, title: htmlToPlainText(detail.task.title) } : undefined,
      parentTask: detail.parentTask
        ? { ...detail.parentTask, title: htmlToPlainText(detail.parentTask.title) }
        : undefined,
      childTasks: detail.childTasks?.map((item) => toListItem(item, profile.dueSoonDays, client)),
      acceptanceBlocks: detail.acceptance ? blocks(detail.acceptance) : undefined,
      relatedTasks: detail.relatedTasks?.map((item) =>
        toListItem(item, profile.dueSoonDays, client),
      ),
      editUrl:
        kind === "story"
          ? new URL(
              `story-edit-${id}.html`,
              profile.baseUrl.endsWith("/") ? profile.baseUrl : `${profile.baseUrl}/`,
            ).toString()
          : undefined,
      description: asText(detail.description),
      descriptionBlocks: blocks(detail.description),
      images: [...images.values()],
      attachments: detail.attachments?.map((file) => ({
        ...file,
        name: htmlToPlainText(file.name),
      })),
      project: htmlToPlainText(detail.project ?? "") || undefined,
      execution: htmlToPlainText(detail.execution ?? "") || undefined,
      product: htmlToPlainText(detail.product ?? "") || undefined,
      module: htmlToPlainText(detail.module ?? "") || undefined,
      openedBy: htmlToPlainText(detail.openedBy ?? "") || undefined,
      openedAt: detail.openedAt,
      realStarted: detail.realStarted,
      finishedBy: htmlToPlainText(detail.finishedBy ?? "") || undefined,
      finishedAt: detail.finishedAt,
      estimateHours: detail.estimateHours,
      consumedHours: detail.consumedHours,
      remainingHours: detail.remainingHours,
      openedBuild: htmlToPlainText(detail.openedBuild ?? "") || undefined,
      resolution: detail.resolution,
      resolvedBuild: htmlToPlainText(detail.resolvedBuild ?? "") || undefined,
      resolvedBy: htmlToPlainText(detail.resolvedBy ?? "") || undefined,
      resolvedAt: detail.resolvedAt,
      activatedCount: detail.activatedCount,
      plan: htmlToPlainText(detail.plan ?? "") || undefined,
      source: detail.source,
      efforts,
      comments: (() => {
        const accountLower = profile.account.trim().toLowerCase();
        const displayLower = (
          this.#userDisplayName ?? client.assigneeDisplayName({ assignedAccount: profile.account })
        )
          ?.trim()
          .toLowerCase();
        const lastIndex = detail.comments.length - 1;
        const allowedImages = new Map<number, Map<string, string>>();
        const mapped = detail.comments.map((comment, index) => {
          const actionId = Number(comment.id);
          const actorText = htmlToPlainText(comment.author);
          const actorLower = actorText.trim().toLowerCase();
          const isOwner = comment.actorAccount
            ? comment.actorAccount.trim().toLowerCase() === accountLower
            : Boolean(actorLower) &&
              (actorLower === accountLower ||
                (displayLower !== undefined && actorLower === displayLower));
          const editable =
            index === lastIndex &&
            Number.isSafeInteger(actionId) &&
            actionId > 0 &&
            comment.hasComment === true &&
            isOwner;
          const commentBlocks = blocks(comment.content);
          if (editable) {
            const perComment = new Map<string, string>();
            for (const block of commentBlocks) {
              if (block.type !== "image" || !block.image) continue;
              const ref = block.image.imageId ?? block.image.source ?? block.image.url;
              const serverUrl = block.image.imageId
                ? imageSources.get(block.image.imageId)
                : (block.image.source ?? block.image.url);
              if (ref && serverUrl) perComment.set(ref, serverUrl);
            }
            allowedImages.set(actionId, perComment);
          }
          return {
            id: comment.id,
            actor: actorText,
            date: comment.createdAt,
            content: asText(comment.content),
            blocks: commentBlocks,
            ...(comment.hasComment ? { hasComment: true } : {}),
            ...(editable ? { editable: true } : {}),
          };
        });
        const itemKey = `${kind}:${id}`;
        if (allowedImages.size) {
          this.#editableCommentImages.delete(itemKey);
          this.#editableCommentImages.set(itemKey, { client, comments: allowedImages });
          const oldest = this.#editableCommentImages.keys().next().value;
          if (this.#editableCommentImages.size > 32 && oldest !== undefined)
            this.#editableCommentImages.delete(oldest);
        } else {
          this.#editableCommentImages.delete(itemKey);
        }
        return mapped;
      })(),
      availableActions: detail.availableActions.flatMap((action) => {
        if (action === "assign") return kind === "task" ? ["assign-task"] : ["assign-bug"];
        const mapped = ACTION_MAP[action];
        // No readable work-hour form means no writable one either.
        if (mapped === "log-hours" && efforts === undefined) return [];
        return mapped ?? [];
      }),
    };
    if (imageSources.size) this.#detailImages.set(view, { client, sources: imageSources });
    return view;
  }

  /**
   * Downloads description images into globalStorage, keyed by their source
   * URL. The client rejects anything outside the configured base URL; those
   * and any failed downloads fall back to the original URL so the webview can
   * show a placeholder instead of silently dropping the image.
   */
  async #downloadImages(
    sources: WorkItemImage[],
    refresh: boolean,
    client: ZenTaoClient,
    profile: ConnectionProfile,
  ): Promise<Map<string, WorkItemImageView>> {
    // Session images are disposable; durable personal snapshots contain their own copies.
    // Prune by last access only: another VS Code window may be showing the rest.
    this.#imagesReady ??= this.images.sweep();
    await this.#imagesReady;
    const identity = JSON.stringify([profile.baseUrl, profile.account]);
    const entries = await Promise.all(
      sources.map(async (image): Promise<[string, WorkItemImageView]> => {
        try {
          const path = await this.images.get(
            identity,
            image.url,
            () => client.downloadFile(image.url),
            refresh,
          );
          return [image.url, { alt: image.alt, localPath: path, source: image.url }];
        } catch {
          return [image.url, { alt: image.alt, url: image.url }];
        }
      }),
    );
    return new Map(entries);
  }

  #deferImages(sources: WorkItemImage[], lookup: Map<string, string>) {
    const images = new Map<string, WorkItemImageView>();
    for (const image of sources) {
      if (images.has(image.url)) continue;
      const imageId = randomUUID();
      lookup.set(imageId, image.url);
      images.set(image.url, { alt: image.alt, imageId });
    }
    return images;
  }

  async loadDetailImage(view: WorkItemDetailView, imageId: string, signal: AbortSignal) {
    const entry = this.#detailImages.get(view);
    const url = entry?.sources.get(imageId);
    if (!entry || entry.client !== this.#client || !url)
      throw new ZenTaoError("validation_error", "图片已失效, 请刷新详情");
    const file = await entry.client.streamFile(url, detailImageMediaTypes, signal);
    if (entry.client !== this.#client)
      throw new ZenTaoError("validation_error", "图片已失效, 请刷新详情");
    return file;
  }

  /** Downloads a displayed image again after its local copy was removed. */
  async restoreImage(url: string): Promise<string> {
    const client = this.#requireClient();
    const profile = this.#requireProfile();
    const identity = JSON.stringify([profile.baseUrl, profile.account]);
    return this.images.get(identity, url, () => client.downloadFile(url));
  }

  async submitAction(
    payload: SubmitActionPayload,
    canSubmit: () => boolean = () => true,
  ): Promise<void> {
    if (
      payload.kind === "story" &&
      payload.action !== "comment" &&
      payload.action !== "edit-comment"
    )
      throw new ZenTaoError("validation_error", "需求仅支持评论, 其他操作请在禅道中完成");
    const client = this.#requireClient();
    const generation = this.#generation;
    const assertCurrent = () => {
      if (generation !== this.#generation || client !== this.#client || !canSubmit())
        throw new ZenTaoError("validation_error", "连接或工作项已变化, 请重新提交");
    };
    const images = payload.images ?? [];
    if (!Array.isArray(images) || (images.length && !supportsCommentImages(payload.action)))
      throw new ZenTaoError("validation_error", "该操作不支持截图");
    const existingImages =
      payload.action === "edit-comment" && payload.actionId !== undefined
        ? (() => {
            const entry = this.#editableCommentImages.get(`${payload.kind}:${payload.id}`);
            return entry && entry.client === client
              ? entry.comments.get(payload.actionId)
              : undefined;
          })()
        : undefined;
    const content = payload.commentContent;
    if (content !== undefined) {
      const references = new Set<number>();
      if (!Array.isArray(content)) throw new ZenTaoError("validation_error", "备注内容格式无效");
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string") continue;
        if (
          block?.type === "image" &&
          Number.isSafeInteger(block.imageIndex) &&
          block.imageIndex >= 0 &&
          block.imageIndex < images.length
        ) {
          references.add(block.imageIndex);
          continue;
        }
        if (
          block?.type === "existing-image" &&
          payload.action === "edit-comment" &&
          typeof block.ref === "string" &&
          existingImages?.has(block.ref)
        ) {
          continue;
        }
        throw new ZenTaoError("validation_error", "备注内容或图片引用无效");
      }
      if (references.size !== images.length)
        throw new ZenTaoError("validation_error", "备注包含未使用的图片");
    }
    const uploads = images.map((image) => {
      if (!image || typeof image.dataUrl !== "string")
        throw new ZenTaoError("validation_error", "截图格式无效");
      const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(
        image.dataUrl,
      );
      if (!match) throw new ZenTaoError("validation_error", "截图格式无效");
      const bytes = Buffer.from(match[2] ?? "", "base64");
      if (!bytes.length || bytes.toString("base64") !== match[2])
        throw new ZenTaoError("validation_error", "截图格式无效");
      return { bytes, mimeType: match[1] ?? "" };
    });
    let uid: string | undefined;
    let comment = payload.comment;
    assertCurrent();
    if (uploads.length || content !== undefined) {
      if (uploads.length) uid = randomUUID().replaceAll("-", "");
      const escapeHtml = (value: string) =>
        value
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;")
          .replaceAll("'", "&#39;");
      const parts = [escapeHtml(comment ?? "").replace(/\r?\n/g, "<br />")];
      const urls: string[] = [];
      for (const image of uploads) {
        assertCurrent();
        const url = await client.uploadCommentImage(image.bytes, image.mimeType, uid ?? "");
        assertCurrent();
        parts.push(`<p><img src="${escapeHtml(url)}" alt="screenshot" /></p>`);
        urls.push(url);
      }
      comment =
        content === undefined
          ? parts.join("\n")
          : content
              .map((block) =>
                block.type === "text"
                  ? escapeHtml(block.text).replace(/\r?\n/g, "<br />")
                  : block.type === "image"
                    ? `<img src="${escapeHtml(urls[block.imageIndex] ?? "")}" alt="screenshot" />`
                    : `<img src="${escapeHtml(existingImages?.get(block.ref) ?? "")}" alt="${escapeHtml(block.alt || "screenshot")}" />`,
              )
              .join("");
    }
    await this.invalidateCache();
    assertCurrent();
    switch (payload.action) {
      case "comment":
        await client.addComment(payload.kind, payload.id, comment ?? "", uid);
        return;
      case "edit-comment":
        if (
          payload.actionId === undefined ||
          !Number.isSafeInteger(payload.actionId) ||
          payload.actionId <= 0
        )
          throw new ZenTaoError("validation_error", "请选择可编辑的备注记录");
        await client.editComment(
          payload.kind,
          payload.id,
          payload.actionId,
          comment ?? "",
          uid,
          assertCurrent,
        );
        return;
      case "log-hours":
        if (payload.kind !== "task")
          throw new ZenTaoError("validation_error", "该操作只适用于任务");
        await client.recordTaskEffort(payload.id, {
          date: payload.date,
          consumed: payload.currentConsumed ?? 0,
          left: payload.left ?? 0,
          work: payload.work,
          finishTask: payload.finishTask,
        });
        return;
      case "edit-hours":
        if (payload.kind !== "task" || payload.effortId === undefined)
          throw new ZenTaoError("validation_error", "该操作只适用于任务的工时记录");
        await client.updateTaskEffort(payload.id, payload.effortId, {
          date: payload.date,
          consumed: payload.currentConsumed,
          left: payload.left,
          work: payload.work,
          finishTask: payload.finishTask,
        });
        return;
      case "start-task":
      case "pause-task":
      case "resume-task":
      case "finish-task":
      case "assign-task":
        if (payload.kind !== "task")
          throw new ZenTaoError("validation_error", "该操作只适用于任务");
        await client.transitionTask(
          payload.id,
          {
            action: payload.action.replace("-task", "") as
              | "start"
              | "pause"
              | "resume"
              | "finish"
              | "assign",
            assignedTo: payload.action === "assign-task" ? payload.assignedTo : undefined,
            comment,
            uid,
            currentConsumed: payload.currentConsumed,
            left: payload.left,
            realStarted: payload.realStarted,
            finishedDate: payload.finishedDate,
          },
          assertCurrent,
        );
        return;
      case "resolve-bug":
      case "activate-bug":
      case "close-bug":
      case "confirm-bug":
      case "assign-bug":
        if (payload.kind !== "bug") throw new ZenTaoError("validation_error", "该操作只适用于 Bug");
        await client.transitionBug(
          payload.id,
          {
            action: payload.action.replace("-bug", "") as
              | "resolve"
              | "activate"
              | "close"
              | "confirm"
              | "assign",
            comment,
            uid,
            resolution: payload.resolution,
            resolvedBuild: payload.resolvedBuild,
            duplicateBugId: payload.duplicateBugId,
            assignedTo: payload.action === "assign-bug" ? payload.assignedTo : undefined,
          },
          assertCurrent,
        );
    }
  }

  /** The response arrived but failed shape validation: the connection itself is fine. */
  isMalformedResponse(error: unknown): boolean {
    return (
      error instanceof ZenTaoError &&
      (error.code === "response_error" || error.code === "validation_error")
    );
  }

  isAuthenticationError(error: unknown): boolean {
    return error instanceof ZenTaoError && error.code === "authentication_error";
  }

  safeError(error: unknown): string {
    this.options.log("error", `[operation failed] ${zenTaoFailure(error)}`);
    if (error instanceof Error && error.message === "offline-detail-unavailable")
      return "此详情尚未缓存, 请联网后打开一次";
    return error instanceof ZenTaoError ? error.message : "连接禅道失败, 请稍后重试";
  }

  /**
   * Drops the connection. Images are cleared for sign-out and account changes;
   * closing a window keeps them (`images: false`), since other VS Code windows
   * share the folder and may be showing them.
   */
  clear({ images = true }: { images?: boolean } = {}): void {
    this.#generation++;
    this.#images?.protect([]);
    if (images) void this.#images?.sweep(true);
    this.#client = undefined;
    this.#profile = undefined;
    this.#userDisplayName = undefined;
    this.#editableCommentImages.clear();
    this.#assigned.clear();
    this.#history.clear();
    this.#allHistory.clear();
  }

  #requireClient(): ZenTaoClient {
    if (!this.#client) throw new ZenTaoError("config_error", "尚未连接禅道");
    return this.#client;
  }

  #requireProfile(): ConnectionProfile {
    if (!this.#profile) throw new ZenTaoError("config_error", "尚未连接禅道");
    return this.#profile;
  }
}
