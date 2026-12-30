import type {
  ConnectionProfile,
  DraftOperation,
  DraftScope,
  ExtensionViewState,
  ProjectTaskFilters,
  SubmitActionPayload,
  WorkItemDraft,
  WorkItemKind,
} from "./types.js";

export type DraftRequest = {
  type: "workbench/draft";
  requestId: string;
  scope: DraftScope;
} & DraftOperation;

export type DraftReply = {
  type: "workbench/draft-result";
  requestId: string;
  draft?: WorkItemDraft;
  imageRevision?: string;
  needsImages?: true;
  error?: true;
};

export type WebviewToExtensionMessage =
  | DraftRequest
  | { type: "workbench/select-view"; mode: "personal" | "project" }
  | { type: "workbench/select-programs"; ids: number[] }
  | { type: "workbench/select-projects"; ids: number[] }
  | { type: "workbench/execution-statuses"; statuses: string[] }
  | { type: "workbench/select-scopes"; ids: number[] }
  /** Filters of one project tab; kind defaults to task. */
  | { type: "workbench/project-filters"; filters: ProjectTaskFilters; kind?: WorkItemKind }
  | { type: "workbench/project-kind"; kind: WorkItemKind }
  | { type: "settings/check-updates" }
  | { type: "settings/ready" }
  | { type: "workbench/select-statuses"; statuses: string[] }
  | { type: "workbench/open-id"; kind: WorkItemKind; id: number; requestId: number }
  | { type: "workbench/export-detail" }
  | { type: "workbench/load-assignees"; id: number; kind?: "bug" | "task" }
  | { type: "workbench/load-resolve-builds"; id: number }
  | { type: "workbench/download-attachment"; id: number; name: string; url: string }
  /** A thumbnail failed to load; the Host restores its local copy if it was removed. */
  | { type: "workbench/restore-image"; imageUri: string }
  /** Exports a list item; the Host reads its full detail first and never exports a summary. */
  | { type: "workbench/export-item"; kind: WorkItemKind; id: number }
  | { type: "settings/clear-offline" }
  | { type: "settings/list-refresh"; minutes: number }
  | { type: "settings/sync"; dueSoonDays: number }
  | { type: "settings/prefetch"; enabled: boolean }
  | { type: "settings/handoff"; includeComments: boolean; agentTemplate?: string }
  | { type: "settings/handoff"; includeComments?: never; agentTemplate: string }
  | { type: "webview/ready" }
  /** Dev only: vite asked for a full reload; the host re-assigns the webview html. */
  | { type: "webview/reload" }
  /**
   * The Webview never receives the saved password. An empty password keeps the saved one for the
   * same server and account; a typed one replaces it.
   */
  | { type: "connection/save"; profile: ConnectionProfile; password: string }
  | { type: "connection/retry" }
  | { type: "connection/sign-out" }
  | { type: "connection/show-settings" }
  | { type: "connection/hide-settings" }
  | { type: "workbench/refresh" }
  | { type: "workbench/select-member" }
  | { type: "workbench/open-related"; kind: WorkItemKind; id: number }
  | { type: "workbench/clear-image-cache" }
  | { type: "workbench/open-image"; imageUri: string }
  | { type: "workbench/select-kind"; kind: WorkItemKind }
  /** Reads every history relation of this related list instead of only the newest items. */
  | { type: "workbench/load-all-history"; kind: WorkItemKind }
  | { type: "workbench/select-item"; kind: WorkItemKind; id: number }
  | { type: "workbench/clear-selection" }
  | { type: "workbench/previous-item" }
  | { type: "workbench/next-item" }
  | { type: "workbench/ignore-reminder"; kind: WorkItemKind; id: number }
  | { type: "workbench/restore-reminder"; kind: WorkItemKind; id: number }
  | { type: "workbench/open-item"; url: string }
  /** Copies the stable task#ID, bug#ID or story#ID reference for the open detail. */
  | { type: "workbench/copy-reference"; kind: WorkItemKind; id: number }
  | { type: "workbench/copy-link"; kind: WorkItemKind; id: number }
  | { type: "workbench/copy-summary"; kind: WorkItemKind; id: number }
  | { type: "workbench/copy-agent"; kind: WorkItemKind; id: number }
  | { type: "workbench/generate-commit"; kind: "task" | "bug"; id: number }
  | { type: "workbench/submit-action"; payload: SubmitActionPayload };

export type ExtensionToWebviewMessage =
  | DraftReply
  | { type: "settings/version"; version: string; updatesEnabled: boolean }
  | { type: "state/update"; state: ExtensionViewState }
  | { type: "workbench/show-open-id" }
  | { type: "workbench/open-id-result"; requestId: number; error?: string }
  | { type: "settings/handoff-result"; target: "export" | "template"; error?: string }
  | { type: "notification"; level: "info" | "success" | "error"; message: string }
  | { type: "theme/update"; kind: "light" | "dark" | "high-contrast" | "high-contrast-light" };
