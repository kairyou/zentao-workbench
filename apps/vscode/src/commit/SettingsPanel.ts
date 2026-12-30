import {
  createWebviewHtml,
  themeKindFromColorTheme,
} from "@zentao-workbench/vscode-core/extension";
import { commitCliChoices } from "@zentao-workbench/workbench/commit-cli-registry";
import { discoverCommitCatalog } from "@zentao-workbench/workbench/commit-discovery";
import { parseCommitSettings } from "@zentao-workbench/workbench/commit-generation";
import { inputKilobytes } from "@zentao-workbench/workbench/commit-input";
import {
  DEFAULT_COMMIT_PROMPT,
  DEFAULT_WORK_ITEM_PROMPT,
  validPrompt,
} from "@zentao-workbench/workbench/commit-prompt";
import * as vscode from "vscode";
import { MODEL_DETAILS_SETTING } from "../diagnostics";
import { gatewayFetch, NETWORK_SETTING } from "../network";
import { UPDATE_FEED } from "../UpdateController";
import { type GatewayConfig, generateMessage, normalizeBaseUrl } from "./gateway";
import { listModels, normalizeModelField } from "./models";

const section = "devToolkit.commitMessage";
export interface SettingsBridge {
  attach(webview: vscode.Webview): Promise<vscode.Disposable | undefined>;
  message(message: unknown): Promise<void>;
}
export class SettingsPanel implements vscode.Disposable {
  private generalAvailable = true;
  private selectedSection = "ai";
  private panel?: vscode.WebviewPanel;
  private abort?: AbortController;
  private busy = false;
  private revision = 0;
  private saving = false;
  private readonly subscriptions: vscode.Disposable[] = [];
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly secretName: (base: string) => string,
    private readonly bridge?: SettingsBridge,
  ) {
    this.subscriptions.push(
      vscode.window.onDidChangeActiveColorTheme((theme) => {
        void this.panel?.webview.postMessage({
          type: "theme/update",
          kind: themeKindFromColorTheme(theme),
        });
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(MODEL_DETAILS_SETTING)) {
          void this.panel?.webview.postMessage({
            type: "commit-settings/diagnostics",
            enabled: this.detailsEnabled(),
          });
        }
        if (
          event.affectsConfiguration(section) ||
          event.affectsConfiguration(NETWORK_SETTING) ||
          event.affectsConfiguration("devToolkit.features.commitMessage")
        ) {
          this.revision++;
          if (!this.saving) this.abort?.abort();
        }
      }),
    );
  }
  async open(section = "ai") {
    this.selectedSection = section;
    if (this.panel) {
      this.panel.reveal();
      await this.panel.webview.postMessage({ type: "settings/section", section });
      await this.bridge?.message({ type: "settings/ready" });
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "devToolkit.commitSettings",
      "ZenTao Workbench 设置",
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        enableFindWidget: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview")],
      },
    );
    this.panel = panel;
    let binding: vscode.Disposable | undefined;
    panel.onDidDispose(() => {
      binding?.dispose();
      this.abort?.abort();
      if (this.panel === panel) this.panel = undefined;
    });
    if (this.bridge) {
      binding = await this.bridge.attach(panel.webview);
      this.generalAvailable = Boolean(binding);
      if (this.panel !== panel) {
        binding?.dispose();
        return;
      }
    }
    panel.webview.onDidReceiveMessage((message: unknown) => void this.handle(panel, message));
    await this.assignHtml(panel);
  }
  /** Current document, for Extension Host regression tests. */
  get webviewHtml(): string | undefined {
    return this.panel?.webview.html;
  }
  private async assignHtml(panel: vscode.WebviewPanel) {
    const html = await createWebviewHtml(panel.webview, this.context.extensionUri, {
      resourceRoot: ["dist", "webview"],
      entry: { script: "main.js", style: "main.css" },
      devServerUrl: process.env.DEV_TOOLKIT_WEBVIEW_PORT
        ? `http://127.0.0.1:${process.env.DEV_TOOLKIT_WEBVIEW_PORT}`
        : undefined,
      themeKind: themeKindFromColorTheme(vscode.window.activeColorTheme),
      title: "ZenTao Workbench 设置",
      lang: "zh-CN",
    });
    if (this.panel === panel)
      panel.webview.html = html.replace(
        '<div id="root"',
        '<div data-page="commit-settings" id="root"',
      );
  }
  private async state() {
    const config = vscode.workspace.getConfiguration(section);
    const baseUrl = config.get<string>("baseUrl", "");
    let hasKey = false;
    try {
      hasKey = Boolean(await this.context.secrets.get(this.secretName(baseUrl)));
    } catch {
      /* Unconfigured URL. */
    }
    return {
      source: config.get("source", "api"),
      agent: config.get("agent", "codex"),
      agentModel: config.get("agentModel", ""),
      agents: commitCliChoices(),
      baseUrl,
      model: config.get("model", ""),
      protocol: config.get("protocol", "chat-completions"),
      modelField: config.get("modelField", "id"),
      maxInputKB: inputKilobytes(config.get("maxInputKB")),
      prompt: config.get<string>("prompt", "").trim() || DEFAULT_COMMIT_PROMPT,
      useDefaultPrompt: !config.get<string>("prompt", "").trim(),
      defaultPrompt: DEFAULT_COMMIT_PROMPT,
      workItemPrompt: config.get<string>("workItemPrompt", ""),
      defaultWorkItemPrompt: DEFAULT_WORK_ITEM_PROMPT,
      useDefaultWorkItemPrompt: !config.get<string>("workItemPrompt", "").trim(),
      hasKey,
      revision: this.revision,
      modelApiDetails: this.detailsEnabled(),
    };
  }
  private detailsEnabled(): boolean {
    return vscode.workspace
      .getConfiguration("devToolkit.diagnostics")
      .get("modelApiDetails", false);
  }
  private async savedKey(baseUrl: string): Promise<string | undefined> {
    try {
      return await this.context.secrets.get(this.secretName(baseUrl));
    } catch {
      return undefined;
    }
  }
  private async saveModelSettings(
    values: Record<string, unknown>,
    respond: (data: unknown) => PromiseLike<unknown>,
    key?: { baseUrl: string; value: string },
  ) {
    this.saving = true;
    try {
      if (key) await this.context.secrets.store(this.secretName(key.baseUrl), key.value);
      const settings = vscode.workspace.getConfiguration(section);
      for (const [name, value] of Object.entries(values))
        await settings.update(name, value, vscode.ConfigurationTarget.Global);
      await respond({ message: "模型配置已保存", saved: await this.state() });
    } catch {
      await respond({
        error: "模型配置未完整保存. 已同步配置版本, 草稿仍保留, 请检查设置文件是否可写后重试.",
        saved: await this.state(),
      });
    }
  }
  private async handle(panel: vscode.WebviewPanel, raw: unknown) {
    if (!raw || typeof raw !== "object" || !("type" in raw)) return;
    const message = raw as {
      type: unknown;
      id?: unknown;
      draft?: unknown;
      revision?: unknown;
      enabled?: unknown;
    };
    if (message.type === "webview/reload") {
      this.abort?.abort();
      await this.assignHtml(panel);
      return;
    }
    if (message.type === "settings/ready") {
      await panel.webview.postMessage({
        type: "settings/version",
        version: this.context.extension?.packageJSON.version ?? "",
        updatesEnabled: Boolean(UPDATE_FEED),
      });
      if (!this.generalAvailable) await panel.webview.postMessage({ type: "settings/unavailable" });
      await panel.webview.postMessage({ type: "settings/section", section: this.selectedSection });
      if (this.bridge) await this.bridge.message({ type: "settings/ready" });
      return;
    }
    if (message.type === "settings/check-updates") {
      await vscode.commands.executeCommand("devToolkit.checkForUpdates");
      return;
    }
    if (message.type === "webview/ready") {
      await panel.webview.postMessage({
        type: "theme/update",
        kind: themeKindFromColorTheme(vscode.window.activeColorTheme),
      });
      return;
    }
    if (
      typeof message.type === "string" &&
      [
        "connection/save",
        "connection/sign-out",
        "settings/list-refresh",
        "settings/sync",
        "settings/prefetch",
        "settings/clear-offline",
        "settings/handoff",
      ].includes(message.type)
    ) {
      await this.bridge?.message(raw);
      return;
    }
    if (message.type === "commit-settings/ready") {
      await panel.webview.postMessage({ type: "commit-settings/state", data: await this.state() });
      return;
    }
    if (message.type === "commit-settings/cancel") {
      this.abort?.abort();
      return;
    }
    if (
      ![
        "models",
        "cli-models",
        "verify",
        "save",
        "save-prompt",
        "set-diagnostics",
        "show-log",
      ].includes(String(message.type)) ||
      typeof message.id !== "number"
    )
      return;
    const respond = (data: unknown) =>
      panel.webview.postMessage({
        type: "commit-settings/result",
        id: message.id,
        ...(data as object),
      });
    if (this.busy) {
      await respond({ error: "另一个操作正在进行" });
      return;
    }
    this.busy = true;
    const abort = new AbortController();
    this.abort = abort;
    try {
      if (
        !vscode.workspace.isTrusted ||
        !vscode.workspace.getConfiguration("devToolkit.features").get("commitMessage", true)
      )
        throw new Error("请先信任工作区并启用 Commit Message 功能");
      if (message.type === "set-diagnostics") {
        if (typeof message.enabled !== "boolean") throw new Error("记录调用详情必须是开启或关闭");
        await vscode.workspace
          .getConfiguration("devToolkit.diagnostics")
          .update("modelApiDetails", message.enabled, vscode.ConfigurationTarget.Global);
        await respond({ modelApiDetails: this.detailsEnabled() });
        return;
      }
      if (message.type === "show-log") {
        await vscode.commands.executeCommand("devToolkit.showModelApiLog");
        await respond({});
        return;
      }
      const draft = message.draft as Record<string, unknown> | undefined;
      if (message.type === "save-prompt") {
        if (
          !draft ||
          typeof draft.useDefaultPrompt !== "boolean" ||
          (!draft.useDefaultPrompt &&
            (typeof draft.prompt !== "string" || !validPrompt(draft.prompt))) ||
          (draft.useDefaultWorkItemPrompt !== undefined &&
            typeof draft.useDefaultWorkItemPrompt !== "boolean") ||
          (draft.useDefaultWorkItemPrompt === false &&
            (typeof draft.workItemPrompt !== "string" || !validPrompt(draft.workItemPrompt))) ||
          (draft?.workItemPrompt !== undefined &&
            (typeof draft.workItemPrompt !== "string" ||
              (draft.workItemPrompt.trim() !== "" && !validPrompt(draft.workItemPrompt))))
        )
          throw new Error("自定义提示词不能为空且不能超过 32 KB");
        if (message.revision !== this.revision)
          throw new Error("配置已在其他位置修改, 请重新打开设置页");
        this.saving = true;
        let promptWritten = false;
        try {
          await vscode.workspace
            .getConfiguration(section)
            .update(
              "prompt",
              draft.useDefaultPrompt ? undefined : draft.prompt,
              vscode.ConfigurationTarget.Global,
            );
          promptWritten = true;
          if (typeof draft.workItemPrompt === "string" || draft.useDefaultWorkItemPrompt === true)
            await vscode.workspace
              .getConfiguration(section)
              .update(
                "workItemPrompt",
                draft.useDefaultWorkItemPrompt === true
                  ? undefined
                  : String(draft.workItemPrompt).trim() || undefined,
                vscode.ConfigurationTarget.Global,
              );
        } catch {
          await respond({
            error: promptWritten
              ? "通用规则已保存, 补充规则保存失败. 已同步实际配置, 未保存草稿仍保留, 请重试."
              : "生成规则保存失败, 请检查设置文件是否可写后重试.",
            saved: await this.state(),
          });
          return;
        }
        await respond({ message: "生成规则已保存", saved: await this.state() });
        return;
      }
      if (!draft || typeof draft !== "object") throw new Error("未收到模型配置, 请重新打开配置页");
      if (draft.source !== undefined && draft.source !== "api" && draft.source !== "cli")
        throw new Error("请选择模型 API 或 Agent CLI");
      // Older drafts keep the input limit; an explicit value must be valid for either source.
      if (draft.maxInputKB !== undefined && inputKilobytes(draft.maxInputKB) !== draft.maxInputKB)
        throw new Error("最大输入需要是 16 到 8192 之间的整数 (KB)");
      if (message.type === "cli-models" || (message.type === "save" && draft.source === "cli")) {
        const settings = parseCommitSettings({
          source: "cli",
          agent: draft.agent,
          model: draft.agentModel,
        });
        if (message.type === "cli-models") {
          if (
            vscode.env?.remoteName &&
            this.context.extension?.extensionKind === vscode.ExtensionKind?.UI
          )
            throw new Error("请先将插件安装到远程环境, 再检测对应的 Agent CLI");
          const directory = vscode.workspace.workspaceFolders?.find(
            (folder) => folder.uri.scheme === "file" || folder.uri.scheme === "vscode-remote",
          )?.uri.fsPath;
          await respond({
            catalog: await discoverCommitCatalog(settings.agent, directory, abort.signal),
          });
          return;
        }
        if (message.revision !== this.revision)
          throw new Error("配置已在其他位置修改, 请重新打开设置页");
        const config = vscode.workspace.getConfiguration(section);
        await this.saveModelSettings(
          {
            agent: settings.agent,
            agentModel: settings.model,
            ...(draft.maxInputKB !== undefined &&
            draft.maxInputKB !== inputKilobytes(config.get("maxInputKB"))
              ? { maxInputKB: draft.maxInputKB }
              : {}),
            source: "cli",
          },
          respond,
        );
        return;
      }
      const invalid = ["baseUrl", "model", "key", "protocol"].filter(
        (key) => typeof draft[key] !== "string",
      );
      if (invalid.length)
        throw new Error(`模型配置字段缺失或格式错误: ${invalid.join(", ")}. 请重新加载窗口后重试`);
      if (!["chat-completions", "responses", "anthropic"].includes(String(draft.protocol)))
        throw new Error("不支持的 API 协议, 请重新选择");
      const config: GatewayConfig = {
        baseUrl: normalizeBaseUrl(String(draft.baseUrl)),
        model: String(draft.model).trim(),
        protocol: draft.protocol as GatewayConfig["protocol"],
        modelField: normalizeModelField(draft.modelField),
      };
      if (String(draft.key).length > 4096 || /[\r\n]/.test(String(draft.key)))
        throw new Error("无效 API Key");
      // The Webview never holds the saved key: an empty field uses the key saved for this exact
      // gateway, so a key is never sent to a gateway it was not saved for.
      const key = String(draft.key).trim() || (await this.savedKey(config.baseUrl));
      if (!key) throw new Error("请填写此网关的 API Key");
      abort.signal.throwIfAborted();
      if (message.type === "models") {
        await respond(await listModels(config, key, abort.signal, gatewayFetch));
        return;
      }
      if (!config.model) throw new Error("请选择或填写模型");
      if (message.type === "verify") {
        await generateMessage(
          config,
          key,
          "Reply with OK only.",
          "Connection test. Reply OK.",
          abort.signal,
          gatewayFetch,
        );
        await respond({ message: "连接验证成功, 模型可调用" });
        return;
      }
      if (message.revision !== this.revision)
        throw new Error("配置已在其他位置修改, 请重新打开设置页");
      const settings = vscode.workspace.getConfiguration(section);
      // Write the input limit only when it changed: saving the gateway must not depend on a
      // setting a stale extension manifest may not have registered yet.
      const inputChanged =
        draft.maxInputKB !== undefined &&
        draft.maxInputKB !== inputKilobytes(settings.get("maxInputKB"));
      const values = {
        ...config,
        ...(inputChanged && { maxInputKB: draft.maxInputKB }),
        ...(draft.source === "api" && { source: "api" }),
      };
      await this.saveModelSettings(values, respond, { baseUrl: config.baseUrl, value: key });
    } catch (error) {
      await respond({ error: error instanceof Error ? error.message : "操作失败" });
    } finally {
      this.busy = false;
      this.saving = false;
      if (this.abort === abort) this.abort = undefined;
    }
  }
  dispose() {
    this.abort?.abort();
    const panel = this.panel;
    this.panel = undefined;
    panel?.dispose();
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
