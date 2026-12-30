export type WorkItemKind = "task" | "bug" | "story";

export type WorkRelation =
  | "assignedTo"
  | "openedBy"
  | "finishedBy"
  | "resolvedBy"
  | "closedBy"
  | "canceledBy"
  | "reviewedBy";

export type WorkHistoryScope = "finishedBy" | "resolvedBy" | "closedBy" | "canceledBy";

export interface WorkItemPage {
  items: WorkItemSummary[];
  page: number;
  total: number;
  hasMore: boolean;
}

export type TlsMode = "auto" | "strict" | "insecure";

export type ApiVersion = "v2" | "v1";

export type WorkItemAction =
  | "comment"
  | "start"
  | "pause"
  | "resume"
  | "finish"
  | "logHours"
  | "resolve"
  | "activate"
  | "close"
  | "confirm"
  | "assign";

export interface ZenTaoBuildOption {
  id: string;
  name: string;
}

export interface ZenTaoUser {
  id?: number;
  account: string;
  displayName: string;
}

export interface ZenTaoMember extends ZenTaoUser {
  id: number;
}

/** 项目集下枚举到的项目引用 (来自 program-project 页). */
export interface ProjectRef {
  id: number;
  name: string;
  status: string;
  model?: string;
}

/** Permission-scoped project browser records, separate from reminder scopes. */
export interface BrowseProject extends ProjectRef {
  multiple?: boolean;
  startDate?: string;
  endDate?: string;
}

export interface ExecutionRef {
  id: number;
  name: string;
  projectId: number;
  status: string;
  type?: string;
  startDate?: string;
  endDate?: string;
}

/** 项目集成员名单用的项目 (带项目 teamMembers). */
export interface TeamProjectRef {
  id: number;
  name: string;
  status: string;
  model?: string;
  teamMembers?: string[];
}

/** 项目集成员名单 + 全组织 账号→中文名. */
export interface ProgramTeam {
  projects: TeamProjectRef[];
  /** 账号 -> 中文名 (页面下拉字典, 全组织). */
  users: Record<string, string>;
}

/** 项目集下枚举到的产品引用 (来自 program-product 页). */
export interface ProductRef {
  id: number;
  name: string;
  type?: string;
  status?: string;
}

/** 项目集引用 (来自 program-browse 页). */
export interface ProgramRef {
  id: number;
  name: string;
  status?: string;
  grade?: number;
  parent?: number;
}

/** 部门引用 (从组织视图 deptTree HTML 解析). */
export interface DeptRef {
  id: number;
  name: string;
  /** 上级部门 id, 顶级为 0. */
  parentId: number;
}

export interface WorkItemComment {
  id: string;
  author: string;
  /** Raw account when exposed by the view (classic routes); undefined on REST v1 display-name actors. */
  actorAccount?: string;
  content: string;
  /** True when ZenTao's action row carried a non-empty `comment` field (distinct from action heading `desc`). */
  hasComment?: boolean;
  /** Raw server `comment` HTML when `hasComment` is true. */
  commentHtml?: string;
  createdAt?: string;
}

export interface WorkItemSummary {
  relations?: WorkRelation[];
  /** Software story delivery stage, independent of lifecycle status. */
  stage?: string;
  stageLabel?: string;
  productId?: number;
  product?: string;
  id: number;
  kind: WorkItemKind;
  title: string;
  status: string;
  statusLabel: string;
  isTerminal: boolean;
  assignedTo?: string;
  assignedAccount?: string;
  startDate?: string;
  deadline?: string;
  priority?: string;
  /** Bug severity level (1-4). */
  severity?: string;
  /** Bug or Task category key (e.g. codeerror, devel, test). */
  type?: string;
  /** Optional category name supplied by this ZenTao installation. */
  typeLabel?: string;
  /** Bug confirmation flag when provided by ZenTao. */
  confirmed?: boolean;
  updatedAt?: string;
  /** Timestamp of the activity selected in the personal contribution query. */
  historyAt?: string;
  /** 任务行可能带的项目 id (执行任务列表返回), 用于按项目集范围过滤. */
  projectId?: number;
  /** 任务行所在的执行/迭代 id. */
  executionId?: number;
  estimateHours?: number;
  consumedHours?: number;
  remainingHours?: number;
  canonicalUrl: string;
}

export interface WorkItemAttachment {
  id: number;
  name: string;
  extension?: string;
  size?: number;
  url: string;
}

export interface WorkItemImage {
  id?: string;
  url: string;
  alt?: string;
}

export interface WorkItemDetail extends WorkItemSummary {
  story?: { id: number; title: string };
  task?: { id: number; title: string };
  parentTask?: { id: number; title: string };
  childTasks?: WorkItemSummary[];
  acceptance?: string;
  relatedTasks?: WorkItemSummary[];
  description: string;
  images: WorkItemImage[];
  attachments?: WorkItemAttachment[];
  project?: string;
  execution?: string;
  product?: string;
  module?: string;
  openedBy?: string;
  openedAt?: string;
  realStarted?: string;
  finishedBy?: string;
  finishedAt?: string;
  openedBuild?: string;
  resolution?: string;
  resolvedBuild?: string;
  resolvedBy?: string;
  resolvedAt?: string;
  activatedCount?: number;
  plan?: string;
  source?: string;
  comments: WorkItemComment[];
  availableActions: WorkItemAction[];
}

export interface ZenTaoCapabilities {
  apiVersion: ApiVersion;
  routes: Record<string, string>;
}

export interface ZenTaoConnection {
  user: ZenTaoUser;
  capabilities: ZenTaoCapabilities;
}

export interface ZenTaoWriteResult {
  ok: true;
  message?: string;
}

/** One work-hour record of a Task (ZenTao "effort" / legacy "estimate"). */
export interface TaskEffort {
  id: number;
  date?: string;
  consumed: number;
  left: number;
  work?: string;
  account?: string;
}

export interface TaskEffortInput {
  /** YYYY-MM-DD; defaults to today in local time. */
  date?: string;
  consumed: number;
  /** ZenTao finishes the task when the remaining hours hit 0; 0 needs `finishTask`. */
  left: number;
  work?: string;
  /** The user confirmed that remaining 0 finishes the task. */
  finishTask?: boolean;
}

export interface TaskTransitionInput {
  action: "start" | "pause" | "resume" | "finish" | "assign";
  /** assign: required account. */
  assignedTo?: string;
  left?: number;
  realStarted?: string;
  /** finish: "YYYY-MM-DD HH:mm:ss"; defaults to now. */
  finishedDate?: string;
  comment?: string;
  uid?: string;
  currentConsumed?: number;
}

export interface BugTransitionInput {
  action: "resolve" | "activate" | "close" | "confirm" | "assign";
  comment?: string;
  /** assign: required account. confirm: optional new assignee; omitted keeps the current one. */
  assignedTo?: string;
  uid?: string;
  resolution?: string;
  resolvedBuild?: string;
  duplicateBugId?: number;
}

export interface SerializedCapabilityCache {
  version: 1;
  baseUrl: string;
  apiVersion: ApiVersion;
  routes: Record<string, string>;
}

export interface ZenTaoFile {
  bytes: Uint8Array;
  contentType?: string;
}

export interface ZenTaoClientOptions {
  baseUrl: string;
  account: string;
  password: string;
  timeoutMs?: number;
  tlsMode?: TlsMode;
  capabilityCache?: SerializedCapabilityCache;
  transport?: ZenTaoTransport;
  /**
   * A session Token from an earlier sign-in of the same account and server.
   * `connect()` tries it first and signs in only when the server rejects it.
   * It needs the API version from `capabilityCache`; without it the client signs in.
   */
  token?: string;
  /** Called after each successful sign-in with the new Token, to share it. */
  onToken?: (token: string) => void;
}

export interface ZenTaoRequest {
  url: URL;
  fileDownload?: true;
  /** Allow a higher limit for successful JSON responses on selected read routes. */
  allowLargeJson?: true;
  /** Keep only list summaries if a work-item list (task/bug/story) exceeds the ordinary buffer. */
  streamWorkItemList?: WorkItemKind;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs: number;
  tlsMode: TlsMode;
}

export interface ZenTaoResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  bodyBytes?: Uint8Array;
  /** Upstream byte count when body is a projection of the response. */
  receivedBytes?: number;
}

export interface ZenTaoStreamResponse {
  status: number;
  headers: ZenTaoResponse["headers"];
  stream: AsyncIterable<Uint8Array>;
  close(): void;
}

export interface ZenTaoTransport {
  request(request: ZenTaoRequest): Promise<ZenTaoResponse>;
  requestStream?(request: ZenTaoRequest, signal: AbortSignal): Promise<ZenTaoStreamResponse>;
}
