export const DEFAULT_POLL_INTERVAL_MINUTES = 60;
export const MIN_POLL_INTERVAL_MINUTES = 15;

export type ConnectionStatus =
  | "unconfigured"
  | "connecting"
  | "ready"
  | "authentication-error"
  | "connection-error";

export type WorkItemKind = "task" | "bug" | "story";

/** Cached action lists must not offer transitions forbidden by the current status. */
export function applicableWorkItemActions(item: {
  kind: WorkItemKind;
  statusKey: string;
  availableActions: WorkItemAction[];
}): WorkItemAction[] {
  if (item.kind === "task") {
    return item.availableActions.filter((action) => {
      if (action === "assign-task")
        return (
          Boolean(item.statusKey) &&
          !["done", "closed", "cancel", "canceled"].includes(item.statusKey)
        );
      return true;
    });
  }
  if (item.kind !== "bug") return item.availableActions;
  return item.availableActions.filter((action) => {
    if (action === "close-bug") return item.statusKey === "resolved";
    if (action === "resolve-bug") return ["active", "reopened"].includes(item.statusKey);
    if (action === "activate-bug") return ["resolved", "closed"].includes(item.statusKey);
    // Confirmation state is not in list snapshots; the client offers confirm only when known.
    if (action === "confirm-bug") return item.statusKey === "active";
    if (action === "assign-bug") return item.statusKey !== "closed";
    return action === "comment";
  });
}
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

export const PERSONAL_LIST_OPEN_MINUTES = 2;

export function personalListIsFresh(
  entry: WorkBrowseState | undefined,
  minutes = PERSONAL_LIST_OPEN_MINUTES,
): boolean {
  const updatedAt = Date.parse(entry?.updatedAt ?? "");
  return Boolean(entry?.loaded && !entry.cached && Date.now() - updatedAt < minutes * 60_000);
}

export function personalTabLoading(workbench: WorkbenchViewState, kind: WorkItemKind): boolean {
  const entry = workbench.browse?.[kind];
  return entry
    ? entry.loading || Boolean(entry.refreshing)
    : Boolean(
        kind === "story"
          ? workbench.storiesLoading
          : kind === workbench.activeKind && workbench.loading,
      );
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

export function assigneeListMatches(
  list: AssigneeList | undefined,
  kind: WorkItemKind,
  id: number,
): boolean {
  if (!list || (kind !== "bug" && kind !== "task")) return false;
  const targetKind = list.kind ?? "bug";
  const targetId = list.itemId ?? list.bugId;
  return targetKind === kind && targetId === id;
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

export function matchesDue(
  item: Pick<WorkItemListItem, "deadline" | "dueState">,
  filter: DueFilter,
): boolean {
  const dated = Boolean(item.deadline);
  switch (filter) {
    case "all":
      return true;
    case "dated":
      return dated;
    case "far":
      return dated && item.dueState === "none";
    case "unset":
      return !dated;
    default:
      return item.dueState === filter;
  }
}

export function workItemRankOrder(value: string | undefined): number {
  const parsed = Number(value?.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 99;
}

/**
 * Matches a work item against a user query. Supports `#1234`, `bug#1234`,
 * `task#1234`, `story#1234`, and whitespace-separated multi-word AND matching
 * across ID, title, assignee, and product.
 */
export function matchesWorkItemSearch(
  item: Pick<
    WorkItemListItem,
    "kind" | "id" | "title" | "assignee" | "assigneeAccount" | "product"
  >,
  rawQuery: string,
): boolean {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) return true;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const idText = String(item.id);
  const title = item.title.toLowerCase();
  const assignee = item.assignee.toLowerCase();
  const account = (item.assigneeAccount ?? "").toLowerCase();
  const product = (item.product ?? "").toLowerCase();
  return tokens.every((token) => {
    const typed = /^(bug|task|story)#(\d+)$/.exec(token);
    if (typed) return item.kind === typed[1] && idText.includes(typed[2] ?? "");
    const hashId = /^#(\d+)$/.exec(token);
    if (hashId) return idText.includes(hashId[1] ?? "");
    return (
      idText.includes(token) ||
      title.includes(token) ||
      assignee.includes(token) ||
      account.includes(token) ||
      product.includes(token)
    );
  });
}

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

/** Default filters per project tab; statuses match the personal lists. */
export function initialProjectFilters(kind: WorkItemKind): ProjectTaskFilters {
  return {
    statuses: kind === "task" ? ["wait", "doing"] : defaultWorkStatuses(kind),
    assignee: "",
    search: "",
    // What comes due first matters most when looking over a team's iteration.
    sort: "deadline",
  };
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

/** Non-iterative projects have no visible execution and do not use execution status filters. */
export function projectTaskScopes(project: ProjectWorkbench): ProjectTaskScope[] {
  return project.projects
    .filter((item) => project.projectIds.includes(item.id))
    .flatMap((item) =>
      item.multiple === false
        ? [{ id: item.id, projectId: item.id, projectName: item.name }]
        : project.executions
            .filter(
              (execution) =>
                execution.projectId === item.id &&
                (!project.executionStatuses.length ||
                  project.executionStatuses.includes(execution.status)),
            )
            .map((execution) => ({
              id: execution.id,
              projectId: item.id,
              projectName: item.name,
              executionId: execution.id,
              executionName: execution.name,
            })),
    );
}

/** One project tab's items, whether they are loaded, and its filters. */
export function projectList(
  project: ProjectWorkbench,
  kind: WorkItemKind = project.kind ?? "task",
): { items: ProjectTaskView[]; loaded: boolean; filters: ProjectTaskFilters } {
  if (kind === "task")
    return { items: project.tasks, loaded: project.tasksLoaded, filters: project.filters };
  return kind === "bug"
    ? {
        items: project.bugs ?? [],
        loaded: Boolean(project.bugsLoaded),
        filters: project.bugFilters ?? initialProjectFilters("bug"),
      }
    : {
        items: project.stories ?? [],
        loaded: Boolean(project.storiesLoaded),
        filters: project.storyFilters ?? initialProjectFilters("story"),
      };
}

export const PROJECT_LIST_MAX_AGE_MS = 2 * 60_000;

export function projectListUpdatedAt(
  project: ProjectWorkbench,
  kind: WorkItemKind = project.kind ?? "task",
): string | undefined {
  return project.projectIds.length ? project.listUpdatedAt?.[kind] : project.directoryUpdatedAt;
}

export function projectListFreshness(
  project: ProjectWorkbench,
  kind: WorkItemKind = project.kind ?? "task",
): "missing" | "expired" | "fresh" {
  if (project.projectIds.length && !projectList(project, kind).loaded) return "missing";
  const updatedAt = Date.parse(projectListUpdatedAt(project, kind) ?? "");
  if (!Number.isFinite(updatedAt)) return "missing";
  if (Date.now() - updatedAt >= PROJECT_LIST_MAX_AGE_MS) return "expired";
  return "fresh";
}

/** Project filters also define previous/next detail navigation, independently of personal lists. */
export function projectWorkItems(
  project: ProjectWorkbench,
  kind: WorkItemKind = project.kind ?? "task",
): ProjectTaskView[] {
  const list = projectList(project, kind);
  const { statuses, assignee, search, sort, groupBy, priorities, severities } = list.filters;
  const due = kind === "story" ? "all" : (list.filters.due ?? "all");
  const items = list.items.filter(
    (item) =>
      (!statuses.length || statuses.includes(item.statusKey)) &&
      matchesDue(item, due) &&
      (!priorities?.length ||
        (item.priority !== undefined && priorities.includes(item.priority))) &&
      (kind !== "bug" ||
        !severities?.length ||
        (item.severity !== undefined && severities.includes(item.severity))) &&
      (!assignee ||
        (assignee === "__unassigned__"
          ? !item.assigneeAccount && !item.assignee
          : (item.assigneeAccount ?? item.assignee).toLowerCase() === assignee.toLowerCase())) &&
      matchesWorkItemSearch(item, search),
  );
  const compare = (a: ProjectTaskView, b: ProjectTaskView) => {
    if (sort === "deadline") {
      return (a.deadline || "9999").localeCompare(b.deadline || "9999") || a.id - b.id;
    }
    if (sort === "priority") {
      return (
        workItemRankOrder(a.priority) - workItemRankOrder(b.priority) ||
        (a.deadline || "9999").localeCompare(b.deadline || "9999") ||
        a.id - b.id
      );
    }
    if (sort === "severity") {
      return (
        workItemRankOrder(a.severity) - workItemRankOrder(b.severity) ||
        workItemRankOrder(a.priority) - workItemRankOrder(b.priority) ||
        a.id - b.id
      );
    }
    return a.id - b.id;
  };
  // Group ordering also drives previous/next navigation in shared details.
  return items.sort((a, b) =>
    groupBy
      ? a.projectId - b.projectId ||
        (groupBy === "execution" ? (a.executionId ?? 0) - (b.executionId ?? 0) : 0) ||
        compare(a, b)
      : compare(a, b),
  );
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

export function supportsCommentImages(action: WorkItemAction): boolean {
  return (
    action === "comment" ||
    action === "edit-comment" ||
    action === "finish-task" ||
    action === "assign-task" ||
    action === "resolve-bug" ||
    action === "close-bug" ||
    action === "assign-bug"
  );
}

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

/** Personal items remain the only source for polling and reminder actions. */
export function personalWorkItems(
  workbench: WorkbenchViewState,
  kind: WorkItemKind,
): WorkItemListItem[] {
  return kind === "task"
    ? workbench.tasks
    : kind === "bug"
      ? workbench.bugs
      : (workbench.stories ?? []);
}

export function visibleWorkItems(
  workbench: WorkbenchViewState,
  kind: WorkItemKind,
): WorkItemListItem[] {
  if (workbench.viewMode === "project")
    return workbench.projectBrowse ? projectList(workbench.projectBrowse, kind).items : [];
  if (workbench.browse?.[kind]) return workbench.browse[kind].items;
  return workbench.memberView ? [] : personalWorkItems(workbench, kind);
}

export function defaultWorkStatuses(kind: WorkItemKind): string[] {
  return kind === "task"
    ? ["wait", "doing", "pause"]
    : kind === "bug"
      ? ["active"]
      : ["draft", "reviewing", "active", "changing"];
}
export function navigationWorkItems(
  workbench: WorkbenchViewState,
  kind: WorkItemKind,
): WorkItemListItem[] {
  if (workbench.viewMode === "project")
    return workbench.projectBrowse ? projectWorkItems(workbench.projectBrowse, kind) : [];
  const browse = workbench.browse?.[kind];
  const statuses = browse?.statuses ?? defaultWorkStatuses(kind);
  return visibleWorkItems(workbench, kind).filter(
    (item) => !statuses.length || statuses.includes(item.statusKey),
  );
}

/** Selected detail takes precedence over list snapshots. */
export function* loadedWorkItems(workbench: WorkbenchViewState): Iterable<WorkItemListItem> {
  const { selected } = workbench;
  if (selected) yield selected;
  for (const kind of ["task", "bug", "story"] as const) {
    const sources = new Set([
      navigationWorkItems(workbench, kind),
      visibleWorkItems(workbench, kind),
      personalWorkItems(workbench, kind),
    ]);
    for (const items of sources) yield* items;
  }
}

export function findLoadedWorkItem(
  workbench: WorkbenchViewState,
  kind: WorkItemKind,
  id: number,
): WorkItemListItem | undefined {
  for (const item of loadedWorkItems(workbench)) {
    if (item.kind === kind && item.id === id) return item;
  }
  return undefined;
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
