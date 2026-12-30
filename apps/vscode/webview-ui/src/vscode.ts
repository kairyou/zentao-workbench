import type {
  ExtensionToWebviewMessage,
  WebviewToExtensionMessage,
} from "@zentao-workbench/protocol";
import { getVsCodeApi } from "@zentao-workbench/vscode-core/webview";

interface VsCodeApi<State = unknown> {
  getState(): State | undefined;
  setState(state: State): void;
  postMessage(message: WebviewToExtensionMessage): void;
}

const fallbackApi: VsCodeApi = {
  getState: () => undefined,
  setState: () => undefined,
  postMessage: () => undefined,
};

// acquireVsCodeApi() may only be called once per webview: the shared instance
// from vscode-core is reused here so connectWebview() and this module agree.
export const vscodeApi: VsCodeApi = getVsCodeApi() ?? fallbackApi;

export function isExtensionMessage(value: unknown): value is ExtensionToWebviewMessage {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return (
    type === "state/update" ||
    type === "workbench/show-open-id" ||
    type === "workbench/open-id-result" ||
    type === "workbench/draft-result" ||
    type === "notification" ||
    type === "theme/update"
  );
}
