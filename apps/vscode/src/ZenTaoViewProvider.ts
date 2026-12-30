import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { ZenTaoError } from "@zentao-workbench/client";
import {
  WORK_ITEM_ACTION_LABELS as ACTION_LABELS,
  type AssigneeList,
  assigneeListMatches,
  defaultWorkStatuses,
  EMPTY_WORKBENCH_STATE,
  type ExtensionToWebviewMessage,
  type ExtensionViewState,
  findLoadedWorkItem,
  loadedWorkItems,
  navigationWorkItems,
  projectTaskScopes,
  type ReminderSummary,
  type ResolveBuildList,
  type WebviewToExtensionMessage,
  type WorkItemDetailView,
  type WorkItemImageView,
  type WorkItemKind,
  type WorkItemListItem,
} from "@zentao-workbench/protocol";
import { isNotStarted } from "@zentao-workbench/reminder-core";
import {
  createWebviewHtml,
  onColorThemeChange,
  type ThemeKindName,
  themeKindFromColorTheme,
  WebviewChannel,
} from "@zentao-workbench/vscode-core/extension";
import type { CommitWorkItem } from "@zentao-workbench/workbench/commit-prompt";
import type { CommitWorkItemSource } from "@zentao-workbench/workbench/commit-work-items";
import {
  ActionDraftStore,
  agentTemplateError,
  agentTemplateOverride,
  DEFAULT_AGENT_TEMPLATE,
  type ExportConflict,
  formatAgentInstruction,
  formatMarkdownSummary,
  formatWorkItemLink,
  mapDetailImages,
  ProjectBrowseController,
  type RefreshTrigger,
  SESSION_SECRET_KEY,
  sanitizeAttachmentFilename,
  WorkItemActionController,
  WorkItemBrowseController,
} from "@zentao-workbench/workbench/service";
import * as vscode from "vscode";
import { currentWorkItem, recentWorkItems, rememberCurrentWorkItem } from "./currentWorkItem";
import { apiLog } from "./diagnostics";
import { memberSearchText, pickWorkMember } from "./MemberPicker";
import { NewAssignmentNotifier } from "./NewAssignmentNotifier";
import { ReminderManager } from "./ReminderManager";
import { updateStatus } from "./update-status";
import { imageCacheRoot, WorkItemService } from "./WorkItemService";
import {
  CONNECTION_PROFILE_KEY,
  defaultConnectionProfile,
  PASSWORD_SECRET_KEY,
  ZenTaoConnectionController,
} from "./ZenTaoConnectionController";

const STATUS_BAR_COMMANDS = [
  "zentao.showAttentionItem",
  "zentao.refresh",
  "devToolkit.checkForUpdates",
] as const;
/** Folder of the last detail export; a local path chosen by the user, not a secret. */
const LAST_EXPORT_FOLDER_KEY = "zentao.lastExportFolder";
function detailImages(detail: WorkItemDetailView): WorkItemImageView[] {
  const images: WorkItemImageView[] = [];
  mapDetailImages(detail, (image) => {
    images.push(image);
    return image;
  });
  return images;
}

const isFile = (path: string) =>
  stat(path).then(
    (info) => info.isFile(),
    () => false,
  );

const RESUME_ON_MESSAGES = new Set<WebviewToExtensionMessage["type"]>([
  "workbench/select-view",
  "workbench/select-programs",
  "workbench/select-projects",
  "workbench/select-scopes",
  "workbench/execution-statuses",
  "workbench/project-kind",
  "webview/ready",
  "workbench/select-kind",
  "workbench/select-item",
  "workbench/clear-selection",
  "workbench/previous-item",
  "workbench/next-item",
  "workbench/open-related",
]);

export class ZenTaoViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "zentao.workbench";

  private view?: vscode.WebviewView;
  private readonly channel: WebviewChannel<WebviewToExtensionMessage, ExtensionToWebviewMessage>;
  private state: ExtensionViewState;
  private readonly service: WorkItemService;
  private readonly actionDrafts?: ActionDraftStore;
  private readonly actions: WorkItemActionController;
  private readonly connection: ZenTaoConnectionController;
  private readonly browse: WorkItemBrowseController;
  private readonly projects: ProjectBrowseController;
  private readonly reminders: ReminderManager;
  private readonly newAssignments: NewAssignmentNotifier;
  private readonly statusBar: vscode.StatusBarItem;
  private manualRefreshing = false;
  private pickingItem = false;
  private exporting = false;
  private disposed = false;
  private detailRequest = 0;
  private lastOpenedKind: WorkItemKind = "task";
  private imageVersion = 0;
  /** One restore pass at a time for the open detail; thumbnails fail together. */
  private imageRestore?: { detail: WorkItemDetailView; done: Promise<Map<string, string>> };
  /** Images already tried for a detail, so a failing thumbnail does not retry in a loop. */
  private readonly imageRestoreTried = new WeakMap<WorkItemDetailView, Set<string>>();
  private history: WorkItemDetailView[] = [];
  private listTimer?: ReturnType<typeof setInterval>;
  private listRefreshMinutes(): number {
    const value = vscode.workspace
      .getConfiguration("devToolkit.sync")
      .get<number>("listRefreshMinutes", 5);
    return [0, 2, 5, 10, 15].includes(value) ? value : 5;
  }

  refreshVisibleList(trigger: RefreshTrigger = "timer"): Promise<void> {
    if (this.state.workbench.viewMode === "project") {
      return trigger !== "timer" &&
        this.view?.visible &&
        this.state.connection.status === "ready" &&
        !this.state.workbench.selected &&
        !this.state.workbench.submitting
        ? this.projects.load()
        : Promise.resolve();
    }
    return this.browse.refreshVisible(trigger);
  }

  private cacheTimer?: ReturnType<typeof setInterval>;
  private readonly subscriptions: vscode.Disposable[] = [];
  private viewDisposables: vscode.Disposable[] = [];

  private constructor(
    private readonly context: vscode.ExtensionContext,
    initialState: ExtensionViewState,
  ) {
    this.state = initialState;
    const remembered = context.globalState.get<string>("zentao.lastOpenedKind");
    if (remembered === "task" || remembered === "bug" || remembered === "story")
      this.lastOpenedKind = remembered;
    this.service = new WorkItemService(context);
    if (context.globalStorageUri)
      this.actionDrafts = new ActionDraftStore(
        join(context.globalStorageUri.fsPath, "zentao-drafts"),
      );
    this.connection = new ZenTaoConnectionController({
      state: () => this.state,
      replaceState: (state) => {
        this.state = state;
      },
      disposed: () => this.disposed,
      invalidateNavigation: () => {
        this.detailRequest++;
        this.history = [];
        this.projects?.invalidate();
      },
      loadVisibleList: () => this.loadVisibleList(),
      markOffline: () => this.markOffline(),
      resumeView: () => this.resumeView(),
      publish: () => this.postState(),
      context,
      service: this.service,
      reminders: () => this.reminders,
    });
    this.browse = new WorkItemBrowseController({
      state: () => this.state,
      disposed: () => this.disposed,
      visible: () => Boolean(this.view?.visible),
      focused: () => vscode.window.state.focused,
      refreshMinutes: () => this.listRefreshMinutes(),
      publish: () => this.postState(),
      service: this.service,
    });
    this.projects = new ProjectBrowseController({
      state: () => this.state,
      disposed: () => this.disposed,
      publish: () => this.postState(),
      service: this.service,
      preferences: () => context.globalState.get("zentao.projectBrowser"),
      save: async (preferences) => {
        try {
          await context.globalState.update("zentao.projectBrowser", preferences);
        } catch {
          apiLog("ZenTao API", "error", "Project browser preferences could not be saved");
        }
      },
    });
    this.actions = new WorkItemActionController({
      state: () => this.state,
      disposed: () => this.disposed,
      service: this.service,
      confirm: async (payload, selected, assignee) => {
        const target = `${payload.kind === "task" ? "任务" : "Bug"} #${payload.id}`;
        const startsWithZeroRemaining = payload.action === "start-task" && payload.left === 0;
        if (startsWithZeroRemaining)
          return (
            (await vscode.window.showWarningMessage(
              `预计剩余工时为 0, 禅道可能直接将 ${target} 标为已完成. 确定提交吗?`,
              { modal: true, detail: selected.title },
              "提交并完成任务",
            )) === "提交并完成任务"
          );
        if (payload.action === "log-hours" || payload.action === "edit-hours")
          return (
            (await vscode.window.showWarningMessage(
              `剩余工时为 0, 提交后禅道会把 ${target} 标为已完成. 确定提交吗?`,
              { modal: true, detail: selected.title },
              "提交并完成任务",
            )) === "提交并完成任务"
          );
        const question = assignee
          ? `确定要把 ${target} 指派给 ${assignee} 吗?`
          : `确定要对 ${target} 执行"${ACTION_LABELS[payload.action]}"吗?`;
        return (
          (await vscode.window.showWarningMessage(
            question,
            { modal: true, detail: selected.title },
            "确认",
          )) === "确认"
        );
      },
      refresh: (payload, isCurrent) => this.refreshAfterWrite(payload, isCurrent),
      clearDraft: async (scope, draftId) => {
        await this.actionDrafts
          ?.clear(scope, draftId)
          .catch(() => apiLog("ZenTao API", "error", "Could not clear the accepted action draft"));
      },
      publish: () => this.postState(),
      notify: (level, message) => this.postNotification(level, message),
    });
    const cache =
      initialState.connection.status === "connecting"
        ? this.service.cached(initialState.connection.profile)
        : undefined;
    if (cache) {
      this.state.workbench = {
        ...this.state.workbench,
        tasks: cache.tasks,
        bugs: cache.bugs,
        lastUpdatedAt: cache.updatedAt,
        cached: true,
      };
    }
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBar.name = "ZenTao reminders";
    this.channel = new WebviewChannel<WebviewToExtensionMessage, ExtensionToWebviewMessage>(
      (message) => this.handleMessage(message),
      {
        getThemeKind: () => themeKindFromColorTheme(vscode.window.activeColorTheme),
      },
    );
    this.subscriptions.push(
      this.statusBar,
      this.channel,
      onColorThemeChange((kind) => this.postTheme(kind)),
      // Another window signed in again: use its Token instead of signing in here too.
      context.secrets.onDidChange((event) => {
        if (event.key === SESSION_SECRET_KEY) void this.service.adoptSharedSession();
      }),
      // A newly found version (or one just installed) changes the hover's update line.
      updateStatus.onDidChange(() => {
        if (this.lastSummary) this.updateReminderPresentation(this.lastSummary);
      }),
    );
    this.reminders = ReminderManager.create(context, {
      statusCheck: () => {
        const settings = vscode.workspace.getConfiguration("devToolkit.reminders");
        return {
          morning: settings.get<string>("statusCheckMorning", "08:30"),
          evening: settings.get<string>("statusCheckEvening", ""),
        };
      },
      refresh: async () => {
        // Throwing keeps the cached reminder state; returning [] would wipe it.
        if (this.state.connection.status !== "ready") throw new Error("not connected");
        const result = await this.refreshWorkItems(false, true);
        if (!result) throw new Error("refresh failed");
        return [...result.tasks, ...result.bugs];
      },
      showItem: (kind, id) => this.showItem(kind, id),
      copyAgent: (kind, id) => this.copyItem("agent", kind, id),
      onUpdated: (summary) => this.updateReminderPresentation(summary),
    });
    this.newAssignments = new NewAssignmentNotifier(context, {
      identity: () =>
        this.state.connection.status === "ready" && !this.state.connection.showSettings
          ? this.state.connection.profile
          : undefined,
      enabled: () =>
        vscode.workspace.getConfiguration("devToolkit.reminders").get("newAssignments", true),
      refresh: async () => {
        const result = await this.refreshWorkItems(true, true);
        if (!result) throw new Error("refresh failed");
        return [...result.tasks, ...result.bugs];
      },
      showItem: (kind, id) => this.showItem(kind, id),
    });
  }

  static async create(context: vscode.ExtensionContext): Promise<ZenTaoViewProvider> {
    const profile = context.globalState.get(CONNECTION_PROFILE_KEY, defaultConnectionProfile());
    const password = await context.secrets.get(PASSWORD_SECRET_KEY);

    const provider = new ZenTaoViewProvider(context, {
      connection: {
        status: password && profile.account ? "connecting" : "unconfigured",
        profile,
        hasSavedPassword: Boolean(password),
        showSettings: false,
      },
      workbench: { ...EMPTY_WORKBENCH_STATE },
    });
    if (password && profile.account) {
      for (const kind of ["task", "bug", "story"] as const) {
        const cached = await provider.service.cachedBrowse(profile, kind);
        if (cached)
          provider.state.workbench.browse = {
            ...provider.state.workbench.browse,
            [kind]: {
              ...cached,

              statuses: defaultWorkStatuses(kind),
              cached: true,
              loaded: true,
              loading: false,
            },
          };
      }
    }
    return provider;
  }

  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    if (this.disposed || this.view === webviewView) return;
    this.view = webviewView;
    this.updateReminderPresentation(this.reminders.cachedSummary);
    this.startCacheMaintenance();
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview"),
        imageCacheRoot(this.context.globalStorageUri),
        vscode.Uri.file(join(this.context.globalStorageUri.fsPath, "zentao-offline")),
      ],
    };
    apiLog(
      "ZenTao API",
      "info",
      `[image cache] storageScheme=${this.context.globalStorageUri.scheme}, resourceScheme=file, authorizedDirectory=zentao-images`,
    );
    // VSCode may recreate the view (moved to another container, reopened);
    // scope the message listener to this view so old ones do not pile up.
    for (const disposable of this.viewDisposables) disposable.dispose();
    const viewDisposables: vscode.Disposable[] = [];
    this.viewDisposables = viewDisposables;
    this.channel.attach(webviewView.webview, viewDisposables);
    viewDisposables.push(
      webviewView.onDidChangeVisibility(() => {
        if (!webviewView.visible) return;
        void this.connection.resumeIfOffline(true);
        void this.refreshVisibleList("show");
      }),
    );
    webviewView.onDidDispose(() => {
      for (const disposable of viewDisposables) disposable.dispose();
      if (this.viewDisposables === viewDisposables) this.viewDisposables = [];
      if (this.view === webviewView) {
        this.channel.detach();
        this.view = undefined;
      }
    });
    // With a dev server configured, F5 already waits for the vite ready signal,
    // so awaiting the probe here avoids a mid-load HTML swap.
    await this.assignHtml(webviewView);
    if (this.disposed) return;
    this.updateContextKeys();
    void this.connection.restore();
  }

  private async assignHtml(webviewView: vscode.WebviewView): Promise<void> {
    const html = await createWebviewHtml(webviewView.webview, this.context.extensionUri, {
      resourceRoot: ["dist", "webview"],
      entry: { script: "main.js", style: "main.css" },
      devServerUrl: process.env.DEV_TOOLKIT_WEBVIEW_PORT
        ? `http://127.0.0.1:${process.env.DEV_TOOLKIT_WEBVIEW_PORT}`
        : undefined,
      themeKind: themeKindFromColorTheme(vscode.window.activeColorTheme),
      lang: "zh-CN",
      title: "ZenTao Assistant",
    });
    if (!this.disposed) webviewView.webview.html = html;
  }

  /** Current webview document, for Extension Host tests. */
  get webviewHtml(): string | undefined {
    return this.view?.webview.html;
  }

  /** Toggles view/title button visibility and enablement context keys. */
  private updateContextKeys(): void {
    if (this.disposed) return;
    const ready = this.state.connection.status === "ready";
    void vscode.commands.executeCommand("setContext", "zentao.hasConnection", ready);
    void vscode.commands.executeCommand(
      "setContext",
      "zentao.hasSelection",
      Boolean(this.state.workbench.selected),
    );
  }

  startReminders(): void {
    this.startCacheMaintenance();
    this.reminders.updateDueSoonDays(this.state.connection.profile.dueSoonDays);
    this.reminders.start(15);
    this.newAssignments.start();
    if (!this.listTimer)
      this.listTimer = setInterval(() => {
        void this.connection.resumeIfOffline();
        void this.refreshVisibleList();
      }, 30_000);
  }

  onFocus(): void {
    void this.connection.resumeIfOffline(true);
    void this.refreshVisibleList("focus");
    this.newAssignments.onFocus();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detailRequest++;
    clearInterval(this.cacheTimer);
    clearInterval(this.listTimer);
    this.reminders.dispose();
    this.newAssignments.dispose();
    for (const disposable of this.viewDisposables) disposable.dispose();
    this.viewDisposables = [];
    for (const subscription of this.subscriptions) subscription.dispose();
    this.service.clear({ images: false });
    this.view = undefined;
  }

  async showAttentionItem(argument: unknown): Promise<void> {
    if (!isAttentionItemArgument(argument)) return;
    const item = this.reminders.attentionItems.find(
      (candidate) => candidate.kind === argument.kind && candidate.id === argument.id,
    );
    if (!item) return;
    await this.showItem(item.kind, item.id);
  }

  async openById(): Promise<void> {
    if (this.disposed || this.pickingItem || this.state.workbench.submitting) return;
    const connection = this.state.connection;
    if (connection.status !== "ready" || connection.showSettings) {
      await vscode.window.showInformationMessage("请先连接禅道, 再按 ID 打开工作项");
      return;
    }
    await vscode.commands.executeCommand("zentao.workbench.focus");
    if (
      this.disposed ||
      this.state.connection !== connection ||
      connection.status !== "ready" ||
      connection.showSettings ||
      this.state.workbench.submitting
    )
      return;
    await this.postState();
    this.channel.post({ type: "workbench/show-open-id" });
  }

  async selectMember(): Promise<void> {
    const { connection, workbench } = this.state;
    if (this.disposed || this.pickingItem || workbench.submitting) return;
    if (connection.status !== "ready" || connection.showSettings) {
      await vscode.window.showInformationMessage("请先连接禅道, 再切换查看成员");
      return;
    }
    this.pickingItem = true;
    let pickerActive = true;
    const isCurrent = () =>
      pickerActive &&
      !this.disposed &&
      this.state.connection === connection &&
      this.state.connection.status === "ready" &&
      !this.state.connection.showSettings &&
      !this.state.workbench.submitting;
    try {
      const choice = await pickWorkMember({
        selfName: connection.userDisplayName ?? connection.profile.account,
        selfAccount: connection.profile.account,
        loadMembers: () => this.service.members(),
        isCurrent,
        onError: (error) => {
          if (isCurrent())
            void this.postNotification(
              "error",
              `无法读取成员列表. ${this.service.safeError(error)}`,
            );
        },
      });
      if (!choice || !isCurrent()) return;
      if (choice.member?.id === this.state.workbench.memberView?.member.id) return;
      this.detailRequest++;
      this.history = [];
      const current = this.state.workbench;
      current.selected = undefined;
      current.loading = false;
      current.canGoBack = false;
      current.error = undefined;
      current.browse = undefined;
      current.memberView = choice.member ? { member: choice.member } : undefined;
      this.protectDetailImages();
      await this.postState();
    } finally {
      pickerActive = false;
      this.pickingItem = false;
    }
    await this.loadVisibleList();
  }

  async refresh(target: "view" | "attention" = "view"): Promise<void> {
    apiLog(
      "ZenTao API",
      "info",
      `[refresh] received source=command, connection=${this.state.connection.status}, view=${this.state.workbench.selected ? "detail" : "list"}`,
    );
    if (this.manualRefreshing) {
      apiLog("ZenTao API", "info", "[refresh] skipped: manual refresh already running");
      return;
    }
    if (this.state.connection.status === "unconfigured" || this.state.connection.showSettings) {
      apiLog("ZenTao API", "info", "[refresh] skipped: connection configuration required");
      await vscode.window.showInformationMessage("请先完成 ZenTao 连接配置.");
      await this.postState();
      return;
    }
    this.manualRefreshing = true;
    this.statusBar.text = "$(sync~spin) ZenTao: 刷新中";
    this.statusBar.show();
    try {
      if (this.state.connection.status === "ready") {
        if (target === "attention") await this.refreshWorkItems(true);
        else await this.refreshCurrentView();
      } else {
        apiLog("ZenTao API", "info", "[refresh] reconnecting");
        await this.connection.retry();
      }
      if (this.disposed) return;
      const { workbench } = this.state;
      const listError =
        target === "attention" || workbench.selected
          ? undefined
          : workbench.viewMode === "project"
            ? workbench.projectBrowse?.error
            : workbench.browse?.[workbench.activeKind]?.error;
      const error = workbench.error || listError;
      if (this.state.connection.status === "ready" && !error) {
        apiLog("ZenTao API", "info", "[refresh] completed");
        this.updateReminderPresentation({
          ...this.reminders.summarize([
            ...this.state.workbench.tasks,
            ...this.state.workbench.bugs,
          ]),
          updatedAt: this.state.workbench.lastUpdatedAt ?? new Date().toISOString(),
          cached: this.state.workbench.cached,
        });
        // Notification promises settle on dismissal; they must not hold the refresh guard.
        void vscode.window.showInformationMessage(
          `ZenTao 刷新完成, 当前 ${this.reminders.attentionItems.length} 个工作项需要关注.`,
        );
      } else {
        apiLog(
          "ZenTao API",
          "error",
          "[refresh] failed: current view was not updated successfully",
        );
        this.statusBar.text = "$(warning) ZenTao: 刷新失败";
        void vscode.window.showWarningMessage(
          `ZenTao 刷新失败: ${error || "请检查连接配置后重试."}`,
        );
      }
    } catch (error) {
      if (this.disposed) return;
      apiLog("ZenTao API", "error", "[refresh] failed before completion");
      this.statusBar.text = "$(warning) ZenTao: 刷新失败";
      void vscode.window.showWarningMessage(`ZenTao 刷新失败: ${this.service.safeError(error)}`);
    } finally {
      this.manualRefreshing = false;
      apiLog("ZenTao API", "info", "[refresh] finished, manual refresh guard released");
    }
  }

  /** Rebuilds the client so connection-level settings (TLS mode) take effect. */
  async reconnect(): Promise<void> {
    if (this.state.connection.status === "unconfigured") return;
    await this.connection.retry();
  }

  async updateFeatureState(): Promise<void> {
    await this.postState();
  }

  async showConfiguration(): Promise<void> {
    await vscode.commands.executeCommand("devToolkit.settings");
  }

  private settingsViews = new Set<vscode.Webview>();
  async publishSettings() {
    this.state.workbench.offlineCacheBytes = await this.service.offlineBytes();
    await this.postState();
  }
  async attachSettings(webview: vscode.Webview): Promise<vscode.Disposable> {
    this.settingsViews.add(webview);
    this.state.workbench.offlineCacheBytes = await this.service.offlineBytes();
    await this.postState();
    return new vscode.Disposable(() => this.settingsViews.delete(webview));
  }
  async settingsMessage(message: WebviewToExtensionMessage) {
    if (
      [
        "connection/save",
        "connection/sign-out",
        "settings/list-refresh",
        "settings/sync",
        "settings/prefetch",
        "settings/clear-offline",
        "settings/handoff",
      ].includes(message.type)
    )
      await this.handleMessage(message);
  }
  /**
   * Exports the open detail, or a list item when `target` is given. A list item
   * is read in full first (cache offline, network online); a failed read
   * exports nothing rather than a summary-only folder.
   */
  private async exportDetail(target?: { kind: WorkItemKind; id: number }): Promise<void> {
    if (this.exporting || this.state.workbench.loading || this.state.workbench.submitting) return;
    this.exporting = true;
    try {
      await this.exportDetailUnlocked(target);
    } finally {
      this.exporting = false;
    }
  }

  private async exportDetailUnlocked(target?: { kind: WorkItemKind; id: number }): Promise<void> {
    let detail = this.state.workbench.selected;
    if (target) {
      if (!findLoadedWorkItem(this.state.workbench, target.kind, target.id)) return;
      if (detail?.kind !== target.kind || detail.id !== target.id) {
        const profile = this.state.connection.profile;
        const member = this.state.workbench.memberView;
        try {
          detail = await this.loadDetail(target.kind, target.id);
        } catch (error) {
          await this.postNotification(
            "error",
            `无法读取完整详情, 未导出. ${this.service.safeError(error)}`,
          );
          return;
        }
        if (
          this.disposed ||
          this.state.connection.profile !== profile ||
          this.state.workbench.memberView !== member
        )
          return;
      }
    }
    if (!detail) return;
    // Exporting several items in a row: reopen the dialog where the last export went.
    const last = this.context.globalState.get<string>(LAST_EXPORT_FOLDER_KEY);
    const folders = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: "导出到此文件夹",
      defaultUri: last ? vscode.Uri.file(last) : undefined,
    });
    const folder = folders?.[0];
    if (folder?.scheme !== "file") return;
    await this.context.globalState.update(LAST_EXPORT_FOLDER_KEY, folder.fsPath);
    const name = `${detail.kind}-${detail.id}`;
    const base = join(folder.fsPath, name);
    let conflict: ExportConflict = "fail";
    if (
      await stat(base).then(
        () => true,
        () => false,
      )
    ) {
      // A detail exported again is usually wanted as its latest snapshot.
      const choice = await vscode.window.showWarningMessage(
        `${name} 已存在, 是否覆盖?`,
        {
          modal: true,
          detail: `覆盖会替换整个文件夹; 另存一份会新建带序号的文件夹, 如 ${name}-2.`,
        },
        "覆盖",
        "另存一份",
      );
      if (choice === undefined) return;
      conflict = choice === "覆盖" ? "replace" : "copy";
    }
    let directory: string;
    try {
      directory = await this.service.exportDetail(detail, base, conflict);
    } catch {
      await this.postNotification("error", "导出失败, 请检查目标目录权限和可用空间");
      return;
    }
    if (this.disposed) return;

    const readme = vscode.Uri.file(join(directory, "README.md"));
    try {
      await vscode.commands.executeCommand("vscode.open", readme);
    } catch {
      await this.postNotification("error", "详情已导出, 但无法打开 Markdown 预览");
    }
    void this.showExportResult(directory, readme);
  }

  private async showExportResult(directory: string, readme: vscode.Uri): Promise<void> {
    const openDirectory = "打开目录";
    const copyPath = "复制目录路径";
    const isLocal =
      !vscode.env.remoteName || this.context.extension?.extensionKind === vscode.ExtensionKind.UI;
    const actions = isLocal ? [openDirectory, copyPath] : [copyPath];
    let action: string | undefined;
    try {
      action = await vscode.window.showInformationMessage(
        `已导出 ${basename(directory)}`,
        ...actions,
      );
      if (action === openDirectory) await vscode.commands.executeCommand("revealFileInOS", readme);
      else if (action === copyPath) await vscode.env.clipboard.writeText(directory);
    } catch {
      await this.postNotification(
        "error",
        action ? `${action}失败, 导出文件已保存` : "详情已导出, 但无法显示导出提示",
      );
    }
  }

  signOut(): Promise<void> {
    return this.connection.signOut();
  }

  async copySelected(mode: "link" | "summary" | "agent"): Promise<void> {
    const item = this.state.workbench.selected;
    if (!item) {
      await vscode.window.showInformationMessage("请先在 ZenTao 侧栏中选择一个任务或 Bug");
      return;
    }
    await this.copyItem(mode, item.kind, item.id);
  }

  private async handleMessage(message: WebviewToExtensionMessage): Promise<void> {
    if (this.disposed) return;
    // Navigating while offline is a good moment to check whether the network is back.
    if (RESUME_ON_MESSAGES.has(message.type)) void this.connection.resumeIfOffline(true);
    switch (message.type) {
      case "workbench/draft": {
        const { connection } = this.state;
        const originalProfile = connection.profile;
        const profile =
          connection.status === "ready" || (connection.offline && connection.hasSavedPassword)
            ? originalProfile
            : undefined;
        const reply = await this.actionDrafts?.handle(message, profile);
        if (reply && this.state.connection.profile === originalProfile) this.channel.post(reply);
        break;
      }
      case "workbench/select-view": {
        if (this.state.workbench.submitting || !["personal", "project"].includes(message.mode))
          break;
        this.detailRequest++;
        this.history = [];
        Object.assign(this.state.workbench, {
          viewMode: message.mode,
          selected: undefined,
          loading: false,
          canGoBack: false,
          error: undefined,
        });
        await this.postState();
        await this.loadVisibleList();
        break;
      }
      case "workbench/select-programs":
      case "workbench/select-projects":
      case "workbench/select-scopes":
      case "workbench/execution-statuses": {
        if (this.state.workbench.submitting || this.state.workbench.viewMode !== "project") break;
        const project = this.state.workbench.projectBrowse;
        if (!project) break;
        if (message.type === "workbench/execution-statuses") {
          if (
            !Array.isArray(message.statuses) ||
            !message.statuses.every((value) => typeof value === "string")
          )
            break;
        } else {
          const choices =
            message.type === "workbench/select-programs"
              ? project.programs
              : message.type === "workbench/select-projects"
                ? project.projects
                : projectTaskScopes(project);
          if (
            !Array.isArray(message.ids) ||
            !message.ids.every((id) => choices.some((item) => item.id === id))
          )
            break;
        }
        this.detailRequest++;
        this.history = [];
        Object.assign(this.state.workbench, {
          selected: undefined,
          loading: false,
          canGoBack: false,
          error: undefined,
        });
        if (message.type === "workbench/select-programs")
          await this.projects.selectPrograms(message.ids);
        else if (message.type === "workbench/select-projects")
          await this.projects.selectProjects(message.ids);
        else if (message.type === "workbench/execution-statuses")
          await this.projects.executionStatuses(message.statuses);
        else await this.projects.selectScopes(message.ids);
        break;
      }
      case "workbench/project-filters":
        await this.projects.filters(message.filters, message.kind);
        break;
      case "workbench/project-kind":
        if (this.state.workbench.viewMode !== "project" || this.state.workbench.submitting) break;
        await this.projects.selectKind(message.kind);
        break;
      case "webview/ready":
        await this.postState();
        if (this.state.connection.status === "ready") {
          await this.loadVisibleList();
          await this.refreshVisibleList("open");
        }
        break;
      case "webview/reload":
        // Re-assigning html gives the webview a fresh iframe; the page then
        // posts webview/ready again and receives the current state.
        if (this.view) await this.assignHtml(this.view);
        break;
      case "workbench/load-all-history":
        if (["task", "bug", "story"].includes(message.kind))
          await this.browse.load(message.kind, false, true, true);
        break;
      case "workbench/refresh":
        apiLog(
          "ZenTao API",
          "info",
          `[refresh] received source=webview, connection=${this.state.connection.status}, view=${this.state.workbench.selected ? "detail" : "list"}`,
        );
        if (this.state.connection.status === "ready") await this.refreshCurrentView();
        else await this.connection.retry();
        break;
      case "connection/retry":
        await this.connection.retry();
        break;
      case "connection/show-settings":
        await this.showConfiguration();
        break;
      case "connection/hide-settings":
        this.state.connection.showSettings = false;
        await this.postState();
        break;
      case "connection/sign-out":
        await this.signOut();
        break;
      case "connection/save":
        await this.connection.save(message.profile, message.password);
        break;
      case "workbench/select-kind":
        this.state.workbench.activeKind = message.kind;
        await this.loadVisibleList();
        await this.postState();
        break;
      case "workbench/select-statuses": {
        const { workbench } = this.state;
        const entry = workbench.browse?.[workbench.activeKind];
        if (
          entry &&
          Array.isArray(message.statuses) &&
          message.statuses.every((status) => typeof status === "string")
        ) {
          entry.statuses = message.statuses;
        }
        await this.postState();
        break;
      }
      case "workbench/open-id": {
        const { kind, id, requestId } = message;
        if (!Number.isSafeInteger(requestId)) break;
        let error: string | undefined = "请输入有效的工作项类型和正整数 ID";
        if (["task", "bug", "story"].includes(kind) && Number.isSafeInteger(id) && id > 0) {
          const result = await this.selectItem(kind, id, true, false, true);
          error = result ? result.error : "打开操作已中断, 请重试";
        }
        this.channel.post({ type: "workbench/open-id-result", requestId, error });
        break;
      }
      case "workbench/export-detail":
        await this.exportDetail();
        break;
      case "workbench/load-assignees":
        if (Number.isSafeInteger(message.id) && message.id > 0)
          await this.loadAssignees(message.id, message.kind === "task" ? "task" : "bug");
        break;
      case "workbench/load-resolve-builds":
        if (Number.isSafeInteger(message.id) && message.id > 0)
          await this.loadResolveBuilds(message.id);
        break;
      case "workbench/download-attachment":
        if (Number.isSafeInteger(message.id) && message.id > 0 && typeof message.url === "string")
          await this.downloadAttachment(message.id, message.url);
        break;
      case "workbench/export-item":
        if (
          ["task", "bug", "story"].includes(message.kind) &&
          Number.isSafeInteger(message.id) &&
          message.id > 0
        )
          await this.exportDetail({ kind: message.kind, id: message.id });
        break;
      case "settings/clear-offline":
        await this.service.clearOffline();
        this.state.workbench.offlineCacheBytes = await this.service.offlineBytes();
        await this.postState();
        break;
      case "settings/sync":
        if (
          Number.isInteger(message.dueSoonDays) &&
          message.dueSoonDays >= 0 &&
          message.dueSoonDays <= 30
        )
          await this.connection.save(
            { ...this.state.connection.profile, dueSoonDays: message.dueSoonDays },
            "",
          );
        break;
      case "settings/list-refresh":
        if ([0, 2, 5, 10, 15].includes(message.minutes)) {
          await vscode.workspace
            .getConfiguration("devToolkit.sync")
            .update("listRefreshMinutes", message.minutes, vscode.ConfigurationTarget.Global);
          await this.postState();
        }
        break;
      case "settings/prefetch":
        if (typeof message.enabled === "boolean")
          await vscode.workspace
            .getConfiguration("devToolkit.offline")
            .update("prefetch", message.enabled, vscode.ConfigurationTarget.Global);
        await this.postState();
        break;
      case "settings/handoff": {
        let error =
          message.agentTemplate === undefined
            ? undefined
            : agentTemplateError(message.agentTemplate);
        if (
          (message.agentTemplate === undefined || message.includeComments !== undefined) &&
          typeof message.includeComments !== "boolean"
        )
          error = "请选择是否包含评论与备注";
        try {
          if (!error) {
            const config = vscode.workspace.getConfiguration("devToolkit.handoff");
            if (message.includeComments !== undefined)
              await config.update(
                "includeComments",
                message.includeComments,
                vscode.ConfigurationTarget.Global,
              );
            if (message.agentTemplate !== undefined)
              await config.update(
                "agentTemplate",
                agentTemplateOverride(message.agentTemplate) || undefined,
                vscode.ConfigurationTarget.Global,
              );
            await this.postState();
          }
        } catch {
          error = "保存失败, 请检查编辑器设置文件是否可写";
        }
        const response: ExtensionToWebviewMessage = {
          type: "settings/handoff-result",
          target: message.agentTemplate === undefined ? "export" : "template",
          error,
        };
        for (const webview of this.settingsViews) void webview.postMessage(response);
        break;
      }
      case "workbench/select-item":
        await this.selectItem(message.kind, message.id);
        break;
      case "workbench/select-member":
        await this.selectMember();
        break;
      case "workbench/clear-selection":
        if (this.state.workbench.submitting) break;
        this.detailRequest++;
        this.state.workbench.loading = false;
        this.state.workbench.selected = this.history.pop();
        this.state.workbench.canGoBack = this.history.length > 0;
        this.protectDetailImages();
        if (this.state.workbench.selected) {
          const previous = this.state.workbench.selected;
          await this.selectItem(previous.kind, previous.id, false, true);
          break;
        }
        await this.loadVisibleList();
        await this.postState();
        break;
      case "workbench/generate-commit": {
        const selected = this.state.workbench.selected;
        if (
          !selected ||
          selected.kind === "story" ||
          selected.kind !== message.kind ||
          selected.id !== message.id ||
          this.state.workbench.loading ||
          this.state.workbench.submitting ||
          this.state.workbench.generatingCommit ||
          !vscode.workspace.getConfiguration("devToolkit.features").get("commitMessage", true)
        )
          break;
        this.state.workbench.generatingCommit = true;
        this.rememberWorkItem(selected.kind, selected.id);
        await this.postState();
        try {
          await vscode.commands.executeCommand("devToolkit.commitMessage.generateForWorkItem", {
            kind: selected.kind,
            id: selected.id,
          });
        } finally {
          this.state.workbench.generatingCommit = false;
          await this.postState();
        }
        break;
      }
      case "workbench/open-related": {
        const selected = this.state.workbench.selected;
        const allowed =
          message.kind === "story"
            ? selected?.story?.id === message.id
            : message.kind === "task" &&
              ((selected?.kind === "bug" && selected.task?.id === message.id) ||
                selected?.relatedTasks?.some((item) => item.id === message.id));
        if (allowed) await this.selectItem(message.kind, message.id, true);
        break;
      }
      case "workbench/clear-image-cache":
        await this.cleanImageCache(true);
        await this.postState();
        break;
      case "workbench/open-image": {
        // Treat the URI as an opaque identifier, never as a path supplied by the webview.
        if (typeof message.imageUri !== "string" || !message.imageUri) break;
        const image = this.state.workbench.selected?.images.find(
          (candidate) => candidate.webviewUri === message.imageUri,
        );
        if (!image?.localPath) {
          await this.postNotification("error", "图片预览已失效, 请刷新详情后重试");
          break;
        }
        let path = image.localPath;
        if (!(await isFile(path))) {
          const restored = (await this.restoreDetailImages(true)).get(path);
          if (!restored) {
            await this.postNotification(
              "error",
              this.state.connection.offline
                ? "图片已被清理, 请联网后重试"
                : "图片已被清理且重新下载失败, 请刷新详情后重试",
            );
            break;
          }
          path = restored;
        }
        try {
          await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(path), {
            viewColumn: vscode.ViewColumn.One,
            preview: true,
          });
        } catch {
          await this.postNotification("error", "图片打开失败, 请刷新详情后重试");
        }
        break;
      }
      case "workbench/restore-image":
        if (
          typeof message.imageUri === "string" &&
          this.state.workbench.selected &&
          detailImages(this.state.workbench.selected).some(
            (image) => image.webviewUri === message.imageUri,
          )
        )
          await this.restoreDetailImages(false);
        break;
      case "workbench/previous-item":
        await this.selectAdjacentItem(-1);
        break;
      case "workbench/next-item":
        await this.selectAdjacentItem(1);
        break;
      case "workbench/ignore-reminder":
        if (this.state.workbench.memberView) break;
        await this.reminders.ignore(`${message.kind}:${message.id}`);
        if (
          this.state.workbench.selected?.kind === message.kind &&
          this.state.workbench.selected.id === message.id
        ) {
          this.state.workbench.selected.reminderIgnored = true;
        }
        await this.postState();
        break;
      case "workbench/restore-reminder":
        if (this.state.workbench.memberView) break;
        await this.reminders.restore(`${message.kind}:${message.id}`);
        if (
          this.state.workbench.selected?.kind === message.kind &&
          this.state.workbench.selected.id === message.id
        ) {
          this.state.workbench.selected.reminderIgnored = false;
        }
        await this.postState();
        break;
      case "workbench/open-item":
        await this.openItem(message.url);
        break;
      case "workbench/copy-reference":
        await this.copyReference(message.kind, message.id);
        break;
      case "workbench/copy-link":
        await this.copyItem("link", message.kind, message.id);
        break;
      case "workbench/copy-summary":
        await this.copyItem("summary", message.kind, message.id);
        break;
      case "workbench/copy-agent":
        await this.copyItem("agent", message.kind, message.id);
        break;
      case "workbench/submit-action":
        await this.actions.submit(message.payload);
        break;
    }
  }

  private async refreshWorkItems(
    force = false,
    background = false,
    reuseAssignmentsSince?: number,
  ): Promise<
    { tasks: WorkItemListItem[]; bugs: WorkItemListItem[]; updatedAt: string } | undefined
  > {
    if (this.disposed) return;
    const profile = this.state.connection.profile;
    if (!background) {
      this.state.workbench.loading = true;
      this.state.workbench.error = undefined;
      await this.postState();
    } else {
      this.state.workbench.refreshing = true;
      // Only a cached list shows the refresh; a fresh one needs no extra publish.
      if (this.state.workbench.cached) await this.postState();
    }
    try {
      const { live, ...result } = await this.service.refresh(force, reuseAssignmentsSince);
      if (this.disposed || this.state.connection.profile !== profile) return;
      this.state.workbench = {
        ...this.state.workbench,
        ...result,
        loading: background ? this.state.workbench.loading : false,
        refreshing: false,
        cached: false,
        error: background ? this.state.workbench.error : undefined,
        lastUpdatedAt: result.updatedAt,
      };
      apiLog(
        "ZenTao API",
        "info",
        `[list refresh] applied tasks=${result.tasks.length}, bugs=${result.bugs.length}`,
      );
      // Browse and write guards use connection identity to detect a session change.
      this.state.connection.status = "ready";
      this.state.connection.offline = false;
      // A recent disk cache can be returned without a live read. It must not seed or erase a baseline.
      if (live)
        await this.newAssignments.observe(profile, [...result.tasks, ...result.bugs]).catch(() => {
          apiLog("ZenTao API", "error", "New assignment baseline could not be saved");
        });
      await this.reminders.updateItems([...result.tasks, ...result.bugs], result.updatedAt);
      this.updateReminderPresentation({
        ...this.reminders.summarize([...result.tasks, ...result.bugs]),
        updatedAt: result.updatedAt,
        cached: false,
      });
      await this.postState();
      return result;
    } catch (error) {
      if (this.disposed || this.state.connection.profile !== profile) return;
      if (this.service.isAuthenticationError(error)) {
        apiLog("ZenTao API", "error", "[list refresh] failed: authentication");
        await this.connection.handleError(error, this.state.connection.profile);
        return;
      }
      const cache = this.service.cached(this.state.connection.profile);
      apiLog(
        "ZenTao API",
        "error",
        `[list refresh] failed, fallback=${cache ? "cache" : "existing-view"}`,
      );
      this.state.workbench = {
        ...this.state.workbench,
        ...(cache
          ? {
              tasks: cache.tasks,
              bugs: cache.bugs,
              lastUpdatedAt: cache.updatedAt,
            }
          : {}),
        loading: false,
        refreshing: false,
        cached: Boolean(cache),
        error: this.service.safeError(error),
      };
      this.state.connection.offline = this.service.isOfflineError(error);
      // A malformed list does not invalidate an authenticated detail or its write routes. Any
      // other failure (network, permission, HTTP) still marks the connection failed.
      if (!this.service.isMalformedResponse(error)) {
        this.state.connection.status = "connection-error";
        if (this.state.connection.offline) this.markOffline();
      }
      if (cache) {
        this.updateReminderPresentation({
          ...this.reminders.summarize([...cache.tasks, ...cache.bugs]),
          updatedAt: cache.updatedAt,
          cached: true,
        });
      }
    }
    await this.postState();
    return undefined;
  }

  private startCacheMaintenance(): void {
    if (this.cacheTimer || this.disposed) return;
    void this.cleanImageCache();
    this.cacheTimer = setInterval(() => void this.cleanImageCache(), 24 * 60 * 60_000);
    this.cacheTimer.unref();
  }

  private async cleanImageCache(clear = false): Promise<void> {
    try {
      this.protectDetailImages();
      this.state.workbench.imageCacheBytes = await this.service.cleanImages(clear);
      if (clear) await this.postNotification("success", "图片缓存已清理, 正在查看的图片已保留");
    } catch {
      apiLog("ZenTao API", "error", "Image cache cleanup failed; it will be retried later.");
      if (clear) await this.postNotification("error", "图片缓存清理失败, 请稍后重试");
    }
  }

  private protectDetailImages(): void {
    const details = [
      ...this.history,
      ...(this.state.workbench.selected ? [this.state.workbench.selected] : []),
    ];
    this.service.protectImages(
      details.flatMap((detail) =>
        detail.images.flatMap((image) => (image.localPath ? [image.localPath] : [])),
      ),
    );
  }

  private async loadVisibleList(): Promise<void> {
    if (this.state.workbench.viewMode === "project") {
      await this.projects.load();
      return;
    }
    await this.browse.openVisibleList();
  }

  private loadBrowseItems(kind: WorkItemKind, background = false): Promise<void> {
    if (this.state.workbench.viewMode === "project") return this.projects.load(!background);
    return this.browse.load(kind, background);
  }

  private async refreshCurrentView(): Promise<void> {
    const { selected, activeKind, memberView } = this.state.workbench;
    const connection = this.state.connection;
    if (selected) {
      await this.selectItem(selected.kind, selected.id, false, true);
      return;
    }
    if (this.state.workbench.viewMode === "project") {
      if (this.state.connection === connection) await this.projects.load(true);
      return;
    }
    const startedAt = Date.now();
    await this.loadBrowseItems(activeKind);
    if (
      !memberView &&
      activeKind !== "story" &&
      this.state.connection === connection &&
      !this.state.workbench.memberView
    )
      await this.refreshWorkItems(true, false, startedAt);
  }

  /** The summary the hover was last built from, to rebuild it when update status changes. */
  private lastSummary?: ReminderSummary;

  private updateReminderPresentation(summary: ReminderSummary): void {
    if (this.disposed) return;
    if (this.view) {
      if (summary.reminderCount > 0) {
        this.view.badge = {
          value: summary.reminderCount,
          tooltip: `${summary.reminderCount} 个工作项需要处理`,
        };
      } else {
        // A recreated Extension Host view starts with no badge even when the
        // workbench retained an old activity. Force an RPC before clearing it;
        // assigning undefined alone can be deduplicated by the host setter.
        this.view.badge = { value: 0, tooltip: "当前没有需要处理的工作项" };
        this.view.badge = undefined;
      }
    }
    const details = [
      summary.overdueCount ? `${summary.overdueCount} 个逾期` : "",
      summary.dueTodayCount ? `${summary.dueTodayCount} 个今天截止` : "",
      summary.notStartedCount ? `${summary.notStartedCount} 个应开始未开始` : "",
      summary.dueSoonCount ? `${summary.dueSoonCount} 个即将到期` : "",
      summary.inProgressCount ? `${summary.inProgressCount} 个进行中` : "",
    ].filter(Boolean);
    this.statusBar.text = `$(bell) ZenTao${details.length ? `: ${details.join(" · ")}` : ""}`;
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.isTrusted = { enabledCommands: [...STATUS_BAR_COMMANDS] };
    tooltip.appendMarkdown(
      `### $(bell) ZenTao${details.length ? `: ${details.join(" · ")}` : ""}\n\n`,
    );
    tooltip.appendMarkdown(
      `${summary.cached ? "缓存数据" : "最新数据"}, 更新于 ${new Date(summary.updatedAt).toLocaleString()}\n\n`,
    );
    const items = this.reminders.attentionItems;
    if (items.length === 0) {
      tooltip.appendMarkdown("当前没有需要关注的工作项.\n\n");
    } else {
      tooltip.appendMarkdown("---\n\n");
      for (const item of items) {
        const label = `${item.kind === "bug" ? "Bug" : "任务"} #${item.id} ${escapeMarkdown(item.title)}`;
        tooltip.appendMarkdown(
          `${attentionIcon(item)} [${label}](${commandUri("zentao.showAttentionItem", [{ kind: item.kind, id: item.id }])})  \n`,
        );
        tooltip.appendMarkdown(
          `${escapeMarkdown(attentionLabel(item))} · ${escapeMarkdown(item.assignee || "未分配")} · ${escapeMarkdown(attentionAction(item))}\n\n`,
        );
      }
    }
    // Marketplace builds have no internal feed and VS Code updates them, so no update links there.
    const newer = updateStatus.available;
    if (newer)
      tooltip.appendMarkdown(
        `$(arrow-circle-up) [插件有新版本 ${escapeMarkdown(newer)}, 点击升级](${commandUri("devToolkit.checkForUpdates", [{ source: "hover" }])})\n\n`,
      );
    tooltip.appendMarkdown(`[$(refresh) 刷新](${commandUri("zentao.refresh", ["attention"])})`);
    if (updateStatus.hasFeed && !newer)
      tooltip.appendMarkdown(
        ` · [$(cloud-download) 检查插件升级](${commandUri("devToolkit.checkForUpdates", [{ source: "hover" }])})`,
      );
    this.lastSummary = summary;
    this.statusBar.tooltip = tooltip;
    this.statusBar.show();
  }

  /**
   * Assignee choices for the selected Bug's assign form: the list ZenTao's own
   * assign dialog offers, falling back to the member directory. Search text is
   * computed here so the Webview filters by pinyin without bundling it.
   */
  private async loadAssignees(id: number, kind: "bug" | "task" = "bug"): Promise<void> {
    const { connection, workbench } = this.state;
    const selected = workbench.selected;
    if (
      connection.status !== "ready" ||
      selected?.kind !== kind ||
      selected.id !== id ||
      selected.offline
    )
      return;
    const current = workbench.assignees;
    if (assigneeListMatches(current, kind, id) && (current?.loading || current?.members.length))
      return;
    const list: AssigneeList = { bugId: id, itemId: id, kind, loading: true, members: [] };
    workbench.assignees = list;
    await this.postState();
    let users: Array<{ account: string; displayName: string }> = [];
    let failure: unknown;
    try {
      users =
        kind === "task"
          ? await this.service.taskAssignees(id)
          : await this.service.bugAssignees(id);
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
    if (
      this.disposed ||
      this.state.connection !== connection ||
      this.state.workbench.assignees !== list
    )
      return;
    list.loading = false;
    list.members = users.map(({ account, displayName }) => ({
      account,
      displayName,
      search: memberSearchText(displayName, account),
    }));
    if (!list.members.length)
      list.error = failure
        ? `无法读取可指派的成员. ${this.service.safeError(failure)}`
        : "禅道没有返回可指派的成员";
    await this.postState();
  }

  private async loadResolveBuilds(id: number): Promise<void> {
    const { connection, workbench } = this.state;
    const selected = workbench.selected;
    if (
      connection.status !== "ready" ||
      selected?.kind !== "bug" ||
      selected.id !== id ||
      selected.offline
    )
      return;
    const current = workbench.resolveBuilds;
    if (current?.bugId === id && (current.loading || current.builds.length)) return;
    const list: ResolveBuildList = { bugId: id, loading: true, builds: [] };
    workbench.resolveBuilds = list;
    await this.postState();
    try {
      const builds = await this.service.bugResolveBuilds(id);
      if (
        this.disposed ||
        this.state.connection !== connection ||
        this.state.workbench.resolveBuilds !== list
      )
        return;
      list.loading = false;
      list.builds = builds;
    } catch (error) {
      if (
        this.disposed ||
        this.state.connection !== connection ||
        this.state.workbench.resolveBuilds !== list
      )
        return;
      list.loading = false;
      list.builds = [{ value: "trunk", label: "主干 (trunk)" }];
      list.error = `无法读取解决版本, 可手动输入或选择主干. ${this.service.safeError(error)}`;
    }
    await this.postState();
  }

  private async downloadAttachment(id: number, url: string): Promise<void> {
    const { connection, workbench } = this.state;
    const attachment = workbench.selected?.attachments?.find(
      (file) => file.id === id && file.url === url,
    );
    if (!attachment || connection.status !== "ready") return;
    const safeName = sanitizeAttachmentFilename(attachment.name);
    const defaultDir =
      this.context.globalState.get<string>(LAST_EXPORT_FOLDER_KEY) ??
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const targetUri = await vscode.window.showSaveDialog({
      defaultUri: defaultDir
        ? vscode.Uri.file(join(defaultDir, safeName))
        : vscode.Uri.file(safeName),
      saveLabel: "保存附件",
      title: `下载附件: ${attachment.name}`,
    });
    if (!targetUri || this.disposed) return;
    try {
      const { bytes } = await this.service.downloadAttachment(attachment.url);
      if (this.disposed) return;
      await vscode.workspace.fs.writeFile(targetUri, bytes);
      await this.postNotification("success", `附件已保存: ${basename(targetUri.fsPath)}`);
    } catch (error) {
      if (!this.disposed) {
        await this.postNotification("error", `附件下载失败: ${this.service.safeError(error)}`);
      }
    }
  }

  /**
   * After a quiet reconnect: reload the open detail (its offline snapshot is
   * replaced), refresh the visible list in the background and run the
   * reminder refresh, which also updates the personal lists and status bar.
   */
  private async resumeView(): Promise<void> {
    this.browse.resetBackoff();
    const { selected, activeKind } = this.state.workbench;
    // The snapshot on screen is about to be replaced; mark it loading before the
    // list load publishes so the cache badge does not flash in between.
    if (selected) this.state.workbench.loading = true;
    const list =
      this.state.workbench.viewMode === "project"
        ? this.projects.load(true)
        : this.loadBrowseItems(activeKind, true);
    if (selected) await this.selectItem(selected.kind, selected.id, false, true);
    else await this.postState();
    await list;
    await this.reminders.refreshNow();
  }

  private markOffline() {
    const { workbench } = this.state;
    if (workbench.viewMode === "project") {
      workbench.memberView = undefined;
      workbench.browse = undefined;
      if (workbench.selected)
        workbench.selected = { ...workbench.selected, offline: true, availableActions: [] };
      return;
    }
    if (workbench.memberView) {
      this.detailRequest++;
      this.history = [];
      workbench.memberView = undefined;
      workbench.browse = undefined;
      workbench.selected = undefined;
      workbench.canGoBack = false;
    } else if (workbench.selected) {
      workbench.selected = { ...workbench.selected, offline: true, availableActions: [] };
    }
  }

  private async selectItem(
    kind: WorkItemKind,
    id: number,
    related = false,
    refresh = false,
    openById = false,
  ): Promise<{ error?: string } | undefined> {
    if (this.state.workbench.submitting) {
      apiLog("ZenTao API", "info", "[detail load] skipped: action submitting");
      return;
    }
    const request = ++this.detailRequest;
    apiLog(
      "ZenTao API",
      "info",
      `[detail load ${request}] started ${kind}#${id}, refreshImages=${refresh}`,
    );
    const previous = this.state.workbench.selected;
    if (!openById && (previous?.kind !== kind || previous?.id !== id))
      this.state.workbench.detailError = undefined;
    const requested = this.state.workbench.requestedAction;
    const switchingAction = requested && (requested.kind !== kind || requested.id !== id);
    if (!openById && switchingAction) this.state.workbench.requestedAction = undefined;
    this.state.workbench.loading = true;
    this.state.workbench.submitting = false;
    await this.postState();
    let result: { error?: string } = {};
    try {
      // Keep the lookup popover mounted until the target has been resolved.
      if (
        !openById &&
        !this.state.workbench.memberView &&
        this.state.connection.status === "ready"
      ) {
        const cached = await this.service.cachedDetail(this.state.connection.profile, kind, id);
        if (this.disposed || request !== this.detailRequest) return;
        if (cached) {
          this.state.workbench.selected = this.detailForWebview(cached);
          await this.postState();
        }
      }
      const detail = await this.loadDetail(kind, id, refresh);
      if (this.disposed || request !== this.detailRequest) {
        apiLog("ZenTao API", "info", `[detail load ${request}] discarded: disposed or superseded`);
        return;
      }
      if (related && previous) this.history = [...this.history.slice(-19), previous];
      else if (!refresh) this.history = [];
      if (openById && switchingAction) this.state.workbench.requestedAction = undefined;
      this.state.workbench.selected = detail;
      if (
        !detail.offline &&
        this.state.connection.status === "connection-error" &&
        !this.state.connection.offline
      )
        this.state.connection.status = "ready";
      if (!this.state.workbench.memberView && !detail.offline) {
        try {
          await this.service.savePersonalDetail(this.state.connection.profile, detail);
        } catch {
          apiLog("ZenTao API", "error", "Detail could not be saved for offline use");
        }
      }
      if (this.disposed || request !== this.detailRequest) return;
      apiLog("ZenTao API", "info", `[detail load ${request}] applied`);
      this.state.workbench.canGoBack = this.history.length > 0;
      this.protectDetailImages();
      await this.cleanImageCache();
      if (this.disposed || request !== this.detailRequest) return;
      this.state.workbench.error = undefined;
      this.state.workbench.detailError = undefined;
      this.state.workbench.actionError = undefined;
      if (openById) {
        this.lastOpenedKind = kind;
        try {
          await this.context.globalState.update("zentao.lastOpenedKind", kind);
        } catch {
          apiLog("ZenTao API", "error", "Open-by-ID preference could not be saved");
        }
      }
    } catch (error) {
      if (this.disposed || request !== this.detailRequest) return;
      this.state.workbench.selected = previous;
      if (openById) {
        result = { error: this.openByIdError(kind, id, error) };
      } else {
        apiLog("ZenTao API", "error", `[detail load ${request}] failed, retained previous view`);
        this.state.workbench.error = this.service.safeError(error);
        this.state.workbench.detailError = this.state.workbench.error;
      }
    } finally {
      if (request === this.detailRequest) this.state.workbench.loading = false;
    }
    await this.postState();
    if (!this.disposed && request === this.detailRequest) return result;
  }

  private openByIdError(kind: WorkItemKind, id: number, error: unknown): string {
    const remote = error instanceof ZenTaoError ? error : undefined;
    const status = remote?.status;
    const offlineMiss = error instanceof Error && error.message === "offline-detail-unavailable";
    const type = remote?.code ?? (offlineMiss ? "offline_cache_miss" : "unexpected_error");
    apiLog(
      "ZenTao API",
      "error",
      `[open by ID] ${kind}#${id} failed: ${type}${status === undefined ? "" : `, HTTP ${status}`}`,
    );
    let reason = this.service.safeError(error).trim();
    if (status === 404) {
      reason = "工作项不存在或当前账号无权访问. 请核对类型和 ID";
    } else if (!reason || /^(error|fail(?:ed)?|禅道拒绝了本次操作)[.!]?$/i.test(reason)) {
      reason =
        remote?.code === "permission_error"
          ? "当前账号无权查看此工作项"
          : "禅道未提供具体原因. 请核对类型和 ID, 并确认当前账号有访问权限";
    } else if (remote?.body !== undefined) {
      reason = "禅道返回了无法读取的响应. 请重试, 或查看 ZenTao API 输出";
    }
    const label = kind === "task" ? "任务" : kind === "story" ? "需求" : "Bug";
    return `无法打开 ${label} #${id}. ${reason}`;
  }

  /**
   * Loads a detail and attaches view-specific data: the reminder ignore flag
   * and webview URIs for the images downloaded to globalStorage (the same
   * local files the Agent handoff references by path).
   */
  private async loadDetail(
    kind: WorkItemKind,
    id: number,
    refresh = false,
  ): Promise<WorkItemDetailView> {
    const { connection, workbench } = this.state;
    let detail: WorkItemDetailView;
    if (connection.offline) {
      const cached = !workbench.memberView
        ? await this.service.cachedDetail(connection.profile, kind, id)
        : undefined;
      if (!cached) throw new Error("offline-detail-unavailable");
      detail = cached;
    } else {
      try {
        detail = await this.service.detail(kind, id, refresh);
      } catch (error) {
        if (workbench.memberView || !this.service.isOfflineError(error)) throw error;
        const cached = await this.service.cachedDetail(connection.profile, kind, id);
        if (!cached) throw error;
        detail = cached;
      }
    }
    return this.detailForWebview(detail);
  }

  private detailForWebview(detail: WorkItemDetailView): WorkItemDetailView {
    const { kind, id } = detail;
    const webview = this.view?.webview;
    const imageVersion = `${Date.now()}-${++this.imageVersion}`;
    const toWebviewUri = (image: WorkItemImageView): WorkItemImageView =>
      image.localPath && webview
        ? {
            ...image,
            webviewUri: webview
              .asWebviewUri(
                vscode.Uri.file(image.localPath).with({
                  query: `v=${imageVersion}`,
                }),
              )
              .toString(),
          }
        : image;
    return {
      ...mapDetailImages(detail, toWebviewUri),
      reminderIgnored: this.reminders.isIgnored(`${kind}:${id}`),
    };
  }

  /**
   * Restores removed local copies behind the open detail's images. Another VS
   * Code window sharing the image folder, a manual cleanup or antivirus can
   * delete them while thumbnails still show. Download them again when online,
   * else reuse the offline snapshot's copies, then re-post the detail. Returns
   * old path to new path for what was restored.
   */
  private restoreDetailImages(force: boolean): Promise<Map<string, string>> {
    const detail = this.state.workbench.selected;
    if (!detail) return Promise.resolve(new Map());
    if (this.imageRestore?.detail === detail) return this.imageRestore.done;
    const done = this.restoreDetailImagesNow(detail, force).finally(() => {
      if (this.imageRestore?.detail === detail) this.imageRestore = undefined;
    });
    this.imageRestore = { detail, done };
    return done;
  }

  private async restoreDetailImagesNow(
    detail: WorkItemDetailView,
    force: boolean,
  ): Promise<Map<string, string>> {
    const tried = this.imageRestoreTried.get(detail) ?? new Set<string>();
    this.imageRestoreTried.set(detail, tried);
    const missing = new Map<string, WorkItemImageView>();
    for (const image of detailImages(detail)) {
      const path = image.localPath;
      if (!path || missing.has(path) || (!force && tried.has(path))) continue;
      if (!(await isFile(path))) missing.set(path, image);
    }
    const restored = new Map<string, string>();
    if (!missing.size) return restored;
    const { connection, workbench } = this.state;
    if (connection.status === "ready" && !connection.offline) {
      await Promise.all(
        [...missing].map(async ([path, image]) => {
          if (!image.source) return;
          try {
            restored.set(path, await this.service.restoreImage(image.source));
          } catch {
            /* Fall back to the offline snapshot below. */
          }
        }),
      );
    }
    if (restored.size < missing.size && !workbench.memberView) {
      const snapshot = await this.service
        .cachedDetail(connection.profile, detail.kind, detail.id)
        .catch(() => undefined);
      const copies = snapshot ? detailImages(snapshot) : [];
      const listed = detail.images;
      for (const [path, image] of missing) {
        if (restored.has(path)) continue;
        // Match by server URL; older snapshots lack it, so fall back to list position.
        const index = listed.findIndex((candidate) => candidate.localPath === path);
        const copy =
          (image.source && copies.find((candidate) => candidate.source === image.source)) ||
          (snapshot && snapshot.images.length === listed.length && index >= 0
            ? snapshot.images[index]
            : undefined);
        if (copy?.localPath && (await isFile(copy.localPath))) restored.set(path, copy.localPath);
      }
    }
    for (const path of missing.keys()) tried.add(path);
    if (!restored.size || this.disposed || this.state.workbench.selected !== detail)
      return restored;
    this.state.workbench.selected = this.detailForWebview(
      mapDetailImages(detail, (image) => {
        const path = image.localPath && restored.get(image.localPath);
        return path ? { ...image, localPath: path } : image;
      }),
    );
    this.protectDetailImages();
    await this.postState();
    return restored;
  }

  private async selectAdjacentItem(direction: -1 | 1): Promise<void> {
    const { workbench } = this.state;
    const { selected } = workbench;
    if (!selected) return;
    const items = navigationWorkItems(workbench, selected.kind);
    const index = items.findIndex((item) => item.id === selected.id);
    if (index < 0) return;
    const next = items[index + direction];
    if (next) await this.selectItem(next.kind, next.id);
  }
  private async showItem(kind: WorkItemKind, id: number): Promise<void> {
    const { workbench } = this.state;
    workbench.viewMode = "personal";
    if (workbench.memberView) {
      workbench.memberView = undefined;
      workbench.browse = undefined;
      workbench.selected = undefined;
    }
    workbench.activeKind = kind;
    this.view?.show(true);
    await this.selectItem(kind, id);
  }

  /** A Bug assigned to the signed-in account that can still be resolved. */
  async unresolvedAssignedBug(id: number): Promise<{ title: string } | undefined> {
    const { connection, workbench } = this.state;
    if (connection.status === "unconfigured") return undefined;
    const unresolved = (statusKey: string) => ["active", "reopened"].includes(statusKey);
    // The assigned list refreshes only while the panel is visible, so a Bug assigned since then
    // is missing from it. Read the Bug itself, and use the list only offline or on failure.
    if (connection.status === "ready" && !connection.offline) {
      try {
        const bug = await this.service.bugState(id);
        const mine =
          bug.assigneeAccount?.toLowerCase() === connection.profile.account.toLowerCase();
        return mine && unresolved(bug.statusKey) ? { title: bug.title } : undefined;
      } catch {
        // Fall back to the loaded list.
      }
    }
    const bug = workbench.bugs.find((item) => item.id === id);
    return bug && unresolved(bug.statusKey) ? { title: bug.title } : undefined;
  }

  /**
   * Shows a Bug, optionally with an action form opened and prefilled. The form is a draft:
   * nothing reaches ZenTao until the user submits it and confirms.
   */
  async openBug(id: number, form?: { action: "resolve-bug"; comment: string }): Promise<void> {
    if (this.disposed || this.state.connection.status === "unconfigured") return;
    await vscode.commands.executeCommand("zentao.workbench.focus");
    if (this.disposed) return;
    this.state.workbench.requestedAction = undefined;
    await this.showItem("bug", id);
    if (!form || this.disposed) return;
    this.state.workbench.requestedAction = { kind: "bug", id, ...form, seq: Date.now() };
    await this.postState();
  }

  private async openItem(url: string): Promise<void> {
    const { workbench } = this.state;
    if (
      workbench.selected?.editUrl !== url &&
      !workbench.selected?.attachments?.some((file) => file.url === url) &&
      ![...loadedWorkItems(workbench)].some((item) => item.url === url)
    )
      return;
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  private async copyItem(
    mode: "link" | "summary" | "agent",
    kind: WorkItemKind,
    id: number,
  ): Promise<void> {
    const selected = this.state.workbench.selected;
    let detail = selected?.kind === kind && selected.id === id ? selected : undefined;
    let item = detail ?? findLoadedWorkItem(this.state.workbench, kind, id);
    if (!item) return;
    if (mode === "agent" && !("description" in item)) {
      const profile = this.state.connection.profile;
      const member = this.state.workbench.memberView;
      try {
        detail = await this.loadDetail(kind, id);
        item = detail;
      } catch {
        /* Keep an explicitly labeled list snapshot. */
      }
      if (
        this.disposed ||
        this.state.connection.profile !== profile ||
        this.state.workbench.memberView !== member
      )
        return;
    }
    const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const template = vscode.workspace
      .getConfiguration("devToolkit.handoff")
      .get<string>("agentTemplate", "");
    let missing = 0;
    if (mode === "agent" && detail) {
      const profile = this.state.connection.profile;
      const member = this.state.workbench.memberView;
      const prepared = await this.service.prepareAgentImages(detail);
      if (
        this.disposed ||
        this.state.connection.profile !== profile ||
        this.state.workbench.memberView !== member
      )
        return;
      item = prepared.detail;
      missing = prepared.missing;
    }
    const text =
      mode === "link"
        ? formatWorkItemLink(item)
        : mode === "summary"
          ? formatMarkdownSummary(item)
          : formatAgentInstruction(item, workspacePath, template, missing);
    await vscode.env.clipboard.writeText(text);
    if (mode === "agent") this.rememberWorkItem(kind, id);
    await this.postNotification(
      "success",
      missing ? `已复制到剪贴板, ${missing} 张图片未能读取` : "已复制到剪贴板",
    );
  }

  /** When the lists missing from the offline cache were last requested for commit linking. */
  private commitCandidatesWarmedAt = 0;

  /**
   * Tasks and Bugs for linking a commit: the signed-in account's personal and
   * related lists as already loaded or cached, without waiting for the server.
   * Member browsing is someone else's data and is left out. Missing related
   * lists load in the background, at most every 30 minutes.
   */
  async commitWorkItemCandidates(): Promise<
    Awaited<ReturnType<CommitWorkItemSource["candidates"]>>
  > {
    const { connection, workbench } = this.state;
    if (connection.status === "unconfigured") return undefined;
    const profile = connection.profile;
    const merged = new Map<string, WorkItemListItem>();
    const add = (items: readonly WorkItemListItem[] | undefined) => {
      for (const item of items ?? []) {
        const key = `${item.kind}#${item.id}`;
        if (item.kind !== "story" && !merged.has(key)) merged.set(key, item);
      }
    };
    const own = workbench.memberView ? undefined : workbench.browse;
    add(own?.task?.items);
    add(own?.bug?.items);
    add(workbench.tasks);
    add(workbench.bugs);
    add(this.reminders.cachedItems);
    const kinds = ["task", "bug"] as const;
    const cached = await Promise.all(kinds.map((kind) => this.service.cachedBrowse(profile, kind)));
    for (const list of cached) add(list?.items);
    const missing = kinds.filter((kind, index) => !cached[index] && !own?.[kind]?.loaded);
    if (
      missing.length &&
      connection.status === "ready" &&
      Date.now() - this.commitCandidatesWarmedAt >= 30 * 60_000
    ) {
      this.commitCandidatesWarmedAt = Date.now();
      // Saves the related list to the offline cache for the next lookup.
      for (const kind of missing) void this.service.browseItems(kind).catch(() => undefined);
    }
    return {
      items: [...merged.values()].map((item) => ({
        kind: item.kind as CommitWorkItem["kind"],
        id: item.id,
        title: item.title,
        status: item.status,
        statusKey: item.statusKey,
        terminal: item.terminal,
      })),
      current: currentWorkItem(this.context.workspaceState, profile),
      recent: recentWorkItems(this.context.workspaceState, profile),
      incomplete: missing.length > 0,
    };
  }

  /** The user picked this item for a commit: preselect it next time. */
  rememberCommitWorkItem(item: CommitWorkItem): void {
    this.rememberWorkItem(item.kind, item.id);
  }

  /** Best effort: losing the record only means Source Control commits lack the ID. */
  private rememberWorkItem(kind: WorkItemKind, id: number): void {
    if (kind === "story") return;
    const profile = this.state.connection.profile;
    Promise.resolve()
      .then(() => rememberCurrentWorkItem(this.context.workspaceState, profile, { kind, id }))
      .catch(() => apiLog("ZenTao API", "error", "Current work item could not be saved"));
  }

  private async copyReference(kind: WorkItemKind, id: number): Promise<void> {
    if (!findLoadedWorkItem(this.state.workbench, kind, id)) return;
    await vscode.env.clipboard.writeText(`${kind}#${id}`);
    await this.postNotification("success", "已复制工作项标识");
  }

  private async refreshAfterWrite(
    payload: Extract<WebviewToExtensionMessage, { type: "workbench/submit-action" }>["payload"],
    isCurrent: () => boolean,
  ): Promise<void> {
    if (payload.action === "start-task") this.rememberWorkItem(payload.kind, payload.id);
    const result =
      payload.kind === "story"
        ? { updatedAt: this.state.workbench.lastUpdatedAt ?? new Date().toISOString() }
        : await this.service.refresh();
    if (!isCurrent()) return;
    const selected = await this.loadDetail(payload.kind, payload.id);
    if (!isCurrent()) return;
    Object.assign(this.state.workbench, result, {
      selected,
      cached: false,
      error: undefined,
      lastUpdatedAt: result.updatedAt,
    });
    this.protectDetailImages();
    await this.cleanImageCache();
    await this.loadBrowseItems(payload.kind);
  }

  private async postNotification(
    level: "info" | "success" | "error",
    message: string,
  ): Promise<void> {
    if (this.disposed) return;
    if (!this.view) {
      if (level === "error") await vscode.window.showErrorMessage(message);
      else await vscode.window.showInformationMessage(message);
      return;
    }
    this.channel.post({ type: "notification", level, message });
  }

  private async postState(): Promise<void> {
    if (this.disposed) return;
    this.state.actionDraftsAvailable = Boolean(this.actionDrafts);
    this.state.lastOpenedKind = this.lastOpenedKind;
    this.state.listRefreshMinutes = this.listRefreshMinutes();
    const handoff = vscode.workspace.getConfiguration("devToolkit.handoff");
    this.state.handoffSettings = {
      includeComments: handoff.get("includeComments", true),
      agentTemplate: handoff.get<string>("agentTemplate", "") || DEFAULT_AGENT_TEMPLATE,
      defaultAgentTemplate: DEFAULT_AGENT_TEMPLATE,
    };
    this.state.workbench.offlinePrefetch = vscode.workspace
      .getConfiguration("devToolkit.offline")
      .get("prefetch", true);
    this.state.workbench.commitMessageEnabled = vscode.workspace
      .getConfiguration("devToolkit.features")
      .get("commitMessage", true);
    this.updateContextKeys();
    const message: ExtensionToWebviewMessage = {
      type: "state/update",
      state: this.state,
    };
    this.channel.post(message);
    for (const webview of this.settingsViews) void webview.postMessage(message);
  }

  private postTheme(kind: ThemeKindName): void {
    this.channel.post(WebviewChannel.themeMessage(kind));
  }
}

function attentionIcon(item: WorkItemListItem): string {
  if (item.dueState === "overdue") return "$(error)";
  if (item.dueState === "today") return "$(flame)";
  if (item.dueState === "soon") return "$(warning)";
  return "$(play-circle)";
}

function attentionAction(item: WorkItemListItem): string {
  if (item.dueState === "today")
    return item.kind === "task" ? "今天需完成或更新状态" : "今天需解决或跟进";
  if (item.dueState === "overdue")
    return item.kind === "task" ? "请完成或更新计划" : "请解决或更新处理状态";
  if (item.dueState === "soon") return "临近截止, 请安排处理";
  if (isPendingStart(item)) return "预计开始时间已到";
  return item.kind === "task" ? "正在执行" : "等待解决或跟进";
}

function attentionLabel(item: WorkItemListItem): string {
  if (item.dueState === "overdue") return "已逾期";
  if (item.dueState === "today") return "今天截止";
  if (item.dueState === "soon") return "即将到期";
  if (isPendingStart(item)) return "应开始未开始";
  return "进行中";
}

function isPendingStart(item: WorkItemListItem): boolean {
  return (
    item.kind !== "story" &&
    isNotStarted({
      kind: item.kind,
      status: item.statusKey,
      terminal: item.terminal,
      startDate: item.startDate,
    })
  );
}

function commandUri(
  command: (typeof STATUS_BAR_COMMANDS)[number],
  arguments_: unknown[] = [],
): string {
  const query = arguments_.length > 0 ? `?${encodeURIComponent(JSON.stringify(arguments_))}` : "";
  return `command:${command}${query}`;
}

function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_{}[\]()<>#+.!|~-]/g, "\\$&").replace(/[\r\n]+/g, " ");
}

function isAttentionItemArgument(
  value: unknown,
): value is { kind: WorkItemListItem["kind"]; id: number } {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { kind?: unknown; id?: unknown };
  return (
    (candidate.kind === "task" || candidate.kind === "bug") &&
    typeof candidate.id === "number" &&
    Number.isSafeInteger(candidate.id) &&
    candidate.id > 0
  );
}
