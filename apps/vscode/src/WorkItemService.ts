import {
  type DiagnosticLog,
  imageCacheDirectory,
  loggedZenTaoTransport,
  WorkbenchService,
} from "@zentao-workbench/workbench/service";
import * as vscode from "vscode";
import { apiLog } from "./diagnostics";
import { verifyCertificates } from "./network";

const NETWORK_HINT =
  "如果本机配置了代理, 请在 VSCode 设置中将禅道地址加入 http.noProxy, 或检查 http.proxy 设置";

export function imageCacheRoot(storageUri: vscode.Uri): vscode.Uri {
  return vscode.Uri.file(imageCacheDirectory(storageUri.fsPath));
}

export class WorkItemService extends WorkbenchService {
  constructor(context: vscode.ExtensionContext) {
    const log: DiagnosticLog = (level, message) => apiLog("ZenTao API", level, message);
    super(context, {
      prefetch: () => vscode.workspace.getConfiguration("devToolkit.offline").get("prefetch", true),
      includeComments: () =>
        vscode.workspace.getConfiguration("devToolkit.handoff").get("includeComments", true),
      log,
      clientOptions: () => ({
        tlsMode: verifyCertificates() ? "strict" : "insecure",
        transport: loggedZenTaoTransport(log, { networkHint: NETWORK_HINT }),
      }),
    });
  }
}
