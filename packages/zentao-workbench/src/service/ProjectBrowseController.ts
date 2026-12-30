import {
  type ExecutionView,
  type ExtensionViewState,
  initialProjectFilters,
  PROJECT_LIST_MAX_AGE_MS,
  type ProjectTaskFilters,
  type ProjectTaskView,
  type ProjectView,
  type ProjectWorkbench,
  projectListFreshness,
  projectTaskScopes,
  type WorkItemKind,
  type WorkItemListItem,
} from "@zentao-workbench/protocol";
import type { WorkbenchService } from "./WorkbenchService";

interface ProjectPreferences {
  identity: string;
  programIds: number[];
  projectIds: number[];
  executionStatuses: string[];
  scopeIds?: number[];
  kind?: WorkItemKind;
}

interface Environment {
  state(): ExtensionViewState;
  disposed(): boolean;
  publish(): Promise<void>;
  service: Pick<
    WorkbenchService,
    | "browsePrograms"
    | "browseProjects"
    | "projectExecutions"
    | "projectTasks"
    | "projectScopeItems"
    | "safeError"
  >;
  preferences(): ProjectPreferences | undefined;
  save(preferences: ProjectPreferences): Promise<void>;
}

const KINDS: readonly WorkItemKind[] = ["task", "bug", "story"];

/** Every project tab's list, emptied; the scope or its items changed. */
const emptyLists = () => ({
  tasks: [],
  tasksLoaded: false,
  bugs: [],
  bugsLoaded: false,
  stories: [],
  storiesLoaded: false,
  listUpdatedAt: undefined,
});

const initialKindFilters = () => ({
  filters: initialProjectFilters("task"),
  bugFilters: initialProjectFilters("bug"),
  storyFilters: initialProjectFilters("story"),
});

interface CachedRead<T> {
  value: T;
  at: number;
}

function selectedScopes(entry: ProjectWorkbench) {
  return projectTaskScopes(entry).filter(
    (scope) => entry.scopeIds === undefined || entry.scopeIds.includes(scope.id),
  );
}

/** On-demand team browsing. It never writes personal lists or reminder state. */
export class ProjectBrowseController {
  private request = 0;
  private cacheConnection?: ExtensionViewState["connection"];
  private cacheIdentity?: string;
  private cache = new Map<string, CachedRead<unknown>>();
  private reads = new Map<string, Promise<CachedRead<unknown>>>();

  constructor(private readonly environment: Environment) {}

  invalidate(): void {
    this.request++;
    this.syncProjectCache();
    const project = this.environment.state().workbench.projectBrowse;
    if (project) project.loading = false;
  }

  private identity(): string {
    const { baseUrl, account } = this.environment.state().connection.profile;
    return JSON.stringify([baseUrl, account]);
  }

  private entry(): ProjectWorkbench {
    const { workbench } = this.environment.state();
    if (!workbench.projectBrowse) {
      const saved = this.environment.preferences();
      const prefs = saved?.identity === this.identity() ? saved : undefined;
      workbench.projectBrowse = {
        programs: [],
        programsLoaded: false,
        programIds: Array.isArray(prefs?.programIds)
          ? [...new Set(prefs.programIds.filter((id) => Number.isSafeInteger(id) && id > 0))].sort(
              (a, b) => a - b,
            )
          : [],
        projects: [],
        projectsLoaded: false,
        executions: [],
        executionsLoaded: false,
        ...emptyLists(),
        ...initialKindFilters(),
        kind: prefs?.kind && KINDS.includes(prefs.kind) ? prefs.kind : "task",
        loading: false,
        projectIds: this.ids(prefs?.projectIds),
        executionStatuses: Array.isArray(prefs?.executionStatuses)
          ? prefs.executionStatuses.filter((value) => typeof value === "string")
          : ["doing", "wait"],
        scopeIds: Array.isArray(prefs?.scopeIds) ? this.ids(prefs.scopeIds) : undefined,
      };
    }
    return workbench.projectBrowse;
  }

  private async remember(): Promise<void> {
    const entry = this.entry();
    await this.environment.save({
      identity: this.identity(),
      programIds: entry.programIds,
      projectIds: entry.projectIds,
      executionStatuses: entry.executionStatuses,
      scopeIds: entry.scopeIds,
      kind: entry.kind,
    });
  }

  private clearProgramScope(entry: ProjectWorkbench): void {
    Object.assign(entry, {
      projectIds: [],
      scopeIds: undefined,
      projects: [],
      projectsLoaded: false,
      executions: [],
      executionsLoaded: false,
      ...emptyLists(),
      directoryUpdatedAt: undefined,
      error: undefined,
      ...initialKindFilters(),
    });
  }

  async selectPrograms(ids: number[]): Promise<void> {
    const entry = this.entry();
    if (
      !Array.isArray(ids) ||
      !ids.every((id) => entry.programs.some((program) => program.id === id))
    )
      return;
    const selected = [...new Set(ids)].sort((a, b) => a - b);
    if (entry.programIds.join(",") !== selected.join(",")) {
      this.invalidate();
      this.clearProgramScope(entry);
      entry.programIds = selected;
    }
    await this.remember();
    await this.load();
  }

  private ids(values: number[] | undefined): number[] {
    return [
      ...new Set(
        (Array.isArray(values) ? values : []).filter((id) => Number.isSafeInteger(id) && id > 0),
      ),
    ].sort((a, b) => a - b);
  }

  private syncProjectCache(): void {
    const connection = this.environment.state().connection;
    const identity = this.identity();
    if (this.cacheConnection === connection && this.cacheIdentity === identity) return;
    this.cache = new Map();
    this.reads = new Map();
    this.cacheConnection = connection;
    this.cacheIdentity = identity;
  }

  private read<T>(key: string, force: boolean, fetch: () => Promise<T>): Promise<CachedRead<T>> {
    this.syncProjectCache();
    const cache = this.cache;
    const reads = this.reads;
    const cached = cache.get(key);
    if (!force && cached && Date.now() - cached.at < PROJECT_LIST_MAX_AGE_MS)
      return Promise.resolve(cached as CachedRead<T>);
    const pending = reads.get(key);
    if (pending) return pending as Promise<CachedRead<T>>;
    const read = fetch()
      .then((value) => {
        const result = { value, at: Date.now() };
        if (this.cache === cache) {
          // Keep memory bounded when users browse many execution task lists.
          if (cache.size >= 100) cache.delete(cache.keys().next().value as string);
          cache.set(key, result);
        }
        return result;
      })
      .finally(() => {
        if (reads.get(key) === read) reads.delete(key);
      });
    reads.set(key, read);
    return read;
  }

  private programRoots(entry: ProjectWorkbench): number[] {
    const selected = new Set(entry.programIds);
    const parents = new Map(entry.programs.map((program) => [program.id, program.parentId]));
    return entry.programIds.filter((id) => {
      let parent = parents.get(id);
      for (let depth = 0; parent && depth < entry.programs.length; depth++) {
        if (selected.has(parent)) return false;
        parent = parents.get(parent);
      }
      return true;
    });
  }

  private clearTasks(entry: ProjectWorkbench): void {
    this.invalidate();
    Object.assign(entry, { ...emptyLists(), error: undefined });
  }

  private clearTasksForLoad(entry: ProjectWorkbench): void {
    Object.assign(entry, {
      ...emptyLists(),
      executions: [],
      executionsLoaded: false,
    });
  }

  async selectProjects(ids: number[]): Promise<void> {
    const entry = this.entry();
    if (!Array.isArray(ids) || !ids.every((id) => entry.projects.some((item) => item.id === id)))
      return;
    const selected = this.ids(ids);
    if (selected.join(",") !== entry.projectIds.join(",")) {
      this.clearTasks(entry);
      Object.assign(entry, {
        projectIds: selected,
        scopeIds: undefined,
        executions: [],
        executionsLoaded: false,
      });
    }
    await this.remember();
    await this.load();
  }

  async executionStatuses(statuses: string[]): Promise<void> {
    if (!Array.isArray(statuses) || !statuses.every((status) => typeof status === "string")) return;
    const entry = this.entry();
    const selected = [...new Set(statuses)].sort();
    if (selected.join(",") !== [...entry.executionStatuses].sort().join(",")) {
      this.clearTasks(entry);
      entry.executionStatuses = selected;
      entry.scopeIds = undefined;
    }
    await this.remember();
    await this.load();
  }

  async selectScopes(ids: number[]): Promise<void> {
    const entry = this.entry();
    const scopes = projectTaskScopes(entry);
    if (!Array.isArray(ids) || !ids.every((id) => scopes.some((scope) => scope.id === id))) return;
    const selected = this.ids(ids);
    if (entry.scopeIds?.join(",") !== selected.join(",")) {
      this.clearTasks(entry);
      entry.scopeIds = selected;
    }
    await this.remember();
    await this.load();
  }

  async filters(filters: ProjectTaskFilters, kind: WorkItemKind = "task"): Promise<void> {
    if (
      !KINDS.includes(kind) ||
      !filters ||
      !Array.isArray(filters.statuses) ||
      !filters.statuses.every((value) => typeof value === "string") ||
      typeof filters.assignee !== "string" ||
      typeof filters.search !== "string" ||
      !["id", "deadline", "priority", "severity"].includes(filters.sort) ||
      (filters.groupBy !== undefined && !["project", "execution"].includes(filters.groupBy)) ||
      (filters.due !== undefined &&
        !["all", "overdue", "today", "soon", "dated", "far", "unset"].includes(filters.due)) ||
      (filters.priorities !== undefined &&
        (!Array.isArray(filters.priorities) ||
          !filters.priorities.every((value) => typeof value === "string"))) ||
      (filters.severities !== undefined &&
        (!Array.isArray(filters.severities) ||
          !filters.severities.every((value) => typeof value === "string")))
    )
      return;
    const value: ProjectTaskFilters = {
      ...filters,
      statuses: [...filters.statuses],
      ...(filters.priorities ? { priorities: [...filters.priorities] } : {}),
      ...(filters.severities ? { severities: [...filters.severities] } : {}),
    };
    const entry = this.entry();
    if (kind === "task") entry.filters = value;
    else if (kind === "bug") entry.bugFilters = value;
    else entry.storyFilters = value;
    // The Webview filters immediately; keep the navigation copy without echoing the entire list per keystroke.
  }

  /** Shows another tab; its items load on first view, from the per-scope cache when fresh. */
  async selectKind(kind: WorkItemKind): Promise<void> {
    if (!KINDS.includes(kind)) return;
    const entry = this.entry();
    if ((entry.kind ?? "task") === kind) return;
    this.invalidate();
    const selection = this.request;
    entry.kind = kind;
    entry.error = undefined;
    await this.remember();
    if (this.request === selection && this.environment.state().workbench.projectBrowse === entry)
      await this.load();
  }

  async load(force = false): Promise<void> {
    const env = this.environment;
    if (env.disposed() || env.state().workbench.viewMode !== "project") return;
    const entry = this.entry();
    if (entry.loading) return;
    const connection = env.state().connection;
    if (connection.status !== "ready") {
      entry.error = "请联网后加载项目数据";
      await env.publish();
      return;
    }
    const kind = entry.kind ?? "task";
    if (!force && projectListFreshness(entry, kind) === "fresh") {
      await env.publish();
      return;
    }
    const directoryAt = Date.parse(entry.directoryUpdatedAt ?? "");
    const refreshDirectory = force || Date.now() - directoryAt >= PROJECT_LIST_MAX_AGE_MS;
    const request = ++this.request;
    const current = () =>
      !env.disposed() &&
      this.request === request &&
      env.state().connection === connection &&
      env.state().workbench.projectBrowse === entry;
    entry.loading = true;
    entry.error = undefined;
    await env.publish();
    try {
      if (!current()) return;
      const previousScopes = selectedScopes(entry);
      if (!entry.programsLoaded || refreshDirectory) {
        const programs = await env.service.browsePrograms();
        if (!current()) return;
        const saved = env.preferences();
        const autoSelect =
          !entry.programsLoaded &&
          (saved?.identity !== this.identity() || !Array.isArray(saved?.programIds));
        entry.programs = programs;
        entry.programsLoaded = true;
        const selected = entry.programIds.filter((id) =>
          programs.some((program) => program.id === id),
        );
        const sole = programs.length === 1 ? programs[0] : undefined;
        if (autoSelect && selected.length === 0 && sole) selected.push(sole.id);
        if (selected.join(",") !== entry.programIds.join(",")) {
          this.clearProgramScope(entry);
          entry.programIds = selected;
          await this.remember();
          if (!current()) return;
        }
      }
      if (entry.programIds.length && (!entry.projectsLoaded || refreshDirectory)) {
        const merged = new Map<number, ProjectView>();
        for (const id of this.programRoots(entry)) {
          const { value: projects } = await this.read(`program:${id}`, force, () =>
            env.service.browseProjects(id),
          );
          if (!current()) return;
          for (const project of projects) merged.set(project.id, project);
        }
        const projects = [...merged.values()].sort((a, b) => a.id - b.id);
        entry.projects = projects;
        entry.projectsLoaded = true;
        const selected = entry.projectIds.filter((id) => projects.some((item) => item.id === id));
        if (selected.join(",") !== entry.projectIds.join(",")) {
          this.clearTasksForLoad(entry);
          entry.projectIds = selected;
          await this.remember();
          if (!current()) return;
        }
      }
      if (entry.projectIds.length && (!entry.executionsLoaded || refreshDirectory)) {
        const executions: ExecutionView[] = [];
        for (const project of entry.projects.filter(
          (item) => entry.projectIds.includes(item.id) && item.multiple !== false,
        )) {
          const { value: result } = await this.read(`executions:${project.id}`, force, () =>
            env.service.projectExecutions(project.id),
          );
          if (!current()) return;
          executions.push(...result);
        }
        entry.executions = executions;
        entry.executionsLoaded = true;
      }
      if (!entry.directoryUpdatedAt || refreshDirectory)
        entry.directoryUpdatedAt = new Date(Date.now()).toISOString();
      if (entry.projectIds.length) {
        const scopes = projectTaskScopes(entry);
        if (entry.scopeIds !== undefined) {
          const valid = entry.scopeIds.filter((id) => scopes.some((scope) => scope.id === id));
          if (valid.join(",") !== entry.scopeIds.join(",")) {
            entry.scopeIds = valid;
            await this.remember();
            if (!current()) return;
          }
        }
        const selected = selectedScopes(entry);
        if (JSON.stringify(previousScopes) !== JSON.stringify(selected))
          Object.assign(entry, emptyLists());
        const items = new Map<number, ProjectTaskView>();
        let oldestRead: number | undefined;
        for (const scope of selected) {
          let result: WorkItemListItem[];
          try {
            const read = await this.read(`${kind}:${scope.id}`, force, () =>
              kind === "task"
                ? env.service.projectTasks(scope.id)
                : env.service.projectScopeItems(kind, scope),
            );
            result = read.value;
            oldestRead = Math.min(oldestRead ?? read.at, read.at);
          } catch (error) {
            if (current())
              entry.error = `${scope.projectName}${scope.executionName ? ` / ${scope.executionName}` : ""}: ${env.service.safeError(error)}`;
            return;
          }
          if (!current()) return;
          // A requirement linked to several executions keeps the first one as its context.
          for (const item of result)
            if (!items.has(item.id))
              items.set(item.id, {
                ...item,
                projectId: scope.projectId,
                projectName: scope.projectName,
                executionId: scope.executionId,
                executionName: scope.executionName,
              });
        }
        const list = [...items.values()];
        if (kind === "task") Object.assign(entry, { tasks: list, tasksLoaded: true });
        else if (kind === "bug") Object.assign(entry, { bugs: list, bugsLoaded: true });
        else Object.assign(entry, { stories: list, storiesLoaded: true });
        entry.listUpdatedAt = {
          ...entry.listUpdatedAt,
          [kind]: new Date(oldestRead ?? Date.now()).toISOString(),
        };
      }
    } catch (error) {
      if (current()) entry.error = env.service.safeError(error);
    } finally {
      if (this.request === request) entry.loading = false;
      if (current()) await env.publish();
    }
  }
}
