export const DEFAULT_POLL_INTERVAL_MINUTES = 60;
export const MIN_POLL_INTERVAL_MINUTES = 15;
export const PERSONAL_LIST_OPEN_MINUTES = 2;
export const PROJECT_LIST_MAX_AGE_MS = 2 * 60_000;

export type ConnectionStatus =
  | "unconfigured"
  | "connecting"
  | "ready"
  | "authentication-error"
  | "connection-error";

export type WorkItemKind = "task" | "bug" | "story";
export type DueState = "all" | "overdue" | "today" | "soon" | "none";
export type WorkRelation =
  | "assignedTo"
  | "openedBy"
  | "finishedBy"
  | "resolvedBy"
  | "closedBy"
  | "canceledBy"
  | "reviewedBy";

export interface WorkBrowseState {
  notice?: string;
  statuses?: string[];
  cached?: boolean;
  items: WorkItemListItem[];
  loaded: boolean;
  loading: boolean;
  /** A network request for this list is in flight, including background refreshes. */
  refreshing?: boolean;
  error?: string;
  updatedAt?: string;
  /** History relations hold only their newest items; the list offers loading all of them. */
  historyLimited?: boolean;
}

/** A person a Bug can be assigned to, with Host-computed search keys (name, account, pinyin). */
export interface AssigneeOption {
  account: string;
  displayName: string;
  /** Lowercase text to match a query against: name, account, full pinyin and initials. */
  search: string;
}

/** Assignee choices loaded for one Bug or Task assign form. */
export interface AssigneeList {
  /** Legacy item ID field; always equal to itemId for new lists. */
  bugId: number;
  kind?: "bug" | "task";
  itemId?: number;
  loading: boolean;
  error?: string;
  members: AssigneeOption[];
}

export interface ResolveBuildOption {
  value: string;
  label: string;
}

/** Build options loaded for one Bug's resolve form. */
export interface ResolveBuildList {
  bugId: number;
  loading: boolean;
  error?: string;
  builds: ResolveBuildOption[];
}

export interface WorkMember {
  id: number;
  account: string;
  displayName: string;
}

export interface MemberWorkbench {
  member: WorkMember;
}

export interface ProjectView {
  id: number;
  name: string;
  status: string;
  multiple?: boolean;
  startDate?: string;
  endDate?: string;
}

export interface ExecutionView extends ProjectView {
  projectId: number;
  type?: string;
}

/**
 * Deadline filter for tasks and Bugs. Besides the reminder states, "dated" keeps
 * anything with a deadline (sorted nearest first), "far" a deadline that is not
 * near yet, and "unset" no deadline at all.
 */
export type DueFilter = "all" | "overdue" | "today" | "soon" | "dated" | "far" | "unset";

export interface ProjectTaskFilters {
  statuses: string[];
  assignee: string;
  search: string;
  sort: "id" | "deadline" | "priority" | "severity";
  groupBy?: "project" | "execution";
  /** Tasks and Bugs only; requirements have no deadline. Undefined means all. */
  due?: DueFilter;
  /** Optional priority filter values (e.g. ["1", "2"]). Empty/undefined means all. */
  priorities?: string[];
  /** Optional Bug severity filter values (e.g. ["1", "2"]). Empty/undefined means all. */
  severities?: string[];
}

export interface ProjectTaskView extends WorkItemListItem {
  projectId: number;
  projectName: string;
  executionId?: number;
  executionName?: string;
}

export interface ProjectTaskScope {
  id: number;
  projectId: number;
  projectName: string;
  executionId?: number;
  executionName?: string;
}

export interface ProgramView {
  id: number;
  name: string;
  parentId?: number;
}

export interface ProjectWorkbench {
  programs: ProgramView[];
  programsLoaded: boolean;
  programIds: number[];
  projects: ProjectView[];
  projectsLoaded: boolean;
  projectIds: number[];
  executions: ExecutionView[];
  executionsLoaded: boolean;
  executionStatuses: string[];
  /** Undefined selects all matching scopes. An empty array explicitly selects none. */
  scopeIds?: number[];
  tasks: ProjectTaskView[];
  tasksLoaded: boolean;
  /** Task filters; Bug and requirement tabs keep their own. */
  filters: ProjectTaskFilters;
  /** The tab shown below the scope pickers. Undefined means tasks. */
  kind?: WorkItemKind;
  bugs?: ProjectTaskView[];
  bugsLoaded?: boolean;
  stories?: ProjectTaskView[];
  storiesLoaded?: boolean;
  bugFilters?: ProjectTaskFilters;
  storyFilters?: ProjectTaskFilters;
  loading: boolean;
  error?: string;
  directoryUpdatedAt?: string;
  listUpdatedAt?: Partial<Record<WorkItemKind, string>>;
}

export interface ConnectionProfile {
  baseUrl: string;
  account: string;
  pollIntervalMinutes: number;
  dueSoonDays: number;
}

export interface ConnectionViewState {
  offline?: boolean;
  status: ConnectionStatus;
  profile: ConnectionProfile;
  error?: string;
  hasSavedPassword: boolean;
  showSettings: boolean;
  userDisplayName?: string;
}

export interface WorkItemListItem {
  relations?: WorkRelation[];
  stageKey?: string;
  stage?: string;
  product?: string;
  productId?: number;
  kind: WorkItemKind;
  id: number;
  title: string;
  /** Display label from ZenTao (may be localized); use statusKey for rules. */
  status: string;
  /** Raw ZenTao status key such as wait, doing, active, resolved. */
  statusKey: string;
  assignee: string;
  assigneeAccount?: string;
  priority?: string;
  severity?: string;
  type?: string;
  typeLabel?: string;
  confirmed?: boolean;
  startDate?: string;
  deadline?: string;
  estimateHours?: number;
  consumedHours?: number;
  remainingHours?: number;
  historyAt?: string;
  dueState: Exclude<DueState, "all">;
  terminal: boolean;
  reminderIgnored?: boolean;
  url: string;
}

export interface WorkItemImageView {
  alt?: string;
  /** An opaque reference to an image in a desktop detail snapshot. */
  imageId?: string;
  /** Original server URL; kept for images that could not be downloaded. */
  url?: string;
  /** Local copy under globalStorage, used by the Markdown handoff. */
  localPath?: string;
  /** Server URL of a downloaded image, so the Host can fetch it again if the copy is removed. */
  source?: string;
  /** Webview-safe URI for localPath; only set while a webview is attached. */
  webviewUri?: string;
}

export interface WorkItemCommentView {
  id: string;
  actor: string;
  date?: string;
  content: string;
  blocks?: DescriptionBlock[];
  /** True when this history row carries a user comment rather than only a system action summary. */
  hasComment?: boolean;
  /** True only for the final history entry when it carries a comment written by the signed-in user. */
  editable?: boolean;
}

export type WorkItemAction =
  | "comment"
  /** Addressed by actionId rather than by status; never listed in availableActions. */
  | "edit-comment"
  | "start-task"
  | "pause-task"
  | "resume-task"
  | "finish-task"
  | "assign-task"
  | "resolve-bug"
  | "activate-bug"
  | "close-bug"
  | "confirm-bug"
  | "assign-bug"
  | "log-hours"
  /** Addressed by effortId rather than by status; never listed in availableActions. */
  | "edit-hours";

export interface DescriptionBlock {
  type: "text" | "image";
  content?: string;
  image?: WorkItemImageView;
}

/** One work-hour record of a Task. */
export interface TaskEffortView {
  id: number;
  date?: string;
  consumed: number;
  left: number;
  work?: string;
  account?: string;
}

export interface WorkItemAttachmentView {
  id: number;
  name: string;
  extension?: string;
  size?: number;
  url: string;
  /** Local copy path for downloaded safe text attachments (used by Agent handoff and exports). */
  localPath?: string;
}

export interface WorkItemDetailView extends WorkItemListItem {
  snapshotAt?: string;
  offline?: boolean;
  story?: { id: number; title: string };
  task?: { id: number; title: string };
  parentTask?: { id: number; title: string };
  childTasks?: WorkItemListItem[];
  acceptanceBlocks?: DescriptionBlock[];
  relatedTasks?: WorkItemListItem[];
  editUrl?: string;
  description: string;
  descriptionBlocks?: DescriptionBlock[];
  images: WorkItemImageView[];
  attachments?: WorkItemAttachmentView[];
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
  /** Tasks only. undefined when records could not be read (also hides log-hours). */
  efforts?: TaskEffortView[];
  comments: WorkItemCommentView[];
  availableActions: WorkItemAction[];
}

export interface CommentImageDraft {
  dataUrl: string;
}

export type CommentContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; imageIndex: number }
  | { type: "existing-image"; ref: string; alt?: string };

export interface ActionFormData {
  startDate?: string;
  startTime?: string;
  finishDate?: string;
  finishTime?: string;
  left?: number;
  comment: string;
  currentConsumed?: number;
  resolution: string;
  resolvedBuild?: string;
  duplicateBugId?: number;
  assignedTo?: string;
}

export interface WorkItemDraft {
  draftId: string;
  action: WorkItemAction;
  values: ActionFormData;
  images: CommentImageDraft[];
  content: CommentContentBlock[];
}

export interface DraftScope {
  baseUrl: string;
  account: string;
  kind: WorkItemKind;
  id: number;
}

export type DraftOperation =
  | { operation: "read" }
  | {
      operation: "save";
      draft: Omit<WorkItemDraft, "images"> & {
        images?: CommentImageDraft[];
        imageRevision?: string;
      };
    }
  | { operation: "clear"; draftId: string };

export interface SubmitActionPayload {
  realStarted?: string;
  kind: WorkItemKind;
  id: number;
  action: WorkItemAction;
  /** Identifies the local form that can be cleared after ZenTao accepts the write. */
  draftId?: string;
  comment?: string;
  images?: CommentImageDraft[];
  /** Ordered text and local image references. Never raw editor HTML. */
  commentContent?: CommentContentBlock[];
  /** finish-task and log-hours: hours spent this time. */
  currentConsumed?: number;
  /** finish-task: the actual finish time, "YYYY-MM-DD HH:mm:ss". */
  finishedDate?: string;
  /** log-hours / edit-hours: YYYY-MM-DD, remaining hours, and work description. */
  date?: string;
  left?: number;
  work?: string;
  /** edit-hours: the record being changed; must belong to the selected task. */
  effortId?: number;
  /** edit-comment: the history action being edited; must be the editable last comment. */
  actionId?: number;
  resolution?: string;
  resolvedBuild?: string;
  duplicateBugId?: number;
  /** assign-bug: an account the Host validates against the list it loaded for this Bug. */
  assignedTo?: string;
  /** Set by the Host only, after the user confirmed that remaining 0 finishes the task. */
  finishTask?: boolean;
}

export interface WorkbenchViewState {
  viewMode?: "personal" | "project";
  projectBrowse?: ProjectWorkbench;
  offlineCacheBytes?: number;
  offlinePrefetch?: boolean;
  browse?: Partial<Record<WorkItemKind, WorkBrowseState>>;
  memberView?: MemberWorkbench;
  commitMessageEnabled?: boolean;
  generatingCommit?: boolean;
  /**
   * The Host asks the detail to open this action form once, prefilled, such as resolving a
   * Bug a commit named. `seq` grows with each request so a re-posted state does not reopen it.
   */
  requestedAction?: {
    kind: WorkItemKind;
    id: number;
    action: WorkItemAction;
    comment?: string;
    seq: number;
  };
  stories?: WorkItemListItem[];
  storiesLoaded?: boolean;
  storiesLoading?: boolean;
  storiesError?: string;
  canGoBack?: boolean;
  imageCacheBytes?: number;
  activeKind: WorkItemKind;
  tasks: WorkItemListItem[];
  bugs: WorkItemListItem[];
  selected?: WorkItemDetailView;
  loading: boolean;
  submitting: boolean;
  cached: boolean;
  /** A background refresh of the personal task and bug lists is in flight. */
  refreshing?: boolean;
  /** Loaded when the assign form opens for the selected Bug or Task. */
  assignees?: AssigneeList;
  /** Loaded when the resolve form opens for the selected Bug. */
  resolveBuilds?: ResolveBuildList;
  lastUpdatedAt?: string;
  error?: string;
  /**
   * The open detail's own read or write error. `error` also carries list failures, which must
   * not show inside the detail or keep an accepted submission's draft.
   */
  detailError?: string;
  actionError?: {
    kind: WorkItemKind;
    id: number;
    action: WorkItemAction;
    effortId?: number;
    actionId?: number;
    message: string;
  };
}

export interface ExtensionViewState {
  actionDraftsAvailable?: boolean;
  lastOpenedKind?: WorkItemKind;
  listRefreshMinutes?: number;
  handoffSettings?: {
    includeComments: boolean;
    agentTemplate: string;
    defaultAgentTemplate: string;
  };
  connection: ConnectionViewState;
  workbench: WorkbenchViewState;
}

export const DEFAULT_CONNECTION_PROFILE: ConnectionProfile = {
  baseUrl: "",
  account: "",
  pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
  dueSoonDays: 3,
};

/**
 * Counts come from reminder-core's summarizeAttention. reminderCount (items
 * with an active reminder) drives the view badge; in-progress work is listed
 * in the attention picker and status bar but never counted on the badge.
 */
export interface ReminderSummary {
  overdueCount: number;
  dueTodayCount: number;
  dueSoonCount: number;
  notStartedCount: number;
  inProgressCount: number;
  reminderCount: number;
  updatedAt: string;
  cached: boolean;
}

export const EMPTY_WORKBENCH_STATE: WorkbenchViewState = {
  activeKind: "task",
  tasks: [],
  bugs: [],
  loading: false,
  submitting: false,
  cached: false,
};

export const WORK_ITEM_ACTION_LABELS: Readonly<Record<WorkItemAction, string>> = {
  comment: "回复",
  "edit-comment": "编辑备注",
  "start-task": "开始",
  "pause-task": "暂停",
  "resume-task": "继续",
  "finish-task": "完成",
  "assign-task": "指派",
  "resolve-bug": "解决",
  "activate-bug": "激活",
  "close-bug": "关闭",
  "confirm-bug": "确认",
  "assign-bug": "指派",
  "log-hours": "记录工时",
  "edit-hours": "修改工时",
};

export interface ModelFieldOptions {
  field: string;
  example: string;
  models: Array<{ value: string; id?: string }>;
  skipped: number;
}
