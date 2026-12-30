import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listRefreshMinutes: 5,
  windowState: { focused: true },
  showWarningMessage: vi.fn(async (): Promise<string | undefined> => undefined),
  showInformationMessage: vi.fn(
    async (..._args: string[]): Promise<string | undefined> => undefined,
  ),
  showErrorMessage: vi.fn(async () => undefined),
  showOpenDialog: vi.fn(async (_options?: unknown): Promise<unknown[] | undefined> => undefined),
  pickWorkMember: vi.fn(),
  executeCommand: vi.fn(async (..._args: unknown[]) => undefined),
  statusBar: {
    show: vi.fn(),
    dispose: vi.fn(),
    text: "",
    name: "",
    command: undefined as string | undefined,
    tooltip: undefined as unknown,
  },
}));

vi.mock("./MemberPicker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./MemberPicker")>()),
  pickWorkMember: mocks.pickWorkMember,
}));

vi.mock("vscode", () => ({
  window: {
    createStatusBarItem: () => mocks.statusBar,
    showWarningMessage: mocks.showWarningMessage,
    showInformationMessage: mocks.showInformationMessage,
    showErrorMessage: mocks.showErrorMessage,
    showOpenDialog: mocks.showOpenDialog,
    onDidChangeActiveColorTheme: () => ({ dispose: () => undefined }),
    activeColorTheme: { kind: 2 },
    get state() {
      return mocks.windowState;
    },
  },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ExtensionKind: { UI: 1, Workspace: 2 },
  ViewColumn: { One: 1 },
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  ConfigurationTarget: { Global: 1 },
  commands: { executeCommand: mocks.executeCommand },
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({
      get: <T>(key: string, fallback: T) =>
        key === "listRefreshMinutes" ? mocks.listRefreshMinutes : fallback,
    }),
  },
  MarkdownString: class {
    value: string;
    isTrusted?: boolean | { enabledCommands: readonly string[] };

    constructor(value = "") {
      this.value = value;
    }

    appendMarkdown(value: string): this {
      this.value += value;
      return this;
    }
  },
  ThemeIcon: class {},
  Uri: {
    joinPath: () => ({}),
    file: (path: string) => ({
      fsPath: path,
      with: ({ query }: { query: string }) => ({ fsPath: path, query }),
    }),
  },
  env: {
    clipboard: { writeText: vi.fn(async () => undefined) },
    get remoteName() {
      return undefined as string | undefined;
    },
  },
}));

import { ZenTaoError } from "@zentao-workbench/client";
import type {
  ExtensionToWebviewMessage,
  ExtensionViewState,
  WebviewToExtensionMessage,
  WorkItemDetailView,
  WorkMember,
} from "@zentao-workbench/protocol";
import { configureDiagnostics } from "./diagnostics";
import { updateStatus } from "./update-status";
import type { WorkItemService } from "./WorkItemService";
import { ZenTaoViewProvider } from "./ZenTaoViewProvider";

let logging: ReturnType<typeof configureDiagnostics> | undefined;

const imageFolders: string[] = [];
/** A real image file, since opening checks that the local copy still exists. */
async function imageFile(name = "cached.png") {
  const folder = await mkdtemp(join(tmpdir(), "zentao-image-test-"));
  imageFolders.push(folder);
  const path = join(folder, name);
  await writeFile(path, "png");
  return path;
}
afterEach(async () => {
  for (const folder of imageFolders.splice(0)) await rm(folder, { recursive: true, force: true });
});

function context(initialValues: Record<string, unknown> = {}, password?: string) {
  const values = new Map<string, unknown>(Object.entries(initialValues));
  return {
    subscriptions: [],
    extensionUri: {},
    globalStorageUri: { fsPath: "D:\\storage" },
    globalState: {
      get: <T>(key: string, fallback?: T) => (values.get(key) as T | undefined) ?? fallback,
      update: vi.fn(async (key: string, value: unknown) => {
        values.set(key, value);
      }),
    },
    workspaceState: (() => {
      const workspace = new Map<string, unknown>();
      return {
        get: <T>(key: string) => workspace.get(key) as T | undefined,
        update: async (key: string, value: unknown) => void workspace.set(key, value),
      };
    })(),
    secrets: {
      get: vi.fn(async () => password),
      store: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      onDidChange: vi.fn((_listener: (event: { key: string }) => void) => ({
        dispose: () => undefined,
      })),
    },
  } as unknown as import("vscode").ExtensionContext;
}

const detail: WorkItemDetailView = {
  kind: "task",
  id: 12,
  title: "完成接口",
  status: "进行中",
  statusKey: "doing",
  assignee: "developer",
  dueState: "today",
  terminal: false,
  url: "http://zentao.local/task-view-12.html",
  description: "详情",
  images: [],
  comments: [],
  efforts: [{ id: 11, date: "2026-09-02", consumed: 4, left: 4, work: "第一部分" }],
  availableActions: ["comment", "finish-task", "log-hours"],
};

interface ProviderInternals {
  channel: { post(message: ExtensionToWebviewMessage): void };
  state: ExtensionViewState;
  connection: { resumeIfOffline(userAction?: boolean): Promise<void> };
  service: WorkItemService;
  handleMessage(message: WebviewToExtensionMessage): Promise<void>;
  refreshWorkItems(force?: boolean, background?: boolean): Promise<unknown>;
  updateReminderPresentation(summary: {
    overdueCount: number;
    dueTodayCount: number;
    dueSoonCount: number;
    notStartedCount: number;
    inProgressCount: number;
    reminderCount: number;
    updatedAt: string;
    cached: boolean;
  }): void;
}

async function createProvider(savedContext = context()) {
  const provider = await ZenTaoViewProvider.create(savedContext);
  const internals = provider as unknown as ProviderInternals;
  internals.state.connection.status = "ready";
  internals.state.workbench.selected = { ...detail };
  const submit = vi.spyOn(internals.service, "submitAction").mockResolvedValue(undefined);
  vi.spyOn(internals.service, "refresh").mockResolvedValue({
    tasks: [],
    bugs: [],
    updatedAt: new Date().toISOString(),
  });
  vi.spyOn(internals.service, "detail").mockResolvedValue({ ...detail });
  vi.spyOn(internals.service, "browseItems").mockResolvedValue([]);
  vi.spyOn(internals.service, "cachedBrowse").mockResolvedValue(undefined);
  vi.spyOn(internals.service, "cachedDetail").mockResolvedValue(undefined);
  vi.spyOn(internals.service, "savePersonalDetail").mockResolvedValue(undefined);
  vi.spyOn(internals.service, "cleanImages").mockResolvedValue(0);
  vi.spyOn(internals.service, "protectImages").mockImplementation(() => undefined);
  return { provider, internals, submit };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  mocks.listRefreshMinutes = 5;
  mocks.windowState.focused = true;
  logging?.dispose();
  mocks.pickWorkMember.mockReset();
  mocks.showWarningMessage.mockClear();
  mocks.showInformationMessage.mockClear();
  mocks.showErrorMessage.mockClear();
  mocks.showOpenDialog.mockClear();
  mocks.statusBar.show.mockClear();
  mocks.statusBar.dispose.mockClear();
  mocks.statusBar.tooltip = undefined;
});

it("keeps the single work item saved by earlier versions as the first recent item", async () => {
  const { currentWorkItem, recentWorkItems, rememberCurrentWorkItem } = await import(
    "./currentWorkItem"
  );
  const values = new Map<string, unknown>([
    [
      "zentao.currentWorkItem.v1",
      { kind: "task", id: 12, baseUrl: "https://zt", account: "alice", at: "2026-11-10T08:00:00Z" },
    ],
  ]);
  const state = {
    keys: () => [...values.keys()],
    get: <T>(key: string) => values.get(key) as T | undefined,
    update: async (key: string, value: unknown) => void values.set(key, value),
  };
  const profile = { baseUrl: "https://zt", account: "alice" };
  const now = new Date("2026-11-10T10:00:00Z");
  expect(currentWorkItem(state, profile, now)).toEqual({ kind: "task", id: 12 });
  await rememberCurrentWorkItem(state, profile, { kind: "bug", id: 5 }, now);
  expect(recentWorkItems(state, profile, now)).toEqual([
    { kind: "bug", id: 5 },
    { kind: "task", id: 12 },
  ]);
});

describe("project browsing", () => {
  async function browser(savedContext = context()) {
    const result = await createProvider(savedContext);
    const { internals } = result;
    internals.state.connection.profile.account = "alice";
    internals.state.workbench.tasks = [{ ...detail }];
    const programs = vi
      .spyOn(internals.service, "browsePrograms")
      .mockResolvedValue([{ id: 101, name: "Platform" }]);
    const projects = vi.spyOn(internals.service, "browseProjects").mockResolvedValue([
      { id: 1, name: "Project", status: "doing", multiple: true },
      { id: 2, name: "No iterations", status: "doing", multiple: false },
    ]);
    const executions = vi.spyOn(internals.service, "projectExecutions").mockResolvedValue([
      { id: 11, projectId: 1, name: "Sprint", status: "wait" },
      { id: 12, projectId: 1, name: "Closed sprint", status: "closed" },
    ]);
    const tasks = vi.spyOn(internals.service, "projectTasks").mockResolvedValue([
      { ...detail, id: 21, assigneeAccount: "alice" },
      { ...detail, id: 22, assigneeAccount: "bob", statusKey: "done", terminal: true },
    ]);
    return { ...result, programs, projects, executions, tasks };
  }

  it("requires a program selection, loads only that program and clears the old team scope on switch", async () => {
    const saved = context();
    const { provider, internals, programs, projects, tasks } = await browser(saved);
    programs.mockResolvedValue([
      { id: 101, name: "Platform" },
      { id: 102, name: "Operations" },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(projects).not.toHaveBeenCalled();
    await internals.handleMessage({ type: "workbench/select-programs", ids: [999] });
    expect(projects).not.toHaveBeenCalled();
    await internals.handleMessage({ type: "workbench/select-programs", ids: [101] });
    expect(projects).toHaveBeenCalledWith(101);
    await internals.handleMessage({ type: "workbench/select-projects", ids: [2] });
    expect(tasks).toHaveBeenCalledWith(2);
    internals.state.workbench.selected = { ...detail };
    projects.mockResolvedValue([]);
    await internals.handleMessage({ type: "workbench/select-programs", ids: [102] });
    expect(projects).toHaveBeenLastCalledWith(102);
    expect(internals.state.workbench.selected).toBeUndefined();
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      programIds: [102],
      projectIds: [],
      scopeIds: undefined,
      projects: [],
      projectsLoaded: true,
      executions: [],
      tasks: [],
      tasksLoaded: false,
      filters: { statuses: ["wait", "doing"], assignee: "", search: "", sort: "deadline" },
    });
    expect(saved.globalState.get("zentao.projectBrowser")).toMatchObject({ programIds: [102] });
    provider.dispose();
  });

  it("loads Bug and requirement tabs on first view per scope and refreshes only the shown tab", async () => {
    const saved = context();
    const { provider, internals, tasks } = await browser(saved);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const scoped = vi
      .spyOn(internals.service, "projectScopeItems")
      .mockImplementation(async (kind, scope) => [
        { ...detail, kind, id: 100 + (scope.executionId ?? scope.projectId), statusKey: "active" },
      ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    await internals.handleMessage({ type: "workbench/select-programs", ids: [101] });
    await internals.handleMessage({ type: "workbench/select-projects", ids: [1, 2] });
    expect(scoped).not.toHaveBeenCalled();

    now += 60_000;
    await internals.handleMessage({ type: "workbench/project-kind", kind: "bug" });
    // The wait sprint and the non-iterative project; the closed sprint is outside the default statuses.
    expect(scoped.mock.calls).toEqual([
      ["bug", expect.objectContaining({ projectId: 1, executionId: 11 })],
      ["bug", expect.objectContaining({ id: 2, projectId: 2, projectName: "No iterations" })],
    ]);
    const project = internals.state.workbench.projectBrowse;
    expect(project).toMatchObject({ kind: "bug", bugsLoaded: true, tasksLoaded: true });
    expect(project?.bugs?.map((item) => [item.id, item.executionName])).toEqual([
      [111, "Sprint"],
      [102, undefined],
    ]);
    expect(saved.globalState.get("zentao.projectBrowser")).toMatchObject({ kind: "bug" });

    await internals.handleMessage({
      type: "workbench/project-filters",
      kind: "bug",
      filters: { statuses: [], assignee: "", search: "", sort: "id", due: "overdue" },
    });
    expect(project?.bugFilters?.due).toBe("overdue");
    expect(project?.filters.due).toBeUndefined();

    await internals.handleMessage({ type: "workbench/project-kind", kind: "story" });
    expect(project?.storiesLoaded).toBe(true);
    expect(scoped).toHaveBeenCalledTimes(4);
    await internals.handleMessage({ type: "workbench/project-kind", kind: "bug" });
    expect(scoped).toHaveBeenCalledTimes(4);

    const taskReads = tasks.mock.calls.length;
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(scoped).toHaveBeenCalledTimes(6);
    expect(scoped.mock.calls.slice(-2).map(([kind]) => kind)).toEqual(["bug", "bug"]);
    expect(tasks).toHaveBeenCalledTimes(taskReads);
    expect(project).toMatchObject({ bugsLoaded: true, tasksLoaded: true, storiesLoaded: true });
    await internals.handleMessage({ type: "workbench/project-kind", kind: "task" });
    expect(tasks).toHaveBeenCalledTimes(taskReads);

    now += 60_000;
    await internals.handleMessage({ type: "workbench/project-kind", kind: "bug" });
    expect(scoped).toHaveBeenCalledTimes(6);
    await internals.handleMessage({ type: "workbench/project-kind", kind: "task" });
    expect(tasks).toHaveBeenCalledTimes(taskReads + 2);

    tasks.mockRejectedValueOnce(new Error("Tasks unavailable"));
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(project?.error).toBeTruthy();
    await internals.handleMessage({ type: "workbench/project-kind", kind: "bug" });
    expect(project?.error).toBeUndefined();
    expect(scoped).toHaveBeenCalledTimes(6);
    provider.dispose();
  });

  it("loads the newest project tab while another tab's read is still pending", async () => {
    const { provider, internals } = await browser();
    const scoped = vi.spyOn(internals.service, "projectScopeItems").mockResolvedValue([]);
    let release: () => void = () => {};
    scoped.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    );
    try {
      await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
      await internals.handleMessage({ type: "workbench/select-programs", ids: [101] });
      await internals.handleMessage({ type: "workbench/select-projects", ids: [1] });
      const bugs = internals.handleMessage({ type: "workbench/project-kind", kind: "bug" });
      await vi.waitFor(() => expect(scoped).toHaveBeenCalledWith("bug", expect.anything()));
      await internals.handleMessage({ type: "workbench/project-kind", kind: "story" });
      expect(scoped).toHaveBeenCalledWith("story", expect.anything());
      release();
      await bugs;
      expect(internals.state.workbench.projectBrowse).toMatchObject({
        kind: "story",
        storiesLoaded: true,
        bugsLoaded: false,
        loading: false,
      });
    } finally {
      release();
      provider.dispose();
    }
  });

  it("restores the program for the same identity and clears an inaccessible saved program", async () => {
    const saved = context({
      "zentao.projectBrowser": {
        identity: JSON.stringify(["", "alice"]),
        programIds: [102],
        projectIds: [2],
        executionStatuses: ["doing", "wait"],
      },
    });
    const { provider, internals, programs, projects, tasks } = await browser(saved);
    programs.mockResolvedValue([
      { id: 101, name: "Platform" },
      { id: 102, name: "Operations" },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(projects).toHaveBeenCalledWith(102);
    expect(tasks).toHaveBeenCalledWith(2);
    programs.mockResolvedValue([
      { id: 101, name: "Platform" },
      { id: 103, name: "New" },
    ]);
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(projects).toHaveBeenCalledTimes(1);
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      programIds: [],
      projectIds: [],
      projects: [],
      tasks: [],
    });
    provider.dispose();
  });

  it("discards a previous program's in-flight project list and retains scope on failure", async () => {
    const { provider, internals, programs, projects } = await browser();
    programs.mockResolvedValue([
      { id: 101, name: "Platform" },
      { id: 102, name: "Operations" },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    let finish!: (value: Awaited<ReturnType<WorkItemService["browseProjects"]>>) => void;
    projects.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const old = internals.handleMessage({ type: "workbench/select-programs", ids: [101] });
    await vi.waitFor(() => expect(projects).toHaveBeenCalledWith(101));
    projects.mockRejectedValueOnce(new ZenTaoError("permission_error", "Denied"));
    await internals.handleMessage({ type: "workbench/select-programs", ids: [102] });
    finish([{ id: 99, name: "Old program project", status: "doing" }]);
    await old;
    expect(projects.mock.calls).toEqual([[101], [102]]);
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      programIds: [102],
      projects: [],
      projectsLoaded: false,
      error: "Denied",
      loading: false,
    });
    provider.dispose();
  });

  it("loads only the selected scope, preserves personal data and avoids project polling", async () => {
    const { provider, internals, programs, projects, executions, tasks } = await browser();
    const personal = internals.state.workbench.tasks;
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(projects).toHaveBeenCalledTimes(1);
    expect(programs).toHaveBeenCalledTimes(1);
    expect(projects).toHaveBeenCalledWith(101);
    expect(executions).not.toHaveBeenCalled();
    await internals.handleMessage({ type: "workbench/select-projects", ids: [1] });
    expect(executions).toHaveBeenCalledWith(1);
    expect(tasks).toHaveBeenCalledWith(11);
    await internals.handleMessage({ type: "workbench/select-scopes", ids: [11] });
    expect(tasks).toHaveBeenCalledTimes(1);
    expect(internals.state.workbench.projectBrowse?.tasks).toHaveLength(2);
    expect(internals.state.workbench.tasks).toBe(personal);
    await provider.refreshVisibleList();
    expect(tasks).toHaveBeenCalledTimes(1);
    await internals.handleMessage({ type: "workbench/select-view", mode: "personal" });
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(projects).toHaveBeenCalledTimes(1);
    expect(tasks).toHaveBeenCalledTimes(1);
    Object.assign(provider, { view: { visible: true } });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
    await provider.refreshVisibleList();
    expect(tasks).toHaveBeenCalledTimes(1);
    await provider.refreshVisibleList("open");
    expect(tasks).toHaveBeenCalledTimes(2);
    provider.dispose();
  });

  it("unions selected programs, deduplicates projects and skips selected descendants of a selected parent", async () => {
    const { provider, internals, programs, projects } = await browser();
    programs.mockResolvedValue([
      { id: 101, name: "Platform" },
      { id: 102, name: "Subprogram", parentId: 101 },
      { id: 103, name: "Operations" },
    ]);
    projects.mockImplementation(async (id) =>
      id === 101
        ? [
            { id: 1, name: "Platform", status: "doing" },
            { id: 2, name: "Shared", status: "doing" },
          ]
        : [
            { id: 2, name: "Shared", status: "doing" },
            { id: 3, name: "Operations", status: "doing" },
          ],
    );
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    await internals.handleMessage({ type: "workbench/select-programs", ids: [103, 102, 101] });
    expect(projects.mock.calls).toEqual([[101], [103]]);
    expect(internals.state.workbench.projectBrowse?.projects.map((item) => item.id)).toEqual([
      1, 2, 3,
    ]);
    await internals.handleMessage({ type: "workbench/select-programs", ids: [103] });
    expect(projects).toHaveBeenCalledTimes(2);
    expect(internals.state.workbench.projectBrowse?.projects.map((item) => item.id)).toEqual([
      2, 3,
    ]);
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(projects.mock.calls).toEqual([[101], [103], [103]]);
    provider.dispose();
  });

  it("shares in-flight program reads across consecutive multi-selection changes", async () => {
    const { provider, internals, programs, projects } = await browser();
    programs.mockResolvedValue([
      { id: 101, name: "Platform" },
      { id: 103, name: "Operations" },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    let finish!: (value: Awaited<ReturnType<WorkItemService["browseProjects"]>>) => void;
    projects.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = internals.handleMessage({ type: "workbench/select-programs", ids: [101] });
    await vi.waitFor(() => expect(projects).toHaveBeenCalledWith(101));
    const second = internals.handleMessage({ type: "workbench/select-programs", ids: [101, 103] });
    finish([{ id: 99, name: "Platform", status: "doing" }]);
    await Promise.all([first, second]);
    expect(projects.mock.calls).toEqual([[101], [103]]);
    expect(internals.state.workbench.projectBrowse?.programIds).toEqual([101, 103]);
    expect(internals.state.workbench.projectBrowse?.projects.map((item) => item.id)).toEqual([
      1, 2, 99,
    ]);
    provider.dispose();
  });

  it("does not publish a partial union when one selected program fails", async () => {
    const { provider, internals, programs, projects } = await browser();
    programs.mockResolvedValue([
      { id: 101, name: "Platform" },
      { id: 103, name: "Operations" },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    projects
      .mockResolvedValueOnce([{ id: 1, name: "Platform", status: "doing" }])
      .mockRejectedValueOnce(new ZenTaoError("permission_error", "Denied"));
    await internals.handleMessage({ type: "workbench/select-programs", ids: [101, 103] });
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      programIds: [101, 103],
      projects: [],
      projectsLoaded: false,
      error: "Denied",
      loading: false,
    });
    provider.dispose();
  });

  it("combines project tasks with matching executions, reuses reads and remembers an explicitly empty scope", async () => {
    const saved = context();
    const { provider, internals, projects, executions, tasks } = await browser(saved);
    executions.mockResolvedValue([
      { id: 11, projectId: 1, name: "Doing", status: "doing" },
      { id: 12, projectId: 1, name: "Wait", status: "wait" },
      { id: 13, projectId: 1, name: "Closed", status: "closed" },
    ]);
    tasks.mockImplementation(async (id) => [{ ...detail, id: id + 100 }]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    await internals.handleMessage({ type: "workbench/select-projects", ids: [1, 2] });
    expect(executions.mock.calls).toEqual([[1]]);
    expect(tasks.mock.calls).toEqual([[11], [12], [2]]);
    expect(internals.state.workbench.projectBrowse?.tasks).toEqual([
      expect.objectContaining({ id: 111, projectId: 1, executionId: 11, executionName: "Doing" }),
      expect.objectContaining({ id: 112, projectId: 1, executionId: 12 }),
      expect.objectContaining({ id: 102, projectId: 2, executionId: undefined }),
    ]);
    const { navigationWorkItems } = await import("@zentao-workbench/protocol");
    await internals.handleMessage({
      type: "workbench/project-filters",
      filters: {
        statuses: [],
        assignee: "",
        search: "",
        sort: "id",
        groupBy: "execution",
      },
    });
    expect(navigationWorkItems(internals.state.workbench, "task").map((item) => item.id)).toEqual([
      111, 112, 102,
    ]);
    expect(tasks).toHaveBeenCalledTimes(3);
    await internals.handleMessage({
      type: "workbench/execution-statuses",
      statuses: ["doing", "closed"],
    });
    expect(tasks.mock.calls).toEqual([[11], [12], [2], [13]]);
    expect(internals.state.workbench.projectBrowse?.tasks.map((item) => item.id)).toEqual([
      111, 113, 102,
    ]);
    await internals.handleMessage({ type: "workbench/select-scopes", ids: [13] });
    expect(tasks).toHaveBeenCalledTimes(4);
    expect(internals.state.workbench.projectBrowse?.tasks.map((item) => item.id)).toEqual([113]);
    await internals.handleMessage({ type: "workbench/select-scopes", ids: [] });
    projects.mockResolvedValue([{ id: 1, name: "Project", status: "doing", multiple: true }]);
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(tasks).toHaveBeenCalledTimes(4);
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      scopeIds: [],
      tasks: [],
      tasksLoaded: true,
    });
    provider.dispose();
    const reopened = await browser(saved);
    await reopened.internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(reopened.tasks).not.toHaveBeenCalled();
    expect(reopened.internals.state.workbench.projectBrowse).toMatchObject({
      projectIds: [1],
      scopeIds: [],
    });
    reopened.provider.dispose();
  });

  it("keeps task unions complete, deduplicates IDs and retries only failed scopes", async () => {
    const { provider, internals, executions, tasks } = await browser();
    executions.mockResolvedValue([
      { id: 11, projectId: 1, name: "First", status: "doing" },
      { id: 12, projectId: 1, name: "Second", status: "wait" },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    tasks
      .mockResolvedValueOnce([{ ...detail, id: 21 }])
      .mockRejectedValueOnce(new ZenTaoError("permission_error", "Denied"));
    await internals.handleMessage({ type: "workbench/select-projects", ids: [1] });
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      tasks: [],
      tasksLoaded: false,
      error: "Project / Second: Denied",
      loading: false,
    });
    tasks.mockResolvedValueOnce([
      { ...detail, id: 21 },
      { ...detail, id: 22 },
    ]);
    await internals.handleMessage({ type: "workbench/select-projects", ids: [1] });
    expect(tasks.mock.calls).toEqual([[11], [12], [12]]);
    expect(internals.state.workbench.projectBrowse?.tasks.map((item) => item.id)).toEqual([21, 22]);
    provider.dispose();
  });

  it("shares pending task reads and rejects stale results after narrowing execution scope", async () => {
    const { provider, internals, executions, tasks } = await browser();
    executions.mockResolvedValue([
      { id: 11, projectId: 1, name: "First", status: "doing" },
      { id: 12, projectId: 1, name: "Second", status: "wait" },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    let finish!: (value: Awaited<ReturnType<WorkItemService["projectTasks"]>>) => void;
    tasks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const old = internals.handleMessage({ type: "workbench/select-projects", ids: [1] });
    await vi.waitFor(() => expect(tasks).toHaveBeenCalledWith(11));
    const latest = internals.handleMessage({ type: "workbench/select-scopes", ids: [11] });
    finish([{ ...detail, id: 31 }]);
    await Promise.all([old, latest]);
    expect(tasks.mock.calls).toEqual([[11]]);
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      scopeIds: [11],
      tasks: [{ id: 31 }],
    });
    provider.dispose();
  });

  it("remembers a cleared selection even with a single available program, across refresh and restart", async () => {
    const saved = context();
    const { provider, internals, projects } = await browser(saved);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(projects).toHaveBeenCalledWith(101);
    await internals.handleMessage({ type: "workbench/select-programs", ids: [] });
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(projects).toHaveBeenCalledTimes(1);
    expect(internals.state.workbench.projectBrowse).toMatchObject({ programIds: [], projects: [] });
    provider.dispose();
    const reopened = await browser(saved);
    await reopened.internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(reopened.projects).not.toHaveBeenCalled();
    expect(reopened.internals.state.workbench.projectBrowse?.programIds).toEqual([]);
    reopened.provider.dispose();
  });

  it("opens non-iterative project tasks directly and discards a superseded execution read", async () => {
    const { provider, internals, executions, tasks } = await browser();
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    let finish!: (value: Awaited<ReturnType<WorkItemService["projectExecutions"]>>) => void;
    executions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const old = internals.handleMessage({ type: "workbench/select-projects", ids: [1] });
    await vi.waitFor(() => expect(executions).toHaveBeenCalled());
    await internals.handleMessage({ type: "workbench/select-projects", ids: [2] });
    expect(tasks).toHaveBeenCalledWith(2);
    finish([{ id: 999, projectId: 1, name: "Old result", status: "doing" }]);
    await old;
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      projectIds: [2],
      executions: [],
      tasksLoaded: true,
      loading: false,
    });
    provider.dispose();
  });

  it("shares in-flight project reads across view toggles and rejects results from an old connection", async () => {
    const { provider, internals, projects } = await browser();
    let finish!: (value: Awaited<ReturnType<WorkItemService["browseProjects"]>>) => void;
    projects.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    await vi.waitFor(() => expect(projects).toHaveBeenCalledTimes(1));
    await internals.handleMessage({ type: "workbench/select-view", mode: "personal" });
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(projects).toHaveBeenCalledTimes(1);
    internals.state.connection = {
      ...internals.state.connection,
      profile: { ...internals.state.connection.profile, account: "other" },
    };
    internals.state.workbench = { ...internals.state.workbench, projectBrowse: undefined };
    finish([{ id: 99, name: "Old connection project", status: "doing" }]);
    await first;
    expect(internals.state.workbench.projectBrowse).toBeUndefined();
    provider.dispose();
  });

  it("defaults to active team tasks and allows clearing statuses without fetching again", async () => {
    const { provider, internals, tasks } = await browser();
    const { navigationWorkItems } = await import("@zentao-workbench/protocol");
    tasks.mockResolvedValue([
      { ...detail, id: 21, statusKey: "wait" },
      { ...detail, id: 22, statusKey: "doing" },
      { ...detail, id: 23, statusKey: "done", terminal: true },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    await internals.handleMessage({ type: "workbench/select-projects", ids: [2] });
    const visibleIds = () =>
      navigationWorkItems(internals.state.workbench, "task").map((item) => item.id);
    expect(visibleIds()).toEqual([21, 22]);
    const filters = internals.state.workbench.projectBrowse?.filters;
    if (!filters) throw new Error("Missing project filters");
    await internals.handleMessage({
      type: "workbench/project-filters",
      filters: { ...filters, statuses: [] },
    });
    expect(visibleIds()).toEqual([21, 22, 23]);
    expect(tasks).toHaveBeenCalledTimes(1);
    await internals.handleMessage({ type: "workbench/select-projects", ids: [1] });
    expect(visibleIds()).toEqual([21, 22, 23]);
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(visibleIds()).toEqual([21, 22, 23]);
    expect(internals.state.workbench.projectBrowse?.filters.statuses).toEqual([]);
    provider.dispose();
  });

  it("keeps navigation within filtered team tasks and refreshes a stale snapshot", async () => {
    const { provider, internals, tasks } = await browser();
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    await internals.handleMessage({ type: "workbench/select-projects", ids: [2] });
    await internals.handleMessage({
      type: "workbench/project-filters",
      filters: { statuses: [], assignee: "alice", search: "", sort: "deadline" },
    });
    const { navigationWorkItems } = await import("@zentao-workbench/protocol");
    expect(navigationWorkItems(internals.state.workbench, "task").map((item) => item.id)).toEqual([
      21,
    ]);
    expect(navigationWorkItems(internals.state.workbench, "bug")).toEqual([]);
    const snapshot = internals.state.workbench.projectBrowse;
    if (!snapshot) throw new Error("Missing project state");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
    await internals.handleMessage({ type: "workbench/select-view", mode: "personal" });
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(tasks).toHaveBeenCalledTimes(2);
    expect(snapshot.filters.assignee).toBe("alice");
    provider.dispose();
  });

  it("does not load saved selections from another account, and retains data after refresh failure", async () => {
    const saved = context({
      "zentao.projectBrowser": {
        identity: JSON.stringify(["https://old.example/", "other"]),
        projectIds: [99],
      },
    });
    const { provider, internals } = await createProvider(saved);
    vi.spyOn(internals.service, "browsePrograms").mockResolvedValue([{ id: 101, name: "Allowed" }]);
    vi.spyOn(internals.service, "browseProjects").mockResolvedValue([
      { id: 1, name: "Allowed", status: "doing" },
    ]);
    await internals.handleMessage({ type: "workbench/select-view", mode: "project" });
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      projectIds: [],
    });
    vi.mocked(internals.service.browseProjects).mockRejectedValue(
      new ZenTaoError("permission_error", "Denied"),
    );
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(internals.state.workbench.projectBrowse).toMatchObject({
      projects: [{ id: 1 }],
      error: "Denied",
      loading: false,
    });
    provider.dispose();
  });
});

async function visibleProvider() {
  const result = await createProvider();
  const view = { visible: true };
  Object.assign(result.provider, { view });
  result.internals.state.workbench.selected = undefined;
  result.internals.state.workbench.activeKind = "task";
  result.internals.state.workbench.browse = {
    task: {
      items: [detail],

      statuses: ["doing"],
      loaded: true,
      loading: false,
      updatedAt: new Date().toISOString(),
    },
  };
  return { ...result, view };
}

it("checks new assignments with the sidebar hidden and keeps the deadline cadence independent", async () => {
  vi.useFakeTimers();
  const { provider, internals, view } = await visibleProvider();
  const load = vi.mocked(internals.service.browseItems);
  provider.startReminders();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(load).toHaveBeenCalledTimes(1);
  expect(internals.service.refresh).toHaveBeenCalledTimes(2);
  expect(internals.service.refresh).toHaveBeenLastCalledWith(true, undefined);
  view.visible = false;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(load).toHaveBeenCalledTimes(1);
  // Initial deadline read, three assignment checks and the next fifteen-minute deadline read.
  expect(internals.service.refresh).toHaveBeenCalledTimes(5);
  provider.dispose();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(internals.service.refresh).toHaveBeenCalledTimes(5);
});

it("detects assignments on live personal refreshes but ignores cached snapshots and member lists", async () => {
  vi.useFakeTimers();
  const { provider, internals } = await createProvider();
  onTestFinished(() => provider.dispose());
  const account = internals.state.connection.profile.account;
  const live = {
    ...detail,
    assigneeAccount: account,
    deadline: undefined,
    dueState: "none" as const,
  };
  const refresh = vi.mocked(internals.service.refresh);
  refresh.mockResolvedValue({
    tasks: [],
    bugs: [],
    updatedAt: new Date().toISOString(),
    live: true,
  });
  await internals.refreshWorkItems(true);
  refresh.mockResolvedValue({
    tasks: [live],
    bugs: [],
    updatedAt: new Date().toISOString(),
    live: false,
  });
  await internals.refreshWorkItems(); // A recent offline snapshot is not a live assignment.
  expect(mocks.showInformationMessage).not.toHaveBeenCalled();
  refresh.mockResolvedValue({
    tasks: [live],
    bugs: [],
    updatedAt: new Date().toISOString(),
    live: true,
  });
  await internals.refreshWorkItems(true);
  expect(mocks.showInformationMessage).toHaveBeenCalledWith(
    expect.stringContaining("任务 #12"),
    "查看工作项",
  );
  mocks.showInformationMessage.mockClear();
  // A visible member list does not publish a personal snapshot.
  vi.mocked(internals.service.browseItems).mockResolvedValue([{ ...live, id: 99 }]);
  internals.state.workbench.memberView = {
    member: { id: 77, account: "member", displayName: "Member" },
  };
  await internals.handleMessage({ type: "workbench/select-kind", kind: "task" });
  expect(mocks.showInformationMessage).not.toHaveBeenCalled();
});

it("checks visible list freshness on focus and uses a separate periodic interval", async () => {
  vi.useFakeTimers();
  const { provider, internals, view } = await visibleProvider();
  const load = vi.mocked(internals.service.browseItems);
  await provider.refreshVisibleList("open");
  expect(load).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2 * 60_000);
  await provider.refreshVisibleList();
  expect(load).not.toHaveBeenCalled();
  await provider.refreshVisibleList("open");
  expect(load).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(5 * 60_000);
  view.visible = false;
  await provider.refreshVisibleList("open");
  expect(load).toHaveBeenCalledTimes(1);
  view.visible = true;
  await provider.refreshVisibleList();
  expect(load).toHaveBeenCalledTimes(2);
  provider.dispose();
});

it("polls only in the focused window and checks focus against the configured interval", async () => {
  vi.useFakeTimers();
  const { provider, internals } = await visibleProvider();
  const load = vi.mocked(internals.service.browseItems);
  // Every IDE window is its own client: an unfocused window does not poll.
  mocks.windowState.focused = false;
  vi.advanceTimersByTime(5 * 60_000);
  await provider.refreshVisibleList();
  expect(load).not.toHaveBeenCalled();
  // Focusing it refreshes a list older than the configured interval.
  mocks.windowState.focused = true;
  await provider.refreshVisibleList("focus");
  expect(load).toHaveBeenCalledTimes(1);
  // Frequent window switching does not refresh before that interval.
  vi.advanceTimersByTime(3 * 60_000);
  await provider.refreshVisibleList("focus");
  expect(load).toHaveBeenCalledTimes(1);
  // With periodic refresh off, focus keeps the 2-minute opening check.
  mocks.listRefreshMinutes = 0;
  await provider.refreshVisibleList("focus");
  expect(load).toHaveBeenCalledTimes(2);
  // Focus rereads assignment only; showing the panel rereads history relations too.
  expect(load).toHaveBeenLastCalledWith("task", undefined, { full: false, allHistory: false });
  vi.advanceTimersByTime(3 * 60_000);
  await provider.refreshVisibleList("show");
  expect(load).toHaveBeenLastCalledWith("task", undefined, { full: true, allHistory: false });
  provider.dispose();
});

it("marks a list whose history was cut short and loads all of it on request", async () => {
  const { provider, internals } = await visibleProvider();
  const load = vi.mocked(internals.service.browseItems);
  const limited = vi.spyOn(internals.service, "historyLimited").mockReturnValue(true);
  await internals.handleMessage({ type: "workbench/refresh" });
  expect(internals.state.workbench.browse?.task?.historyLimited).toBe(true);
  limited.mockReturnValue(false);
  await internals.handleMessage({ type: "workbench/load-all-history", kind: "task" });
  expect(load).toHaveBeenLastCalledWith("task", undefined, { full: true, allHistory: true });
  expect(internals.state.workbench.browse?.task?.historyLimited).toBe(false);
  provider.dispose();
});

it("disables periodic requests without disabling opening checks and never refreshes an open detail", async () => {
  vi.useFakeTimers();
  const { provider, internals } = await visibleProvider();
  const load = vi.mocked(internals.service.browseItems);
  mocks.listRefreshMinutes = 0;
  vi.advanceTimersByTime(30 * 60_000);
  await provider.refreshVisibleList();
  expect(load).not.toHaveBeenCalled();
  internals.state.workbench.selected = detail;
  await provider.refreshVisibleList("open");
  expect(load).not.toHaveBeenCalled();
  expect(internals.service.detail).not.toHaveBeenCalled();
  internals.state.workbench.selected = undefined;
  await provider.refreshVisibleList("open");
  expect(load).toHaveBeenCalledTimes(1);
  provider.dispose();
});

it("keeps rows and filters while coalescing background requests for a member", async () => {
  vi.useFakeTimers();
  const { provider, internals } = await visibleProvider();
  internals.state.workbench.memberView = {
    member: { id: 77, account: "member", displayName: "Member" },
  };
  let resolve!: (items: (typeof detail)[]) => void;
  const load = vi.mocked(internals.service.browseItems).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  vi.advanceTimersByTime(5 * 60_000);
  const first = provider.refreshVisibleList();
  await Promise.resolve();
  await provider.refreshVisibleList("open");
  expect(load).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledWith("task", 77, { full: false, allHistory: false });
  // Background refreshes keep rows usable but tell the Webview a request is in flight.
  expect(internals.state.workbench.browse?.task).toMatchObject({
    items: [detail],
    loading: false,
    refreshing: true,
  });
  const entry = internals.state.workbench.browse?.task;
  if (!entry) throw new Error("Expected task list");
  entry.statuses = ["done"];
  resolve([]);
  await first;
  expect(internals.state.workbench.browse?.task).toMatchObject({
    items: [],
    statuses: ["done"],
    refreshing: false,
  });
  provider.dispose();
});

it("backs off failed refreshes while retaining rows and allows manual retry", async () => {
  vi.useFakeTimers();
  const { provider, internals } = await visibleProvider();
  const load = vi.mocked(internals.service.browseItems).mockRejectedValue(new Error("unavailable"));
  vi.advanceTimersByTime(5 * 60_000);
  await provider.refreshVisibleList();
  expect(internals.state.workbench.browse?.task?.items).toEqual([detail]);
  await provider.refreshVisibleList("open");
  expect(load).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(2 * 60_000);
  await provider.refreshVisibleList("open");
  expect(load).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(2 * 60_000);
  await provider.refreshVisibleList("open");
  expect(load).toHaveBeenCalledTimes(2);
  await internals.handleMessage({ type: "workbench/refresh" });
  expect(load).toHaveBeenCalledTimes(3);
  provider.dispose();
});

it("copies full detail context from a list without selecting it, and labels failed reads as summaries", async () => {
  const { provider, internals } = await createProvider();
  const { description: _description, ...list } = detail;
  internals.state.workbench.selected = undefined;
  internals.state.workbench.tasks = [list];
  const load = vi.mocked(internals.service.detail);
  load.mockResolvedValueOnce({
    ...detail,
    description: "Full evidence",
    comments: [{ id: "c", actor: "tester", content: "Verified by tester" }],
  });
  await internals.handleMessage({ type: "workbench/copy-agent", kind: "task", id: 12 });
  const { env } = await import("vscode");
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith(
    expect.stringContaining("Full evidence"),
  );
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith(
    expect.stringContaining("Verified by tester"),
  );
  expect(internals.state.workbench.selected).toBeUndefined();
  load.mockRejectedValueOnce(new Error("Offline"));
  await internals.handleMessage({ type: "workbench/copy-agent", kind: "task", id: 12 });
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith(expect.stringContaining("仅有列表摘要"));
  provider.dispose();
});

it("copies direct links to cached original images and refreshes their last access time", async () => {
  const root = await mkdtemp(join(tmpdir(), "zentao-handoff-test-"));
  imageFolders.push(root);
  const savedContext = { ...context(), globalStorageUri: { fsPath: root } } as ReturnType<
    typeof context
  >;
  const { provider, internals } = await createProvider(savedContext);
  const cache = join(root, "zentao-images");
  const source = join(cache, "original.png");
  await mkdir(cache, { recursive: true });
  await writeFile(source, "original");
  await utimes(source, 1000, 1000);
  const image = { localPath: source, alt: "Screenshot" };
  internals.state.workbench.selected = {
    ...detail,
    images: [image],
    descriptionBlocks: [{ type: "image", image }],
  };
  await internals.handleMessage({ type: "workbench/copy-agent", kind: "task", id: 12 });
  const { env } = await import("vscode");
  const reference = source.replaceAll("\\", "/");
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith(expect.stringContaining(reference));
  expect((await stat(source)).mtimeMs).toBeGreaterThan(1_000_000);
  expect(await readdir(root)).toEqual(["zentao-images"]);
  await rm(source);
  await internals.handleMessage({ type: "workbench/copy-agent", kind: "task", id: 12 });
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith(expect.not.stringContaining(reference));
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith(
    expect.stringContaining("1 张图片未能读取"),
  );
  provider.dispose();
});

it("checks a committed Bug against ZenTao, since the list may predate its assignment", async () => {
  const { provider, internals } = await createProvider();
  internals.state.connection.profile.account = "Alice";
  internals.state.workbench.bugs = [];
  const read = vi.spyOn(internals.service, "bugState");
  read.mockResolvedValueOnce({ title: "进度统计", statusKey: "active", assigneeAccount: "alice" });
  expect(await provider.unresolvedAssignedBug(34277)).toEqual({ title: "进度统计" });
  read.mockResolvedValueOnce({ title: "进度统计", statusKey: "active", assigneeAccount: "bob" });
  expect(await provider.unresolvedAssignedBug(34277)).toBeUndefined();
  read.mockResolvedValueOnce({
    title: "进度统计",
    statusKey: "resolved",
    assigneeAccount: "alice",
  });
  expect(await provider.unresolvedAssignedBug(34277)).toBeUndefined();
  // Offline or on a failed read, only the loaded list counts.
  internals.state.workbench.bugs = [
    { ...detail, kind: "bug", id: 34277, title: "列表里的", statusKey: "active" },
  ];
  read.mockRejectedValueOnce(new Error("unavailable"));
  expect(await provider.unresolvedAssignedBug(34277)).toEqual({ title: "列表里的" });
  provider.dispose();
});

it("offers the account's own cached tasks and Bugs for commit linking, with the current item", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { provider, internals } = await createProvider();
  const { description: _description, ...list } = detail;
  internals.state.workbench.selected = undefined;
  internals.state.workbench.tasks = [list];
  internals.state.workbench.browse = {
    task: {
      items: [{ ...list, id: 30, title: "已完成的任务", statusKey: "done", terminal: true }],
      statuses: [],
      loaded: true,
      loading: false,
    },
    story: {
      items: [{ ...list, kind: "story", id: 40 }],
      statuses: [],
      loaded: true,
      loading: false,
    },
  };
  const ids = async () =>
    (await provider.commitWorkItemCandidates())?.items.map((item) => `${item.kind}#${item.id}`);
  // Finished related work is offered too; requirements are not commit references.
  expect(await ids()).toEqual(["task#30", "task#12"]);
  expect((await provider.commitWorkItemCandidates())?.current).toBeUndefined();
  // Copying for an Agent makes the item current, even after it is finished.
  await internals.handleMessage({ type: "workbench/copy-agent", kind: "task", id: 12 });
  await vi.waitFor(async () =>
    expect((await provider.commitWorkItemCandidates())?.current).toEqual({ kind: "task", id: 12 }),
  );
  internals.state.workbench.tasks = [{ ...list, terminal: true }];
  expect((await provider.commitWorkItemCandidates())?.current).toEqual({ kind: "task", id: 12 });
  // A picked item becomes current.
  provider.rememberCommitWorkItem({ kind: "bug", id: 5 });
  await vi.waitFor(async () =>
    expect((await provider.commitWorkItemCandidates())?.current).toEqual({ kind: "bug", id: 5 }),
  );
  // Another member's lists are not the user's work.
  internals.state.workbench.memberView = {
    member: { id: 77, account: "member", displayName: "Member" },
  };
  expect(await ids()).toEqual(["task#12"]);
  // Another account, or a record older than 12 hours, has no current item.
  const profile = internals.state.connection.profile;
  internals.state.connection.profile = { ...profile, account: "someone-else" };
  expect((await provider.commitWorkItemCandidates())?.current).toBeUndefined();
  expect((await provider.commitWorkItemCandidates())?.recent).toEqual([]);
  internals.state.connection.profile = profile;
  vi.setSystemTime(Date.now() + 13 * 60 * 60_000);
  expect((await provider.commitWorkItemCandidates())?.current).toBeUndefined();
  // Recent items stay for seven days after their last use, at most three, newest use first.
  expect((await provider.commitWorkItemCandidates())?.recent).toEqual([
    { kind: "bug", id: 5 },
    { kind: "task", id: 12 },
  ]);
  const recent = async () => (await provider.commitWorkItemCandidates())?.recent;
  for (const id of [6, 7]) {
    provider.rememberCommitWorkItem({ kind: "bug", id });
    await vi.waitFor(async () => expect((await recent())?.[0]).toEqual({ kind: "bug", id }));
  }
  expect(await recent()).toEqual([
    { kind: "bug", id: 7 },
    { kind: "bug", id: 6 },
    { kind: "bug", id: 5 },
  ]);
  vi.setSystemTime(Date.now() + 6 * 24 * 60 * 60_000);
  // Using one again moves it first and restarts its seven days.
  provider.rememberCommitWorkItem({ kind: "bug", id: 5 });
  await vi.waitFor(async () => expect((await recent())?.[0]).toEqual({ kind: "bug", id: 5 }));
  vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60_000);
  expect(await recent()).toEqual([{ kind: "bug", id: 5 }]);
  // Not set up: nothing to offer, so commits are generated without asking.
  internals.state.connection.status = "unconfigured";
  expect(await provider.commitWorkItemCandidates()).toBeUndefined();
  provider.dispose();
});

it("copies a loaded detail's stable reference without accepting an arbitrary item", async () => {
  const { provider, internals } = await createProvider();
  const { env } = await import("vscode");
  await internals.handleMessage({ type: "workbench/copy-reference", kind: "task", id: 12 });
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith("task#12");
  await internals.handleMessage({ type: "workbench/copy-reference", kind: "bug", id: 999 });
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith("task#12");
  provider.dispose();
});

it("exports a list item from its full detail into the last export folder, never a summary", async () => {
  const savedContext = context({ "zentao.lastExportFolder": "D:/exports" });
  const { provider, internals } = await createProvider(savedContext);
  const { description: _description, ...list } = detail;
  internals.state.workbench.selected = undefined;
  internals.state.workbench.tasks = [list];
  const exported = vi
    .spyOn(internals.service, "exportDetail")
    .mockResolvedValue("D:/handoff/task-12");
  const load = vi.mocked(internals.service.detail);
  // A failed read exports nothing and does not even ask for a folder.
  load.mockRejectedValueOnce(new Error("Offline"));
  await internals.handleMessage({ type: "workbench/export-item", kind: "task", id: 12 });
  expect(mocks.showOpenDialog).not.toHaveBeenCalled();
  expect(exported).not.toHaveBeenCalled();
  expect(mocks.showErrorMessage).toHaveBeenLastCalledWith(
    expect.stringContaining("无法读取完整详情, 未导出"),
  );
  load.mockResolvedValueOnce({ ...detail, description: "Full evidence" });
  mocks.showOpenDialog.mockResolvedValueOnce([{ scheme: "file", fsPath: "D:/handoff" }]);
  mocks.showInformationMessage.mockResolvedValueOnce("打开目录");
  await internals.handleMessage({ type: "workbench/export-item", kind: "task", id: 12 });
  expect(mocks.showOpenDialog).toHaveBeenCalledWith(
    expect.objectContaining({ defaultUri: expect.objectContaining({ fsPath: "D:/exports" }) }),
  );
  expect(exported).toHaveBeenCalledWith(
    expect.objectContaining({ id: 12, description: "Full evidence" }),
    expect.stringMatching(/^D:[\\/]handoff[\\/]task-12$/),
    "fail",
  );
  expect(savedContext.globalState.update).toHaveBeenCalledWith(
    "zentao.lastExportFolder",
    "D:/handoff",
  );
  expect(mocks.showInformationMessage).toHaveBeenLastCalledWith(
    "已导出 task-12",
    "打开目录",
    "复制目录路径",
  );
  expect(mocks.executeCommand).toHaveBeenLastCalledWith(
    "revealFileInOS",
    expect.objectContaining({ fsPath: join("D:/handoff/task-12", "README.md") }),
  );
  // Exporting from the list never opens the item.
  expect(internals.state.workbench.selected).toBeUndefined();
  // An existing folder asks first: cancel exports nothing, otherwise replace or copy.
  const folder = await mkdtemp(join(tmpdir(), "export-"));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, "task-12"), "");
  exported.mockClear();
  const { env } = await import("vscode");
  const remote = vi.spyOn(env, "remoteName", "get").mockReturnValue("ssh-remote");
  onTestFinished(() => remote.mockRestore());
  mocks.showInformationMessage
    .mockImplementationOnce(
      () => new Promise((resolve) => onTestFinished(() => resolve(undefined))),
    )
    .mockResolvedValueOnce("复制目录路径");
  for (const choice of [undefined, "覆盖", "另存一份"]) {
    load.mockResolvedValueOnce({ ...detail });
    mocks.showOpenDialog.mockResolvedValueOnce([{ scheme: "file", fsPath: folder }]);
    mocks.showWarningMessage.mockResolvedValueOnce(choice);
    await internals.handleMessage({ type: "workbench/export-item", kind: "task", id: 12 });
  }
  expect(mocks.showWarningMessage).toHaveBeenCalledWith(
    "task-12 已存在, 是否覆盖?",
    expect.objectContaining({ modal: true }),
    "覆盖",
    "另存一份",
  );
  expect(exported.mock.calls.map((call) => call[2])).toEqual(["replace", "copy"]);
  expect(mocks.showInformationMessage).toHaveBeenLastCalledWith("已导出 task-12", "复制目录路径");
  expect(env.clipboard.writeText).toHaveBeenLastCalledWith("D:/handoff/task-12");
  provider.dispose();
});

it("persists handoff preferences globally and rejects unknown template variables before saving", async () => {
  const { provider, internals } = await createProvider();
  const { workspace } = await import("vscode");
  const values = new Map<string, unknown>();
  const update = vi.fn(async (key: string, value: unknown) => {
    values.set(key, value);
  });
  const configuration = vi.spyOn(workspace, "getConfiguration").mockReturnValue({
    get: (key: string, fallback: unknown) => values.get(key) ?? fallback,
    update,
  } as never);
  try {
    await provider.settingsMessage({
      type: "settings/handoff",
      includeComments: false,
      agentTemplate: "Read {{reference}}",
    });
    expect(update).toHaveBeenCalledWith("includeComments", false, 1);
    expect(update).toHaveBeenCalledWith("agentTemplate", "Read {{reference}}", 1);
    expect(internals.state.handoffSettings).toMatchObject({
      includeComments: false,
      agentTemplate: "Read {{reference}}",
    });
    update.mockClear();
    await provider.settingsMessage({
      type: "settings/handoff",
      includeComments: true,
      agentTemplate: "{{unknown}}",
    });
    expect(update).not.toHaveBeenCalled();
    await provider.settingsMessage({
      type: "settings/handoff",
      agentTemplate: "",
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith("agentTemplate", undefined, 1);
    expect(internals.state.handoffSettings?.agentTemplate).toBe(
      internals.state.handoffSettings?.defaultAgentTemplate,
    );
  } finally {
    configuration.mockRestore();
    provider.dispose();
  }
});

describe("open work item by ID", () => {
  it.each(["task", "bug", "story"] as const)(
    "opens a %s outside the lists and returns to the previous detail",
    async (kind) => {
      const { provider, internals, submit } = await createProvider();
      const target = { ...detail, kind, id: 3357 };
      const load = vi.mocked(internals.service.detail);
      load.mockResolvedValueOnce(target).mockResolvedValueOnce(detail);

      await internals.handleMessage({ type: "workbench/open-id", kind, id: 3357, requestId: 1 });

      expect(load).toHaveBeenCalledWith(kind, 3357, false);
      expect(internals.state.workbench.selected).toMatchObject({ kind, id: 3357 });
      expect(internals.state.workbench.tasks).toEqual([]);
      expect(internals.state.workbench.bugs).toEqual([]);
      expect(submit).not.toHaveBeenCalled();
      await internals.handleMessage({ type: "workbench/clear-selection" });
      expect(internals.state.workbench.selected).toMatchObject({ kind: "task", id: 12 });
      provider.dispose();
    },
  );

  it("persists only successful ID opens and restores the type across provider instances", async () => {
    const savedContext = context();
    const { provider, internals } = await createProvider(savedContext);
    vi.mocked(internals.service.detail).mockResolvedValueOnce({ ...detail, kind: "bug", id: 21 });
    await internals.handleMessage({ type: "workbench/open-id", kind: "bug", id: 21, requestId: 1 });
    expect(savedContext.globalState.update).toHaveBeenCalledWith("zentao.lastOpenedKind", "bug");
    expect(internals.state.lastOpenedKind).toBe("bug");
    vi.mocked(internals.service.detail).mockRejectedValueOnce(new Error("not found"));
    await internals.handleMessage({
      type: "workbench/open-id",
      kind: "story",
      id: 999,
      requestId: 2,
    });
    expect(internals.state.lastOpenedKind).toBe("bug");
    expect(savedContext.globalState.get("zentao.lastOpenedKind")).toBe("bug");
    provider.dispose();
    const restored = await createProvider(savedContext);
    await restored.provider.openById();
    expect(restored.internals.state.lastOpenedKind).toBe("bug");
    restored.provider.dispose();
  });

  it("reports an opaque lookup failure without replacing detail errors or logging remote text", async () => {
    const sink = vi.fn();
    logging = configureDiagnostics(sink);
    const { provider, internals } = await createProvider();
    const post = vi.spyOn(internals.channel, "post");
    internals.state.workbench.detailError = "Existing detail error";
    vi.mocked(internals.service.detail).mockRejectedValueOnce(
      new ZenTaoError("validation_error", "error", { status: 200, body: "private response" }),
    );
    await internals.handleMessage({
      type: "workbench/open-id",
      kind: "bug",
      id: 999,
      requestId: 3,
    });
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/open-id-result",
      requestId: 3,
      error: "无法打开 Bug #999. 禅道未提供具体原因. 请核对类型和 ID, 并确认当前账号有访问权限",
    });
    expect(internals.state.workbench.selected).toEqual(detail);
    expect(internals.state.workbench.detailError).toBe("Existing detail error");
    expect(internals.state.workbench.error).toBeUndefined();
    expect(sink).toHaveBeenCalledWith(
      "ZenTao API",
      "error",
      "[open by ID] bug#999 failed: validation_error, HTTP 200",
    );
    expect(JSON.stringify(sink.mock.calls)).not.toContain("private response");
    provider.dispose();
  });

  it("focuses the sidebar and opens its ID input from the command palette", async () => {
    const { provider, internals } = await createProvider();
    const post = vi.spyOn(internals.channel, "post");
    await provider.openById();
    expect(mocks.executeCommand).toHaveBeenCalledWith("zentao.workbench.focus");
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/show-open-id" });
    expect(internals.service.detail).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("requires a connection and does not interrupt a lifecycle write", async () => {
    const { provider, internals } = await createProvider();
    const post = vi.spyOn(internals.channel, "post");
    internals.state.connection.status = "unconfigured";
    await provider.openById();
    expect(mocks.showInformationMessage).toHaveBeenCalled();
    internals.state.connection.status = "ready";
    internals.state.workbench.submitting = true;
    await provider.openById();
    expect(post).not.toHaveBeenCalledWith({ type: "workbench/show-open-id" });
    provider.dispose();
  });
});

describe("member workbench", () => {
  const member: WorkMember = { id: 42, account: "team-member", displayName: "Member" };
  async function setup() {
    const result = await createProvider();
    result.internals.state.workbench.tasks = [detail];
    const members = vi.spyOn(result.internals.service, "members").mockResolvedValue([member]);
    const items = vi
      .spyOn(result.internals.service, "browseItems")
      .mockResolvedValue([{ ...detail, id: 90 }]);
    return { ...result, members, items };
  }
  function pickMember(id?: number) {
    mocks.pickWorkMember.mockResolvedValueOnce({ member: id ? member : undefined });
  }

  it("switches assigned lists and history to the member while polling stays personal", async () => {
    const { provider, internals, items } = await setup();
    pickMember(42);
    await internals.handleMessage({ type: "workbench/select-member" });
    expect(items).toHaveBeenCalledWith("task", 42, { full: true, allHistory: false });
    expect(internals.state.workbench.memberView?.member).toEqual(member);
    expect(internals.state.workbench.tasks).toEqual([detail]);
    await internals.refreshWorkItems();
    expect(internals.state.workbench.tasks).toEqual([]);
    expect(internals.state.workbench.browse?.task?.items).toMatchObject([{ id: 90 }]);
    await internals.handleMessage({ type: "workbench/select-kind", kind: "story" });
    expect(items).toHaveBeenLastCalledWith("story", 42, { full: true, allHistory: false });
    await internals.handleMessage({ type: "workbench/select-kind", kind: "bug" });
    await internals.handleMessage({
      type: "workbench/select-statuses",
      statuses: ["done", "closed"],
    });
    expect(items).toHaveBeenLastCalledWith("bug", 42, { full: true, allHistory: false });
    pickMember();
    await provider.selectMember();
    expect(internals.state.workbench.memberView).toBeUndefined();
    expect(items).toHaveBeenLastCalledWith("bug", undefined, { full: true, allHistory: false });
    provider.dispose();
  });

  it("preserves the selected detail on cancellation and can return to mine", async () => {
    const { provider, internals, items } = await setup();
    mocks.pickWorkMember.mockResolvedValueOnce(undefined);
    await provider.selectMember();
    expect(internals.state.workbench.selected).toEqual(detail);
    expect(items).not.toHaveBeenCalled();
    pickMember(42);
    await provider.selectMember();
    pickMember();
    await provider.selectMember();
    expect(internals.state.workbench.memberView).toBeUndefined();
    provider.dispose();
  });

  it("discards pending member data after switching back to mine", async () => {
    const { provider, internals, items } = await setup();
    let complete!: (items: WorkItemDetailView[]) => void;
    items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    pickMember(42);
    const pending = provider.selectMember();
    await vi.waitFor(() => expect(complete).toBeDefined());
    pickMember();
    await provider.selectMember();
    complete([{ ...detail, id: 90 }]);
    await pending;
    expect(internals.state.workbench.memberView).toBeUndefined();
    expect(internals.state.workbench.tasks).toEqual([detail]);
    provider.dispose();
  });

  it("does not apply a picker result after sign out", async () => {
    const { provider, internals, items } = await setup();
    mocks.pickWorkMember.mockImplementationOnce(async () => {
      await provider.signOut();
      return { member };
    });
    await provider.selectMember();
    expect(items).not.toHaveBeenCalled();
    expect(internals.state.workbench.memberView).toBeUndefined();
    provider.dispose();
  });

  it("retains member scope on permission failure and refreshes without personal fallback", async () => {
    const { provider, internals, items } = await setup();
    items.mockRejectedValue(new Error("Permission denied"));
    pickMember(42);
    await provider.selectMember();
    expect(internals.state.workbench.browse?.task?.error).toBeTruthy();
    expect(internals.state.workbench.memberView?.member.id).toBe(42);
    expect(internals.service.refresh).not.toHaveBeenCalled();
    items.mockResolvedValue([{ ...detail, id: 90 }]);
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(internals.state.workbench.browse?.task).toMatchObject({
      loaded: true,
    });
    expect(internals.state.workbench.browse?.task?.error).toBeUndefined();
    provider.dispose();
  });

  it("navigates and copies the member list instead of the personal list", async () => {
    const { provider, internals, items } = await setup();
    const first = { ...detail, id: 90, title: "Member first" };
    const second = { ...detail, id: 91, title: "Member second" };
    items.mockResolvedValue([first, second]);
    pickMember(42);
    await provider.selectMember();
    vi.mocked(internals.service.detail).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await internals.handleMessage({ type: "workbench/select-item", kind: "task", id: 90 });
    await internals.handleMessage({ type: "workbench/next-item" });
    expect(internals.service.detail).toHaveBeenLastCalledWith("task", 91, false);
    await internals.handleMessage({ type: "workbench/copy-agent", kind: "task", id: 90 });
    const { env } = await import("vscode");
    expect(env.clipboard.writeText).toHaveBeenLastCalledWith(
      expect.stringContaining("Member first"),
    );
    await internals.handleMessage({ type: "workbench/ignore-reminder", kind: "task", id: 91 });
    expect(internals.state.workbench.selected?.reminderIgnored).toBe(false);
    provider.dispose();
  });
});

it("loads assignees for the open Bug with pinyin search text, falling back to the directory", async () => {
  const { provider, internals } = await createProvider();
  internals.state.workbench.selected = { ...detail, kind: "bug", id: 21, statusKey: "active" };
  const fromForm = vi
    .spyOn(internals.service, "bugAssignees")
    .mockRejectedValueOnce(new Error("no form"));
  const directory = vi
    .spyOn(internals.service, "members")
    .mockResolvedValue([{ id: 5, account: "zhangsan", displayName: "张三" }]);
  // Only the selected Bug's list is loaded.
  await internals.handleMessage({ type: "workbench/load-assignees", id: 99 });
  expect(fromForm).not.toHaveBeenCalled();
  await internals.handleMessage({ type: "workbench/load-assignees", id: 21 });
  expect(directory).toHaveBeenCalledTimes(1);
  expect(internals.state.workbench.assignees).toMatchObject({
    bugId: 21,
    loading: false,
    members: [{ account: "zhangsan", displayName: "张三" }],
  });
  const search = internals.state.workbench.assignees?.members[0]?.search ?? "";
  expect(search).toContain("zhangsan");
  expect(search).toContain("zs");
  provider.dispose();
});

describe("offline recovery", () => {
  it("explicit refresh reconnects immediately while keeping the open detail", async () => {
    const { provider, internals, submit } = await createProvider(context({}, "secret"));
    internals.state.connection.status = "connection-error";
    internals.state.connection.offline = true;
    const snapshot = { ...detail, offline: true, availableActions: [] };
    internals.state.workbench.selected = snapshot;
    const connect = vi.spyOn(internals.service, "connect").mockImplementationOnce(async () => {
      expect(internals.state.workbench.selected).toBe(snapshot);
      expect(internals.state.connection.status).toBe("connecting");
      return { user: { account: "developer", displayName: "开发者" } } as never;
    });
    try {
      await internals.handleMessage({ type: "workbench/refresh" });
      expect(connect).toHaveBeenCalledTimes(1);
      expect(internals.service.detail).toHaveBeenCalledWith("task", 12, true);
      expect(internals.state.workbench.selected).toMatchObject({
        id: 12,
        availableActions: detail.availableActions,
      });
      expect(internals.state.connection.status).toBe("ready");
      expect(internals.state.workbench.submitting).toBe(false);
      expect(submit).not.toHaveBeenCalled();
    } finally {
      provider.dispose();
    }
  });

  it("keeps authenticated detail actions usable when only the list response is malformed", async () => {
    const { provider, internals, submit } = await createProvider();
    vi.mocked(internals.service.refresh).mockRejectedValueOnce(
      new ZenTaoError("response_error", "禅道列表结构不完整, 已阻止摘要发送"),
    );
    try {
      await internals.refreshWorkItems(true);
      expect(internals.state.connection.status).toBe("ready");
      expect(internals.state.connection.offline).toBe(false);
      expect(internals.state.workbench.error).toContain("列表结构不完整");
      // A list failure is not the open detail's error.
      expect(internals.state.workbench.detailError).toBeUndefined();
      await internals.handleMessage({
        type: "workbench/submit-action",
        payload: { kind: "task", id: 12, action: "comment", comment: "Explicit reply" },
      });
      expect(submit).toHaveBeenCalledTimes(1);
      // Only a malformed response is spared: a permission failure still blocks writes.
      vi.mocked(internals.service.refresh).mockRejectedValueOnce(
        new ZenTaoError("permission_error", "没有权限"),
      );
      await internals.refreshWorkItems(true);
      expect(internals.state.connection.status).toBe("connection-error");
    } finally {
      provider.dispose();
    }
  });
  const goOffline = (internals: ProviderInternals) => {
    internals.state.connection = {
      ...internals.state.connection,
      status: "connection-error",
      offline: true,
      error: "网络不可用",
    };
    internals.state.workbench.error = "网络不可用";
  };

  it("spreads background reconnect probes so clients do not sign in together", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const { provider, internals } = await createProvider(context({}, "secret"));
      goOffline(internals);
      const connect = vi
        .spyOn(internals.service, "connect")
        .mockRejectedValue(new ZenTaoError("network_error", "down"));
      await internals.connection.resumeIfOffline();
      // The lowest draw shortens the 30 s wait by 20%, and later steps vary the same way.
      await vi.advanceTimersByTimeAsync(23_000);
      await internals.connection.resumeIfOffline();
      expect(connect).not.toHaveBeenCalled();
      // The next wait is drawn when this probe fails: the highest draw makes 60 s into 72 s.
      random.mockReturnValue(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await internals.connection.resumeIfOffline();
      expect(connect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(71_000);
      await internals.connection.resumeIfOffline();
      expect(connect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await internals.connection.resumeIfOffline();
      expect(connect).toHaveBeenCalledTimes(2);
      provider.dispose();
    } finally {
      random.mockRestore();
    }
  });

  it("reconnects quietly with backoff and reloads the open detail instead of resetting the view", async () => {
    vi.useFakeTimers();
    // A middle draw keeps the nominal 30 s, 60 s backoff steps.
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    onTestFinished(() => random.mockRestore());
    const { provider, internals } = await createProvider(context({}, "secret"));
    goOffline(internals);
    internals.state.workbench.selected = { ...detail, offline: true, availableActions: [] };
    const connect = vi
      .spyOn(internals.service, "connect")
      .mockRejectedValueOnce(new ZenTaoError("network_error", "down"))
      .mockResolvedValueOnce({ user: { account: "developer", displayName: "开发者" } } as never);
    // The request that went offline just failed; do not probe again right away.
    await internals.connection.resumeIfOffline(true);
    expect(connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    await internals.connection.resumeIfOffline(true);
    expect(connect).toHaveBeenCalledTimes(1);
    // A failed probe stays quiet and offline.
    expect(internals.state.connection).toMatchObject({ status: "connection-error", offline: true });
    expect(mocks.showErrorMessage).not.toHaveBeenCalled();
    // Background probes back off: 60 s after the first failure.
    await vi.advanceTimersByTimeAsync(30_000);
    await internals.connection.resumeIfOffline();
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await internals.connection.resumeIfOffline();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(internals.state.connection).toMatchObject({ status: "ready" });
    expect(internals.state.connection.offline).toBeFalsy();
    expect(internals.state.workbench.error).toBeUndefined();
    // The open detail is kept and replaced by fresh data with its actions back.
    expect(internals.service.detail).toHaveBeenCalledWith("task", 12, true);
    expect(internals.state.workbench.selected).toMatchObject({
      id: 12,
      availableActions: detail.availableActions,
    });
    expect(internals.state.workbench.selected?.offline).toBeFalsy();
    expect(internals.service.refresh).toHaveBeenCalled();
    provider.dispose();
  });

  it("stops retrying on an authentication failure and never retries a non-offline error", async () => {
    vi.useFakeTimers();
    const { provider, internals } = await createProvider(context({}, "secret"));
    const connect = vi
      .spyOn(internals.service, "connect")
      .mockRejectedValue(new ZenTaoError("authentication_error", "密码错误"));
    internals.state.connection.status = "connection-error";
    internals.state.connection.offline = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await internals.connection.resumeIfOffline(true);
    expect(connect).not.toHaveBeenCalled();
    goOffline(internals);
    await internals.connection.resumeIfOffline(true);
    await vi.advanceTimersByTimeAsync(15_000);
    await internals.connection.resumeIfOffline(true);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(internals.state.connection.status).toBe("authentication-error");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await internals.connection.resumeIfOffline();
    expect(connect).toHaveBeenCalledTimes(1);
    provider.dispose();
  });
});

describe("shared session", () => {
  it("checks a typed password by signing in, follows other windows and forgets a rejected session", async () => {
    const savedContext = context({}, "secret");
    const { provider, internals } = await createProvider(savedContext);
    const connect = vi
      .spyOn(internals.service, "connect")
      .mockResolvedValue({ user: { account: "developer", displayName: "开发者" } } as never);
    const profile = {
      ...internals.state.connection.profile,
      baseUrl: "http://zentao.test/",
      account: "developer",
    };
    await internals.handleMessage({ type: "connection/save", profile, password: "typed" });
    expect(connect).toHaveBeenLastCalledWith(expect.anything(), "typed", { reuseSession: false });
    // Reconnecting with the saved password may reuse the shared Token.
    internals.state.connection.status = "connection-error";
    await internals.handleMessage({ type: "connection/retry" });
    expect(connect).toHaveBeenLastCalledWith(expect.anything(), "secret", { reuseSession: true });
    // Another window stored a new Token.
    const adopt = vi.spyOn(internals.service, "adoptSharedSession").mockResolvedValue();
    const [listener] = vi.mocked(savedContext.secrets.onDidChange).mock.calls[0] ?? [];
    listener?.({ key: "zentao.password" });
    expect(adopt).not.toHaveBeenCalled();
    listener?.({ key: "zentao.session" });
    expect(adopt).toHaveBeenCalledTimes(1);
    // A rejected password also drops the shared Token.
    connect.mockRejectedValueOnce(new ZenTaoError("authentication_error", "密码错误"));
    await internals.handleMessage({ type: "connection/retry" });
    expect(savedContext.secrets.delete).toHaveBeenCalledWith("zentao.session");
    provider.dispose();
  });

  it("reuses the Host-held password for an empty field only on the same server and account", async () => {
    const profile = {
      baseUrl: "http://zentao.test/",
      account: "developer",
      pollIntervalMinutes: 60,
      dueSoonDays: 3,
    };
    const savedContext = context({ "zentao.connectionProfile.v1": profile }, "secret");
    const { provider, internals } = await createProvider(savedContext);
    const connect = vi
      .spyOn(internals.service, "connect")
      .mockResolvedValue({ user: { account: "developer", displayName: "开发者" } } as never);
    internals.state.connection.hasSavedPassword = true;
    internals.state.connection.status = "connection-error";
    await internals.handleMessage({ type: "connection/save", profile, password: "" });
    expect(connect).toHaveBeenLastCalledWith(expect.anything(), "secret", { reuseSession: true });
    expect(savedContext.secrets.store).not.toHaveBeenCalledWith(
      "zentao.password",
      expect.anything(),
    );
    connect.mockClear();
    await internals.handleMessage({
      type: "connection/save",
      profile: { ...profile, account: "other" },
      password: "",
    });
    expect(connect).not.toHaveBeenCalled();
    expect(internals.state.connection.error).toBe("切换服务器或账号时请填写密码");
    provider.dispose();
  });
});

describe("related work browsing", () => {
  it("opens personal offline details without network calls and rejects stale write requests", async () => {
    const { provider, internals, submit } = await createProvider();
    internals.state.connection.status = "connection-error";
    internals.state.connection.offline = true;
    vi.mocked(internals.service.cachedDetail).mockResolvedValue({
      ...detail,
      offline: true,
      availableActions: [],
    });
    await internals.handleMessage({
      type: "workbench/open-id",
      kind: "task",
      id: 12,
      requestId: 1,
    });
    expect(internals.service.detail).not.toHaveBeenCalled();
    expect(internals.state.workbench.selected).toMatchObject({
      offline: true,
      availableActions: [],
    });
    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: {
        kind: "task",
        id: 12,
        action: "edit-hours",
        effortId: 11,
        currentConsumed: 4,
        left: 0,
        work: "Do not submit",
      },
    });
    expect(submit).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("does not persist member details and retains only explicit offline misses", async () => {
    const { provider, internals } = await createProvider();
    internals.state.workbench.memberView = {
      member: { id: 42, account: "member", displayName: "Member" },
    };
    await internals.handleMessage({ type: "workbench/select-item", kind: "task", id: 12 });
    expect(internals.service.cachedDetail).not.toHaveBeenCalled();
    expect(internals.service.savePersonalDetail).not.toHaveBeenCalled();
    internals.state.workbench.memberView = undefined;
    internals.state.connection.status = "connection-error";
    internals.state.connection.offline = true;
    const post = vi.spyOn(internals.channel, "post");
    await internals.handleMessage({
      type: "workbench/open-id",
      kind: "bug",
      id: 999,
      requestId: 1,
    });
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/open-id-result",
      requestId: 1,
      error: expect.stringContaining("尚未缓存"),
    });
    expect(internals.state.workbench.selected?.id).toBe(12);
    provider.dispose();
  });

  it("reads personal lists offline and allows native statuses to change", async () => {
    const { provider, internals } = await createProvider();
    internals.state.connection.status = "connection-error";
    internals.state.connection.offline = true;
    vi.mocked(internals.service.cachedBrowse).mockResolvedValue({
      items: [detail],
      updatedAt: "2026-09-29T00:00:00Z",
    });
    await internals.handleMessage({ type: "workbench/select-kind", kind: "task" });
    await internals.handleMessage({
      type: "workbench/select-statuses",
      statuses: ["done", "closed"],
    });
    expect(internals.service.browseItems).not.toHaveBeenCalled();
    expect(internals.state.workbench.browse?.task).toMatchObject({
      loaded: true,
      loading: false,
      cached: true,
      statuses: ["done", "closed"],
    });
    provider.dispose();
  });

  it("loads once across status switches without modifying reminders", async () => {
    const { provider, internals, submit } = await createProvider();
    internals.state.workbench.selected = undefined;
    internals.state.workbench.tasks = [detail];
    const archived = { ...detail, id: 90, terminal: true, relations: ["closedBy" as const] };
    const browse = vi.spyOn(internals.service, "browseItems").mockResolvedValue([detail, archived]);
    const reminder = vi.spyOn(internals, "updateReminderPresentation");
    await internals.handleMessage({ type: "workbench/select-kind", kind: "task" });
    for (const statuses of [["doing"], ["done", "closed"], []])
      await internals.handleMessage({ type: "workbench/select-statuses", statuses });
    expect(browse).toHaveBeenCalledExactlyOnceWith("task", undefined, {
      full: true,
      allHistory: false,
    });
    expect(internals.state.workbench.tasks).toEqual([detail]);
    expect(internals.service.refresh).not.toHaveBeenCalled();
    expect(reminder).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    vi.mocked(internals.service.detail).mockResolvedValue(archived);
    await internals.handleMessage({ type: "workbench/select-item", kind: "task", id: 90 });
    await internals.handleMessage({ type: "workbench/clear-selection" });
    expect(internals.state.workbench.browse?.task?.statuses).toEqual([]);
    expect(internals.state.workbench.browse?.task?.items).toEqual([detail, archived]);
    provider.dispose();
  });

  it("retains a completed snapshot on refresh failure and retries without mixing snapshots", async () => {
    const { provider, internals } = await createProvider();
    internals.state.workbench.selected = undefined;
    vi.spyOn(internals.service, "browseItems")
      .mockResolvedValueOnce([detail])
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([{ ...detail, id: 90 }]);
    await internals.handleMessage({ type: "workbench/select-kind", kind: "task" });
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(internals.state.workbench.browse?.task).toMatchObject({
      items: [detail],
      loaded: true,
      loading: false,
    });
    expect(internals.state.workbench.browse?.task?.error).toBeTruthy();
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(internals.state.workbench.browse?.task?.items).toMatchObject([{ id: 90 }]);
    expect(internals.state.workbench.browse?.task?.error).toBeUndefined();
    provider.dispose();
  });

  it("keeps a list request current when a reminder refreshes the same connection", async () => {
    const { provider, internals } = await createProvider();
    onTestFinished(() => provider.dispose());
    vi.mocked(internals.service.browseItems).mockImplementationOnce(async () => {
      await internals.refreshWorkItems(true, true);
      return [detail];
    });
    await internals.handleMessage({ type: "workbench/select-kind", kind: "task" });
    expect(internals.state.workbench.browse?.task).toMatchObject({
      items: [detail],
      loaded: true,
      loading: false,
      refreshing: false,
    });
  });

  it("unlocks actions after a reminder refresh during a write", async () => {
    const { provider, internals, submit } = await createProvider();
    onTestFinished(() => provider.dispose());
    submit.mockImplementationOnce(async () => {
      await internals.refreshWorkItems(true, true);
    });
    for (const comment of ["first", "second"]) {
      await internals.handleMessage({
        type: "workbench/submit-action",
        payload: { kind: "task", id: detail.id, action: "comment", comment },
      });
      expect(internals.state.workbench.submitting).toBe(false);
    }
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("discards outstanding browse responses after sign out", async () => {
    const { provider, internals } = await createProvider();
    let complete!: (items: WorkItemDetailView[]) => void;
    vi.spyOn(internals.service, "browseItems").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const pending = internals.handleMessage({ type: "workbench/select-kind", kind: "task" });
    await vi.waitFor(() => expect(complete).toBeDefined());
    await provider.signOut();
    complete([detail]);
    await pending;
    expect(internals.state.workbench.browse).toBeUndefined();
    provider.dispose();
  });
});

describe("ZenTaoViewProvider status bar hover", () => {
  it.each([undefined, "", "https://zentao.example.test/team"])(
    "uses the build default only for an unsaved connection (%s)",
    async (defaultUrl) => {
      vi.stubGlobal("__DEV_TOOLKIT_DEFAULT_ZENTAO_URL__", defaultUrl);
      const provider = await ZenTaoViewProvider.create(context());
      const internals = provider as unknown as ProviderInternals;
      expect(internals.state.connection.profile.baseUrl).toBe(defaultUrl ?? "");
      expect(internals.state.connection.status).toBe("unconfigured");
      provider.dispose();

      const profile = {
        baseUrl: "https://custom.example.test/zentao/",
        account: "developer",
        pollIntervalMinutes: 60,
        dueSoonDays: 3,
      };
      const saved = await ZenTaoViewProvider.create(
        context({ "zentao.connectionProfile.v1": profile }),
      );
      const savedInternals = saved as unknown as ProviderInternals;
      expect(savedInternals.state.connection.profile).toEqual(profile);
      await saved.signOut();
      expect(savedInternals.state.connection.profile.baseUrl).toBe(defaultUrl ?? "");
      expect(savedInternals.state.connection.profile.account).toBe("");
      saved.dispose();
    },
  );

  it.each([false, true])(
    "restores cached items before the webview's first state (empty=%s)",
    async (empty) => {
      const profile = {
        baseUrl: "http://zentao.local/",
        account: "developer",
        pollIntervalMinutes: 60,
        dueSoonDays: 3,
      };
      const cache = {
        version: 1,
        baseUrl: profile.baseUrl,
        account: profile.account,
        tasks: empty ? [] : [detail],
        bugs: [],
        updatedAt: "2026-09-28T00:00:00.000Z",
      };
      const provider = await ZenTaoViewProvider.create(
        context(
          {
            "zentao.connectionProfile.v1": profile,
            "zentao.workItems.v1": cache,
          },
          "test-only-password",
        ),
      );
      const { state } = provider as unknown as ProviderInternals;
      expect(state.connection.status).toBe("connecting");
      expect(state.workbench).toMatchObject({
        tasks: cache.tasks,
        bugs: [],
        cached: true,
        lastUpdatedAt: cache.updatedAt,
      });
      provider.dispose();
    },
  );

  it.each(["missing-password", "different-server"])(
    "does not hydrate an unavailable saved connection: %s",
    async (reason) => {
      const profile = {
        baseUrl: "http://zentao.local/",
        account: "developer",
        pollIntervalMinutes: 60,
        dueSoonDays: 3,
      };
      const provider = await ZenTaoViewProvider.create(
        context(
          {
            "zentao.connectionProfile.v1": profile,
            "zentao.workItems.v1": {
              version: 1,
              baseUrl: reason === "different-server" ? "http://other.test/" : profile.baseUrl,
              tasks: [detail],
              bugs: [],
              updatedAt: "2026-09-28T00:00:00.000Z",
            },
          },
          reason === "missing-password" ? undefined : "test-only-password",
        ),
      );
      const { state } = provider as unknown as ProviderInternals;
      expect(state.workbench.cached).toBe(false);
      expect(state.workbench.tasks).toEqual([]);
      provider.dispose();
    },
  );
  it("opens only a current detail image using its host-owned cached path in preview mode", async () => {
    const { provider, internals } = await createProvider();
    const image = {
      localPath: await imageFile(),
      webviewUri: "https://webview.test/cached.png?v=1",
    };
    internals.state.workbench.selected = { ...detail, images: [image, { url: "/failed.png" }] };
    mocks.executeCommand.mockClear();
    for (const imageUri of [
      "",
      "file:///secrets.txt",
      "https://webview.test/cached.png?v=0",
      "/failed.png",
    ]) {
      await internals.handleMessage({ type: "workbench/open-image", imageUri });
    }
    expect(mocks.executeCommand).not.toHaveBeenCalled();
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("图片预览已失效, 请刷新详情后重试");
    await internals.handleMessage({ type: "workbench/open-image", imageUri: image.webviewUri });
    expect(mocks.executeCommand).toHaveBeenCalledExactlyOnceWith(
      "vscode.open",
      expect.objectContaining({ fsPath: image.localPath }),
      { viewColumn: 1, preview: true },
    );
    internals.state.workbench.selected = undefined;
    await internals.handleMessage({ type: "workbench/open-image", imageUri: image.webviewUri });
    expect(mocks.executeCommand).toHaveBeenCalledTimes(1);
    provider.dispose();
  });

  it("downloads a removed image again before opening it and re-posts its thumbnails", async () => {
    const { provider, internals } = await createProvider();
    const removed = join(tmpdir(), "zentao-image-removed-by-another-window.png");
    const image = {
      localPath: removed,
      source: "http://zentao.local/file-read-9.png",
      webviewUri: "https://webview.test/removed.png?v=1",
    };
    internals.state.workbench.selected = {
      ...detail,
      images: [image],
      descriptionBlocks: [{ type: "image", image }],
    };
    const fresh = await imageFile("fresh.png");
    const restore = vi.spyOn(internals.service, "restoreImage").mockResolvedValue(fresh);
    mocks.executeCommand.mockClear();
    await internals.handleMessage({ type: "workbench/open-image", imageUri: image.webviewUri });
    expect(restore).toHaveBeenCalledExactlyOnceWith("http://zentao.local/file-read-9.png");
    expect(mocks.executeCommand).toHaveBeenCalledWith(
      "vscode.open",
      expect.objectContaining({ fsPath: fresh }),
      { viewColumn: 1, preview: true },
    );
    // Every view of that image, including the description block, now points at the new copy.
    expect(internals.state.workbench.selected?.images[0]?.localPath).toBe(fresh);
    expect(internals.state.workbench.selected?.descriptionBlocks?.[0]?.image?.localPath).toBe(
      fresh,
    );
    provider.dispose();
  });

  it("restores a failed thumbnail from the offline snapshot and does not retry in a loop", async () => {
    const { provider, internals } = await createProvider();
    internals.state.connection.status = "connection-error";
    internals.state.connection.offline = true;
    const image = {
      localPath: join(tmpdir(), "zentao-image-gone.png"),
      source: "http://zentao.local/file-read-9.png",
      webviewUri: "https://webview.test/gone.png?v=1",
    };
    const selected = { ...detail, images: [image] };
    internals.state.workbench.selected = selected;
    const restore = vi.spyOn(internals.service, "restoreImage");
    const copy = await imageFile("snapshot.png");
    vi.mocked(internals.service.cachedDetail).mockResolvedValueOnce({
      ...detail,
      offline: true,
      images: [{ localPath: copy, source: image.source }],
    });
    await internals.handleMessage({ type: "workbench/restore-image", imageUri: image.webviewUri });
    // Offline: no download, the snapshot's own copy is used.
    expect(restore).not.toHaveBeenCalled();
    expect(internals.state.workbench.selected?.images[0]?.localPath).toBe(copy);
    // Nothing to restore from: one attempt per detail, then the placeholder stays.
    const again = { ...detail, images: [image] };
    internals.state.workbench.selected = again;
    vi.mocked(internals.service.cachedDetail).mockResolvedValue(undefined);
    await internals.handleMessage({ type: "workbench/restore-image", imageUri: image.webviewUri });
    await internals.handleMessage({ type: "workbench/restore-image", imageUri: image.webviewUri });
    expect(internals.service.cachedDetail).toHaveBeenCalledTimes(2);
    expect(internals.state.workbench.selected).toBe(again);
    provider.dispose();
  });

  it("reports an image open failure without exposing file paths", async () => {
    const { provider, internals } = await createProvider();
    const localPath = await imageFile();
    internals.state.workbench.selected = {
      ...detail,
      images: [{ localPath, webviewUri: "image-id" }],
    };
    mocks.executeCommand.mockRejectedValueOnce(new Error(`${localPath} is missing`));
    await internals.handleMessage({ type: "workbench/open-image", imageUri: "image-id" });
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("图片打开失败, 请刷新详情后重试");
    provider.dispose();
  });

  it("loads stories lazily without blocking personal snapshots or duplicating tab requests", async () => {
    const { provider, internals } = await createProvider();
    let finish!: (items: typeof internals.state.workbench.tasks) => void;
    const stories = vi.spyOn(internals.service, "browseItems").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    internals.state.workbench.activeKind = "story";
    internals.state.workbench.loading = false;
    internals.state.workbench.selected = undefined;
    const pending = internals.handleMessage({ type: "webview/ready" });
    await vi.waitFor(() => expect(stories).toHaveBeenCalledTimes(1));
    expect(internals.state.workbench.browse?.story?.loading).toBe(true);
    expect(internals.state.workbench.loading).toBe(false);
    await internals.handleMessage({ type: "workbench/select-kind", kind: "story" });
    expect(stories).toHaveBeenCalledTimes(1);
    finish([{ ...detail, kind: "story" }]);
    await pending;
    expect(internals.state.workbench.browse?.story?.loaded).toBe(true);
    expect(internals.state.workbench.browse?.story?.loading).toBe(false);
    await internals.handleMessage({ type: "webview/ready" });
    await internals.handleMessage({ type: "workbench/select-kind", kind: "story" });
    expect(stories).toHaveBeenCalledTimes(1);
    await internals.handleMessage({ type: "workbench/refresh" });
    expect(stories).toHaveBeenCalledTimes(2);
    provider.dispose();
  });

  it("changes image request URLs on reload while keeping cache files and block references consistent", async () => {
    const { provider, internals } = await createProvider();
    Object.assign(internals, {
      view: {
        webview: {
          asWebviewUri: (uri: { query: string }) => ({
            toString: () => `https://files.example.test/image.png?${uri.query}`,
          }),
        },
      },
    });
    const image = { localPath: "D:\\storage\\zentao-images\\cached.png" };
    vi.mocked(internals.service.detail).mockResolvedValue({
      ...detail,
      images: [image],
      descriptionBlocks: [{ type: "image", image }],
      acceptanceBlocks: [{ type: "image", image }],
    });
    await internals.handleMessage({ type: "workbench/select-item", kind: "task", id: 12 });
    const first = internals.state.workbench.selected?.images[0]?.webviewUri;
    await internals.handleMessage({ type: "workbench/select-item", kind: "task", id: 12 });
    const selected = internals.state.workbench.selected;
    expect(selected?.images[0]?.webviewUri).not.toBe(first);
    expect(selected?.images[0]?.localPath).toBe(image.localPath);
    expect(selected?.descriptionBlocks?.[0]?.image?.webviewUri).toBe(
      selected?.images[0]?.webviewUri,
    );
    expect(selected?.acceptanceBlocks?.[0]?.image?.webviewUri).toBe(
      selected?.images[0]?.webviewUri,
    );
    provider.dispose();
  });
  it("opens only the bug's linked task and returns to the original bug", async () => {
    const { provider, internals } = await createProvider();
    const bug: WorkItemDetailView = {
      ...detail,
      kind: "bug",
      id: 21,
      story: { id: 3357, title: "真实需求" },
      task: { id: 33593, title: "真实任务" },
    };
    internals.state.workbench.selected = bug;
    for (const target of [
      { kind: "task" as const, id: 33594 },
      { kind: "story" as const, id: 3358 },
      { kind: "bug" as const, id: 21 },
    ])
      await internals.handleMessage({ type: "workbench/open-related", ...target });
    expect(internals.service.detail).not.toHaveBeenCalled();
    vi.mocked(internals.service.detail)
      .mockResolvedValueOnce({ ...detail, id: 33593 })
      .mockResolvedValueOnce(bug);
    await internals.handleMessage({ type: "workbench/open-related", kind: "task", id: 33593 });
    expect(internals.state.workbench.selected).toMatchObject({ kind: "task", id: 33593 });
    expect(internals.state.workbench.canGoBack).toBe(true);
    await internals.handleMessage({ type: "workbench/clear-selection" });
    expect(internals.state.workbench.selected).toMatchObject({ kind: "bug", id: 21 });
    expect(internals.state.workbench.canGoBack).toBe(false);
    expect(internals.service.detail).toHaveBeenLastCalledWith("bug", 21, true);
    provider.dispose();
  });

  it("navigates task to linked story and reloads the task on return", async () => {
    const { provider, internals, submit } = await createProvider();
    internals.state.workbench.selected = { ...detail, story: { id: 8, title: "需求" } };
    vi.mocked(internals.service.detail).mockResolvedValueOnce({
      ...detail,
      kind: "story",
      id: 8,
      availableActions: ["comment"],
    });
    await internals.handleMessage({ type: "workbench/open-related", kind: "story", id: 9 });
    expect(internals.service.detail).not.toHaveBeenCalled();
    await internals.handleMessage({ type: "workbench/open-related", kind: "story", id: 8 });
    expect(internals.state.workbench.selected).toMatchObject({ kind: "story", id: 8 });
    expect(internals.state.workbench.canGoBack).toBe(true);
    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "story", id: 8, action: "close-bug" },
    });
    expect(submit).not.toHaveBeenCalled();
    vi.mocked(internals.service.detail).mockResolvedValueOnce({
      ...detail,
      status: "已完成",
      statusKey: "done",
      terminal: true,
      comments: [{ id: "new", actor: "tester", content: "最新评论" }],
    });
    await internals.handleMessage({ type: "workbench/clear-selection" });
    expect(internals.service.detail).toHaveBeenLastCalledWith("task", 12, true);
    expect(internals.state.workbench.selected).toMatchObject({
      statusKey: "done",
      comments: [{ id: "new" }],
    });
    expect(internals.state.workbench.activeKind).toBe("task");
    provider.dispose();
  });

  it("refreshes the open detail without reloading the lists", async () => {
    const { provider, internals } = await createProvider();
    vi.mocked(internals.service.detail).mockResolvedValueOnce({ ...detail, statusKey: "done" });
    await provider.refresh();
    expect(internals.service.detail).toHaveBeenCalledWith("task", 12, true);
    expect(internals.state.workbench.selected?.statusKey).toBe("done");
    expect(internals.service.browseItems).not.toHaveBeenCalled();
    expect(internals.service.refresh).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("retains the previous detail with an error if reloading on return fails", async () => {
    const { provider, internals } = await createProvider();
    internals.state.workbench.selected = { ...detail, story: { id: 8, title: "需求" } };
    vi.mocked(internals.service.detail).mockResolvedValueOnce({ ...detail, kind: "story", id: 8 });
    await internals.handleMessage({ type: "workbench/open-related", kind: "story", id: 8 });
    vi.mocked(internals.service.detail).mockRejectedValueOnce(new Error("offline"));
    await internals.handleMessage({ type: "workbench/clear-selection" });
    expect(internals.state.workbench.selected).toMatchObject({ kind: "task", id: 12 });
    expect(internals.state.workbench.error).toBeTruthy();
    expect(internals.state.workbench.loading).toBe(false);
    provider.dispose();
  });

  it("keeps the open detail and reports a failed refresh", async () => {
    const { provider, internals } = await createProvider();
    vi.mocked(internals.service.detail).mockRejectedValueOnce(new Error("detail unavailable"));
    await provider.refresh();
    expect(internals.service.refresh).not.toHaveBeenCalled();
    expect(internals.state.workbench.selected).toMatchObject({ kind: "task", id: 12 });
    expect(internals.state.workbench.error).toBeTruthy();
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("only forwards the selected task or bug to commit generation and suppresses duplicate clicks", async () => {
    const { provider, internals, submit } = await createProvider();
    mocks.executeCommand.mockClear();
    await internals.handleMessage({ type: "workbench/generate-commit", kind: "bug", id: 12 });
    expect(mocks.executeCommand).not.toHaveBeenCalledWith(
      "devToolkit.commitMessage.generateForWorkItem",
      expect.anything(),
    );
    let finish!: () => void;
    mocks.executeCommand.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === "devToolkit.commitMessage.generateForWorkItem")
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
    });
    const pending = internals.handleMessage({
      type: "workbench/generate-commit",
      kind: "task",
      id: 12,
    });
    await vi.waitFor(() => expect(finish).toBeDefined());
    await internals.handleMessage({ type: "workbench/generate-commit", kind: "task", id: 12 });
    expect(
      mocks.executeCommand.mock.calls.filter(
        (args) => args[0] === "devToolkit.commitMessage.generateForWorkItem",
      ),
    ).toHaveLength(1);
    expect(mocks.executeCommand).toHaveBeenCalledWith(
      "devToolkit.commitMessage.generateForWorkItem",
      {
        kind: "task",
        id: 12,
      },
    );
    finish();
    await pending;
    expect(internals.state.workbench.generatingCommit).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    mocks.executeCommand.mockImplementation(async () => undefined);
    provider.dispose();
  });

  it("keeps task and bug lists available if the story endpoint fails", async () => {
    const { provider, internals } = await createProvider();
    internals.state.workbench.tasks = [detail];
    vi.spyOn(internals.service, "browseItems").mockRejectedValueOnce(new Error("unsupported"));
    await internals.handleMessage({ type: "workbench/select-kind", kind: "story" });
    expect(internals.state.workbench.browse?.story?.error).toBeTruthy();
    expect(internals.state.workbench.tasks).toEqual([detail]);
    expect(internals.state.connection.status).toBe("ready");
    provider.dispose();
  });

  it("ignores late details after the user returns to the list", async () => {
    const { provider, internals } = await createProvider();
    let finish!: (detail: WorkItemDetailView) => void;
    vi.mocked(internals.service.detail).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = internals.handleMessage({
      type: "workbench/select-item",
      kind: "story",
      id: 8,
    });
    await vi.waitFor(() => expect(finish).toBeDefined());
    await internals.handleMessage({ type: "workbench/clear-selection" });
    finish({ ...detail, kind: "story", id: 8 });
    await pending;
    expect(internals.state.workbench.selected).toBeUndefined();
    provider.dispose();
  });
  it("does not submit an old confirmation after its module is disabled", async () => {
    const { provider, internals, submit } = await createProvider();
    let finish: ((value: string) => void) | undefined;
    mocks.showWarningMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "finish-task" },
    });
    await vi.waitFor(() => expect(finish).toBeDefined());
    provider.dispose();
    finish?.("确认");
    await pending;
    expect(submit).not.toHaveBeenCalled();
  });
  it("shows refresh progress and replaces hover items with the fetched snapshot", async () => {
    const lines: string[] = [];
    logging = configureDiagnostics((_service, _level, text) => lines.push(text));
    const { provider, internals } = await createProvider();
    let finish!: (result: {
      tasks: WorkItemDetailView[];
      bugs: never[];
      updatedAt: string;
    }) => void;
    vi.mocked(internals.service.refresh).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const refreshing = provider.refresh("attention");
    expect(mocks.statusBar.text).toContain("刷新中");
    await provider.refresh("attention");
    await vi.waitFor(() => expect(finish).toBeDefined());
    finish({
      tasks: [{ ...detail, title: "刷新后的标题" }],
      bugs: [],
      updatedAt: new Date().toISOString(),
    });
    await refreshing;
    expect(lines.join("\n")).toContain("[refresh] received source=command");
    expect(lines.join("\n")).toContain("skipped: manual refresh already running");
    expect(lines.join("\n")).toContain("[list refresh] applied tasks=1, bugs=0");
    expect(lines.join("\n")).toContain("[refresh] completed");
    expect(internals.service.refresh).toHaveBeenCalledTimes(1);
    expect((mocks.statusBar.tooltip as { value: string }).value).toContain("刷新后的标题");
    expect(mocks.statusBar.text).not.toContain("刷新中");
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      "ZenTao 刷新完成, 当前 1 个工作项需要关注.",
    );
    await provider.showAttentionItem({ kind: "task", id: 12 });
    expect(internals.service.detail).toHaveBeenCalledWith("task", 12, false);
    provider.dispose();
  });

  it("reports refresh failure without a success message or a stuck spinner", async () => {
    const lines: string[] = [];
    logging = configureDiagnostics((_service, _level, text) => lines.push(text));
    const { provider, internals } = await createProvider();
    vi.mocked(internals.service.refresh).mockRejectedValueOnce(new Error("offline"));
    await provider.refresh("attention");
    expect(lines.join("\n")).toContain("[list refresh] failed, fallback=existing-view");
    expect(lines.join("\n")).not.toContain("[refresh] completed");
    expect(mocks.statusBar.text).toContain("刷新失败");
    expect(mocks.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("刷新失败"));
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    provider.dispose();
  });

  it.each(["success", "failure"] as const)(
    "allows another refresh while the %s notification is still open",
    async (outcome) => {
      const { provider, internals } = await createProvider();
      const notification =
        outcome === "success" ? mocks.showInformationMessage : mocks.showWarningMessage;
      let dismiss!: () => void;
      notification.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            dismiss = () => resolve(undefined);
          }),
      );
      if (outcome === "failure")
        vi.mocked(internals.service.refresh).mockRejectedValueOnce(new Error("offline"));
      const first = provider.refresh("attention");
      try {
        await vi.waitFor(() => expect(notification).toHaveBeenCalled());
        // The retry uses a ready connection so this test isolates the refresh guard.
        internals.state.connection.status = "ready";
        await provider.refresh("attention");
        expect(internals.service.refresh).toHaveBeenCalledTimes(2);
      } finally {
        dismiss();
        await first;
        provider.dispose();
      }
    },
  );

  it("renders every attention item as an escaped hover link without a click command or picker", async () => {
    const item = {
      kind: "bug" as const,
      id: 42,
      title: "修复 [登录](command:evil)\n下一行",
      status: "激活",
      statusKey: "active",
      assignee: "developer",
      deadline: "2000-01-01",
      dueState: "overdue" as const,
      terminal: false,
      url: "http://zentao.local/bug-view-42.html",
    };
    const items = [
      item,
      ...Array.from({ length: 7 }, (_, index) => ({
        ...item,
        id: index + 43,
        title: `Attention item ${index + 43}`,
      })),
    ];
    const provider = await ZenTaoViewProvider.create(
      context({
        "zentao.reminders.v1": {
          version: 1,
          notifiedKeys: [],
          snoozedUntil: {},
          ignoredItemKeys: [],
          items,
          updatedAt: "2026-09-04T03:00:00.000Z",
        },
      }),
    );
    const internals = provider as unknown as ProviderInternals;

    internals.updateReminderPresentation({
      overdueCount: items.length,
      dueTodayCount: 0,
      dueSoonCount: 0,
      notStartedCount: 0,
      inProgressCount: items.length,
      reminderCount: items.length,
      updatedAt: "2026-09-04T03:00:00.000Z",
      cached: false,
    });

    const tooltip = mocks.statusBar.tooltip as {
      value: string;
      isTrusted: { enabledCommands: string[] };
    };
    expect(tooltip.value).toContain("Bug #42 修复 \\[登录\\]\\(command:evil\\) 下一行");
    expect(tooltip.value).toContain("command:zentao.showAttentionItem?");
    for (const entry of items.slice(1))
      expect(tooltip.value).toContain(`Bug #${entry.id} ${entry.title}`);
    expect(tooltip.value).not.toContain("未显示");
    expect(tooltip.value).not.toContain("查看全部");
    expect(mocks.statusBar.command).toBeUndefined();
    expect(tooltip.value).not.toContain("复制全部");
    expect(tooltip.value).not.toContain("全部稍后提醒");
    expect(tooltip.value).toContain("command:zentao.refresh");
    expect(tooltip.value).not.toContain("](command:evil)");
    expect(tooltip.isTrusted.enabledCommands).toEqual([
      "zentao.showAttentionItem",
      "zentao.refresh",
      "devToolkit.checkForUpdates",
    ]);
    // A Marketplace build has no internal feed: no update link, VS Code handles updates.
    expect(tooltip.value).not.toContain("checkForUpdates");
    // An internal build offers a check, and a found version replaces it with a direct link.
    updateStatus.configure(true);
    let hover = (mocks.statusBar.tooltip as { value: string }).value;
    expect(hover).toContain("检查插件升级](command:devToolkit.checkForUpdates?");
    // The link tells the command it came from the hover, so the answer is a modal.
    expect(hover).toContain(encodeURIComponent(JSON.stringify([{ source: "hover" }])));
    updateStatus.set("0.1.99");
    hover = (mocks.statusBar.tooltip as { value: string }).value;
    // The version is Markdown-escaped (0\.1\.99) and renders as 0.1.99.
    expect(hover).toMatch(
      /插件有新版本 0\\.1\\.99, 点击升级\]\(command:devToolkit\.checkForUpdates\?/,
    );
    expect(hover).not.toContain("检查插件升级]");
    updateStatus.configure(false);
    provider.dispose();
  });

  it("opens only a currently known attention item from a hover command", async () => {
    const item = {
      kind: "task" as const,
      id: 12,
      title: "完成接口",
      status: "进行中",
      statusKey: "doing",
      assignee: "developer",
      dueState: "none" as const,
      terminal: false,
      url: "http://zentao.local/task-view-12.html",
    };
    const provider = await ZenTaoViewProvider.create(
      context({
        "zentao.reminders.v1": {
          version: 1,
          notifiedKeys: [],
          snoozedUntil: {},
          ignoredItemKeys: [],
          items: [item],
          updatedAt: "2026-09-04T03:00:00.000Z",
        },
      }),
    );
    const internals = provider as unknown as ProviderInternals;
    const loadDetail = vi.spyOn(internals.service, "detail").mockResolvedValue({ ...detail });

    internals.state.workbench.browse = {
      task: { items: [item], loaded: true, loading: false, statuses: ["wait", "doing", "pause"] },
    };
    await provider.showAttentionItem({ kind: "task", id: 999 });
    await provider.showAttentionItem({ kind: "task", id: 12 });

    expect(internals.state.workbench.browse.task?.statuses).toEqual(["wait", "doing", "pause"]);
    expect(loadDetail).toHaveBeenCalledTimes(1);
    expect(loadDetail).toHaveBeenCalledWith("task", 12, false);
    provider.dispose();
  });
});

describe("ZenTaoViewProvider lifecycle writes", () => {
  it.each(["list", "detail"])(
    "keeps an accepted write successful when the %s refresh fails",
    async (failure) => {
      const { provider, internals, submit } = await createProvider();
      const refresh = failure === "list" ? internals.service.refresh : internals.service.detail;
      vi.mocked(refresh).mockRejectedValueOnce(new Error("refresh unavailable"));
      try {
        await internals.handleMessage({
          type: "workbench/submit-action",
          payload: { kind: "task", id: 12, action: "comment", comment: "Accepted reply" },
        });
        expect(submit).toHaveBeenCalledTimes(1);
        expect(internals.state.workbench.error).toBeUndefined();
        expect(internals.state.workbench.submitting).toBe(false);
        expect(internals.state.workbench.loading).toBe(false);
        expect(mocks.showInformationMessage).toHaveBeenCalledWith("禅道已更新");
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
          expect.stringContaining("写入已成功, 但刷新失败"),
        );
      } finally {
        provider.dispose();
      }
    },
  );

  it("does not submit if the connection goes offline while confirmation is open", async () => {
    const { provider, internals, submit } = await createProvider();
    mocks.showWarningMessage.mockImplementationOnce(async () => {
      internals.state.connection.status = "connection-error";
      internals.state.connection.offline = true;
      return "确认";
    });
    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "finish-task" },
    });
    expect(submit).not.toHaveBeenCalled();
    provider.dispose();
  });
  it("rejects a stale close action on a closed Bug before confirmation or network writes", async () => {
    const { provider, internals, submit } = await createProvider();
    internals.state.workbench.selected = {
      ...detail,
      kind: "bug",
      statusKey: "closed",
      status: "已关闭",
      availableActions: ["comment", "activate-bug", "close-bug"],
    };
    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "bug", id: detail.id, action: "close-bug" },
    });
    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("asks for confirmation before a lifecycle action and drops it when cancelled", async () => {
    const { provider, internals, submit } = await createProvider();
    mocks.showWarningMessage.mockResolvedValueOnce(undefined);

    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "finish-task", currentConsumed: 2 },
    });

    expect(mocks.showWarningMessage).toHaveBeenCalledWith(
      expect.stringMatching(/任务 #12.*完成/),
      expect.objectContaining({ modal: true }),
      "确认",
    );
    expect(submit).not.toHaveBeenCalled();
    expect(internals.state.workbench.submitting).toBe(false);
    provider.dispose();
  });

  it("submits a lifecycle action only after explicit confirmation", async () => {
    const { provider, internals, submit } = await createProvider();
    mocks.showWarningMessage.mockResolvedValueOnce("确认");

    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "finish-task", currentConsumed: 2 },
    });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "finish-task", currentConsumed: 2 }),
      expect.any(Function),
    );
    provider.dispose();
  });

  it("submits replies without a confirmation prompt", async () => {
    const { provider, internals, submit } = await createProvider();

    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "comment", comment: "已处理" },
    });

    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "comment" }),
      expect.any(Function),
    );
    provider.dispose();
  });

  it("records hours without a confirmation prompt since the task stays open", async () => {
    const { provider, internals, submit } = await createProvider();

    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: {
        kind: "task",
        id: 12,
        action: "log-hours",
        date: "2026-09-03",
        currentConsumed: 2,
        left: 6,
        work: "接口联调",
      },
    });

    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "log-hours", left: 6, work: "接口联调" }),
      expect.any(Function),
    );
    provider.dispose();
  });

  it("requires explicit remaining hours and warns before starting with zero", async () => {
    const { provider, internals, submit } = await createProvider();
    internals.state.workbench.selected = {
      ...detail,
      statusKey: "wait",
      remainingHours: 0,
      availableActions: ["start-task", "finish-task"],
    };
    const start = (left?: number) =>
      internals.handleMessage({
        type: "workbench/submit-action",
        payload: { kind: "task", id: 12, action: "start-task", left },
      });

    await start();
    expect(internals.state.workbench.actionError?.message).toContain("预计剩余工时");
    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
    await start(0);
    expect(mocks.showWarningMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("禅道可能直接将 任务 #12 标为已完成"),
      expect.objectContaining({ modal: true }),
      "提交并完成任务",
    );
    expect(submit).not.toHaveBeenCalled();

    mocks.showWarningMessage.mockResolvedValueOnce("提交并完成任务");
    await start(0);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "start-task", left: 0 }),
      expect.any(Function),
    );
    provider.dispose();
  });

  it("confirms before hours with remaining 0 finish the task, and ignores a finish flag from the Webview", async () => {
    const { provider, internals, submit } = await createProvider();
    const logged = (left: number, finishTask?: boolean) =>
      internals.handleMessage({
        type: "workbench/submit-action",
        payload: {
          kind: "task",
          id: 12,
          action: "log-hours",
          date: "2026-09-03",
          currentConsumed: 2,
          left,
          work: "收尾",
          finishTask,
        },
      });
    // Declining the prompt writes nothing.
    await logged(0);
    expect(mocks.showWarningMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("剩余工时为 0, 提交后禅道会把 任务 #12 标为已完成"),
      expect.objectContaining({ modal: true }),
      "提交并完成任务",
    );
    expect(submit).not.toHaveBeenCalled();
    mocks.showWarningMessage.mockResolvedValueOnce("提交并完成任务");
    await logged(0);
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "log-hours", left: 0, finishTask: true }),
      expect.any(Function),
    );
    mocks.showWarningMessage.mockClear();
    await logged(2, true);
    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ left: 2, finishTask: undefined }),
      expect.any(Function),
    );
    provider.dispose();
  });

  it("edits an existing record without confirmation and rejects unknown records", async () => {
    const { provider, internals, submit } = await createProvider();

    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "edit-hours", effortId: 99, work: "x" },
    });
    expect(submit).not.toHaveBeenCalled();

    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "edit-hours", effortId: 11, work: "修正提交号" },
    });
    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "edit-hours", effortId: 11, work: "修正提交号" }),
      expect.any(Function),
    );
    provider.dispose();
  });

  it("ignores actions the selected item does not offer", async () => {
    const { provider, internals, submit } = await createProvider();

    await internals.handleMessage({
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "close-bug" },
    });

    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    provider.dispose();
  });
});

it("saves sync settings against the current connection without accepting hidden connection fields", async () => {
  const savedContext = context();
  const { provider, internals } = await createProvider(savedContext);
  internals.state.connection.profile = {
    baseUrl: "http://zentao.test/",
    account: "alice",
    pollIntervalMinutes: 60,
    dueSoonDays: 3,
  };
  internals.state.connection.hasSavedPassword = true;
  const connect = vi.spyOn(internals.service, "connect");
  await provider.settingsMessage({
    type: "settings/sync",
    dueSoonDays: 7,
    profile: { account: "bob" },
    password: "untrusted",
  } as unknown as WebviewToExtensionMessage);
  expect(internals.state.connection.profile).toMatchObject({
    account: "alice",
    baseUrl: "http://zentao.test/",
    dueSoonDays: 7,
  });
  expect(savedContext.secrets.store).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  await provider.settingsMessage({ type: "settings/sync", dueSoonDays: -1 });
  expect(internals.state.connection.profile.dueSoonDays).toBe(7);
  provider.dispose();
});

it.each([false, true])(
  "syncs cached reminder counts when a view attaches, ignored: %s",
  async (ignored) => {
    const { provider } = await createProvider(
      context({
        "zentao.reminders.v1": {
          version: 1,
          notifiedKeys: [],
          snoozedUntil: {},
          ignoredItemKeys: ignored ? ["task:12"] : [],
          items: [{ ...detail, deadline: "2026-01-01", dueState: "overdue" }],
          updatedAt: "2026-01-02T00:00:00Z",
        },
      }),
    );
    const view = {
      visible: true,
      badge: undefined as import("vscode").ViewBadge | undefined,
      webview: {
        options: {},
        cspSource: "https://webview.test",
        asWebviewUri: () => "https://webview.test/asset",
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: vi.fn(async () => true),
      },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    };
    try {
      await provider.resolveWebviewView(view as unknown as import("vscode").WebviewView);
      if (ignored) expect(view.badge).toBeUndefined();
      else expect(view.badge).toMatchObject({ value: 1 });
    } finally {
      provider.dispose();
    }
  },
);

it.each([false, true])(
  "clears the badge and hover when ignored, recreated host view: %s",
  async (recreated) => {
    const overdue = { ...detail, deadline: "2026-01-01", dueState: "overdue" as const };
    const { provider, internals } = await createProvider(
      context({
        "zentao.reminders.v1": {
          version: 1,
          notifiedKeys: [],
          snoozedUntil: {},
          ignoredItemKeys: [],
          items: [overdue],
          updatedAt: "2026-01-02T00:00:00Z",
        },
      }),
    );
    type Badge = import("vscode").ViewBadge;
    let displayedBadge: Badge | undefined = { value: 1, tooltip: "one" };
    let hostBadge = recreated ? undefined : displayedBadge;
    // Model the host's equality guard separately from the workbench activity.
    const view = {
      get badge() {
        return hostBadge;
      },
      set badge(next: Badge | undefined) {
        if (next?.value === hostBadge?.value && next?.tooltip === hostBadge?.tooltip) return;
        hostBadge = next;
        displayedBadge = next;
      },
    };
    Object.assign(provider, { view });
    try {
      await internals.handleMessage({ type: "workbench/ignore-reminder", kind: "task", id: 12 });
      expect(view.badge).toBeUndefined();
      expect(displayedBadge).toBeUndefined();
      expect((mocks.statusBar.tooltip as { value: string }).value).toContain("当前没有需要关注");
      expect((mocks.statusBar.tooltip as { value: string }).value).not.toContain("任务 #12");
      expect(internals.state.workbench.selected?.reminderIgnored).toBe(true);
      await internals.handleMessage({ type: "workbench/restore-reminder", kind: "task", id: 12 });
      expect(view.badge).toMatchObject({ value: 1 });
      expect(displayedBadge).toMatchObject({ value: 1 });
      expect((mocks.statusBar.tooltip as { value: string }).value).toContain("任务 #12");
    } finally {
      provider.dispose();
    }
  },
);
