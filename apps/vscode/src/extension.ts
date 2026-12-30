import * as vscode from "vscode";
import { CommitMessageController } from "./commit/CommitMessageController";
import { ResolveAfterCommit } from "./commit/ResolveAfterCommit";
import { captureNextModelRequest, configureDiagnostics } from "./diagnostics";
import { disposeNetwork } from "./network";
import { ToolkitModules } from "./ToolkitModules";
import { UpdateController } from "./UpdateController";
import { ZenTaoViewProvider } from "./ZenTaoViewProvider";

/** Test-facing API returned from activate(); not a public contract. */
export interface DevToolkitExtensionApi {
  webviewHtml(): string | undefined;
  settingsHtml(): string | undefined;
}

export function activate(context: vscode.ExtensionContext): DevToolkitExtensionApi {
  context.subscriptions.push(new UpdateController(context));
  const modelLog = vscode.window.createOutputChannel("ZenTao Workbench - Model API", { log: true });
  const zentaoLog = vscode.window.createOutputChannel("ZenTao Workbench - ZenTao API", {
    log: true,
  });
  context.subscriptions.push(
    modelLog,
    zentaoLog,
    configureDiagnostics(
      (service, level, message) => {
        (service === "Model API" ? modelLog : zentaoLog)[level](message);
      },
      () =>
        vscode.workspace.getConfiguration("devToolkit.diagnostics").get("modelApiDetails", false),
    ),
    vscode.commands.registerCommand("devToolkit.showModelApiLog", () => modelLog.show(true)),
    vscode.commands.registerCommand("devToolkit.captureNextModelRequest", () => {
      captureNextModelRequest();
      modelLog.show(true);
    }),
    vscode.commands.registerCommand("zentao.showZenTaoApiLog", () => zentaoLog.show(true)),
  );
  modelLog.info(
    "Model API diagnostics ready. Detailed payloads follow the diagnostics setting. Credentials and staged input are omitted.",
  );
  zentaoLog.info("ZenTao API diagnostics ready. Bodies, cookies and credentials are not logged.");
  const modules = new ToolkitModules(context);
  const commit = new CommitMessageController(
    context,
    {
      attach: (webview) => modules.attachSettings(webview),
      message: (message) => modules.settingsMessage(message),
    },
    modules.commitWorkItems,
  );
  const resolveAfterCommit = new ResolveAfterCommit(modules.resolveAfterCommit);
  context.subscriptions.push(
    { dispose: disposeNetwork },
    commit,
    resolveAfterCommit,
    modules,
    vscode.window.registerWebviewViewProvider(ZenTaoViewProvider.viewType, modules, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
  modules.start();
  void resolveAfterCommit.start();
  return { webviewHtml: () => modules.webviewHtml, settingsHtml: () => commit.settingsHtml };
}
