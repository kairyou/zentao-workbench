import type { CommitWorkItemSource } from "@zentao-workbench/workbench/commit-work-items";
import * as vscode from "vscode";
import type { ResolveAfterCommitSource } from "./commit/ResolveAfterCommit";
import { apiLog } from "./diagnostics";
import { NETWORK_SETTING } from "./network";
import { ZenTaoViewProvider } from "./ZenTaoViewProvider";

export function featureEnabled(feature: "zentao" | "commitMessage"): boolean {
  return vscode.workspace.getConfiguration("devToolkit.features").get<boolean>(feature, true);
}

export class ToolkitModules implements vscode.Disposable, vscode.WebviewViewProvider {
  async attachSettings(webview: vscode.Webview) {
    const provider = await this.ensureProvider();
    if (!provider) {
      await webview.postMessage({ type: "settings/unavailable" });
      return;
    }
    return provider.attachSettings(webview);
  }
  async settingsMessage(message: unknown) {
    if (!message || typeof message !== "object" || !("type" in message)) return;
    const provider = await this.ensureProvider();
    if (!provider) return;
    if (message.type === "settings/ready") await provider.publishSettings();
    else
      await provider.settingsMessage(
        message as import("@zentao-workbench/protocol").WebviewToExtensionMessage,
      );
  }
  private provider?: ZenTaoViewProvider;
  private pending?: Promise<ZenTaoViewProvider | undefined>;
  private view?: vscode.WebviewView;
  private generation = 0;
  private disposed = false;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    const command = (
      name: string,
      run: (provider: ZenTaoViewProvider, argument: unknown) => unknown,
    ) =>
      vscode.commands.registerCommand(name, async (argument: unknown) => {
        if (name === "zentao.refresh") apiLog("ZenTao API", "info", "[refresh] command dispatched");
        if (!featureEnabled("zentao")) {
          if (name === "zentao.refresh")
            apiLog("ZenTao API", "info", "[refresh] skipped: ZenTao feature disabled");
          await vscode.window.showInformationMessage(
            "ZenTao 功能已关闭, 可在 ZenTao Workbench 设置中开启",
          );
          return;
        }
        const provider = await this.ensureProvider();
        if (provider && featureEnabled("zentao")) return run(provider, argument);
        if (name === "zentao.refresh")
          apiLog(
            "ZenTao API",
            "info",
            "[refresh] skipped: provider unavailable or feature disabled",
          );
      });
    this.subscriptions.push(
      command("zentao.refresh", (provider, target) =>
        provider.refresh(target === "attention" ? "attention" : "view"),
      ),
      command("zentao.openById", (provider) => provider.openById()),
      command("zentao.showAttentionItem", (provider, argument) =>
        provider.showAttentionItem(argument),
      ),
      command("zentao.configure", (provider) => provider.showConfiguration()),
      command("zentao.signOut", (provider) => provider.signOut()),
      command("zentao.copyLink", (provider) => provider.copySelected("link")),
      command("zentao.copySummary", (provider) => provider.copySelected("summary")),
      command("zentao.copyForAgent", (provider) => provider.copySelected("agent")),
      vscode.window.onDidChangeWindowState((event) => {
        if (event.focused) this.provider?.onFocus();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("devToolkit.features.commitMessage"))
          void this.provider?.updateFeatureState();
        if (event.affectsConfiguration("devToolkit.features.zentao")) this.start();
        if (event.affectsConfiguration("devToolkit.sync")) void this.provider?.publishSettings();
        if (event.affectsConfiguration(NETWORK_SETTING)) void this.provider?.reconnect();
      }),
    );
  }
  start(): void {
    if (this.disposed) return;
    if (!featureEnabled("zentao")) {
      this.generation++;
      this.provider?.dispose();
      this.provider = undefined;
      this.pending = undefined;
      if (this.view) this.view.webview.html = "";
      void vscode.commands.executeCommand("setContext", "zentao.hasConnection", false);
      void vscode.commands.executeCommand("setContext", "zentao.hasSelection", false);
      return;
    }
    const previous = this.provider;
    void this.ensureProvider()
      .then(async (provider) => {
        if (provider && provider !== previous && this.view && this.provider === provider)
          await provider.resolveWebviewView(this.view);
      })
      .catch(() =>
        vscode.window.showErrorMessage("ZenTao 视图初始化失败, 其他 ZenTao Workbench 功能仍可使用"),
      );
  }
  private ensureProvider(): Promise<ZenTaoViewProvider | undefined> {
    if (this.disposed || !featureEnabled("zentao")) return Promise.resolve(undefined);
    if (this.provider) return Promise.resolve(this.provider);
    if (this.pending) return this.pending;
    const generation = this.generation;
    this.pending = ZenTaoViewProvider.create(this.context)
      .then((provider) => {
        if (this.disposed || generation !== this.generation || !featureEnabled("zentao")) {
          provider.dispose();
          return undefined;
        }
        this.provider = provider;
        provider.startReminders();
        return provider;
      })
      .catch(() => {
        if (!this.disposed && generation === this.generation) {
          this.pending = undefined;
          void vscode.window.showErrorMessage(
            "ZenTao 初始化失败, 其他 ZenTao Workbench 功能仍可使用",
          );
        }
        return undefined;
      });
    return this.pending;
  }
  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.view = view;
    view.onDidDispose(
      () => {
        if (this.view === view) this.view = undefined;
      },
      undefined,
      this.subscriptions,
    );
    const provider = await this.ensureProvider();
    if (provider && this.view === view && this.provider === provider)
      await provider.resolveWebviewView(view);
  }
  /** Commit linking candidates from ZenTao; nothing when ZenTao is off. */
  readonly commitWorkItems: CommitWorkItemSource = {
    candidates: async () => (await this.ensureProvider())?.commitWorkItemCandidates(),
    remember: async (item) => (await this.ensureProvider())?.rememberCommitWorkItem(item),
  };
  /** Offers to resolve a Bug a commit names; nothing when ZenTao is off. */
  readonly resolveAfterCommit: ResolveAfterCommitSource = {
    unresolvedBug: async (id) => (await this.ensureProvider())?.unresolvedAssignedBug(id),
    showBug: async (id) => (await this.ensureProvider())?.openBug(id),
    openResolveForm: async (id, comment) =>
      (await this.ensureProvider())?.openBug(id, { action: "resolve-bug", comment }),
  };
  get webviewHtml(): string | undefined {
    return this.provider?.webviewHtml;
  }
  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.provider?.dispose();
    this.provider = undefined;
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
