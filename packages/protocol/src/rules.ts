import {
  type AssigneeList,
  type DueFilter,
  PERSONAL_LIST_OPEN_MINUTES,
  PROJECT_LIST_MAX_AGE_MS,
  type ProjectTaskFilters,
  type ProjectTaskScope,
  type ProjectTaskView,
  type ProjectWorkbench,
  type WorkBrowseState,
  type WorkbenchViewState,
  type WorkItemAction,
  type WorkItemKind,
  type WorkItemListItem,
} from "./types.js";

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

export function defaultWorkStatuses(kind: WorkItemKind): string[] {
  return kind === "task"
    ? ["wait", "doing", "pause"]
    : kind === "bug"
      ? ["active"]
      : ["draft", "reviewing", "active", "changing"];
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
