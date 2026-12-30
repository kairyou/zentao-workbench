import type { DraftReply } from "@zentao-workbench/protocol";
import { connectWebview } from "@zentao-workbench/vscode-core/webview";
import type { WorkbenchBridge } from "@zentao-workbench/workbench/ui";
import { copyImage } from "./copy-image";
import { isExtensionMessage, vscodeApi } from "./vscode";

export const vscodeWorkbenchBridge: WorkbenchBridge = {
  copyImage,
  postMessage: (message) => vscodeApi.postMessage(message),
  requestDraft(request) {
    return new Promise<DraftReply>((resolve, reject) => {
      const receive = ({ data }: MessageEvent<unknown>) => {
        if (
          !isExtensionMessage(data) ||
          data.type !== "workbench/draft-result" ||
          data.requestId !== request.requestId
        )
          return;
        clearTimeout(timeout);
        window.removeEventListener("message", receive);
        resolve(data);
      };
      const timeout = window.setTimeout(() => {
        window.removeEventListener("message", receive);
        reject(new Error("Draft request timed out"));
      }, 30_000);
      window.addEventListener("message", receive);
      vscodeApi.postMessage(request);
    });
  },
  openImage: (imageUri) => vscodeApi.postMessage({ type: "workbench/open-image", imageUri }),
  restoreImage: (imageUri) => vscodeApi.postMessage({ type: "workbench/restore-image", imageUri }),
  subscribe(listener) {
    const receive = ({ data }: MessageEvent<unknown>) => {
      if (isExtensionMessage(data)) listener(data);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  },
  connect: connectWebview,
  canExport: true,
  canManageReminders: true,
  persistentCredentials: true,
};
