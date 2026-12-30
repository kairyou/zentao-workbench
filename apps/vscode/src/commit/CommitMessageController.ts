import { createHash } from "node:crypto";
import { commitCliAdapter } from "@zentao-workbench/workbench/commit-cli-registry";
import { parseCommitSettings } from "@zentao-workbench/workbench/commit-generation";
import { inputKilobytes, prepareCommitInput } from "@zentao-workbench/workbench/commit-input";
import { validateCommitOutput } from "@zentao-workbench/workbench/commit-output";
import {
  type CommitWorkItem,
  DEFAULT_COMMIT_PROMPT,
  DEFAULT_WORK_ITEM_PROMPT,
  parseCommitWorkItem,
  validCommitTitle,
  validPrompt,
} from "@zentao-workbench/workbench/commit-prompt";
import {
  arrangeCandidates,
  CANDIDATE_GROUP_LABELS,
  type CommitWorkItemSource,
  explicitWorkItem,
  isOnlyReference,
  referenceBeforeCursor,
  sameItem,
  typedReference,
  WORK_ITEM_SOURCE_LABELS,
  type WorkItemSource,
} from "@zentao-workbench/workbench/commit-work-items";
import * as vscode from "vscode";
import { apiLog } from "../diagnostics";
import { gatewayFetch, NETWORK_SETTING } from "../network";
import {
  type GatewayConfig,
  generateMessage,
  normalizeBaseUrl,
  RetryableCommitMessageError,
} from "./gateway";
import { type CommitRepository, generateIntoInput, readStagedDiff, selectRepository } from "./git";
import { type SettingsBridge, SettingsPanel } from "./SettingsPanel";

const SECTION = "devToolkit.commitMessage";
const enabled = () =>
  vscode.workspace.getConfiguration("devToolkit.features").get<boolean>("commitMessage", true);
const PROMPT_URI = vscode.Uri.parse("dev-toolkit-commit-prompt:/Generate-Commit-Message.md");
/** Repositories whose user chose "此仓库不再询问" in the work item picker, by root URI. */
const NO_PICKER_REPOS_KEY = `${SECTION}.noWorkItemPickerRepositories`;

/** A commit's work item link: an item with its source, or `null` when the user chose none. */
type WorkItemLink = { item: CommitWorkItem; source: WorkItemSource } | null;
type GenerationTarget =
  | { source: "api"; config: GatewayConfig }
  | { source: "cli"; agent: string; model: string };
type PickerEntry = vscode.QuickPickItem & { item?: CommitWorkItem; action?: "none" | "never" };
interface GitApi {
  git: { path: string };
  repositories: CommitRepository[];
}
interface GitExtension {
  enabled: boolean;
  getAPI(version: 1): GitApi;
}

export function secretName(baseUrl: string): string {
  return `${SECTION}.key.${createHash("sha256").update(normalizeBaseUrl(baseUrl)).digest("hex")}`;
}

// Notifications resolve only when the user closes them, so never await one without actions:
// callers such as the work item detail button keep their loading state until the command returns.
function notifyError(error: unknown) {
  void vscode.window.showErrorMessage(error instanceof Error ? error.message : "提交信息操作失败");
}

function configuration() {
  return vscode.workspace.getConfiguration(SECTION);
}
function currentPrompt(): string {
  return configuration().get<string>("prompt", "").trim() || DEFAULT_COMMIT_PROMPT;
}

class PromptFileSystem implements vscode.FileSystemProvider {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;
  private modified = Date.now();
  watch() {
    return new vscode.Disposable(() => undefined);
  }
  stat() {
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: this.modified,
      size: Buffer.byteLength(currentPrompt()),
    };
  }
  readFile() {
    return Buffer.from(currentPrompt(), "utf8");
  }
  readDirectory(): [string, vscode.FileType][] {
    return [];
  }
  createDirectory(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  delete(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  rename(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  async writeFile(_uri: vscode.Uri, content: Uint8Array) {
    const text = Buffer.from(content).toString("utf8");
    if (!validPrompt(text))
      throw vscode.FileSystemError.Unavailable("Prompt 不能为空且不能超过 32 KB");
    await configuration().update("prompt", text, vscode.ConfigurationTarget.Global);
    this.refresh();
  }
  refresh() {
    this.modified = Date.now();
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri: PROMPT_URI }]);
  }
  dispose() {
    this.changed.dispose();
  }
}

export class CommitMessageController implements vscode.Disposable {
  private readonly pending = new Map<string, AbortController>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly promptFile = new PromptFileSystem();
  private revision = 0;
  private disposed = false;
  private readonly settings: SettingsPanel;

  constructor(
    private readonly context: vscode.ExtensionContext,
    settingsBridge?: SettingsBridge,
    private readonly workItems?: CommitWorkItemSource,
  ) {
    void this.updateRunningContext();
    void vscode.commands.executeCommand(
      "setContext",
      "devToolkit.commitMessage.remoteRepository",
      this.remoteRepository(),
    );
    this.settings = new SettingsPanel(context, secretName, settingsBridge);
    const command = (name: string, handler: (...args: unknown[]) => Promise<unknown>) =>
      vscode.commands.registerCommand(`${SECTION}.${name}`, async (...args: unknown[]) => {
        if (!enabled()) {
          void vscode.window.showInformationMessage(
            "Commit Message 功能已关闭, 可在 ZenTao Workbench 设置中开启",
          );
          return;
        }
        try {
          await handler(...args);
        } catch (error) {
          notifyError(error);
        }
      });
    this.disposables.push(
      this.settings,
      vscode.commands.registerCommand("devToolkit.settings", () =>
        this.settings.open("connection"),
      ),
      this.promptFile,
      vscode.workspace.registerFileSystemProvider(PROMPT_URI.scheme, this.promptFile, {
        isCaseSensitive: true,
      }),
      command("generate", (target) => this.generate(target)),
      command("generateForWorkItem", (item) => this.generate(undefined, parseCommitWorkItem(item))),
      command("resetWorkItemPicker", () => this.resetWorkItemPicker()),
      // Runs after a "#" completion is accepted; not a palette command.
      vscode.commands.registerCommand(`${SECTION}.useWorkItem`, async (item: unknown) => {
        try {
          await this.workItems?.remember(parseCommitWorkItem(item));
        } catch {
          // Remembering only changes the next preselection.
        }
      }),
      vscode.languages.registerCompletionItemProvider(
        { language: "scminput" },
        {
          provideCompletionItems: (document, position) =>
            this.completeReference(document, position),
        },
        "#",
      ),
      command("stop", (target) => this.stop(target)),
      command("configure", () => this.configure()),
      command("setApiKey", () => this.setApiKey()),
      command("clearApiKey", () => this.clearApiKey()),
      command("editPrompt", async () =>
        vscode.window.showTextDocument(await vscode.workspace.openTextDocument(PROMPT_URI)),
      ),
      command("resetPrompt", () => this.resetPrompt()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration(SECTION) ||
          event.affectsConfiguration(NETWORK_SETTING) ||
          event.affectsConfiguration("devToolkit.features.commitMessage")
        ) {
          this.invalidate();
          this.promptFile.refresh();
        }
      }),
      context.secrets.onDidChange((event) => {
        if (event.key.startsWith(`${SECTION}.key.`)) this.invalidate();
      }),
    );
  }
  private invalidate() {
    this.revision++;
    for (const pending of this.pending.values()) pending.abort();
  }
  /**
   * A remote window whose extension host is this machine: the plugin prefers the remote side
   * and runs there once installed there; until then the repository is out of reach.
   */
  private remoteRepository(): boolean {
    return Boolean(
      vscode.env?.remoteName && this.context.extension?.extensionKind === vscode.ExtensionKind?.UI,
    );
  }
  private updateRunningContext() {
    return vscode.commands.executeCommand(
      "setContext",
      "devToolkit.commitMessage.runningRepositories",
      [...this.pending.keys()],
    );
  }
  async stop(target?: unknown) {
    const root =
      target && typeof target === "object" && "rootUri" in target ? target.rootUri : target;
    if (root instanceof vscode.Uri) {
      this.pending.get(root.toString())?.abort();
      return;
    }
    if (target !== undefined) throw new Error("找不到此 SCM 对应的 Git 仓库");
    const ids = [...this.pending.keys()];
    const id =
      ids.length === 1
        ? ids[0]
        : await vscode.window.showQuickPick(ids, { title: "Stop Generating Commit Message" });
    if (id) this.pending.get(id)?.abort();
  }
  dispose() {
    this.disposed = true;
    this.invalidate();
    this.pending.clear();
    void this.updateRunningContext();
    for (const disposable of this.disposables) disposable.dispose();
  }

  private gateway(): GatewayConfig {
    const config = configuration();
    return {
      baseUrl: normalizeBaseUrl(config.get<string>("baseUrl", "")),
      model: config.get<string>("model", ""),
      protocol: config.get<GatewayConfig["protocol"]>("protocol", "chat-completions"),
      modelField: config.get<GatewayConfig["modelField"]>("modelField", "id"),
    };
  }
  private generationTarget(): GenerationTarget {
    const config = configuration();
    const source = config.get<string>("source", "api");
    if (source === "api") return { source, config: this.gateway() };
    if (source !== "cli") throw new Error("请选择模型 API 或 Agent CLI");
    const settings = parseCommitSettings({
      source,
      agent: config.get("agent", "codex"),
      model: config.get("agentModel", ""),
    });
    return { source, agent: settings.agent, model: settings.model };
  }
  async configure() {
    await this.settings.open();
    return false;
  }
  get settingsHtml(): string | undefined {
    return this.settings.webviewHtml;
  }
  async setApiKey() {
    const baseUrl = this.gateway().baseUrl;
    const name = secretName(baseUrl);
    const exists = Boolean(await this.context.secrets.get(name));
    const key = await vscode.window.showInputBox({
      title: "Commit Message API Key",
      password: true,
      ignoreFocusOut: true,
      prompt: `${baseUrl}${exists ? " (已保存 Key, 留空保留)" : ""}`,
      validateInput: (value) => (/[\r\n]/.test(value) ? "Key 不能包含换行" : undefined),
    });
    if (key === undefined || !key.trim()) return;
    await this.context.secrets.store(name, key.trim());
    await vscode.window.showInformationMessage("Commit Message API Key 已保存");
  }
  async clearApiKey() {
    const name = secretName(this.gateway().baseUrl);
    if (
      (await vscode.window.showWarningMessage(
        "删除当前提交信息网关的 API Key?",
        { modal: true },
        "删除",
      )) !== "删除"
    )
      return;
    await this.context.secrets.delete(name);
  }
  async resetPrompt() {
    if (
      vscode.workspace.textDocuments.some(
        (document) => document.uri.toString() === PROMPT_URI.toString() && document.isDirty,
      )
    ) {
      await vscode.window.showWarningMessage(
        "Prompt 编辑器有未保存改动, 请先保存或关闭后再恢复默认",
      );
      return;
    }
    if (
      (await vscode.window.showWarningMessage(
        "恢复默认中文提交生成 Prompt?",
        { modal: true },
        "恢复默认",
      )) !== "恢复默认"
    )
      return;
    await configuration().update("prompt", undefined, vscode.ConfigurationTarget.Global);
    this.promptFile.refresh();
  }
  /**
   * `workItem` comes from a detail. Without it the link is what the input or
   * branch names, else the user's choice in the picker. A retry passes the
   * earlier `link` so the user is not asked again.
   */
  async generate(target?: unknown, workItem?: CommitWorkItem, link?: WorkItemLink): Promise<void> {
    if (this.disposed || !enabled()) return;
    if (!vscode.workspace.isTrusted) throw new Error("请先信任此工作区再生成提交信息");
    if (this.remoteRepository())
      throw new Error(
        "插件在本机运行, 读不到远程仓库. 在远程窗口的扩展视图里把插件安装到远程 (从 VSIX 安装) 后即可生成",
      );
    const extension = vscode.extensions.getExtension<GitExtension>("vscode.git");
    if (!extension) throw new Error("请启用 VSCode 内置 Git 扩展");
    const gitExtension = await extension.activate();
    if (!gitExtension.enabled) throw new Error("请启用 VSCode 内置 Git 扩展");
    const api = gitExtension.getAPI(1);
    const root =
      target && typeof target === "object" && "rootUri" in target
        ? target.rootUri
        : target instanceof vscode.Uri
          ? target
          : undefined;
    const targetUri = root instanceof vscode.Uri ? root.toString() : undefined;
    if (target !== undefined && !targetUri) throw new Error("找不到此 SCM 对应的 Git 仓库");
    let repository = selectRepository(api.repositories, targetUri);
    if (!repository && target !== undefined) throw new Error("找不到此 SCM 对应的 Git 仓库");
    if (!repository) {
      if (!api.repositories.length) throw new Error("当前没有打开的 Git 仓库");
      const selected = await vscode.window.showQuickPick(
        api.repositories.map((repo) => ({ label: repo.rootUri.fsPath, repository: repo })),
        {
          title: workItem ? `生成提交: ${workItem.kind}#${workItem.id}` : "Generate Commit Message",
          placeHolder: "选择要生成提交信息的仓库",
        },
      );
      repository = selected?.repository;
    }
    if (!repository) return;
    const id = repository.rootUri.toString();
    if (!id.startsWith("file:")) throw new Error("提交生成目前仅支持本地 Git 仓库");
    const initialInput = repository.inputBox.value;
    // An explicit item needs no question; anything else is the user's choice, never a guess.
    let linked: WorkItemLink | undefined =
      link !== undefined
        ? link
        : workItem
          ? { item: workItem, source: "detail" }
          : explicitWorkItem(initialInput, repository.state?.HEAD?.name);
    if (this.pending.has(id)) {
      void vscode.window.showInformationMessage("此仓库正在生成提交信息");
      return;
    }
    let selected: GenerationTarget;
    try {
      selected = this.generationTarget();
    } catch {
      if (!(await this.configure())) return;
      selected = this.generationTarget();
    }
    let key = "";
    if (selected.source === "api") {
      key = (await this.context.secrets.get(secretName(selected.config.baseUrl))) ?? "";
      if (!selected.config.model.trim() || !key) {
        await this.configure();
        return;
      }
    }
    if (
      repository.inputBox.value.trim() &&
      !isOnlyReference(repository.inputBox.value) &&
      (await vscode.window.showWarningMessage(
        "生成结果将替换现有提交信息?",
        { modal: true },
        "生成并替换",
      )) !== "生成并替换"
    )
      return;
    if (linked === undefined) {
      const choice = await this.pickWorkItem(id);
      if (choice === undefined) return;
      linked = choice === "none" ? null : { item: choice, source: "picked" };
      if (linked) void this.workItems?.remember(linked.item).catch(() => undefined);
    }
    if (!enabled()) return;
    if (JSON.stringify(this.generationTarget()) !== JSON.stringify(selected))
      throw new Error("生成配置已变化, 请重新生成");
    if (repository.inputBox.value !== initialInput)
      throw new Error("提交输入框已被修改, 已保留你的内容");
    if (!vscode.workspace.isTrusted) throw new Error("请先信任此工作区再生成提交信息");
    const workItemRules = configuration().get<string>("workItemPrompt", "").trim();
    const prompt =
      currentPrompt() +
      (linked
        ? `\n${workItemRules || DEFAULT_WORK_ITEM_PROMPT}\n本次任务或 Bug 的上下文: 类型 ${linked.item.kind}, ID ${linked.item.id}.`
        : "");
    const builtinPrompt =
      !configuration().get<string>("prompt", "").trim() && (!linked || !workItemRules);
    apiLog(
      "Model API",
      "info",
      `[generation] source=${selected.source}, promptSource=${builtinPrompt ? "builtin" : "custom"}, promptCharacters=${[...prompt].length}`,
    );
    if (!validPrompt(prompt)) throw new Error("Prompt 不能为空且不能超过 32 KB");
    if (this.pending.has(id)) return;
    const abort = new AbortController();
    const revision = this.revision;
    this.pending.set(id, abort);
    const repo = repository;
    let generationError: RetryableCommitMessageError | undefined;
    try {
      await this.updateRunningContext();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: linked
            ? `生成提交: ${linked.item.kind}#${linked.item.id} (${WORK_ITEM_SOURCE_LABELS[linked.source]})`
            : "Generate Commit Message",
          cancellable: true,
        },
        async (progress, token) => {
          const cancellation = token.onCancellationRequested(() => abort.abort());
          if (token.isCancellationRequested) abort.abort();
          try {
            progress.report({ message: "读取暂存改动并生成" });
            await generateIntoInput(
              repo,
              () => readStagedDiff(api.git.path, repo.rootUri.fsPath, abort.signal),
              async (diff) => {
                const limitKb = inputKilobytes(configuration().get("maxInputKB"));
                const prepared = prepareCommitInput(diff, builtinPrompt, limitKb);
                apiLog(
                  "Model API",
                  "info",
                  `[input] files=${prepared.files}, sourceDiffBytes=${prepared.sourceBytes}, sentDiffBytes=${prepared.sentDiffBytes}, maxInputKB=${limitKb}, inputCharacters=${prepared.inputCharacters}, summarizedLockfiles=${prepared.summarizedLockfiles}, summarizedSources=${prepared.summarizedSources}, withheldSensitive=${prepared.withheldFiles}`,
                );
                if (prepared.withheldFiles)
                  progress.report({
                    message: `${prepared.withheldFiles} 个敏感文件 (密钥, 环境变量等) 只发送文件名和增删统计`,
                  });
                if (prepared.summarizedSources)
                  progress.report({
                    message: `超过最大输入 ${limitKb} KB, 已将 ${prepared.summarizedFiles} 个大文件精简为增删统计`,
                  });
                else if (prepared.summarizedLockfiles)
                  progress.report({
                    message: `已将 ${prepared.summarizedLockfiles} 个锁文件精简为统计, 源码保留完整`,
                  });
                const message = validateCommitOutput(
                  selected.source === "api"
                    ? await generateMessage(
                        selected.config,
                        key,
                        prompt,
                        prepared.input,
                        abort.signal,
                        gatewayFetch,
                      )
                    : await commitCliAdapter(selected.agent).generate(
                        selected.model,
                        `${prompt}\n${prepared.input}`,
                        repo.rootUri.fsPath,
                        abort.signal,
                      ),
                );
                if (builtinPrompt && !validCommitTitle(message)) {
                  apiLog(
                    "Model API",
                    "error",
                    `[title validation] expected=single-conventional-title, maxCharacters=74, actualCharacters=${[...message].length}`,
                  );
                  throw new RetryableCommitMessageError(
                    "模型未返回符合内置格式的单条提交标题 (Conventional Commits, 最多 74 字符), 本次未填入提交框. 请重新生成或检查模型配置.",
                  );
                }
                return message;
              },
              abort.signal,
              () =>
                this.revision === revision &&
                enabled() &&
                vscode.workspace.isTrusted &&
                api.repositories.some((current) => current.rootUri.toString() === id),
            );
          } finally {
            cancellation.dispose();
          }
        },
      );
      if (linked?.source === "detail") await vscode.commands.executeCommand("workbench.view.scm");
    } catch (error) {
      if (abort.signal.aborted) {
        void vscode.window.showInformationMessage("已取消生成提交信息");
        return;
      }
      if (error instanceof RetryableCommitMessageError) generationError = error;
      else throw error;
    } finally {
      this.pending.delete(id);
      await this.updateRunningContext();
    }
    if (generationError && !this.disposed)
      void this.offerRetry(generationError, repo.rootUri, workItem, linked);
  }
  private async offerRetry(
    error: RetryableCommitMessageError,
    root: CommitRepository["rootUri"],
    workItem: CommitWorkItem | undefined,
    link: WorkItemLink,
  ) {
    const action = await vscode.window.showWarningMessage(
      error.message,
      "重新生成",
      "模型配置",
      "查看 API 日志",
    );
    if (this.disposed) return;
    try {
      if (action === "重新生成") await this.generate(root, workItem, link);
      else if (action === "模型配置") await this.configure();
      else if (action === "查看 API 日志")
        await vscode.commands.executeCommand("devToolkit.showModelApiLog");
    } catch (retryError) {
      notifyError(retryError);
    }
  }

  /**
   * Asks which task or Bug the commit belongs to. Resolves to the item,
   * `"none"` to generate without one (also when there is nothing to offer or
   * asking is off), or `undefined` when the user dismissed the picker.
   */
  private async pickWorkItem(repositoryId: string): Promise<CommitWorkItem | "none" | undefined> {
    if (
      !this.workItems ||
      !configuration().get<boolean>("askWorkItem", true) ||
      this.context.globalState.get<string[]>(NO_PICKER_REPOS_KEY, []).includes(repositoryId)
    )
      return "none";
    const found = await this.workItems.candidates().catch(() => undefined);
    if (!found || (!found.items.length && !found.current && !found.recent?.length)) return "none";
    const { groups, preselect } = arrangeCandidates(found.items, found.current, found.recent);
    const none: PickerEntry = {
      label: "$(circle-slash) 不关联, 直接生成",
      alwaysShow: true,
      action: "none",
    };
    const entries: PickerEntry[] = [none];
    for (const { group, items } of groups) {
      entries.push({
        label: CANDIDATE_GROUP_LABELS[group],
        kind: vscode.QuickPickItemKind.Separator,
      });
      for (const item of items)
        entries.push({
          // Status before the title: VSCode cuts a long line at its end, and status must stay visible.
          label: `$(${item.kind === "bug" ? "bug" : "tasklist"}) ${item.kind}#${item.id}${item.status ? ` [${item.status}]` : ""}`,
          description: item.title,
          item,
        });
    }
    entries.push(
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      {
        label: "$(bell-slash) 此仓库不再询问",
        description: "以后直接生成, 仍可在输入框输入 # 关联",
        alwaysShow: true,
        action: "never",
      },
    );
    const picker = vscode.window.createQuickPick<PickerEntry>();
    picker.title = "生成提交: 选择关联的任务或 Bug";
    picker.placeholder = "输入 ID 或标题筛选, 不在列表中可直接输入 bug#123";
    picker.matchOnDescription = true;
    picker.items = entries;
    picker.activeItems = [
      (preselect && entries.find((entry) => entry.item && sameItem(entry.item, preselect))) || none,
    ];
    const choice = await new Promise<PickerEntry | undefined>((resolve) => {
      picker.onDidChangeValue((value) => {
        // An item missing from the cached lists, such as someone else's Bug, can be typed.
        const typed = typedReference(value);
        picker.items =
          typed && !entries.some((entry) => entry.item && sameItem(entry.item, typed))
            ? [
                {
                  label: `$(edit) 使用 ${typed.kind}#${typed.id}`,
                  alwaysShow: true,
                  item: typed,
                },
                ...entries,
              ]
            : entries;
      });
      picker.onDidAccept(() => {
        resolve(picker.selectedItems[0]);
        picker.hide();
      });
      picker.onDidHide(() => resolve(undefined));
      picker.show();
    }).finally(() => picker.dispose());
    if (!choice) return undefined;
    if (choice.item) return { kind: choice.item.kind, id: choice.item.id };
    if (choice.action === "never") {
      const repositories = this.context.globalState.get<string[]>(NO_PICKER_REPOS_KEY, []);
      await this.context.globalState.update(NO_PICKER_REPOS_KEY, [
        ...repositories.filter((value) => value !== repositoryId),
        repositoryId,
      ]);
      void vscode.window.showInformationMessage(
        '此仓库生成提交时不再询问关联, 可运行 "恢复提交关联询问" 命令恢复',
      );
    }
    return "none";
  }

  private async resetWorkItemPicker() {
    await this.context.globalState.update(NO_PICKER_REPOS_KEY, undefined);
    void vscode.window.showInformationMessage("已恢复所有仓库的提交关联询问");
  }

  /** `#` in the commit input offers the same tasks and Bugs as the picker. */
  private async completeReference(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.CompletionList | undefined> {
    if (this.disposed || !enabled() || !this.workItems) return undefined;
    const reference = referenceBeforeCursor(
      document.lineAt(position.line).text.slice(0, position.character),
    );
    if (!reference) return undefined;
    const found = await this.workItems.candidates().catch(() => undefined);
    if (!found) return undefined;
    const fits = (item: CommitWorkItem) => !reference.kind || item.kind === reference.kind;
    const { groups } = arrangeCandidates(
      found.items.filter(fits),
      found.current && fits(found.current) ? found.current : undefined,
      found.recent?.filter(fits),
    );
    const range = new vscode.Range(
      position.line,
      reference.start,
      position.line,
      position.character,
    );
    let order = 0;
    const items = groups.flatMap(({ group, items }) =>
      items.map((item) => {
        const text = `${item.kind}#${item.id}`;
        const completion = new vscode.CompletionItem(
          {
            label: text,
            // Status before the title, which VSCode cuts when it is long.
            detail: ` [${item.status || CANDIDATE_GROUP_LABELS[group]}]`,
            description: item.title || undefined,
          },
          vscode.CompletionItemKind.Reference,
        );
        completion.range = range;
        completion.insertText = `${text} `;
        // Matches what is typed from the "#": the ID or words of the title.
        completion.filterText = `${reference.kind ? item.kind : ""}#${item.id} ${item.title}`;
        completion.sortText = String(order++).padStart(4, "0");
        completion.command = {
          command: `${SECTION}.useWorkItem`,
          title: "",
          arguments: [{ kind: item.kind, id: item.id }],
        };
        return completion;
      }),
    );
    // Lists still loading: ask again on the next keystroke.
    return new vscode.CompletionList(items, found.incomplete);
  }
}
