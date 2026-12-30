import type {
  DraftReply,
  DraftRequest,
  ExtensionToWebviewMessage,
  WebviewToExtensionMessage,
  WorkMember,
} from "@zentao-workbench/protocol";
import type { AgentTemplateSettings } from "@zentao-workbench/workbench/agent-template";
import type {
  CommitApiSettings,
  CommitCatalog,
  CommitGenerationInput,
  CommitSettings,
} from "@zentao-workbench/workbench/commit-types";
import type { AgentHandoffContent, AgentWorkItem } from "@zentao-workbench/workbench/view-model";
import type { AgentHandoffHost } from "./agent-handoff";
import type { DiagnosticLogEntry } from "./logging";

export const IMAGE_CHUNK_BYTES = 192 * 1024;
export const ARCHIVE_CHUNK_BYTES = 512 * 1024;
export const ACTION_CHUNK_BYTES = 36 * 1024;
export const MAX_CHUNKED_ACTION_BYTES = 64 * 1024 * 1024;
const TRANSFER_REQUESTS = new Set([
  "workbench/copy-agent",
  "desktop/prepare-agent",
  "workbench/copy-link",
  "workbench/copy-reference",
  "workbench/copy-summary",
]);

export function isTransferRequest(type: unknown): boolean {
  return isExportRequest(type) || (typeof type === "string" && TRANSFER_REQUESTS.has(type));
}

export function isExportRequest(type: unknown): type is PanelExportRequest["type"] {
  return type === "workbench/export-detail" || type === "workbench/export-item";
}

export type PanelExportRequest = Extract<
  WebviewToExtensionMessage,
  { type: "workbench/export-detail" | "workbench/export-item" }
> & { preferArchive?: true };

export type PanelImageRequest =
  | { type: "desktop/read-image"; imageId: string; transferId: string; index: number }
  | { type: "desktop/cancel-image"; transferId: string };

export type PanelRequest =
  | { type: "desktop/agent-template"; template?: string }
  | ({ type: "desktop/prepare-agent" } & AgentWorkItem)
  | Exclude<
      WebviewToExtensionMessage,
      { type: PanelExportRequest["type"] | "workbench/copy-agent" }
    >
  | PanelExportRequest
  | (Extract<WebviewToExtensionMessage, { type: "workbench/copy-agent" }> & { textOnly?: true })
  | PanelImageRequest
  | CommitRequest
  | { type: "desktop/stage-action"; id: string; offset: number; data: string }
  | { type: "desktop/discard-action"; id: string }
  | { type: "desktop/submit-staged-action"; id: string; bytes: number }
  | { type: "desktop/stage-draft"; id: string; offset: number; data: string }
  | { type: "desktop/discard-draft"; id: string }
  | { type: "desktop/save-staged-draft"; id: string; bytes: number }
  | { type: "desktop/release-export"; id: string }
  | { type: "desktop/snapshot" }
  | { type: "desktop/refresh-visible" }
  | { type: "desktop/panel-foreground" }
  | { type: "desktop/ack-assignments"; token: string }
  | { type: "desktop/open-assignment"; target: AssignmentTarget }
  | { type: "desktop/select-member"; id: number | null }
  | { type: "desktop/open-export-directory"; name: string }
  | { type: "desktop/read-logs" }
  | { type: "desktop/clear-logs" }
  | { type: "desktop/confirm"; token: string; accepted: boolean };

export type CommitRequest =
  | { type: "desktop/commit-prepare"; configurationOnly?: true }
  | { type: "desktop/commit-save-rules"; rules: Pick<CommitSettings, "prompt" | "workItemPrompt"> }
  | {
      type: "desktop/commit-save-settings";
      settings: Omit<CommitSettings, "prompt" | "workItemPrompt">;
      apiKey?: string;
      removeApiKey?: true;
    }
  | { type: "desktop/commit-api-models"; config: CommitApiSettings; apiKey?: string }
  | {
      type: "desktop/commit-catalog";
      agent: CommitSettings["agent"];
      repository?: string;
      force?: true;
    }
  | {
      type: "desktop/commit-generate";
      operationId: string;
      input: Pick<CommitGenerationInput, "kind" | "id" | "repository"> & {
        useWorkspaceRepository?: true;
      };
    }
  | { type: "desktop/commit-cancel"; operationId: string }
  | { type: "desktop/commit-execute"; token: string; message: string; push: boolean }
  | { type: "desktop/commit-push"; token: string }
  | { type: "desktop/commit-release"; token: string };

export interface CommitActionInfo {
  token: string;
  branch: string;
  author: string;
  committer: string;
  remote: string;
  destination: string;
}

export type CommitReply = {
  settings?: CommitSettings;
  repository?: string;
  repositorySource?: "host" | "manual";
  message?: string;
  error?: string;
  catalog?: CommitCatalog;
  configured?: boolean;
  hasApiKey?: boolean;
  persistentApiKey?: boolean;
  commitAction?: CommitActionInfo;
  commitUnavailable?: string;
  committed?: string;
  pushed?: boolean;
};

export type RequestCommit = (message: CommitRequest) => Promise<CommitReply>;

export interface AssignmentTarget {
  identity: string;
  kind: "task" | "bug";
  id?: number;
}

export interface AssignmentNotification {
  id: string;
  title: string;
  body: string;
  target: AssignmentTarget;
}

export interface PanelCapabilities {
  canExport: boolean;
  persistentCredentials: boolean;
  backgroundListRefresh: boolean;
}

export interface ExportArchive {
  type: "desktop/export-archive";
  id: string;
  name: string;
  bytes: number;
  missing: number;
}

export type PanelEvent =
  | {
      type: "desktop/agent-template-result";
      settings?: AgentTemplateSettings & { persistent: boolean };
      error?: string;
    }
  | ({ type: "desktop/agent-content" } & AgentHandoffContent)
  | Exclude<ExtensionToWebviewMessage, { type: "state/update" | "notification" }>
  | (Extract<ExtensionToWebviewMessage, { type: "notification" }> & { assignmentToken?: string })
  | (Extract<ExtensionToWebviewMessage, { type: "state/update" }> & {
      capabilities?: PanelCapabilities;
      lists?: Record<string, { revision: string; retained: boolean }>;
    })
  | { type: "desktop/member-picker"; members: WorkMember[] }
  | { type: "desktop/confirmation"; token: string; title: string; message: string }
  | { type: "desktop/copy"; text: string; missing?: number }
  | {
      type: "desktop/export";
      directory: string;
      name: string;
      missing: number;
      canOpenDirectory?: true;
      archiveTooLarge?: true;
    }
  | { type: "desktop/export-directory-opened"; name: string }
  | ExportArchive
  | ({ type: "desktop/commit-result" } & CommitReply)
  | { type: "desktop/image-chunk"; index: number; mime: string; data: string; done: boolean }
  | { type: "desktop/image-error"; message?: string }
  | { type: "desktop/logs"; entries: DiagnosticLogEntry[] }
  | { type: "desktop/open-url"; url: string };

export interface PanelTransport {
  agentHandoff?: AgentHandoffHost;
  onDidChange?(listener: () => void): () => void;
  onAssignmentsChanged?(listener: () => void): () => void;
  correlateRequests?: boolean;
  localExportAvailable?: boolean;
  checkAssignmentsOnForeground?: boolean;
  /** Optional non-blocking cached state snapshot requested alongside webview/ready for faster first paint. */
  snapshot?(): Promise<unknown>;
  request(message: PanelRequest, traceId?: string): Promise<unknown>;
  prepareArchive?(archive: ExportArchive, signal: AbortSignal): Promise<() => Promise<boolean>>;
  copyText(text: string): Promise<boolean>;
  copyImage?(image: HTMLImageElement): Promise<void>;
  openDirectory?(directory: string): Promise<void>;
  openExternal(url: string): Promise<void>;
}

export async function prepareAgentContent(
  request: (message: PanelRequest) => Promise<unknown>,
  item: AgentWorkItem,
): Promise<AgentHandoffContent> {
  const reply = await request({ type: "desktop/prepare-agent", kind: item.kind, id: item.id });
  const events = Array.isArray(reply) ? (reply as PanelEvent[]) : [];
  const result = events.find((event) => event.type === "desktop/agent-content");
  if (
    result?.type !== "desktop/agent-content" ||
    typeof result.text !== "string" ||
    typeof result.token !== "string" ||
    !Number.isSafeInteger(result.imageCount) ||
    result.imageCount < 0 ||
    !Number.isSafeInteger(result.missingImages) ||
    result.missingImages < 0
  )
    throw new Error(
      events.find((event) => event.type === "notification")?.message ??
        "无法准备完整工作项, 请刷新后重试",
    );
  return result;
}

export async function requestPanelDraft(
  request: (message: DraftRequest) => Promise<unknown>,
  message: DraftRequest,
): Promise<DraftReply> {
  const events: unknown = await request(message);
  const reply = Array.isArray(events)
    ? (events as PanelEvent[]).find(
        (event) => event.type === "workbench/draft-result" && event.requestId === message.requestId,
      )
    : undefined;
  if (reply?.type !== "workbench/draft-result") throw new Error("Invalid draft reply");
  return reply;
}
