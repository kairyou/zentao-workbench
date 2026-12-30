import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { normalizeBaseUrl, ZenTaoError } from "@zentao-workbench/client";
import {
  DEFAULT_CONNECTION_PROFILE,
  type DraftRequest,
  EMPTY_WORKBENCH_STATE,
  type ExtensionViewState,
  findLoadedWorkItem,
  navigationWorkItems,
  type SubmitActionPayload,
  WORK_ITEM_ACTION_LABELS,
  type WorkBrowseState,
  type WorkItemKind,
  type WorkItemListItem,
  type WorkMember,
} from "@zentao-workbench/protocol";
import {
  ActionDraftStore,
  agentTemplateError,
  agentTemplateOverride,
  assignmentIdentityKey,
  DEFAULT_AGENT_TEMPLATE,
  formatAgentInstruction,
  formatMarkdownSummary,
  ImageCache,
  isSafeTextAttachment,
  loggedZenTaoTransport,
  ProjectBrowseController,
  sanitizeAttachmentFilename,
  WorkbenchService,
  WorkItemActionController,
  WorkItemBrowseController,
  zenTaoFailure,
} from "@zentao-workbench/workbench/service";
import type { AgentHandoffContent } from "@zentao-workbench/workbench/view-model";
import { type JSONType, z } from "zod";
import { DesktopCommitGeneration } from "./commit-generation";
import type { CommitApiKeys } from "./commit-secrets";
import { type Credentials, credentialsSchema } from "./credentials";
import { copyPreparedExport } from "./desktop-export";
import { clearDiagnosticLogs, logWorkbench, type PanelTrace, readDiagnosticLogs } from "./logging";
import { setInterval, setTimeout } from "./node-timers";
import { PanelActionChunks } from "./panel-action-chunks";
import type { PanelArchives } from "./panel-archives";
import { PanelImages } from "./panel-images";
import {
  isExportRequest,
  isTransferRequest,
  type PanelEvent,
  type PanelExportRequest,
  type PanelImageRequest,
  type PanelRequest,
} from "./panel-protocol";
import { PanelListRevisions, type WireRequest } from "./panel-state";

export interface PanelCredentials {
  read(): Promise<Credentials | null>;
  write(value: Credentials | null): Promise<void>;
}

export interface PanelStorage {
  read(key: string): Promise<unknown>;
  write(key: string, value: JSONType): Promise<unknown>;
}

interface PanelSessionOptions {
  /** A host-provided secure credential store. Omit for an in-memory session. */
  credentials?: PanelCredentials;
  storage?: PanelStorage;
  /** Dedicated local storage for fast cold-start list snapshots (kept separate from host KV storage). */
  snapshotStorage?: PanelStorage;
  draftDirectory?: string;
  backgroundListRefresh?: boolean;
  exportRoot?: string;
  agentImageCacheDirectory?: string;
  archives?: PanelArchives;
  archiveLimitBytes?: number;
  openExportDirectory?: (directory: string) => Promise<void>;
  chunkedActions?: boolean;
  repositoryDirectory?: () => Promise<string | undefined>;
  commitApiKeys?: CommitApiKeys;
}

const LIST_REFRESH_KEY = "zentao.listRefreshMinutes";
const AGENT_TEMPLATE_KEY = "zentao.agentTemplate";
const SNAPSHOT_KEY = "zentao.snapshot.v1";
const SNAPSHOT_ITEM_LIMIT = 200;
const IMAGE_CACHE_SWEEP_MS = 60 * 60_000;

export function sessionCredentials(): PanelCredentials {
  let value: Credentials | null = null;
  return {
    read: async () => value,
    write: async (next) => {
      value = next;
    },
  };
}

const isKind = (kind: unknown): kind is WorkItemKind =>
  kind === "task" || kind === "bug" || kind === "story";
const isId = (id: unknown): id is number =>
  typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const strings = (values: unknown): values is string[] =>
  Array.isArray(values) && values.every((value) => typeof value === "string");
const ids = (values: unknown): values is number[] => Array.isArray(values) && values.every(isId);
const isListRefresh = (minutes: unknown): minutes is number =>
  typeof minutes === "number" && [0, 2, 5, 10, 15].includes(minutes);

const positiveId = z.number().int().positive();
const workItemKind = z.enum(["task", "bug", "story"]);
const browsePreferences = z.object({
  mode: z.enum(["personal", "project"]).optional(),
  activeKind: workItemKind.optional(),
  statuses: z.partialRecord(workItemKind, z.array(z.string())).optional(),
  project: z
    .object({
      identity: z.string(),
      programIds: z.array(positiveId),
      projectIds: z.array(positiveId),
      executionStatuses: z.array(z.string()),
      scopeIds: z.array(positiveId).optional(),
      kind: workItemKind.optional(),
    })
    .optional(),
});

const snapshotBrowseEntry = z.object({
  statuses: z.array(z.string()).optional(),
  items: z.array(z.record(z.string(), z.unknown())),
  loaded: z.boolean(),
  updatedAt: z.string().optional(),
  historyLimited: z.boolean().optional(),
});
const savedSnapshotSchema = z.object({
  version: z.literal(1),
  profile: z.object({
    baseUrl: z.string().min(1),
    account: z.string().min(1),
    dueSoonDays: z.number().int().min(0).max(30),
  }),
  userDisplayName: z.string().optional(),
  viewMode: z.enum(["personal", "project"]).optional(),
  activeKind: workItemKind,
  lastUpdatedAt: z.string().optional(),
  tasks: z.array(z.record(z.string(), z.unknown())),
  bugs: z.array(z.record(z.string(), z.unknown())),
  stories: z.array(z.record(z.string(), z.unknown())).optional(),
  storiesLoaded: z.boolean().optional(),
  browse: z.partialRecord(workItemKind, snapshotBrowseEntry).optional(),
  listRefreshMinutes: z.number().optional(),
});

function browseStorageKey({ baseUrl, account }: ExtensionViewState["connection"]["profile"]) {
  const identity = createHash("sha256")
    .update(JSON.stringify([baseUrl, account]))
    .digest("hex");
  return `zentao.browse.v1.${identity}`;
}

const hours = z.number().min(0);
const actionInput = z.object({
  kind: workItemKind,
  id: positiveId,
  draftId: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  action: z.custom<SubmitActionPayload["action"]>(
    (value) => typeof value === "string" && Object.hasOwn(WORK_ITEM_ACTION_LABELS, value),
  ),
  comment: z.string().optional(),
  images: z.array(z.object({ dataUrl: z.string() })).optional(),
  commentContent: z
    .array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({ type: z.literal("image"), imageIndex: z.number().int().nonnegative() }),
        z.object({
          type: z.literal("existing-image"),
          ref: z.string().min(1),
          alt: z.string().optional(),
        }),
      ]),
    )
    .optional(),
  currentConsumed: hours.optional(),
  left: hours.optional(),
  realStarted: z.string().optional(),
  finishedDate: z.string().optional(),
  date: z.string().optional(),
  work: z.string().optional(),
  effortId: positiveId.optional(),
  actionId: positiveId.optional(),
  resolution: z.string().optional(),
  resolvedBuild: z.string().optional(),
  duplicateBugId: positiveId.optional(),
  assignedTo: z.string().optional(),
});

async function traceStep<T>(
  trace: PanelTrace | undefined,
  stage: string,
  run: () => Promise<T>,
  failed?: () => boolean,
): Promise<T> {
  if (!trace) return run();
  const started = performance.now();
  trace(stage, "started", started);
  try {
    const result = await run();
    if (failed?.()) trace(stage, "failed", started, "error");
    else trace(stage, "ok", started);
    return result;
  } catch (error) {
    trace(stage, zenTaoFailure(error), started, "error");
    throw error;
  }
}

export class PanelSession {
  private state: ExtensionViewState = {
    connection: {
      status: "unconfigured",
      profile: { ...DEFAULT_CONNECTION_PROFILE },
      hasSavedPassword: false,
      showSettings: false,
    },
    workbench: { ...EMPTY_WORKBENCH_STATE, browse: {} },
    listRefreshMinutes: 5,
  };
  private readonly preferences = new Map<string, unknown>();
  private sessionTemplate = "";
  private readonly credentials: PanelCredentials;
  private readonly commitGeneration: DesktopCommitGeneration;
  private readonly actionDrafts?: ActionDraftStore;
  private readonly draftChunks = new PanelActionChunks();
  private browsing: z.infer<typeof browsePreferences> = {};
  private readonly secrets = new Map<string, string>();
  private readonly listRefreshReady: Promise<void>;
  private personalRefresh?: Promise<void>;
  private events: PanelEvent[] = [];
  private pending: Promise<unknown> = Promise.resolve();
  private members: WorkMember[] = [];
  private initialized = false;
  private disposed = false;
  private lastSnapshotFingerprint?: string;
  private readonly agentImages?: ImageCache;
  private readonly imageCacheTimer?: NodeJS.Timeout;
  private agentImageOperation: Promise<unknown> = Promise.resolve();
  private connected?: Credentials;
  private readonly agentContent = new Map<
    string,
    { content: AgentHandoffContent; connection: Credentials; expires: number }
  >();
  private confirmation?: {
    token: string;
    resolve(accepted: boolean): void;
    timeout: ReturnType<typeof setTimeout>;
  };
  private action?: Promise<void>;
  private readonly actionChunks = new PanelActionChunks();
  private readonly listRevisions = new PanelListRevisions(randomUUID());
  private readonly service = new WorkbenchService(
    {
      globalState: {
        get: <T>(key: string) => this.preferences.get(key) as T | undefined,
        update: async (key, value) => {
          this.preferences.set(key, value);
        },
      },
      secrets: {
        get: async (key) => this.secrets.get(key),
        store: async (key, value) => {
          this.secrets.set(key, value);
        },
        delete: async (key) => {
          this.secrets.delete(key);
        },
      },
    },
    {
      prefetch: () => false,
      includeComments: () => true,
      log: logWorkbench,
      clientOptions: () => ({ tlsMode: "strict", transport: loggedZenTaoTransport(logWorkbench) }),
    },
  );
  private readonly environment = {
    state: () => this.state,
    disposed: () => this.disposed,
    publish: async () => {},
    service: this.service,
  };
  private readonly images = new PanelImages((detail, imageId, signal) =>
    this.service.loadDetailImage(detail, imageId, signal),
  );
  private readonly browse = new WorkItemBrowseController({
    ...this.environment,
    visible: () => true,
    focused: () => true,
    refreshMinutes: () => this.state.listRefreshMinutes ?? 5,
  });
  private readonly projects = new ProjectBrowseController({
    ...this.environment,
    preferences: () => this.browsing.project,
    save: async (value) => {
      this.browsing.project = value;
      await this.saveBrowsing();
    },
  });
  private readonly actions = new WorkItemActionController({
    ...this.environment,
    confirm: (payload, selected, assignee) => this.confirm(payload, selected.title, assignee),
    clearDraft: async (scope, draftId) => {
      await this.actionDrafts
        ?.clear(scope, draftId)
        .catch(() => logWorkbench("error", "[action draft] could not clear accepted draft"));
    },
    refresh: async (payload, isCurrent) => {
      const detail = await this.loadDetail(payload.kind, payload.id);
      if (isCurrent()) this.state.workbench.selected = detail;
      await this.loadList(true);
    },
    notify: async (level, message) => {
      this.events.push({ type: "notification", level, message });
    },
  });

  constructor(private readonly options: PanelSessionOptions = {}) {
    this.commitGeneration = new DesktopCommitGeneration(
      options.repositoryDirectory,
      options.commitApiKeys,
    );
    this.state.workbench.commitMessageEnabled = true;
    this.credentials = options.credentials ?? sessionCredentials();
    if (options.draftDirectory) {
      this.actionDrafts = new ActionDraftStore(options.draftDirectory);
      this.state.actionDraftsAvailable = true;
    }
    const { storage } = options;
    this.listRefreshReady = storage
      ? storage
          .read(LIST_REFRESH_KEY)
          .then((minutes) => {
            if (isListRefresh(minutes)) this.state.listRefreshMinutes = minutes;
          })
          .catch(() => logWorkbench("error", "[list refresh] could not load refresh preference"))
      : Promise.resolve();
    if (options.agentImageCacheDirectory) {
      const cache = new ImageCache(options.agentImageCacheDirectory);
      this.agentImages = cache;
      const clean = () => {
        void this.withAgentImages(() => this.sweepAgentImages(cache));
      };
      clean();
      this.imageCacheTimer = setInterval(clean, IMAGE_CACHE_SWEEP_MS);
      this.imageCacheTimer.unref();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.confirmation) {
      const { resolve, timeout } = this.confirmation;
      this.confirmation = undefined;
      clearTimeout(timeout);
      resolve(false);
    }
    this.images.select(undefined);
    this.actionChunks.dispose();
    this.draftChunks.dispose();
    this.agentContent.clear();
    this.commitGeneration.shutdown();
    clearInterval(this.imageCacheTimer);
    this.service.clear({ images: false });
  }

  private withAgentImages<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.agentImageOperation.then(operation);
    this.agentImageOperation = result.catch(() => undefined);
    return result;
  }

  private async sweepAgentImages(cache: ImageCache): Promise<void> {
    await cache.sweep().catch(() => logWorkbench("error", "[image cache] cleanup failed"));
  }

  refreshPersonalList(): Promise<void> {
    this.personalRefresh ??= this.listRefreshReady
      .then(() => this.browse.refreshPersonalInBackground())
      .then(() => {
        void this.saveSnapshot();
      })
      .finally(() => {
        this.personalRefresh = undefined;
      });
    return this.personalRefresh;
  }

  private capabilities() {
    return {
      canExport: Boolean(this.options.exportRoot || this.options.archives),
      persistentCredentials: Boolean(this.options.credentials),
      backgroundListRefresh: Boolean(this.options.backgroundListRefresh),
    };
  }

  private async saveSnapshot(): Promise<void> {
    const storage = this.options.snapshotStorage;
    if (!storage || this.disposed) return;
    const { connection, workbench, listRefreshMinutes } = this.state;
    if (
      connection.status !== "ready" ||
      !connection.profile.baseUrl ||
      !connection.profile.account ||
      workbench.memberView ||
      workbench.viewMode === "project"
    ) {
      return;
    }
    const browse: Record<string, z.infer<typeof snapshotBrowseEntry>> = {};
    for (const kind of workItemKind.options) {
      const entry = workbench.browse?.[kind];
      if (!entry?.loaded) continue;
      browse[kind] = {
        ...(entry.statuses ? { statuses: entry.statuses } : {}),
        items: entry.items.slice(0, SNAPSHOT_ITEM_LIMIT) as unknown as Record<string, unknown>[],
        loaded: true,
        ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
        ...(entry.historyLimited ? { historyLimited: true } : {}),
      };
    }
    const hasPersonalItems =
      workbench.tasks.length > 0 ||
      workbench.bugs.length > 0 ||
      Boolean(workbench.stories?.length) ||
      Object.keys(browse).length > 0;
    if (!hasPersonalItems) return;
    const snapshot = {
      version: 1 as const,
      profile: {
        baseUrl: connection.profile.baseUrl,
        account: connection.profile.account,
        dueSoonDays: connection.profile.dueSoonDays,
      },
      ...(connection.userDisplayName ? { userDisplayName: connection.userDisplayName } : {}),
      ...(workbench.viewMode ? { viewMode: workbench.viewMode } : {}),
      activeKind: workbench.activeKind,
      ...(workbench.lastUpdatedAt ? { lastUpdatedAt: workbench.lastUpdatedAt } : {}),
      tasks: workbench.tasks.slice(0, SNAPSHOT_ITEM_LIMIT) as unknown as Record<string, unknown>[],
      bugs: workbench.bugs.slice(0, SNAPSHOT_ITEM_LIMIT) as unknown as Record<string, unknown>[],
      ...(workbench.stories
        ? {
            stories: workbench.stories.slice(0, SNAPSHOT_ITEM_LIMIT) as unknown as Record<
              string,
              unknown
            >[],
          }
        : {}),
      ...(workbench.storiesLoaded ? { storiesLoaded: true } : {}),
      ...(Object.keys(browse).length ? { browse } : {}),
      ...(listRefreshMinutes !== undefined ? { listRefreshMinutes } : {}),
    };
    const json = JSON.stringify(snapshot);
    const fingerprint = createHash("sha256").update(json).digest("hex");
    if (fingerprint === this.lastSnapshotFingerprint) return;
    this.lastSnapshotFingerprint = fingerprint;
    await storage
      .write(SNAPSHOT_KEY, JSON.parse(json) as JSONType)
      .catch(() => logWorkbench("error", "[snapshot] could not save cached list snapshot"));
  }

  private async clearSnapshot(): Promise<void> {
    this.lastSnapshotFingerprint = undefined;
    await this.options.snapshotStorage
      ?.write(SNAPSHOT_KEY, null)
      .catch(() => logWorkbench("error", "[snapshot] could not clear cached list snapshot"));
  }

  private hasLiveState(): boolean {
    return this.initialized || this.state.connection.status === "ready";
  }

  async snapshot(): Promise<PanelEvent[]> {
    const capabilities = this.capabilities();
    if (this.hasLiveState()) {
      return JSON.parse(
        JSON.stringify([{ type: "state/update", state: this.state, capabilities }]),
      ) as PanelEvent[];
    }
    const storage = this.options.snapshotStorage;
    if (!storage) return [];
    let raw: unknown;
    try {
      raw = await storage.read(SNAPSHOT_KEY);
    } catch {
      return [];
    }
    if (this.hasLiveState()) {
      return JSON.parse(
        JSON.stringify([{ type: "state/update", state: this.state, capabilities }]),
      ) as PanelEvent[];
    }
    const parsed = savedSnapshotSchema.safeParse(raw);
    if (!parsed.success || parsed.data.viewMode === "project") return [];
    const saved = parsed.data;
    const browse: Partial<Record<WorkItemKind, WorkBrowseState>> = {};
    for (const kind of workItemKind.options) {
      const entry = saved.browse?.[kind];
      if (!entry) continue;
      browse[kind] = {
        statuses: entry.statuses,
        items: entry.items as unknown as WorkItemListItem[],
        loaded: entry.loaded,
        loading: false,
        cached: true,
        refreshing: true,
        updatedAt: entry.updatedAt,
        historyLimited: entry.historyLimited,
      };
    }
    const state: ExtensionViewState = {
      connection: {
        status: "connecting",
        profile: { ...DEFAULT_CONNECTION_PROFILE, ...saved.profile },
        userDisplayName: saved.userDisplayName,
        hasSavedPassword: true,
        showSettings: false,
      },
      workbench: {
        ...EMPTY_WORKBENCH_STATE,
        commitMessageEnabled: true,
        cached: true,
        refreshing: true,
        lastUpdatedAt: saved.lastUpdatedAt,
        viewMode: saved.viewMode,
        activeKind: saved.activeKind,
        tasks: saved.tasks as unknown as WorkItemListItem[],
        bugs: saved.bugs as unknown as WorkItemListItem[],
        stories: saved.stories as unknown as WorkItemListItem[] | undefined,
        storiesLoaded: saved.storiesLoaded,
        browse,
      },
      actionDraftsAvailable: this.state.actionDraftsAvailable,
      listRefreshMinutes: saved.listRefreshMinutes ?? this.state.listRefreshMinutes,
    };
    return JSON.parse(
      JSON.stringify([{ type: "state/update", state, capabilities }]),
    ) as PanelEvent[];
  }

  private usesBackgroundList(): boolean {
    const { workbench, listRefreshMinutes } = this.state;
    return Boolean(
      this.options.backgroundListRefresh &&
        listRefreshMinutes &&
        workbench.viewMode !== "project" &&
        !workbench.memberView,
    );
  }

  async assignmentSource() {
    if (!this.connected && !this.initialized) {
      // Share connection setup with the interactive panel. A background check only needs
      // personal assignments, so the current view's list can wait for the panel to open.
      const opening = this.pending.then(async () => {
        if (!this.connected && !this.initialized) await this.restore(undefined, false);
      });
      this.pending = opening.catch(() => {});
      await opening;
    }
    const connection = this.connected;
    if (!connection || this.state.connection.status !== "ready") return undefined;
    const { baseUrl, account } = connection;
    return {
      identity: { baseUrl, account },
      current: () => this.connected === connection,
      read: (force = false, reuseAssignmentsSince?: number) =>
        this.service.refresh(force, reuseAssignmentsSince),
    };
  }

  private async saveBrowsing(): Promise<void> {
    const { storage } = this.options;
    if (!storage) return;
    // Optional scope fields are omitted from the persisted JSON.
    const value: JSONType = JSON.parse(JSON.stringify(this.browsing));
    await storage
      .write(browseStorageKey(this.state.connection.profile), value)
      .catch(() => logWorkbench("error", "[browse preferences] could not save preferences"));
  }

  private personalBrowse(): NonNullable<ExtensionViewState["workbench"]["browse"]> {
    const browse: NonNullable<ExtensionViewState["workbench"]["browse"]> = {};
    for (const kind of workItemKind.options) {
      const statuses = this.browsing.statuses?.[kind];
      if (statuses) browse[kind] = { statuses, items: [], loaded: false, loading: false };
    }
    return browse;
  }

  request(
    input: unknown,
    trace?: PanelTrace,
    signal?: AbortSignal,
    context?: { repositoryDirectory: () => Promise<string | undefined> },
  ): Promise<PanelEvent[]> {
    const type = input && typeof input === "object" && "type" in input ? input.type : undefined;
    if (type === "desktop/snapshot") return this.snapshot();
    if (type === "desktop/agent-template") {
      const { template } = input as Extract<PanelRequest, { type: "desktop/agent-template" }>;
      return this.agentTemplateSettings(template);
    }
    if (
      type === "desktop/commit-prepare" ||
      type === "desktop/commit-save-settings" ||
      type === "desktop/commit-save-rules" ||
      type === "desktop/commit-api-models" ||
      type === "desktop/commit-catalog" ||
      type === "desktop/commit-generate" ||
      type === "desktop/commit-execute" ||
      type === "desktop/commit-push" ||
      type === "desktop/commit-release" ||
      type === "desktop/commit-cancel"
    ) {
      const profile = this.connected;
      return this.commitGeneration
        .request(
          input as import("./panel-protocol").CommitRequest,
          profile ? this.state.workbench.selected : undefined,
          signal,
          context?.repositoryDirectory,
        )
        .then((result) => {
          const event: PanelEvent = {
            type: "desktop/commit-result",
            ...(this.connected === profile ? result : { error: "禅道连接已变化, 请重新生成" }),
          };
          return JSON.parse(JSON.stringify([event])) as PanelEvent[];
        });
    }
    if (
      input &&
      typeof input === "object" &&
      "type" in input &&
      (input.type === "desktop/read-image" || input.type === "desktop/cancel-image")
    )
      return this.readImage(input as PanelImageRequest);
    if (isExportRequest(type)) {
      return this.pending.then(() => this.exportDetail(input as PanelExportRequest, trace, signal));
    }
    if (type === "workbench/copy-agent" || type === "desktop/prepare-agent") {
      const request = input as Extract<
        PanelRequest,
        { type: "workbench/copy-agent" | "desktop/prepare-agent" }
      >;
      return this.pending.then(() => this.copyAgent(request, signal, context?.repositoryDirectory));
    }
    if (type === "desktop/read-logs") {
      return Promise.resolve([{ type: "desktop/logs", entries: readDiagnosticLogs("worker") }]);
    }
    if (type === "desktop/clear-logs") {
      clearDiagnosticLogs();
      return Promise.resolve([{ type: "desktop/logs", entries: [] }]);
    }
    if (type === "desktop/open-export-directory") {
      return this.openExportDirectory((input as { name?: unknown }).name);
    }
    if (type === "desktop/release-export") {
      const { id } = input as Extract<PanelRequest, { type: "desktop/release-export" }>;
      return Promise.resolve(this.options.archives?.release(id)).then(() => []);
    }
    if (type === "workbench/draft" || type === "desktop/save-staged-draft")
      return this.pending.then(async () => {
        const message = input as
          | DraftRequest
          | Extract<PanelRequest, { type: "desktop/save-staged-draft" }>;
        const request =
          message.type === "workbench/draft"
            ? message
            : (this.draftChunks.consume(message.id, message.bytes) as DraftRequest);
        if (request?.type !== "workbench/draft") return [];
        const profile = this.connected;
        const reply = await this.actionDrafts?.handle(request, profile);
        return reply && this.connected === profile ? [reply] : [];
      });
    if (
      type === "desktop/stage-action" ||
      type === "desktop/discard-action" ||
      type === "desktop/stage-draft" ||
      type === "desktop/discard-draft"
    ) {
      const message = input as Extract<PanelRequest, { type: typeof type }>;
      return this.pending.then(() => {
        if (!this.options.chunkedActions) return [];
        const draft =
          message.type === "desktop/stage-draft" || message.type === "desktop/discard-draft";
        const chunks = draft ? this.draftChunks : this.actionChunks;
        if (message.type === "desktop/discard-action" || message.type === "desktop/discard-draft")
          chunks.discard(message.id);
        else {
          const selected = this.state.workbench.selected;
          const connection = this.connected;
          try {
            chunks.append(message.id, message.offset, message.data, () =>
              Boolean(
                connection &&
                  this.connected === connection &&
                  (draft
                    ? this.actionDrafts
                    : selected &&
                      this.state.connection.status === "ready" &&
                      this.state.workbench.selected === selected),
              ),
            );
          } catch (error) {
            return [{ type: "notification", level: "error", message: this.error(error) }];
          }
        }
        return [];
      });
    }

    const started = performance.now();
    trace?.("worker", "request received", started);
    const request = this.pending.then(async () => {
      await this.listRefreshReady;
      trace?.("worker", "request dispatched", started);
      this.events = [];
      try {
        if (input && typeof input === "object" && "type" in input) {
          await this.handle(input as PanelRequest, trace);
        }
      } catch (error) {
        this.events.push({ type: "notification", level: "error", message: this.error(error) });
      }
      this.images.select(this.state.workbench.selected);
      this.state.workbench.commitMessageEnabled = true;
      this.actionChunks.discardStale();
      this.draftChunks.discardStale();
      if (!isTransferRequest(type))
        this.events.push(
          this.listRevisions.encode(
            {
              type: "state/update",
              state: this.state,
              capabilities: type === "webview/ready" ? this.capabilities() : undefined,
            },
            (input as WireRequest | null)?.knownLists,
          ),
        );
      // RPC values must remain JSON data, including all nested optional fields.
      try {
        const json = JSON.stringify(this.events);
        const events = JSON.parse(json) as PanelEvent[];
        const bytes = Buffer.byteLength(json);
        if (trace) trace("worker reply", `encoded ${bytes} JSON bytes`, started);
        else
          logWorkbench(
            "info",
            `[panel reply] ${bytes} bytes, ${Math.round(performance.now() - started)} ms`,
          );
        return events;
      } catch {
        if (trace) trace("worker reply", "serialization failed", started, "error");
        else logWorkbench("error", "[panel reply] serialization failed");
        throw new Error("Could not serialize the workbench reply");
      }
    });
    this.pending = request.catch(() => {});
    return request;
  }

  private async readAgentTemplate(): Promise<string> {
    const { storage } = this.options;
    const template = storage ? await storage.read(AGENT_TEMPLATE_KEY) : this.sessionTemplate;
    return typeof template === "string" && !agentTemplateError(template) ? template : "";
  }

  private async agentTemplateSettings(template?: string): Promise<PanelEvent[]> {
    const type = "desktop/agent-template-result";
    const { storage } = this.options;
    try {
      let agentTemplate: string;
      if (template === undefined) {
        agentTemplate = await this.readAgentTemplate();
      } else {
        const error = agentTemplateError(template);
        if (error) return [{ type, error }];
        agentTemplate = agentTemplateOverride(template);
        if (storage) await storage.write(AGENT_TEMPLATE_KEY, agentTemplate);
        else this.sessionTemplate = agentTemplate;
      }
      return [
        {
          type,
          settings: {
            agentTemplate,
            defaultAgentTemplate: DEFAULT_AGENT_TEMPLATE,
            persistent: Boolean(storage),
          },
        },
      ];
    } catch {
      return [{ type, error: template === undefined ? "读取交接模板失败" : "保存交接模板失败" }];
    }
  }

  private async copyAgent(
    request: Extract<PanelRequest, { type: "workbench/copy-agent" | "desktop/prepare-agent" }>,
    signal?: AbortSignal,
    repositoryDirectory = this.options.repositoryDirectory,
  ): Promise<PanelEvent[]> {
    const connection = this.connected;
    const current = () =>
      !signal?.aborted && this.connected === connection && this.state.connection.status === "ready";
    const { kind, id } = request;
    if (!connection || !current() || !isKind(kind) || !isId(id)) return [];
    const { selected } = this.state.workbench;
    try {
      const item =
        selected?.kind === kind && selected.id === id ? selected : await this.loadDetail(kind, id);
      if (!current()) return [];
      const cache = this.agentImages;
      const hasSafeAttachments = Boolean(item.attachments?.some(isSafeTextAttachment));
      const { detail, missing } =
        !cache ||
        ("textOnly" in request && request.textOnly) ||
        (!item.images.length && !hasSafeAttachments)
          ? { detail: item, missing: item.images.length }
          : await this.withAgentImages(async () => {
              signal?.throwIfAborted();
              await this.sweepAgentImages(cache);
              try {
                return await this.service.prepareAgentImages(item, cache, signal);
              } finally {
                await this.sweepAgentImages(cache);
                cache.protect([]);
              }
            });
      const template = await this.readAgentTemplate().catch(() => undefined);
      if (template === undefined)
        return [{ type: "notification", level: "error", message: "读取交接模板失败, 请重试" }];
      const workspace = /\{\{\s*workspace\s*\}\}/.test(template)
        ? await repositoryDirectory?.().catch(() => undefined)
        : undefined;
      if (!current()) return [];
      const text = formatAgentInstruction(detail, workspace, template, missing);
      if (request.type === "workbench/copy-agent") return [{ type: "desktop/copy", text, missing }];
      for (const [key, entry] of this.agentContent)
        if (entry.expires < Date.now() || entry.connection !== connection)
          this.agentContent.delete(key);
      for (const key of [...this.agentContent.keys()].slice(
        0,
        Math.max(0, this.agentContent.size - 3),
      ))
        this.agentContent.delete(key);
      const content: AgentHandoffContent = {
        kind,
        id,
        token: randomUUID(),
        title: item.title,
        text,
        imageCount: item.images.length,
        missingImages: missing,
      };
      this.agentContent.set(content.token, { content, connection, expires: Date.now() + 120_000 });
      return [{ type: "desktop/agent-content", ...content }];
    } catch (error) {
      return current()
        ? [{ type: "notification", level: "error", message: this.error(error) }]
        : [];
    }
  }

  /** One-use backend delivery token. The frame never uploads a large prompt to Orca. */
  consumeAgentContent(token: string): AgentHandoffContent {
    const entry = this.agentContent.get(token);
    this.agentContent.delete(token);
    if (
      !entry ||
      entry.expires < Date.now() ||
      entry.connection !== this.connected ||
      this.state.connection.status !== "ready"
    )
      throw new Error("工作项资料已失效, 请重新选择后发送");
    return entry.content;
  }

  private async exportDetail(
    request: PanelExportRequest,
    trace?: PanelTrace,
    signal?: AbortSignal,
  ): Promise<PanelEvent[]> {
    const { exportRoot: root, archives: archiveStore, archiveLimitBytes } = this.options;
    const archives = !root || request.preferArchive === true ? archiveStore : undefined;
    const connection = this.connected;
    const current = () =>
      !signal?.aborted && this.connected === connection && this.state.connection.status === "ready";
    if ((!root && !archives) || !connection || !current()) return [];
    const workbench = this.state.workbench;
    const selected = workbench.selected;
    const target = request.type === "workbench/export-detail" ? selected : request;
    if (
      !target ||
      !isKind(target.kind) ||
      !isId(target.id) ||
      (request.type === "workbench/export-item" &&
        !findLoadedWorkItem(workbench, target.kind, target.id))
    )
      return [];

    let detail: NonNullable<typeof selected>;
    try {
      detail =
        selected?.kind === target.kind && selected.id === target.id
          ? selected
          : await this.loadDetail(target.kind, target.id, trace);
    } catch (error) {
      return [
        {
          type: "notification",
          level: "error",
          message: `无法读取完整详情, 未导出. ${this.error(error)}`,
        },
      ];
    }
    if (!current()) return [];
    const started = performance.now();
    const prepare = (destination: string) => this.service.exportStreamedDetail(detail, destination);
    let writingFolder = !archives;
    try {
      if (archives) {
        const event = await archives.create(
          prepare,
          current,
          root && archiveLimitBytes
            ? {
                bytes: archiveLimitBytes,
                exportFolder: async ({ directory, missing }) => {
                  writingFolder = true;
                  trace?.("prepare export archive", "size limit exceeded", started);
                  const saved = await copyPreparedExport(directory, root, current);
                  return { ...this.folderExport(saved, missing), archiveTooLarge: true };
                },
              }
            : undefined,
        );
        trace?.(
          writingFolder ? "write export folder" : "prepare export archive",
          `exported, ${event.missing} missing images`,
          started,
        );
        return [event];
      }
      if (!root) return [];
      const { directory, missing } = await prepare(root);
      trace?.("write export folder", `exported, ${missing} missing images`, started);
      return [this.folderExport(directory, missing)];
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code;
      const safeReason =
        typeof reason === "string" && /^[A-Z_]{1,32}$/.test(reason) ? reason : "failed";
      trace?.(
        writingFolder ? "write export folder" : "prepare export archive",
        safeReason,
        started,
        "error",
      );
      return [
        {
          type: "notification",
          level: "error",
          message: writingFolder
            ? "导出失败, 请检查下载目录权限和可用空间"
            : "无法准备导出文件, 请稍后重试",
        },
      ];
    }
  }

  private folderExport(
    directory: string,
    missing: number,
  ): Extract<PanelEvent, { type: "desktop/export" }> {
    return {
      type: "desktop/export",
      directory,
      name: basename(directory),
      missing,
      ...(this.options.openExportDirectory ? { canOpenDirectory: true } : {}),
    };
  }

  private async openExportDirectory(name: unknown): Promise<PanelEvent[]> {
    const { exportRoot, openExportDirectory } = this.options;
    if (
      !exportRoot ||
      !openExportDirectory ||
      typeof name !== "string" ||
      !/^(?:task|bug|story)-[1-9][0-9]*(?:-[1-9][0-9]*)?$/.test(name)
    )
      return [];

    const directory = join(exportRoot, name);
    try {
      // Accept only ordinary export folders directly below the configured root.
      if (!(await lstat(directory)).isDirectory()) throw new Error("Not an export directory");
      await openExportDirectory(directory);
      return [{ type: "desktop/export-directory-opened", name }];
    } catch {
      return [
        {
          type: "notification",
          level: "error",
          message: "无法打开导出目录, 请确认目录仍存在",
        },
      ];
    }
  }

  private async readImage(input: PanelImageRequest): Promise<PanelEvent[]> {
    if (input.type === "desktop/cancel-image") {
      this.images.cancel(input.transferId);
      return [];
    }
    this.images.select(this.state.workbench.selected);
    try {
      return [await this.images.read(input)];
    } catch (error) {
      logWorkbench("error", `[image load] ${zenTaoFailure(error)}`);
      return this.state.workbench.selected
        ? [{ type: "desktop/image-error", message: this.error(error) }]
        : [{ type: "desktop/image-error" }];
    }
  }

  private error(error: unknown): string {
    const message = this.service.safeError(error);
    if (error instanceof ZenTaoError && error.status === 404)
      return "工作项不存在或当前账号无权访问";
    return message;
  }

  private async connect(
    input: Credentials,
    persist: boolean,
    trace?: PanelTrace,
    loadInitialList = true,
  ): Promise<void> {
    const previous = this.state.connection;
    try {
      const { profile, user } = await traceStep(trace, "connect ZenTao", async () => {
        const profile = {
          ...DEFAULT_CONNECTION_PROFILE,
          dueSoonDays: previous.profile.dueSoonDays,
          baseUrl: normalizeBaseUrl(input.baseUrl).toString(),
          account: input.account.trim(),
        };
        const { user } = await this.service.connect(profile, input.password, {
          reuseSession: !persist,
        });
        return { profile, user };
      });
      if (
        profile.baseUrl !== previous.profile.baseUrl ||
        profile.account !== previous.profile.account
      ) {
        this.browsing = {};
        if (previous.profile.baseUrl || previous.profile.account) await this.clearSnapshot();
      }
      if (this.options.storage) {
        const saved = await this.options.storage.read(browseStorageKey(profile)).catch(() => {
          logWorkbench("error", "[browse preferences] could not load preferences");
          return undefined;
        });
        const parsed = browsePreferences.safeParse(saved);
        if (parsed.success) this.browsing = parsed.data;
      }
      this.commitGeneration.dispose();
      this.agentContent.clear();
      this.connected = { ...input, baseUrl: profile.baseUrl, account: profile.account };
      if (persist) {
        try {
          await this.credentials.write(this.connected);
        } catch {
          this.events.push({
            type: "notification",
            level: "error",
            message: "已连接禅道, 凭据仅在当前会话保留",
          });
        }
      }
      this.state.connection = {
        status: "ready",
        profile,
        userDisplayName: user.displayName,
        hasSavedPassword: true,
        showSettings: false,
      };
      this.state.workbench = {
        ...EMPTY_WORKBENCH_STATE,
        viewMode: this.browsing.mode,
        activeKind: this.browsing.activeKind ?? EMPTY_WORKBENCH_STATE.activeKind,
        browse: this.personalBrowse(),
      };
      this.projects.invalidate();
      this.browse.resetBackoff();
      this.members = [];
      this.history = [];
      if (loadInitialList) await this.loadInitialList(trace);
    } catch (error) {
      this.state.connection = {
        ...previous,
        showSettings: true,
        status: previous.status === "ready" ? "ready" : "connection-error",
        error: this.error(error),
      };
    }
  }

  private async restore(trace?: PanelTrace, loadInitialList = true): Promise<void> {
    const started = performance.now();
    const saved = await traceStep(
      trace,
      "read saved connection",
      async () => this.connected ?? (await this.credentials.read()),
    );
    if (saved) await this.connect(saved, false, trace, loadInitialList);
    else {
      await this.clearSnapshot();
      trace?.("initialize", "no saved connection", started);
    }
  }

  private loadInitialList(trace?: PanelTrace) {
    return traceStep(
      trace,
      "load initial list",
      () => this.loadList(),
      () => {
        const { activeKind, browse, projectBrowse, viewMode } = this.state.workbench;
        return Boolean(viewMode === "project" ? projectBrowse?.error : browse?.[activeKind]?.error);
      },
    );
  }

  private async loadList(force = false) {
    const workbench = this.state.workbench;
    if (workbench.viewMode === "project") await this.projects.load(force);
    else {
      await this.browse.load(workbench.activeKind, false, force || undefined);
      void this.saveSnapshot();
    }
  }

  private loadDetail(kind: WorkItemKind, id: number, trace?: PanelTrace) {
    return traceStep(trace, "load detail", async () => {
      const detail = await this.service.detail(kind, id);
      if (detail.id !== id || detail.kind !== kind)
        throw new ZenTaoError("response_error", "禅道没有返回指定的工作项");
      return detail;
    });
  }

  private async open(
    kind: WorkItemKind,
    id: number,
    related = false,
    trace?: PanelTrace,
  ): Promise<void> {
    const workbench = this.state.workbench;
    const previous = workbench.selected;
    workbench.selected = await this.loadDetail(kind, id, trace);
    if (related && previous) this.history.push(previous);
    else if (!previous) this.history = [];
    workbench.canGoBack = this.history.length > 0;
    workbench.detailError = undefined;
    workbench.actionError = undefined;
    workbench.assignees = undefined;
    workbench.resolveBuilds = undefined;
    this.state.lastOpenedKind = kind;
  }

  private history: NonNullable<ExtensionViewState["workbench"]["selected"]>[] = [];

  private confirm(
    payload: SubmitActionPayload,
    title: string,
    assignee?: string,
  ): Promise<boolean> {
    const token = randomUUID();
    const action = WORK_ITEM_ACTION_LABELS[payload.action];
    const warning =
      payload.left === 0 && ["start-task", "log-hours", "edit-hours"].includes(payload.action)
        ? "剩余工时为 0, 禅道可能直接完成任务. "
        : "";
    const message = assignee ? `确认指派给 ${assignee}?` : `${warning}确认执行"${action}"?`;
    this.events.push({ type: "desktop/confirmation", token, title, message });
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (this.confirmation?.token === token) this.confirmation = undefined;
        resolve(false);
      }, 60_000);
      this.confirmation = { token, resolve, timeout };
    });
  }

  private async handle(message: PanelRequest, trace?: PanelTrace): Promise<void> {
    if (message.type === "desktop/confirm" && this.confirmation?.token === message.token) {
      const { resolve, timeout } = this.confirmation;
      this.confirmation = undefined;
      clearTimeout(timeout);
      resolve(message.accepted === true);
      await this.action;
      return;
    }
    if (this.confirmation || this.state.workbench.submitting) return;
    const { workbench, connection } = this.state;
    switch (message.type) {
      case "desktop/open-assignment": {
        const target = message.target;
        if (
          !this.connected ||
          !target ||
          target.identity !== assignmentIdentityKey(this.connected) ||
          (target.kind !== "task" && target.kind !== "bug") ||
          (target.id !== undefined && !isId(target.id))
        ) {
          this.events.push({
            type: "notification",
            level: "info",
            message: "禅道账号已变化, 请在当前账号下查看分配",
          });
          return;
        }
        connection.showSettings = false;
        if (target.id !== undefined) await this.open(target.kind, target.id);
        else {
          workbench.activeKind = target.kind;
          workbench.memberView = undefined;
          await this.handle({ type: "workbench/select-view", mode: "personal" });
        }
        return;
      }
      case "webview/ready":
        if (!connection.showSettings && this.usesBackgroundList() && !workbench.selected)
          await this.personalRefresh;
        if (!this.initialized) {
          if (connection.status !== "ready") await this.restore(trace);
          else if (this.usesBackgroundList() && workbench.browse?.[workbench.activeKind]?.loaded) {
            await this.browse.refreshVisible("focus");
            void this.saveSnapshot();
          } else await this.loadInitialList(trace);
          this.initialized = true;
        } else {
          trace?.("initialize", "using existing state", performance.now());
          if (!connection.showSettings) {
            await this.browse.refreshVisible(this.usesBackgroundList() ? "focus" : "show");
            void this.saveSnapshot();
          }
        }
        return;
      case "connection/retry":
        await this.restore();
        return;
      case "connection/show-settings":
        connection.showSettings = true;
        return;
      case "connection/hide-settings":
        connection.showSettings = false;
        return;
      case "connection/sign-out":
        await this.credentials.write(null);
        await this.clearSnapshot();
        this.service.clear();
        this.commitGeneration.dispose();
        this.connected = undefined;
        this.agentContent.clear();
        this.browsing = {};
        this.secrets.clear();
        this.members = [];
        this.history = [];
        this.state = {
          ...this.state,
          connection: {
            status: "unconfigured",
            profile: { ...DEFAULT_CONNECTION_PROFILE },
            hasSavedPassword: false,
            showSettings: false,
          },
          workbench: { ...EMPTY_WORKBENCH_STATE, browse: {} },
        };
        return;
      case "connection/save": {
        const input = message.profile;
        if (!input || typeof message.password !== "string") return;
        const saved = message.password ? null : (this.connected ?? (await this.credentials.read()));
        const password =
          message.password ||
          (saved?.account === input.account &&
          normalizeBaseUrl(saved.baseUrl).toString() === normalizeBaseUrl(input.baseUrl).toString()
            ? saved.password
            : "");
        const result = credentialsSchema.safeParse({
          baseUrl: input.baseUrl,
          account: input.account,
          password,
        });
        if (result.success) await this.connect(result.data, true);
        else connection.error = "请填写有效的禅道地址, 用户名和密码";
        return;
      }
      case "settings/list-refresh":
        if (isListRefresh(message.minutes)) {
          this.state.listRefreshMinutes = message.minutes;
          await this.options.storage?.write(LIST_REFRESH_KEY, message.minutes).catch(() => {
            logWorkbench("error", "[list refresh] could not save refresh preference");
            this.events.push({
              type: "notification",
              level: "error",
              message: "刷新间隔仅在当前会话生效, 设置保存失败",
            });
          });
        }
        return;
      case "settings/sync":
        if (
          Number.isSafeInteger(message.dueSoonDays) &&
          message.dueSoonDays >= 0 &&
          message.dueSoonDays <= 30
        )
          connection.profile.dueSoonDays = message.dueSoonDays;
        return;
    }
    if (connection.status !== "ready") {
      trace?.("load detail", "skipped, connection not ready", performance.now());
      return;
    }
    switch (message.type) {
      case "desktop/refresh-visible":
        if (this.usesBackgroundList()) await this.personalRefresh;
        await this.browse.refreshVisible();
        void this.saveSnapshot();
        break;
      case "workbench/refresh":
        if (workbench.selected) {
          const { kind, id } = workbench.selected;
          try {
            await this.open(kind, id, false);
          } catch (error) {
            workbench.detailError = this.error(error);
          }
        } else await this.loadList(true);
        break;
      case "workbench/select-view":
        if (message.mode !== "personal" && message.mode !== "project") break;
        this.history = [];
        Object.assign(workbench, {
          viewMode: message.mode,
          selected: undefined,
          canGoBack: false,
          loading: false,
          error: undefined,
        });
        this.browsing.mode = message.mode;
        await traceStep(trace, "save view preference", () => this.saveBrowsing());
        await traceStep(trace, "open view list", () =>
          message.mode === "project" ? this.projects.load() : this.browse.openVisibleList(),
        );
        break;
      case "workbench/select-programs":
        if (ids(message.ids)) await this.projects.selectPrograms(message.ids);
        break;
      case "workbench/select-projects":
        if (ids(message.ids)) await this.projects.selectProjects(message.ids);
        break;
      case "workbench/select-scopes":
        if (ids(message.ids)) await this.projects.selectScopes(message.ids);
        break;
      case "workbench/execution-statuses":
        if (strings(message.statuses)) await this.projects.executionStatuses(message.statuses);
        break;
      case "workbench/project-filters":
        if (message.filters && (!message.kind || isKind(message.kind)))
          await this.projects.filters(message.filters, message.kind);
        break;
      case "workbench/project-kind":
        if (workbench.viewMode === "project" && isKind(message.kind))
          await this.projects.selectKind(message.kind);
        break;
      case "workbench/select-kind":
        if (!isKind(message.kind)) break;
        workbench.activeKind = message.kind;
        workbench.error = undefined;
        if (!workbench.memberView) {
          this.browsing.activeKind = message.kind;
          await this.saveBrowsing();
        }
        if (!workbench.browse?.[message.kind]?.loaded) await this.loadList();
        else await this.browse.refreshVisible("open");
        break;
      case "workbench/select-statuses": {
        const entry = workbench.browse?.[workbench.activeKind];
        if (entry && strings(message.statuses)) {
          entry.statuses = message.statuses;
          if (!workbench.memberView && workbench.viewMode !== "project") {
            this.browsing.statuses = {
              ...this.browsing.statuses,
              [workbench.activeKind]: message.statuses,
            };
            await this.saveBrowsing();
          }
        }
        break;
      }
      case "workbench/load-all-history":
        if (isKind(message.kind)) await this.browse.load(message.kind, false, true, true);
        break;
      case "workbench/select-member":
        this.members = await this.service.members();
        this.events.push({ type: "desktop/member-picker", members: this.members });
        break;
      case "desktop/select-member": {
        const member = this.members.find((item) => item.id === message.id);
        if (!member && message.id !== null) break;
        workbench.memberView = member ? { member } : undefined;
        workbench.selected = undefined;
        workbench.browse = member ? {} : this.personalBrowse();
        this.history = [];
        await this.loadList();
        break;
      }
      case "workbench/open-id":
      case "workbench/select-item":
      case "workbench/open-related": {
        let error: string | undefined;
        try {
          if (!isId(message.id) || !isKind(message.kind))
            throw new ZenTaoError("validation_error", "请输入有效的工作项类型和 ID");
          await this.open(
            message.kind,
            message.id,
            message.type === "workbench/open-related",
            trace,
          );
        } catch (cause) {
          error = this.error(cause);
        }
        if (message.type === "workbench/open-id")
          this.events.push({
            type: "workbench/open-id-result",
            requestId: message.requestId,
            error,
          });
        else if (workbench.selected) workbench.detailError = error;
        else workbench.error = error;
        break;
      }
      case "workbench/clear-selection":
        workbench.selected = this.history.pop();
        workbench.canGoBack = this.history.length > 0;
        workbench.detailError = undefined;
        workbench.actionError = undefined;
        workbench.assignees = undefined;
        workbench.resolveBuilds = undefined;
        break;
      case "workbench/previous-item":
      case "workbench/next-item": {
        if (!workbench.selected) break;
        const items = navigationWorkItems(workbench, workbench.selected.kind);
        const index = items.findIndex(({ id }) => id === workbench.selected?.id);
        const next = items[index + (message.type === "workbench/previous-item" ? -1 : 1)];
        if (index >= 0 && next) await this.open(next.kind, next.id, false, trace);
        break;
      }
      case "workbench/copy-reference":
      case "workbench/copy-summary":
      case "workbench/copy-link": {
        const selected = workbench.selected;
        if (!isKind(message.kind) || !isId(message.id)) break;
        const item =
          selected?.kind === message.kind && selected.id === message.id
            ? selected
            : await this.loadDetail(message.kind, message.id);
        const text =
          message.type === "workbench/copy-reference"
            ? `${item.kind}#${item.id}`
            : message.type === "workbench/copy-link"
              ? item.url
              : formatMarkdownSummary(item);
        this.events.push({ type: "desktop/copy", text });
        break;
      }
      case "workbench/open-item": {
        const url = new URL(message.url);
        if (
          url.origin === new URL(connection.profile.baseUrl).origin &&
          !url.username &&
          !url.password
        )
          this.events.push({ type: "desktop/open-url", url: url.href });
        break;
      }
      case "workbench/load-assignees": {
        const kind = message.kind === "task" ? "task" : "bug";
        if (workbench.selected?.kind !== kind || workbench.selected.id !== message.id) break;
        let users: Array<{ account: string; displayName: string }> = [];
        let failure: unknown;
        try {
          users =
            kind === "task"
              ? await this.service.taskAssignees(message.id)
              : await this.service.bugAssignees(message.id);
        } catch (error) {
          failure = error;
        }
        if (!users.length) {
          try {
            users = await this.service.members();
          } catch (error) {
            failure ??= error;
          }
        }
        workbench.assignees = {
          bugId: message.id,
          itemId: message.id,
          kind,
          loading: false,
          members: users.map((member) => ({
            ...member,
            search: `${member.displayName} ${member.account}`.toLowerCase(),
          })),
          ...(!users.length
            ? {
                error: failure
                  ? `无法读取可指派的成员. ${this.error(failure)}`
                  : "禅道没有返回可指派的成员",
              }
            : {}),
        };
        break;
      }
      case "workbench/load-resolve-builds": {
        if (workbench.selected?.kind !== "bug" || workbench.selected.id !== message.id) break;
        try {
          const builds = await this.service.bugResolveBuilds(message.id);
          workbench.resolveBuilds = {
            bugId: message.id,
            loading: false,
            builds,
          };
        } catch (error) {
          workbench.resolveBuilds = {
            bugId: message.id,
            loading: false,
            builds: [{ value: "trunk", label: "主干 (trunk)" }],
            error: `无法读取解决版本, 可手动输入或选择主干. ${this.error(error)}`,
          };
        }
        break;
      }
      case "workbench/download-attachment": {
        const attachment = workbench.selected?.attachments?.find(
          (file) => file.id === message.id && file.url === message.url,
        );
        if (!attachment) break;
        const root = this.options.exportRoot;
        if (!root) {
          this.events.push({ type: "desktop/open-url", url: attachment.url });
          break;
        }
        try {
          const { bytes } = await this.service.downloadAttachment(attachment.url);
          const dir = join(root, "attachments");
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const safeName = sanitizeAttachmentFilename(attachment.name);
          const ext = extname(safeName);
          const stem = ext ? safeName.slice(0, -ext.length) : safeName;
          let savedPath: string | undefined;
          for (let index = 1; index <= 100; index++) {
            const candidate = join(dir, index === 1 ? safeName : `${stem}-${index}${ext}`);
            try {
              await writeFile(candidate, bytes, { flag: "wx", mode: 0o600 });
              savedPath = candidate;
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
              throw error;
            }
          }
          if (!savedPath) throw new Error("Too many duplicate attachment downloads");
          this.events.push({
            type: "notification",
            level: "success",
            message: `附件已保存到 ${savedPath}`,
          });
        } catch (error) {
          this.events.push({
            type: "notification",
            level: "error",
            message: `附件下载失败: ${this.error(error)}`,
          });
        }
        break;
      }
      case "desktop/submit-staged-action":
      case "workbench/submit-action": {
        if (message.type === "desktop/submit-staged-action" && !this.options.chunkedActions) break;
        const input =
          message.type === "workbench/submit-action"
            ? message.payload
            : this.actionChunks.consume(message.id, message.bytes);
        const payload = actionInput.safeParse(input);
        if (!payload.success) throw new ZenTaoError("validation_error", "工作项提交表单无效");
        this.action = this.actions.submit(payload.data);
        if (!this.confirmation) await this.action;
        break;
      }
    }
  }
}
