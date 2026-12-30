import type {
  ExtensionToWebviewMessage,
  WebviewToExtensionMessage,
} from "@zentao-workbench/protocol";
import { createContext, type ReactNode, useContext } from "react";
import type { AgentHandoffAction } from "../../view-model/agent-handoff";
import type { RequestDraft } from "./action-drafts";

export interface WorkbenchBridge {
  postMessage(message: WebviewToExtensionMessage): void;
  openImage(imageUri: string): void;
  copyImage?(image: HTMLImageElement): Promise<void>;
  loadImage?(imageId: string): Promise<string>;
  restoreImage?(imageUri: string): void;
  subscribe(listener: (message: ExtensionToWebviewMessage) => void): () => void;
  connect(): () => void;
  requestDraft?: RequestDraft;
  scrollContainer?: HTMLElement;
  canExport?: boolean;
  canManageReminders?: boolean;
  panelControls?: boolean;
  persistentCredentials?: boolean;
  backgroundListRefresh?: boolean;
  agentHandoff?: AgentHandoffAction;
  /** Optional desktop diagnostic log viewer (for hosts without a native Output panel). */
  openLogs?: () => void;
  settingsHeaderActions?: ReactNode;
  settingsFooter?: ReactNode;
}

export const WorkbenchBridgeContext = createContext<WorkbenchBridge | null>(null);

export function useWorkbenchBridge(): WorkbenchBridge {
  const bridge = useContext(WorkbenchBridgeContext);
  if (!bridge) throw new Error("The ZenTao workbench requires a host bridge");
  return bridge;
}
