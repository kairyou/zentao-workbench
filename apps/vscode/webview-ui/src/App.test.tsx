import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ExtensionViewState, WorkItemDraft } from "@zentao-workbench/protocol";
import {
  WorkbenchApp,
  type WorkbenchBridge,
  WorkbenchBridgeContext,
} from "@zentao-workbench/workbench/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { vscodeApi } from "./vscode";
import { vscodeWorkbenchBridge } from "./workbench-bridge";

afterEach(cleanup);

function App({ bridge = vscodeWorkbenchBridge }: { bridge?: WorkbenchBridge }) {
  return (
    <WorkbenchBridgeContext.Provider value={bridge}>
      <WorkbenchApp />
    </WorkbenchBridgeContext.Provider>
  );
}

function sendState(state: ExtensionViewState): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "state/update", state } }));
  });
}

function readyState(): ExtensionViewState {
  return {
    connection: {
      status: "ready",
      profile: {
        baseUrl: "http://zentao.local/",
        account: "developer",
        pollIntervalMinutes: 60,
        dueSoonDays: 3,
      },
      hasSavedPassword: true,
      showSettings: false,
      userDisplayName: "开发者",
    },
    workbench: {
      activeKind: "task",
      tasks: [
        {
          kind: "task",
          id: 12,
          title: "完成接口",
          status: "进行中",
          statusKey: "doing",
          assignee: "developer",
          startDate: "2026-09-01",
          deadline: "2026-09-14",
          dueState: "today",
          terminal: false,
          url: "http://zentao.local/task-view-12.html",
        },
      ],
      bugs: [
        {
          kind: "bug",
          id: 21,
          title: "修复登录问题",
          status: "激活",
          statusKey: "active",
          assignee: "developer",
          dueState: "overdue",
          terminal: false,
          url: "http://zentao.local/bug-view-21.html",
        },
      ],
      loading: false,
      submitting: false,
      cached: false,
    },
  };
}

describe("App", () => {
  function projectState(): ExtensionViewState {
    const state = readyState();
    state.workbench.viewMode = "project";
    state.workbench.projectBrowse = {
      programs: [
        { id: 101, name: "研发" },
        { id: 102, name: "平台", parentId: 101 },
      ],
      programsLoaded: true,
      programIds: [101],
      projects: [{ id: 1, name: "工程平台", status: "doing", multiple: true }],
      projectIds: [1],
      executionStatuses: ["doing", "wait"],
      projectsLoaded: true,
      executionsLoaded: true,
      executions: [
        {
          id: 11,
          projectId: 1,
          name: "v2.8.0",
          status: "doing",
          startDate: "2026-10-12",
          endDate: "2026-10-23",
        },
        { id: 12, projectId: 1, name: "v2.7.0", status: "closed" },
      ],
      tasks: [],
      tasksLoaded: false,
      loading: false,
      filters: { statuses: [], assignee: "", search: "", sort: "deadline" },
    };
    return state;
  }

  it("switches perspectives and shows project scope controls without an execution overview", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    sendState(readyState());
    fireEvent.click(screen.getByRole("radio", { name: "项目" }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/select-view", mode: "project" });
    sendState(projectState());
    expect(screen.queryByLabelText("工作项类型")).toBeNull();
    expect(screen.queryByRole("button", { name: "切换查看成员" })).toBeNull();
    expect(screen.queryByRole("button", { name: /v2.8.0/ })).toBeNull();
    expect(screen.getByLabelText("选择项目集")).toBeTruthy();
    expect(screen.getByLabelText("选择项目")).toBeTruthy();
    expect(screen.getByLabelText("选择执行")).toBeTruthy();
    post.mockRestore();
  });

  it("opens the execution picker with only executions matching the selected statuses", async () => {
    render(<App />);
    sendState(projectState());
    fireEvent.click(screen.getByLabelText("选择执行"));
    expect(await screen.findByText("v2.8.0 (进行中)")).toBeTruthy();
    expect(screen.queryByText("v2.7.0 (已关闭)")).toBeNull();
  });

  it("offers a program picker before loading projects and disambiguates nested programs", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = projectState();
    const project = state.workbench.projectBrowse;
    if (!project) throw new Error("Missing project fixture");
    Object.assign(project, {
      programIds: [],
      projectIds: [],
      projects: [],
      projectsLoaded: false,
    });
    sendState(state);
    expect(screen.getByText("选择项目集, 查看团队项目")).toBeTruthy();
    expect(screen.queryByLabelText("选择项目")).toBeNull();
    fireEvent.click(screen.getByLabelText("选择项目集"));
    fireEvent.click(await screen.findByText("研发 / 平台"));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/select-programs", ids: [102] });
    project.programIds = [102];
    sendState({ ...state, workbench: { ...state.workbench } });
    fireEvent.click(screen.getByText("研发", { exact: true }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/select-programs", ids: [102, 101] });
    post.mockRestore();
  });

  it("distinguishes an empty program directory from a selected program without projects", () => {
    render(<App />);
    const state = projectState();
    const project = state.workbench.projectBrowse;
    if (!project) throw new Error("Missing project fixture");
    Object.assign(project, {
      programIds: [],
      programs: [],
      projectIds: [],
      projects: [],
      projectsLoaded: false,
    });
    sendState(state);
    expect(screen.getByText("当前账号没有可查看的项目集")).toBeTruthy();
    Object.assign(project, {
      programIds: [101],
      programs: [{ id: 101, name: "研发" }],
      projectsLoaded: true,
    });
    sendState({ ...state, workbench: { ...state.workbench } });
    expect(screen.getByText("所选项目集下没有可查看的项目")).toBeTruthy();
  });

  it("shows project Bugs in their own tab with deadline counts that filter the list", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = projectState();
    const project = state.workbench.projectBrowse;
    const task = state.workbench.tasks[0];
    if (!project || !task) throw new Error("Missing project fixture");
    const bug = (id: number, title: string, dueState: "overdue" | "today" | "none") => ({
      ...task,
      kind: "bug" as const,
      id,
      title,
      statusKey: "active",
      status: "激活",
      deadline: dueState === "none" ? undefined : "2026-11-01",
      dueState,
      projectId: 1,
      projectName: "工程平台",
      executionId: 11,
      executionName: "v2.8.0",
    });
    Object.assign(project, {
      kind: "bug",
      bugsLoaded: true,
      bugs: [
        bug(41, "逾期的 Bug", "overdue"),
        bug(42, "今天到期的 Bug", "today"),
        bug(43, "没截止的 Bug", "none"),
      ],
    });
    sendState(state);
    expect(screen.getByText("没截止的 Bug")).toBeTruthy();
    const counts = screen.getByRole("group", { name: "截止日期统计" });
    expect(counts.textContent).toContain("已逾期 1");
    expect(counts.textContent).toContain("今天到期 1");
    expect(counts.textContent).toContain("即将到期 0");
    fireEvent.click(screen.getByRole("button", { name: "已逾期 1" }));
    expect(screen.getByText("逾期的 Bug")).toBeTruthy();
    expect(screen.queryByText("没截止的 Bug")).toBeNull();
    // The counts keep showing the whole filtered list, not only the chosen deadline.
    expect(counts.textContent).toContain("今天到期 1");
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/project-filters",
      kind: "bug",
      filters: expect.objectContaining({ statuses: ["active"], due: "overdue" }),
    });
    fireEvent.click(screen.getByRole("button", { name: /^需求/ }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/project-kind", kind: "story" });
  });

  it("filters the whole team task list by assigned account and preserves completed tasks", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = projectState();
    const project = state.workbench.projectBrowse;
    if (!project) throw new Error("Missing project fixture");
    project.scopeIds = [11];
    project.tasksLoaded = true;
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    project.tasks = [
      {
        ...task,
        projectId: 1,
        projectName: "工程平台",
        executionId: 11,
        executionName: "v2.8.0",
        id: 31,
        title: "自己的任务",
        assigneeAccount: "developer",
      },
      {
        ...task,
        projectId: 1,
        projectName: "工程平台",
        executionId: 11,
        executionName: "v2.8.0",
        id: 32,
        title: "同事已完成",
        assigneeAccount: "teammate",
        assignee: "同事",
        statusKey: "done",
        status: "已完成",
        terminal: true,
      },
    ];
    project.filters.statuses = ["wait", "doing"];
    sendState(state);
    expect(screen.queryByText("同事已完成")).toBeNull();
    expect(screen.getByText("自己的任务")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("搜索 ID / 标题 / 负责人"), {
      target: { value: "不存在" },
    });
    fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
    expect(screen.getByText("同事已完成")).toBeTruthy();
    expect(screen.getByText("指派: developer")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "只看我的" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.click(screen.getByLabelText("团队任务负责人"));
    const option = (await screen.findAllByText("developer")).find((node) =>
      node.closest(".t-select-option"),
    );
    if (!option) throw new Error("Missing assignee option");
    fireEvent.click(option);
    expect(screen.queryByText("同事已完成")).toBeNull();
    expect(screen.getByText("自己的任务")).toBeTruthy();
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/project-filters",
      filters: { statuses: [], assignee: "developer", search: "", sort: "deadline" },
      kind: "task",
    });
    fireEvent.change(screen.getByPlaceholderText("搜索 ID / 标题 / 负责人"), {
      target: { value: "不存在" },
    });
    expect(screen.getByText("没有符合条件的任务")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
    expect(screen.getByText("同事已完成")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    const assignee = screen.getByLabelText("团队任务负责人");
    const input = assignee.matches("input") ? assignee : assignee.querySelector("input");
    if (!input) throw new Error("Missing assignee input");
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    expect(screen.getByRole("button", { name: "筛选" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    post.mockRestore();
  });

  it("restores the expanded task list and filters after returning from a shared detail", () => {
    render(<App />);
    const state = projectState();
    const project = state.workbench.projectBrowse;
    if (!project) throw new Error("Missing project fixture");
    project.scopeIds = [11];
    project.tasksLoaded = true;
    project.filters.search = "团队任务";
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    project.tasks = Array.from({ length: 55 }, (_, index) => ({
      ...task,
      projectId: 1,
      projectName: "工程平台",
      executionId: 11,
      executionName: "v2.8.0",
      id: index + 100,
      title: `团队任务 ${index}`,
    }));
    sendState(state);
    expect(screen.queryByText("团队任务 54")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "显示更多 (5)" }));
    expect(screen.getByText("团队任务 54")).toBeTruthy();
    const selectedTask = project.tasks[54];
    if (!selectedTask) throw new Error("Missing selected task fixture");
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        selected: {
          ...selectedTask,
          description: "详情",
          descriptionBlocks: [],
          images: [],
          comments: [],
          availableActions: [],
        },
      },
    });
    expect(screen.getByRole("button", { name: "工程平台 / v2.8.0" })).toBeTruthy();
    sendState({ ...state, workbench: { ...state.workbench, selected: undefined } });
    expect(screen.getByText("团队任务 54")).toBeTruthy();
    expect((screen.getByPlaceholderText("搜索 ID / 标题 / 负责人") as HTMLInputElement).value).toBe(
      "团队任务",
    );
  });

  it("retains a same-session project overview during an outage with no personal cache", () => {
    render(<App />);
    const state = projectState();
    state.workbench.tasks = [];
    state.workbench.bugs = [];
    state.connection.status = "connection-error";
    state.connection.offline = true;
    sendState(state);
    expect(screen.getByLabelText("选择执行")).toBeTruthy();
    expect(document.querySelectorAll(".cache-status")).toHaveLength(1);
  });

  it.each([
    ["task", ["未开始", "进行中", "已暂停"]],
    ["bug", ["激活"]],
    ["story", ["草稿", "评审中", "激活", "变更中"]],
  ] as const)(
    "shows default %s statuses and preserves an explicit all-status selection",
    async (kind, labels) => {
      render(<App />);
      const state = readyState();
      state.workbench.activeKind = kind;
      sendState(state);
      const selectedLabels = () =>
        Array.from(document.querySelectorAll(".status-filter .t-tag")).map(
          (tag) => tag.textContent,
        );
      const expectedTags = labels.length > 1 ? [labels[0], `+${labels.length - 1}`] : [...labels];
      expect(selectedLabels()).toEqual(expectedTags);
      state.workbench.browse = {
        [kind]: {
          items:
            kind === "task"
              ? state.workbench.tasks
              : kind === "bug"
                ? state.workbench.bugs
                : (state.workbench.stories ?? []),
          loaded: true,
          loading: false,
        },
      };
      sendState({ ...state });
      fireEvent.click(screen.getByLabelText(/工作项状态/));
      await waitFor(() => {
        for (const label of labels) {
          const option = screen
            .getAllByText(label)
            .map((node) => node.closest(".t-select-option"))
            .find(Boolean);
          expect(option?.classList.contains("t-is-selected")).toBe(true);
        }
      });
      const entry = state.workbench.browse[kind];
      if (!entry) throw new Error("Missing browse fixture");
      entry.statuses = [];
      sendState({ ...state });
      expect(selectedLabels()).toEqual([]);
      expect(screen.queryByLabelText("与该用户的关系")).toBeNull();
    },
  );

  it("filters tasks by deadline from the status select: any deadline sorted, far off, or none", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const base = state.workbench.tasks[0];
    if (!base) throw new Error("Missing task");
    const task = (id: number, deadline: string | undefined, dueState: typeof base.dueState) => ({
      ...base,
      id,
      title: `任务 ${id}`,
      deadline,
      dueState,
    });
    state.workbench.tasks = [
      task(13, "2026-12-01", "none"),
      task(14, undefined, "none"),
      task(12, "2026-09-14", "today"),
      task(15, "2026-09-10", "overdue"),
    ];
    state.workbench.browse = {
      task: {
        items: state.workbench.tasks,
        statuses: ["wait", "doing", "pause"],
        loaded: true,
        loading: false,
      },
    };
    sendState(state);
    post.mockClear();
    const titles = () =>
      [...document.querySelectorAll(".item-title")].map((el) =>
        el.textContent?.replace(/\s+/g, ""),
      );
    // Deadline options sit in the status select as a single-choice group; no separate "more filters".
    expect(screen.queryByText("更多筛选")).toBeNull();
    const choose = async (label: string) => {
      fireEvent.click(document.querySelector(".status-filter input") as HTMLElement);
      fireEvent.click(await screen.findByText(label));
    };
    await choose("有截止日期 (按截止排序)");
    expect(titles()).toEqual(["#15任务15", "#12任务12", "#13任务13"]);
    await choose("截止较远");
    expect(titles()).toEqual(["#13任务13"]);
    await choose("无截止日期");
    expect(titles()).toEqual(["#14任务14"]);
    // Picking a deadline replaces the previous one and never asks the Host to query again.
    expect(post).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "workbench/select-statuses" }),
    );
    post.mockRestore();
  });

  it("uses the native multi-status control to filter software requirements", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const template = state.workbench.tasks[0];
    if (!template) throw new Error("Missing task fixture");
    const active = {
      ...template,
      kind: "story" as const,
      title: "Active story",
      statusKey: "active",
      status: "激活",
    };
    const closed = {
      ...active,
      id: 13,
      title: "Closed story",
      statusKey: "closed",
      status: "已关闭",
      terminal: true,
    };
    state.workbench.activeKind = "story";
    state.workbench.browse = { story: { items: [active, closed], loaded: true, loading: false } };
    sendState(state);
    expect(screen.getByText("Active story")).toBeTruthy();
    expect(screen.queryByText("Closed story")).toBeNull();
    fireEvent.click(screen.getByLabelText(/工作项状态/));
    let option: Element | null | undefined;
    await waitFor(() => {
      option = screen
        .getAllByText("已关闭")
        .map((node) => node.closest(".t-select-option"))
        .find(Boolean);
      expect(option).toBeTruthy();
    });
    if (!option) throw new Error("Missing closed status option");
    fireEvent.click(option);
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/select-statuses",
      statuses: ["draft", "reviewing", "active", "changing", "closed"],
    });
    const entry = state.workbench.browse.story;
    if (!entry) throw new Error("Missing story browse fixture");
    entry.statuses = ["closed"];
    sendState({ ...state });
    expect(screen.queryByText("Active story")).toBeNull();
    expect(screen.getByText("Closed story")).toBeTruthy();
    post.mockRestore();
  });

  it("discards effort drafts when navigating to another task", () => {
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    const selected = {
      ...task,
      description: "",
      images: [],
      comments: [],
      remainingHours: 4,
      availableActions: ["log-hours" as const],
    };
    sendState({ ...state, workbench: { ...state.workbench, selected } });
    fireEvent.click(screen.getByRole("button", { name: "记录工时" }));
    const textarea = document.querySelector("textarea");
    if (!textarea) throw new Error("Missing effort description");
    fireEvent.change(textarea, { target: { value: "Draft for task 12" } });
    sendState({
      ...state,
      workbench: { ...state.workbench, selected: { ...selected, id: 13, title: "Task 13" } },
    });
    expect(screen.queryByDisplayValue("Draft for task 12")).toBeNull();
    expect(screen.queryByRole("button", { name: "提交工时" })).toBeNull();
    expect(screen.getByRole("button", { name: "记录工时" })).toBeTruthy();
  });

  it("retains an effort draft when the same task receives updated data", () => {
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    const selected = {
      ...task,
      description: "",
      images: [],
      comments: [],
      remainingHours: 4,
      availableActions: ["log-hours" as const],
    };
    sendState({ ...state, workbench: { ...state.workbench, selected } });
    fireEvent.click(screen.getByRole("button", { name: "记录工时" }));
    const textarea = document.querySelector("textarea");
    if (!textarea) throw new Error("Missing effort description");
    fireEvent.change(textarea, { target: { value: "Unsubmitted effort" } });
    sendState({
      ...state,
      workbench: { ...state.workbench, selected: { ...selected, title: "Updated title" } },
    });
    expect(screen.getByDisplayValue("Unsubmitted effort")).toBeTruthy();
    expect(screen.getByRole("button", { name: "提交工时" })).toBeTruthy();
  });

  it.each([
    ["2026-09-01", 0],
    [undefined, 2],
    ["", 0],
  ] as const)(
    "prefills start date %s and remaining hours %s before submitting",
    async (startDate, remainingHours) => {
      const post = vi.spyOn(vscodeApi, "postMessage");
      render(<App />);
      const state = readyState();
      const task = state.workbench.tasks[0];
      if (!task) throw new Error("Missing task fixture");
      state.workbench.selected = {
        ...task,
        startDate,
        statusKey: "wait",
        status: "未开始",
        description: "",
        images: [],
        comments: [],
        remainingHours,
        availableActions: ["start-task"],
      };
      sendState(state);
      post.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "开始" }));
      expect(post.mock.calls.some(([m]) => m.type === "workbench/submit-action")).toBe(false);
      expect(screen.getByText("实际开始日期")).toBeTruthy();
      expect(screen.getByText("实际开始时间")).toBeTruthy();
      const expectedDate =
        startDate ||
        new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
      expect(screen.getByDisplayValue(expectedDate)).toBeTruthy();
      const remainingInput = screen.getByPlaceholderText<HTMLInputElement>("请输入预计剩余工时");
      const completionWarning = /禅道可能直接将任务标为已完成/;
      expect(remainingInput.value).toBe(String(remainingHours));
      if (remainingHours === 0) {
        expect(screen.getByText(completionWarning)).toBeTruthy();
      } else {
        expect(screen.queryByText(completionWarning)).toBeNull();
        fireEvent.change(remainingInput, { target: { value: "0" } });
        fireEvent.blur(remainingInput);
        expect(await screen.findByText(completionWarning)).toBeTruthy();
        fireEvent.change(remainingInput, { target: { value: String(remainingHours) } });
        fireEvent.blur(remainingInput);
        await waitFor(() => expect(screen.queryByText(completionWarning)).toBeNull());
      }
      fireEvent.click(screen.getByRole("button", { name: "开始" }));
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "workbench/submit-action",
            payload: expect.objectContaining({
              action: "start-task",
              left: remainingHours,
              realStarted: expect.stringMatching(
                new RegExp(`^${expectedDate} \\d{2}:\\d{2}:\\d{2}$`),
              ),
            }),
          }),
        ),
      );
      post.mockRestore();
    },
  );

  it.each([".native-filters"])(
    "opens %s once per arrow click and retains it after state updates",
    async (selector) => {
      render(<App />);
      const state = readyState();
      state.workbench.browse = {
        task: {
          items: state.workbench.tasks,
          statuses: [],

          loaded: true,
          loading: false,
        },
      };
      sendState(state);
      const trigger = document.querySelector(`${selector} .t-select-input`);
      if (!trigger) throw new Error("Missing status trigger");
      const clicks = vi.fn();
      trigger.addEventListener("click", clicks);
      const arrow = trigger.querySelector(".t-select__right-icon");
      if (!arrow) throw new Error("Missing status arrow");
      fireEvent.click(arrow);
      expect(clicks).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(trigger.classList.contains("t-select-input--popup-visible")).toBe(true),
      );
      sendState({ ...state, workbench: { ...state.workbench } });
      expect(trigger.classList.contains("t-select-input--popup-visible")).toBe(true);
    },
  );
  it.each([
    ["active", "激活"],
    ["等待验证", "等待验证"],
    ["custom-review", "custom-review"],
  ])("uses consistent status labels in list, filter and detail: %s", async (status, label) => {
    render(<App />);
    const state = readyState();
    state.workbench.activeKind = "bug";
    const bug = state.workbench.bugs[0];
    if (!bug) throw new Error("Missing bug");
    const item = { ...bug, status, statusKey: status === "custom-review" ? status : "active" };
    state.workbench.browse = {
      bug: { items: [item], statuses: [], loaded: true, loading: false },
    };
    sendState(state);
    expect(screen.getByText(label)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/工作项状态/));
    await waitFor(() => expect(screen.getAllByText(label).length).toBeGreaterThan(1));
    state.workbench.selected = {
      ...item,
      description: "Details",
      comments: [],
      images: [],
      availableActions: [],
    };
    sendState({ ...state });
    expect(screen.getByText(label, { selector: ".detail-status-pill" })).toBeTruthy();
  });
  it.each([
    {
      assignee: "开发者",
      account: "developer",
      member: false,
      terminal: false,
      expected: undefined,
    },
    { assignee: "Bob", account: "bob", member: true, terminal: false, expected: undefined },
    {
      assignee: "开发者",
      account: "other",
      member: false,
      terminal: false,
      expected: "指派: 开发者",
    },
    {
      assignee: "Tester",
      account: "tester",
      member: false,
      terminal: true,
      expected: "指派: Tester",
    },
    { assignee: "", account: undefined, member: false, terminal: false, expected: "未指派" },
    { assignee: "开发者", account: undefined, member: false, terminal: false, expected: undefined },
  ])(
    "shows assignee only when useful for the viewed member: %j",
    ({ assignee, account, member, terminal, expected }) => {
      render(<App />);
      const state = readyState();
      const item = state.workbench.tasks[0];
      if (!item) throw new Error("Missing task");
      const task = {
        ...item,
        assignee,
        assigneeAccount: account,
        terminal,
        status: terminal ? "已完成" : item.status,
        statusKey: terminal ? "done" : "doing",
      };
      state.workbench.browse = {
        task: { items: [task], statuses: [], loaded: true, loading: false },
      };
      if (member)
        state.workbench.memberView = { member: { id: 42, account: "bob", displayName: "Bob" } };
      sendState(state);
      if (expected) expect(screen.getByText(expected)).toBeTruthy();
      else expect(screen.queryByText(/^指派:|^未指派$/)).toBeNull();
      if (terminal) expect(screen.queryByText("截止 2026-09-14")).toBeNull();
    },
  );

  it("copies and opens browser links from list actions without opening the detail", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    sendState(readyState());
    post.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "复制链接" }));
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: "workbench/copy-link",
      kind: "task",
      id: 12,
    });
    post.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "复制给 Agent" }));
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: "workbench/copy-agent",
      kind: "task",
      id: 12,
    });
    post.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "导出详情" }));
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: "workbench/export-item",
      kind: "task",
      id: 12,
    });
    post.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "在禅道中打开" }));
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: "workbench/open-item",
      url: "http://zentao.local/task-view-12.html",
    });
    post.mockRestore();
  });
  it("posts native multi-status selections from actual controls", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    state.workbench.browse = {
      task: {
        items: state.workbench.tasks,
        statuses: ["doing"],

        loaded: true,
        loading: false,
      },
    };
    sendState(state);
    expect(screen.queryByText("已结束")).toBeNull();
    expect(screen.queryByLabelText("与该用户的关系")).toBeNull();
    fireEvent.click(screen.getByLabelText(/工作项状态/));
    fireEvent.click(await screen.findByText("已完成"));
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/select-statuses",
      statuses: ["doing", "done"],
    });
    const entry = state.workbench.browse.task;
    if (!entry) throw new Error("Missing task browse state");
    entry.statuses = ["doing", "done"];
    sendState({ ...state });
    const doneOption =
      document.querySelector('.t-select-option[title="已完成"]') ??
      screen
        .getAllByText("已完成")
        .map((node) => node.closest(".t-select-option"))
        .find(Boolean);
    if (!doneOption) throw new Error("Missing completed option");
    expect(doneOption.classList.contains("t-is-selected")).toBe(true);
    const checkmark = doneOption.querySelector(".t-checkbox__input");
    if (!checkmark) throw new Error("Missing styled checkmark");
    fireEvent.click(checkmark);
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/select-statuses",
      statuses: ["doing"],
    });
    entry.statuses = ["doing"];
    sendState({ ...state });
    expect(doneOption.classList.contains("t-is-selected")).toBe(false);
    post.mockRestore();
  });

  it.each(["完成", "DoNe"])("searches status options by label or key: %s", async (query) => {
    render(<App />);
    const state = readyState();
    state.workbench.browse = {
      task: {
        items: state.workbench.tasks,
        statuses: [],

        loaded: true,
        loading: false,
      },
    };
    sendState(state);
    fireEvent.click(screen.getByLabelText("工作项状态"));
    const input = document.querySelector(".status-filter input");
    if (!input) throw new Error("Missing status search input");
    fireEvent.change(input, { target: { value: query } });
    await waitFor(() => {
      const options = [...document.querySelectorAll(".t-select-option")];
      expect(options.map((option) => option.textContent)).toEqual(["已完成"]);
    });
  });

  it("keeps an offline detail exportable while hiding writes and disabling effort editing", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const item = state.workbench.tasks[0];
    if (!item) throw new Error("Missing task");
    state.connection.offline = true;
    state.connection.status = "connection-error";
    state.workbench.selected = {
      ...item,
      offline: true,
      snapshotAt: "2026-09-29T00:00:00Z",
      description: "Saved",
      images: [],
      comments: [],
      availableActions: [],
      efforts: [{ id: 1, consumed: 1, left: 2 }],
    };
    sendState(state);
    // 离线只在顶栏用一个标签表示, 悬停说明快照时间和"联网后才能提交".
    const badge = screen.getByText("离线 · 缓存");
    expect(badge.getAttribute("title")).toContain("网络不可用, 当前展示缓存数据.");
    expect(badge.getAttribute("title")).toContain("联网刷新后可提交操作.");
    expect(screen.queryByText(/离线快照/)).toBeNull();
    // 详情页不再有"工作项详情"这个重复的标题.
    expect(screen.queryByRole("heading", { name: "工作项详情" })).toBeNull();
    expect(screen.queryByRole("button", { name: "完成" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByText("导出详情"));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/export-detail" });
    fireEvent.click(screen.getByRole("button", { name: "工时记录 (1)" }));
    expect(
      (screen.getByRole("button", { name: "修改工时记录 1" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    post.mockRestore();
  });
  it("keeps member items visible during personal polling and resets filters when changing scope", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("missing fixture");
    sendState(state);
    const switcher = screen.getByRole("button", { name: "切换查看成员" });
    expect(switcher.textContent).toContain("开发者");
    expect(switcher.closest(".personal-scope-row")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "切换查看成员" })).toHaveLength(1);
    expect(screen.queryByText(/查看: 我的工作项/)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("搜索 ID / 标题 / 负责人"), {
      target: { value: "只找自己的" },
    });
    fireEvent.click(screen.getByRole("button", { name: "切换查看成员" }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/select-member" });
    const memberView = {
      member: { id: 42, account: "team-member", displayName: "张三" },
      lists: {
        task: { items: [{ ...task, id: 90, title: "同事任务" }], loaded: true, loading: false },
      },
    };
    state.workbench.browse = { task: { ...memberView.lists.task } };
    sendState({ ...state, workbench: { ...state.workbench, memberView } });
    expect(screen.getByRole("heading", { name: "工作台" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换查看成员" }).textContent).toContain("张三");
    expect(screen.getByRole("button", { name: "切换查看成员" }).title).toContain("team-member");
    expect(screen.getByText("同事任务")).toBeTruthy();
    expect(screen.queryByText("完成接口")).toBeNull();
    expect((screen.getByPlaceholderText("搜索 ID / 标题 / 负责人") as HTMLInputElement).value).toBe(
      "",
    );
    sendState({
      ...state,
      workbench: { ...state.workbench, tasks: [], loading: true, memberView },
    });
    expect(screen.getByText("同事任务")).toBeTruthy();
    expect(document.querySelector(".item-list")?.getAttribute("aria-busy")).toBe("false");
    expect(screen.getByRole("button", { name: "任务1" })).toBeTruthy();
    state.workbench.browse = undefined;
    sendState(state);
    expect(screen.getByText("完成接口")).toBeTruthy();
    expect(screen.queryByText("同事任务")).toBeNull();
    post.mockRestore();
  });

  it("shows member errors without substituting personal items", () => {
    render(<App />);
    const state = readyState();
    state.workbench.memberView = { member: { id: 42, account: "member", displayName: "张三" } };
    state.workbench.browse = {
      task: {
        items: [],
        loaded: false,
        loading: false,

        error: "无权查看成员任务",
      },
    };
    sendState(state);
    expect(screen.getByText("无权查看成员任务")).toBeTruthy();
    expect(screen.queryByText("完成接口")).toBeNull();
    expect(screen.queryByText("没有符合条件的工作项")).toBeNull();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("filters native completion statuses across all user relations", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    state.workbench.browse = {
      task: {
        items: [
          task,
          {
            ...task,
            id: 90,
            title: "旧的完成任务",
            statusKey: "done",
            terminal: true,
            deadline: "2000-01-01",
            relations: ["finishedBy"],
          },
        ],
        loaded: true,
        loading: false,
      },
    };
    sendState(state);
    expect(screen.queryByText("旧的完成任务")).toBeNull();
    if (!state.workbench.browse.task) throw new Error("Missing browse");
    state.workbench.browse.task.statuses = ["done", "closed"];
    sendState({ ...state });
    expect(screen.getByText("旧的完成任务")).toBeTruthy();
    expect(screen.queryByText("完成接口")).toBeNull();
    expect(screen.queryByText("截止 2000-01-01")).toBeNull();
    state.workbench.browse.task.statuses = [];
    sendState({ ...state });
    expect(screen.getByText("完成接口")).toBeTruthy();
    expect(screen.getByText("旧的完成任务")).toBeTruthy();
    post.mockRestore();
  });

  it("filters resolved and closed bugs by their native statuses", () => {
    render(<App />);
    const state = readyState();
    state.workbench.activeKind = "bug";
    const bug = state.workbench.bugs[0];
    if (!bug) throw new Error("Missing bug fixture");
    state.workbench.browse = {
      bug: {
        items: [
          { ...bug, title: "已解决待确认", statusKey: "resolved", terminal: false },
          { ...bug, id: 22, title: "已关闭问题", statusKey: "closed", terminal: true },
        ],
        loaded: true,
        loading: false,

        statuses: ["resolved"],
      },
    };
    sendState(state);
    expect(screen.getByText("已解决待确认")).toBeTruthy();
    expect(screen.queryByText("已关闭问题")).toBeNull();
    if (!state.workbench.browse.bug) throw new Error("Missing browse");
    state.workbench.browse.bug.statuses = ["closed"];
    sendState({ ...state });
    expect(screen.queryByText("已解决待确认")).toBeNull();
    expect(screen.getByText("已关闭问题")).toBeTruthy();
  });

  it("reports relation query failures with retry rather than an empty result", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    state.workbench.browse = {
      task: { items: [], loaded: false, loading: false, error: "读取失败" },
    };
    sendState(state);
    expect(screen.getByRole("alert").textContent).toContain("读取失败");
    expect(screen.queryByText("没有符合条件的工作项")).toBeNull();
    expect(screen.queryByText("完成接口")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/refresh" });
    post.mockRestore();
  });

  it.each([undefined, "story"] as const)(
    "uses remembered type %s, clears the ID and focuses input on reopening",
    async (remembered) => {
      render(<App />);
      const state = readyState();
      state.workbench.activeKind = "bug";
      state.lastOpenedKind = remembered;
      sendState(state);
      fireEvent.click(screen.getByRole("button", { name: "按 ID 打开" }));
      const input = await screen.findByPlaceholderText("输入 ID");
      await waitFor(() => expect(document.activeElement).toBe(input));
      const name = remembered === "story" ? "需求" : "任务";
      expect((screen.getByRole("radio", { name }) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByRole("radio", { name: "Bug" }));
      fireEvent.change(input, { target: { value: "123" } });
      fireEvent.keyDown(input, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "按 ID 打开" }));
      const reopened = await screen.findByPlaceholderText("输入 ID");
      expect((reopened as HTMLInputElement).value).toBe("");
      expect((screen.getByRole("radio", { name }) as HTMLInputElement).checked).toBe(true);
      await waitFor(() => expect(document.activeElement).toBe(reopened));
    },
  );

  it.each([" 3357 \n", "bug#3357", "ID: 33 57", "abc3357xyz"])(
    "cleans pasted ID input %s in the popover before opening",
    async (value) => {
      const post = vi.spyOn(vscodeApi, "postMessage");
      render(<App />);
      sendState(readyState());
      fireEvent.click(screen.getByRole("button", { name: "按 ID 打开" }));
      const input = await screen.findByPlaceholderText("输入 ID");
      fireEvent.change(input, { target: { value } });
      expect((input as HTMLInputElement).value).toBe("3357");
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(post).toHaveBeenLastCalledWith({
        type: "workbench/open-id",
        kind: "task",
        id: 3357,
        requestId: expect.any(Number),
      });
      post.mockRestore();
    },
  );

  it.each(["abc", "  # ", "0", "9007199254740992"])(
    "does not open an empty, zero or unsafe cleaned ID: %s",
    async (value) => {
      const post = vi.spyOn(vscodeApi, "postMessage");
      render(<App />);
      sendState(readyState());
      fireEvent.click(screen.getByRole("button", { name: "按 ID 打开" }));
      const input = await screen.findByPlaceholderText("输入 ID");
      fireEvent.change(input, { target: { value } });
      expect((input as HTMLInputElement).value).toBe(value.trim().replace(/\D/g, ""));
      const dialog = await screen.findByRole("dialog", { name: "按 ID 打开工作项" });
      post.mockClear();
      fireEvent.click(within(dialog).getByText("打开"));
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(post).not.toHaveBeenCalled();
      post.mockRestore();
    },
  );

  it("opens by ID in one popover and preserves the list filter after returning", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const bug = state.workbench.bugs[0];
    if (!bug) throw new Error("missing fixture");
    sendState(state);
    fireEvent.change(screen.getByPlaceholderText("搜索 ID / 标题 / 负责人"), {
      target: { value: "接口" },
    });
    fireEvent.click(screen.getByRole("button", { name: "按 ID 打开" }));
    const input = await screen.findByPlaceholderText("输入 ID");
    fireEvent.click(screen.getByRole("radio", { name: "Bug" }));
    fireEvent.change(input, { target: { value: "3357" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/open-id",
      kind: "bug",
      id: 3357,
      requestId: expect.any(Number),
    });
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        selected: {
          ...bug,
          id: 3357,
          description: "",
          images: [],
          comments: [],
          availableActions: [],
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "← 返回" }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/clear-selection" });
    sendState(state);
    expect((screen.getByPlaceholderText("搜索 ID / 标题 / 负责人") as HTMLInputElement).value).toBe(
      "接口",
    );
    post.mockRestore();
  });

  it("shows a lookup failure inside the detail popover and lets the user retry", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("missing fixture");
    state.workbench.selected = {
      ...task,
      description: "",
      images: [],
      comments: [],
      availableActions: [],
    };
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "workbench/show-open-id" } }),
      );
    });
    sendState(state);
    const dialog = await screen.findByRole("dialog", { name: "按 ID 打开工作项" });
    const input = within(dialog).getByPlaceholderText<HTMLInputElement>("输入 ID");
    const reply = (requestId: number, error?: string) => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { type: "workbench/open-id-result", requestId, error },
          }),
        );
      });
    };
    const submit = () => {
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      const message = post.mock.lastCall?.[0];
      if (message?.type !== "workbench/open-id") throw new Error("Missing lookup request");
      return message.requestId;
    };

    fireEvent.click(within(dialog).getByRole("radio", { name: "Bug" }));
    fireEvent.change(input, { target: { value: "bug#999" } });
    const failedRequest = submit();
    sendState({ ...state, workbench: { ...state.workbench, loading: true } });
    expect(screen.getByRole("dialog")).toBe(dialog);
    sendState(state);
    reply(failedRequest, "无法打开 Bug #999. 工作项不存在或当前账号无权访问");
    expect(screen.getByRole("alert")).toBe(within(dialog).getByRole("alert"));
    expect(input.value).toBe("999");
    expect(screen.getByRole("heading", { name: "完成接口" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(input));

    fireEvent.change(input, { target: { value: "12" } });
    expect(within(dialog).queryByRole("alert")).toBeNull();
    const retry = submit();
    reply(failedRequest, "旧请求失败");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    reply(retry);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    post.mockRestore();
  });

  it.each([
    { story: true, task: true },
    { story: true, task: false },
    { story: false, task: true },
    { story: false, task: false },
  ])("shows bug references independently: %j", ({ story, task }) => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const bug = state.workbench.bugs[0];
    if (!bug) throw new Error("missing fixture");
    state.workbench.selected = {
      ...bug,
      description: "",
      images: [],
      comments: [],
      availableActions: [],
      story: story ? { id: 3357, title: "真实需求" } : undefined,
      task: task ? { id: 33593, title: "真实任务" } : undefined,
    };
    sendState(state);
    post.mockClear();
    expect(Boolean(screen.queryByRole("region", { name: "相关工作项" }))).toBe(story || task);
    for (const [show, label, title, kind, id] of [
      [story, "相关需求", "#3357 真实需求", "story", 3357],
      [task, "相关任务", "#33593 真实任务", "task", 33593],
    ] as const) {
      expect(Boolean(screen.queryByText(label))).toBe(show);
      if (show) {
        fireEvent.click(screen.getByRole("button", { name: title }));
        expect(post).toHaveBeenLastCalledWith({ type: "workbench/open-related", kind, id });
      }
    }
    post.mockRestore();
  });

  it.each(["task", "bug", "story"] as const)(
    "opens %s detail images and hides failed preview controls",
    (kind) => {
      const postMessage = vi.spyOn(vscodeApi, "postMessage");
      render(<App />);
      const state = readyState();
      const item = state.workbench.tasks[0];
      if (!item) throw new Error("missing fixture");
      const image = { alt: "截图", webviewUri: "https://webview.test/image.png?v=1" };
      state.workbench.selected = {
        ...item,
        kind,
        description: "",
        images: [image],
        comments: [],
        availableActions: [],
        descriptionBlocks: [
          { type: "image", image },
          { type: "image", image: { alt: "下载失败" } },
        ],
        acceptanceBlocks:
          kind === "story" ? [{ type: "image", image: { ...image, alt: "验收截图" } }] : undefined,
      };
      sendState(state);
      postMessage.mockClear();
      fireEvent.click(screen.getByAltText("截图"));
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({
        type: "workbench/open-image",
        imageUri: image.webviewUri,
      });
      if (kind === "story") {
        fireEvent.click(screen.getByRole("button", { name: "查看大图: 验收截图" }));
        expect(postMessage).toHaveBeenCalledTimes(2);
      }
      expect(screen.queryByRole("button", { name: "查看大图: 下载失败" })).toBeNull();
      fireEvent.error(screen.getByAltText("截图"));
      // A removed local copy is restored by the Host, which re-posts a new URI.
      expect(postMessage).toHaveBeenLastCalledWith({
        type: "workbench/restore-image",
        imageUri: image.webviewUri,
      });
      expect(screen.queryByRole("button", { name: "查看大图: 截图" })).toBeNull();
      expect(screen.getByText("图片加载失败: 截图")).toBeTruthy();
      const refreshed = { ...image, webviewUri: "https://webview.test/image.png?v=2" };
      state.workbench.selected.descriptionBlocks = [{ type: "image", image: refreshed }];
      sendState({ ...state });
      expect(screen.getByRole("button", { name: "查看大图: 截图" })).toBeTruthy();
    },
  );

  it("opens an inline image larger than the Orca message limit through the panel preview", () => {
    const postMessage = vi.fn();
    const openImage = vi.fn();
    const image = { alt: "大图", webviewUri: `data:image/png;base64,${"A".repeat(70 * 1024)}` };
    const state = readyState();
    const item = state.workbench.tasks[0];
    if (!item) throw new Error("Missing task fixture");
    state.workbench.selected = {
      ...item,
      description: "",
      images: [image],
      comments: [],
      availableActions: [],
    };
    render(
      <App
        bridge={{ ...vscodeWorkbenchBridge, postMessage, openImage, connect: () => () => {} }}
      />,
    );
    sendState(state);
    fireEvent.click(screen.getByRole("button", { name: "查看大图: 大图" }));
    expect(openImage).toHaveBeenCalledExactlyOnceWith(image.webviewUri);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("does not show an unknown story count as zero or mark tasks busy while stories load", () => {
    render(<App />);
    const state = readyState();
    sendState(state);
    expect(screen.getByRole("button", { name: "需求" }).textContent).toBe("需求");
    sendState({ ...state, workbench: { ...state.workbench, storiesLoading: true } });
    expect(document.querySelector(".item-list")?.getAttribute("aria-busy")).toBe("false");
    sendState({ ...state, workbench: { ...state.workbench, storiesLoaded: true, stories: [] } });
    expect(screen.getByRole("button", { name: "需求0" })).toBeTruthy();
  });

  it("only shows useful story filters and clears a hidden filter after refresh", async () => {
    render(<App />);
    const state = readyState();
    const template = state.workbench.tasks[0];
    if (!template) throw new Error("missing fixture");
    const first = {
      ...template,
      kind: "story" as const,
      title: "第一条需求",
      status: "激活",
      statusKey: "active",
      stage: "测试完毕",
      stageKey: "tested",
      productId: 3,
      product: "同一产品",
    };
    const second = {
      ...first,
      id: 13,
      title: "第二条需求",
      stage: "研发中",
      stageKey: "developing",
    };
    state.workbench.activeKind = "story";
    state.workbench.stories = [first, second];
    sendState(state);
    expect(screen.getByLabelText("工作项状态")).toBeTruthy();
    expect(screen.queryByPlaceholderText("全部产品")).toBeNull();
    expect(screen.queryByPlaceholderText("全部指派人")).toBeNull();
    expect(screen.getByText("阶段: 测试完毕")).toBeTruthy();
    fireEvent.click(screen.getByPlaceholderText("全部阶段"));
    fireEvent.click(await screen.findByText("测试完毕"));
    await waitFor(() => expect(screen.queryByText("第二条需求")).toBeNull());
    sendState({ ...state, workbench: { ...state.workbench, stories: [second] } });
    expect(screen.queryByPlaceholderText("全部阶段")).toBeNull();
    expect(screen.getByText("第二条需求")).toBeTruthy();
    sendState({ ...state, workbench: { ...state.workbench, stories: [first, second] } });
    expect(screen.getByText("第一条需求")).toBeTruthy();
    expect(screen.getByText("第二条需求")).toBeTruthy();
  });

  it("always shows native story status filtering and only useful product filters", () => {
    render(<App />);
    const state = readyState();
    const template = state.workbench.tasks[0];
    if (!template) throw new Error("missing fixture");
    const first = {
      ...template,
      kind: "story" as const,
      status: "激活",
      statusKey: "active",
      productId: 3,
      stage: "测试完毕",
      stageKey: "tested",
    };
    state.workbench.activeKind = "story";
    state.workbench.stories = [
      first,
      { ...first, id: 13, status: "已关闭", statusKey: "closed", productId: 4 },
    ];
    sendState(state);
    const productFilter = screen.getByPlaceholderText("全部产品");
    const search = screen.getByPlaceholderText("搜索 ID / 标题 / 负责人");
    expect(
      search.compareDocumentPosition(productFilter) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByLabelText("工作项状态")).toBeTruthy();
    expect(screen.queryByPlaceholderText("全部阶段")).toBeNull();
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        selected: { ...first, description: "", images: [], comments: [], availableActions: [] },
      },
    });
    expect(screen.getByText("所处阶段")).toBeTruthy();
    expect(screen.getByText("测试完毕")).toBeTruthy();
    expect(screen.getByText("激活")).toBeTruthy();
  });
  it("shows linked story navigation and keeps stories separate from reminder actions", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("missing task fixture");
    state.workbench.selected = {
      ...task,
      description: "",
      images: [],
      comments: [],
      availableActions: [],
      story: { id: 8, title: "验收流程" },
    };
    state.workbench.commitMessageEnabled = true;
    sendState(state);
    fireEvent.click(screen.getByRole("button", { name: "生成提交" }));
    expect(post).toHaveBeenCalledWith({ type: "workbench/generate-commit", kind: "task", id: 12 });
    expect(screen.getByRole("button", { name: "生成提交" }).title).toContain("task#12");
    sendState({ ...state, workbench: { ...state.workbench, generatingCommit: true } });
    expect((screen.getByRole("button", { name: "生成提交" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    sendState({ ...state, workbench: { ...state.workbench, commitMessageEnabled: false } });
    expect(screen.queryByRole("button", { name: "生成提交" })).toBeNull();
    sendState(state);
    fireEvent.click(screen.getByRole("button", { name: "#8 验收流程" }));
    expect(post).toHaveBeenCalledWith({ type: "workbench/open-related", kind: "story", id: 8 });
    state.workbench.selected = {
      ...state.workbench.selected,
      kind: "story",
      id: 8,
      story: undefined,
      acceptanceBlocks: [{ type: "text", content: "通过验收" }],
      relatedTasks: [task],
      availableActions: ["comment"],
    };
    state.workbench.canGoBack = true;
    sendState({ ...state, workbench: { ...state.workbench } });
    expect(screen.getByText("通过验收")).toBeTruthy();
    expect(screen.getByRole("button", { name: "← 返回" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "忽略提醒" })).toBeNull();
    expect(screen.queryByRole("button", { name: "生成提交" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /#12.*完成接口/ }));
    expect(post).toHaveBeenCalledWith({ type: "workbench/open-related", kind: "task", id: 12 });
    post.mockRestore();
  });
  it("waits for the host before showing login and keeps startup static", () => {
    render(<App />);
    expect(screen.getByRole("main", { name: "正在恢复工作台" })).toBeTruthy();
    expect(screen.queryByPlaceholderText("https://zentao.example.com")).toBeNull();
    const state = readyState();
    sendState({
      ...state,
      connection: { ...state.connection, status: "connecting" },
      workbench: { ...state.workbench, tasks: [], bugs: [] },
    });
    expect(screen.getByRole("main", { name: "正在恢复工作台" })).toBeTruthy();
    expect(screen.queryByPlaceholderText("https://zentao.example.com")).toBeNull();
    sendState({
      ...state,
      connection: {
        ...state.connection,
        status: "unconfigured",
        profile: { ...state.connection.profile, baseUrl: "" },
        hasSavedPassword: false,
      },
    });
    const input = screen.getByPlaceholderText("https://zentao.example.com");
    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("button", { name: /返回/ })).toBeNull();
  });

  it("returns from connection settings to the retry screen without requiring saved credentials", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const failed = {
      ...state,
      connection: {
        ...state.connection,
        status: "connection-error" as const,
        hasSavedPassword: false,
        showSettings: true,
      },
      workbench: { ...state.workbench, tasks: [], bugs: [] },
    };
    sendState(failed);
    fireEvent.click(screen.getByRole("button", { name: /返回/ }));
    expect(post).toHaveBeenCalledWith({ type: "connection/hide-settings" });
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: "connection/save" }));
    sendState({ ...failed, connection: { ...failed.connection, showSettings: false } });
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    post.mockRestore();
  });

  it.each([false, true])(
    "keeps cached workbenches visible during restore and network errors (empty=%s)",
    (empty) => {
      const postMessage = vi.spyOn(vscodeApi, "postMessage");
      render(<App />);
      const state = readyState();
      state.workbench.cached = true;
      if (empty) {
        state.workbench.tasks = [];
        state.workbench.bugs = [];
      }
      state.connection.status = "connecting";
      sendState(state);
      const search = screen.getByPlaceholderText("搜索 ID / 标题 / 负责人");
      fireEvent.change(search, { target: { value: "接口" } });
      expect(screen.getByText("正在同步...")).toBeTruthy();
      expect(screen.queryByPlaceholderText("https://zentao.example.com")).toBeNull();
      sendState({
        ...state,
        connection: { ...state.connection, status: "connection-error" },
        workbench: { ...state.workbench, error: "网络暂不可用" },
      });
      expect(screen.getByPlaceholderText("搜索 ID / 标题 / 负责人")).toBe(search);
      expect((search as HTMLInputElement).value).toBe("接口");
      expect(screen.getByText(/网络暂不可用/)).toBeTruthy();
      // 缓存只由顶栏标签说明, 错误条不再重复"当前展示缓存数据".
      expect(screen.getByText("缓存", { selector: ".cache-status" })).toBeTruthy();
      expect(screen.getByRole("alert").textContent).not.toContain("缓存");
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      expect(postMessage).toHaveBeenCalledWith({ type: "workbench/refresh" });
      sendState({
        ...state,
        connection: { ...state.connection, status: "authentication-error", showSettings: true },
      });
      expect(screen.getByPlaceholderText("https://zentao.example.com")).toBeTruthy();
    },
  );

  it("says old data is shown when a refresh fails without a cache flag", () => {
    render(<App />);
    const state = readyState();
    state.workbench.lastUpdatedAt = "2026-10-12T06:30:00Z";
    sendState({ ...state, workbench: { ...state.workbench, error: "禅道返回 502" } });
    expect(screen.getByRole("alert").textContent).toContain(
      "刷新失败, 当前展示上次数据. 禅道返回 502",
    );
    expect(screen.queryByText("缓存", { selector: ".cache-status" })).toBeNull();
    // 更新时间用短格式并带"更新于", 悬停看完整时间.
    const updated = screen.getByText(/^更新于 /);
    expect(updated.getAttribute("title")).toBe(new Date("2026-10-12T06:30:00Z").toLocaleString());
  });

  it("shows syncing instead of flashing the cache badge while cached data refreshes", () => {
    render(<App />);
    const state = readyState();
    const items = state.workbench.tasks;
    const badge = () => screen.queryByText("缓存", { selector: ".cache-status" });
    // 切 tab: 先显示缓存列表, 后台拉新数据时只说"正在同步", 不亮缓存标签.
    const browse = (entry: Partial<NonNullable<typeof state.workbench.browse>["task"]>) =>
      sendState({
        ...state,
        workbench: {
          ...state.workbench,
          browse: { task: { items, loaded: true, loading: false, cached: true, ...entry } },
        },
      });
    browse({ refreshing: true });
    expect(screen.getByText("正在同步...")).toBeTruthy();
    expect(badge()).toBeNull();
    browse({ cached: false, refreshing: false });
    expect(badge()).toBeNull();
    // 刷新失败后仍是缓存, 这时才亮标签.
    browse({ refreshing: false, error: "禅道返回 502" });
    expect(badge()).toBeTruthy();
    // 打开详情: 先贴出的快照在加载中不算缓存, 加载完仍是快照 (刷新失败) 才亮.
    const item = items[0];
    if (!item) throw new Error("Missing task");
    const detail = {
      ...item,
      offline: true,
      description: "Saved",
      images: [],
      comments: [],
      availableActions: [],
    };
    sendState({ ...state, workbench: { ...state.workbench, loading: true, selected: detail } });
    expect(badge()).toBeNull();
    sendState({ ...state, workbench: { ...state.workbench, selected: detail } });
    expect(badge()).toBeTruthy();
  });

  it("keeps detail action errors out of the open-by-id popup", async () => {
    render(<App />);
    const state = readyState();
    const item = state.workbench.tasks[0];
    if (!item) throw new Error("Missing task");
    state.workbench.selected = {
      ...item,
      description: "",
      images: [],
      comments: [],
      availableActions: [],
      efforts: [],
    };
    state.workbench.error = "工时提交失败";
    sendState(state);
    fireEvent.click(screen.getByRole("button", { name: "按 ID 打开" }));
    await screen.findByRole("dialog", { name: "按 ID 打开工作项" });
    expect(screen.getByRole("dialog", { name: "按 ID 打开工作项" }).textContent).not.toContain(
      "工时提交失败",
    );
  });

  it("shows extension notifications as toasts", () => {
    render(<App />);
    sendState(readyState());
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "notification", level: "success", message: "已复制到剪贴板" },
        }),
      );
    });

    expect(screen.getByText("已复制到剪贴板")).toBeTruthy();
  });

  it("renders independent Task and Bug counts with the active list", () => {
    render(<App />);
    sendState(readyState());

    expect(
      screen
        .getByText("尚未刷新")
        .parentElement?.contains(screen.getByRole("button", { name: "切换查看成员" })),
    ).toBe(true);
    expect(screen.getByText("预计开始 2026-09-01")).toBeTruthy();
    expect(screen.getByText("截止 2026-09-14")).toBeTruthy();
    expect(screen.getAllByText("1")).toHaveLength(2);
  });

  it("filters the list locally without a round trip to the extension", () => {
    const postMessage = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    sendState(readyState());
    postMessage.mockClear();

    fireEvent.change(screen.getByPlaceholderText("搜索 ID / 标题 / 负责人"), {
      target: { value: "不存在的标题" },
    });

    expect(screen.getByText("没有符合条件的工作项")).toBeTruthy();
    expect(postMessage).not.toHaveBeenCalled();
    postMessage.mockRestore();
  });

  it.each(["task", "bug", "story"] as const)(
    "shows %s history without duplicating server headings",
    (kind) => {
      render(<App />);
      const state = readyState();
      const task = state.workbench.tasks[0];
      if (!task) throw new Error("Missing task");
      const date = "2026-09-12 09:18:20";
      const heading = `${date}, 由 Test User 创建.`;
      state.workbench.selected = {
        ...task,
        kind,
        description: "Details",
        images: [],
        availableActions: [],
        comments: [
          {
            id: "1",
            actor: "Test User",
            date,
            content: heading,
            blocks: [{ type: "text", content: heading }],
          },
          {
            id: "2",
            actor: "Another User",
            date: "2026-09-13 10:00:00",
            content: "普通备注保留日期 2026-09-12 09:18:20",
          },
        ],
      };
      sendState(state);
      expect(screen.getByRole("heading", { name: "历史记录" })).toBeTruthy();
      expect(screen.getByText(heading)).toBeTruthy();
      expect(screen.queryByText(date, { exact: true })).toBeNull();
      expect(screen.queryByText("Test User", { exact: true })).toBeNull();
      expect(screen.getByText("Another User")).toBeTruthy();
      expect(screen.getByText("2026-09-13 10:00:00")).toBeTruthy();
      expect(screen.getByText("普通备注保留日期 2026-09-12 09:18:20")).toBeTruthy();
    },
  );

  it("renders detail text without interpreting HTML", () => {
    render(<App />);
    const state = readyState();
    const [task] = state.workbench.tasks;
    if (!task) throw new Error("missing Task fixture");
    state.workbench.selected = {
      ...task,
      description: "<script>window.bad = true</script>",
      comments: [],
      images: [],
      availableActions: ["comment"],
    };
    sendState(state);

    expect(screen.getByText("<script>window.bad = true</script>")).toBeTruthy();
    expect(document.querySelector("script")).toBeNull();
  });

  it("pastes image-only replies, removes screenshots and retains the draft on failure", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task");
    state.workbench.selected = {
      ...task,
      description: "Details",
      images: [],
      comments: [],
      availableActions: ["comment"],
    };
    sendState(state);
    fireEvent.click(screen.getByRole("button", { name: "回复" }));
    const screenshot = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "screen.png", {
      type: "image/png",
    });
    const paste = () =>
      fireEvent.paste(screen.getByRole("textbox"), {
        clipboardData: {
          getData: () => "",
          items: [{ kind: "file", type: "image/png", getAsFile: () => screenshot }],
        },
      });
    paste();
    await screen.findByRole("img", { name: "截图 1" });
    fireEvent.click(screen.getByRole("button", { name: "删除截图 1" }));
    expect(screen.queryByRole("img", { name: "截图 1" })).toBeNull();
    paste();
    await screen.findByRole("img", { name: "截图 1" });
    fireEvent.click(screen.getByRole("button", { name: "提交回复" }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith({
        type: "workbench/submit-action",
        payload: expect.objectContaining({
          comment: undefined,
          images: [{ dataUrl: expect.stringContaining("data:image/png;base64,") }],
        }),
      }),
    );
    sendState({ ...state, workbench: { ...state.workbench, submitting: true } });
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        submitting: false,
        actionError: { kind: "task", id: 12, action: "comment", message: "Upload failed" },
      },
    });
    expect(screen.getByRole("img", { name: "截图 1" })).toBeTruthy();
    expect(screen.getByRole("alert").closest("form")).toBeTruthy();
    expect(screen.getByRole("button", { name: "提交回复" })).toBeTruthy();
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        error: "Offline",
        selected: { ...state.workbench.selected, offline: true, availableActions: [] },
      },
    });
    expect(screen.getByRole("textbox").getAttribute("contenteditable")).toBe("true");
    expect(
      (await screen.findByRole("button", { name: "删除截图 1" })).hasAttribute("disabled"),
    ).toBe(false);
    expect(screen.getByRole("button", { name: "提交回复" }).hasAttribute("disabled")).toBe(true);
    post.mockRestore();
  });

  it("submits a reply directly after validation", async () => {
    const postMessage = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const [task] = state.workbench.tasks;
    if (!task) throw new Error("missing Task fixture");
    state.workbench.selected = {
      ...task,
      description: "详情",
      comments: [],
      images: [],
      availableActions: ["comment"],
    };
    sendState(state);

    fireEvent.click(screen.getByRole("button", { name: "回复" }));
    fireEvent.paste(screen.getByRole("textbox"), {
      clipboardData: {
        items: [],
        getData: (type: string) => (type === "text/plain" ? "请确认修复结果" : ""),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交回复" }));

    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({
        type: "workbench/submit-action",
        payload: expect.objectContaining({ action: "comment", comment: "请确认修复结果" }),
      }),
    );

    // The host flips submitting on and off around the write; a clean
    // round-trip resets the form so a second click cannot repeat the reply.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "state/update",
            state: { ...state, workbench: { ...state.workbench, submitting: true } },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "state/update",
            state: {
              ...state,
              workbench: {
                ...state.workbench,
                submitting: false,
                selected: {
                  ...state.workbench.selected,
                  comments: [{ id: "new-comment", actor: "developer", content: "请确认修复结果" }],
                },
              },
            },
          },
        }),
      );
    });
    expect(screen.queryByDisplayValue("请确认修复结果")).toBeNull();
    expect(screen.getByRole("heading", { name: "操作" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "记录工时" })).toBeNull();
    postMessage.mockRestore();
  });

  it("opens a resolve form the Host requested once, without replacing a started form", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const bug = state.workbench.bugs[0];
    if (!bug) throw new Error("Missing Bug");
    state.workbench.selected = {
      ...bug,
      description: "",
      comments: [],
      images: [],
      availableActions: ["comment" as const, "resolve-bug" as const],
    };
    const requestedAction = {
      kind: "bug" as const,
      id: bug.id,
      action: "resolve-bug" as const,
      comment: "提交 6cfa542, 分支 special/T03-server-rewrite.",
      seq: 1,
    };
    sendState({ ...state, workbench: { ...state.workbench, requestedAction } });
    const input = await screen.findByRole("textbox", { name: "回复或备注" });
    expect(input.textContent).toBe("提交 6cfa542, 分支 special/T03-server-rewrite.");
    expect(screen.getByRole("heading", { name: "解决" })).toBeTruthy();
    expect(post).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "workbench/submit-action" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    sendState({ ...state, workbench: { ...state.workbench, requestedAction } });
    expect(screen.queryByRole("textbox", { name: "回复或备注" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "回复" }));
    sendState({
      ...state,
      workbench: { ...state.workbench, requestedAction: { ...requestedAction, seq: 2 } },
    });
    expect(screen.getByRole("heading", { name: "回复" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        selected: { ...state.workbench.selected, statusKey: "resolved" },
        requestedAction: { ...requestedAction, seq: 3 },
      },
    });
    expect(screen.queryByRole("textbox", { name: "回复或备注" })).toBeNull();
  });

  it.each(["resolved", "closed"])(
    "retires a saved resolve form only after a trusted refresh confirms Bug %s",
    async (statusKey) => {
      let stored: WorkItemDraft | undefined;
      const requestDraft: NonNullable<WorkbenchBridge["requestDraft"]> = async (request) => {
        const reply = { type: "workbench/draft-result" as const, requestId: request.requestId };
        if (request.operation === "read") return { ...reply, draft: stored };
        if (request.operation === "clear") stored = undefined;
        else stored = { ...request.draft, images: request.draft.images ?? stored?.images ?? [] };
        return reply;
      };
      const bridge = { ...vscodeWorkbenchBridge, requestDraft };
      const state = readyState();
      state.actionDraftsAvailable = true;
      const bug = state.workbench.bugs[0];
      if (!bug) throw new Error("Missing Bug");
      const selected = {
        ...bug,
        description: "",
        comments: [],
        images: [],
        availableActions: ["comment" as const, "resolve-bug" as const],
      };
      state.workbench.selected = selected;
      const view = render(<App bridge={bridge} />);
      sendState(state);
      fireEvent.click(await screen.findByRole("button", { name: "解决" }));
      fireEvent.paste(screen.getByRole("textbox", { name: "回复或备注" }), {
        clipboardData: { items: [], getData: () => "Keep until confirmed" },
      });
      await waitFor(() => expect(stored?.values.comment).toBe("Keep until confirmed"));
      const completed = { ...selected, statusKey, availableActions: ["comment" as const] };
      const refreshed = { ...state, workbench: { ...state.workbench, selected: completed } };
      // Neither a stale snapshot, read failure, rejected write nor a permissions change
      // proves the local form completed. Keep its text and persisted draft intact.
      for (const untrusted of [
        { ...refreshed, workbench: { ...refreshed.workbench, loading: true } },
        {
          ...refreshed,
          workbench: { ...refreshed.workbench, selected: { ...completed, offline: true } },
        },
        {
          ...refreshed,
          connection: { ...state.connection, status: "connection-error" as const },
        },
        { ...refreshed, workbench: { ...refreshed.workbench, detailError: "Refresh failed" } },
        {
          ...refreshed,
          workbench: {
            ...refreshed.workbench,
            actionError: {
              kind: "bug" as const,
              id: bug.id,
              action: "resolve-bug" as const,
              message: "Rejected",
            },
          },
        },
        {
          ...state,
          workbench: { ...state.workbench, selected: { ...selected, availableActions: [] } },
        },
      ]) {
        sendState(untrusted);
        expect(screen.getByRole("textbox", { name: "回复或备注" }).textContent).toBe(
          "Keep until confirmed",
        );
        expect(stored?.action).toBe("resolve-bug");
      }
      // No submitting transition was delivered. A successful read still retires the old form.
      sendState(refreshed);
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "回复或备注" })).toBeNull());
      expect(screen.queryByText("状态已更新, 请刷新确认或取消此操作.")).toBeNull();
      expect(screen.getByRole("heading", { name: "操作" })).toBeTruthy();
      await waitFor(() => expect(stored).toBeUndefined());
      view.unmount();
      render(<App bridge={bridge} />);
      sendState(refreshed);
      await screen.findByRole("button", { name: "回复" });
      expect(screen.queryByRole("textbox", { name: "回复或备注" })).toBeNull();
      // Ordinary reply drafts remain useful even on a resolved Bug.
      fireEvent.click(screen.getByRole("button", { name: "回复" }));
      fireEvent.paste(screen.getByRole("textbox", { name: "回复或备注" }), {
        clipboardData: { items: [], getData: () => "Follow-up" },
      });
      sendState({
        ...refreshed,
        workbench: { ...refreshed.workbench, selected: { ...completed } },
      });
      expect(screen.getByRole("textbox", { name: "回复或备注" }).textContent).toBe("Follow-up");
    },
  );

  it("restores the editor and its inline screenshot in a new Webview", async () => {
    let stored: WorkItemDraft | undefined;
    const requestDraft: NonNullable<WorkbenchBridge["requestDraft"]> = async (request) => {
      const reply = { type: "workbench/draft-result" as const, requestId: request.requestId };
      if (request.operation === "read") return { ...reply, draft: stored };
      if (request.operation === "clear") stored = undefined;
      else stored = { ...request.draft, images: request.draft.images ?? stored?.images ?? [] };
      return reply;
    };
    const bridge = { ...vscodeWorkbenchBridge, requestDraft };
    const state = readyState();
    state.actionDraftsAvailable = true;
    const bug = state.workbench.bugs[0];
    if (!bug) throw new Error("Missing Bug");
    state.workbench.selected = {
      ...bug,
      description: "",
      comments: [],
      images: [],
      availableActions: ["comment"],
    };
    const first = render(<App bridge={bridge} />);
    sendState(state);
    fireEvent.click(await screen.findByRole("button", { name: "回复" }));
    const input = screen.getByRole("textbox", { name: "回复或备注" });
    fireEvent.paste(input, {
      clipboardData: {
        items: [],
        getData: (type: string) => (type === "text/plain" ? "草稿正文" : ""),
      },
    });
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "draft.png", {
      type: "image/png",
    });
    fireEvent.paste(input, {
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      },
    });
    await screen.findByRole("img", { name: "截图 1" });
    await waitFor(() => expect(stored?.images).toHaveLength(1));
    first.unmount();

    const restarted = render(<App bridge={bridge} />);
    sendState(state);
    const restored = await screen.findByRole("textbox", { name: "回复或备注" });
    expect(restored.textContent).toContain("草稿正文");
    expect(within(restored).getByRole("img").getAttribute("src")).toBe(stored?.images[0]?.dataUrl);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(stored).toBeUndefined());
    restarted.unmount();
  });

  it("keeps a Bug's text/image draft across refresh, outage, navigation and failed submission", async () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const bug = state.workbench.bugs[0];
    if (!bug) throw new Error("Missing Bug");
    const selected = {
      ...bug,
      description: "",
      comments: [],
      images: [],
      availableActions: ["resolve-bug" as const],
    };
    state.workbench.selected = selected;
    sendState(state);
    fireEvent.click(screen.getByRole("button", { name: "解决" }));
    const pasteText = (text: string) =>
      fireEvent.paste(screen.getByRole("textbox", { name: "回复或备注" }), {
        clipboardData: {
          items: [],
          getData: (type: string) => (type === "text/plain" ? text : ""),
        },
      });
    pasteText("修复前");
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "proof.png", {
      type: "image/png",
    });
    fireEvent.paste(screen.getByRole("textbox", { name: "回复或备注" }), {
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      },
    });
    await screen.findByRole("img", { name: "截图 1" });
    await waitFor(() =>
      expect(
        screen.getByRole("textbox", { name: "回复或备注" }).getAttribute("contenteditable"),
      ).toBe("true"),
    );
    pasteText("修复后");
    sendState({
      ...state,
      connection: { ...state.connection, status: "connection-error" },
      workbench: { ...state.workbench, error: "列表结构不完整" },
    });
    // A list failure is not the detail's error: it stays out of the detail and its form.
    expect(screen.queryByText(/列表结构不完整/)).toBeNull();
    expect(screen.getByRole("button", { name: "解决" }).hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByRole("textbox", { name: "回复或备注" }).getAttribute("contenteditable"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "刷新详情" }));
    expect(post).toHaveBeenCalledWith({ type: "workbench/refresh" });
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        loading: true,
        selected: { ...selected, offline: true, availableActions: [] },
      },
    });
    sendState({ ...state, workbench: { ...state.workbench, selected: { ...selected } } });
    expect(screen.getByRole("img", { name: "截图 1" })).toBeTruthy();
    // Leave for a different Bug, then the list, then reopen this Bug.
    sendState({ ...state, workbench: { ...state.workbench, selected: { ...selected, id: 22 } } });
    expect(screen.queryByRole("textbox", { name: "回复或备注" })).toBeNull();
    sendState({ ...state, workbench: { ...state.workbench, selected: undefined } });
    sendState({ ...state, workbench: { ...state.workbench, selected: { ...selected } } });
    expect(screen.getByRole("textbox", { name: "回复或备注" }).textContent).toContain(
      "修复前修复后",
    );
    expect(await screen.findByRole("img", { name: "截图 1" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "解决" }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith({
        type: "workbench/submit-action",
        payload: expect.objectContaining({
          kind: "bug",
          id: 21,
          action: "resolve-bug",
          comment: "修复前\n\n修复后",
          resolution: "fixed",
          resolvedBuild: "trunk",
          images: [{ dataUrl: expect.stringContaining("data:image/png;base64,") }],
          commentContent: [
            { type: "text", text: "修复前\n" },
            { type: "image", imageIndex: 0 },
            { type: "text", text: "\n修复后" },
          ],
        }),
      }),
    );
    sendState({ ...state, workbench: { ...state.workbench, submitting: true } });
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        submitting: false,
        actionError: { kind: "bug", id: 21, action: "resolve-bug", message: "上传失败" },
      },
    });
    expect(screen.getByRole("img", { name: "截图 1" })).toBeTruthy();
    sendState({ ...state, workbench: { ...state.workbench, submitting: true } });
    sendState({ ...state, workbench: { ...state.workbench, submitting: false } });
    expect(screen.queryByRole("img", { name: "截图 1" })).toBeNull();
    sendState({ ...state, workbench: { ...state.workbench, selected: undefined } });
    sendState({ ...state, workbench: { ...state.workbench, selected: { ...selected } } });
    expect(screen.getByRole("heading", { name: "操作" })).toBeTruthy();
    post.mockRestore();
  });

  it.each([
    { hoursAway: 1, restored: true },
    { hoursAway: 25, restored: false },
  ])(
    "handles an item hidden from the list after $hoursAway hours away",
    ({ hoursAway, restored }) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      try {
        render(<App />);
        const state = readyState();
        const task = state.workbench.tasks[0];
        if (!task) throw new Error("Missing task");
        state.workbench.selected = {
          ...task,
          description: "",
          comments: [],
          images: [],
          availableActions: ["comment"],
        };
        sendState(state);
        fireEvent.click(screen.getByRole("button", { name: "回复" }));
        fireEvent.paste(screen.getByRole("textbox", { name: "回复或备注" }), {
          clipboardData: {
            items: [],
            getData: (type: string) => (type === "text/plain" ? "Unsent" : ""),
          },
        });
        // Completion elsewhere, reassignment and filtering can all remove the row.
        sendState({ ...state, workbench: { ...state.workbench, selected: undefined, tasks: [] } });
        clock.mockReturnValue(Date.now() + hoursAway * 60 * 60_000);
        sendState(state);
        expect(Boolean(screen.queryByRole("textbox", { name: "回复或备注" }))).toBe(restored);
        if (restored)
          expect(screen.getByRole("textbox", { name: "回复或备注" }).textContent).toBe("Unsent");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("clears cancelled drafts and isolates the same work-item ID between accounts", () => {
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing Task");
    state.workbench.selected = {
      ...task,
      description: "",
      comments: [],
      images: [],
      availableActions: ["comment"],
    };
    sendState(state);
    const compose = (text: string) => {
      fireEvent.click(screen.getByRole("button", { name: "回复" }));
      fireEvent.paste(screen.getByRole("textbox", { name: "回复或备注" }), {
        clipboardData: { items: [], getData: () => text },
      });
    };
    compose("Cancelled");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    sendState({ ...state, workbench: { ...state.workbench, selected: undefined } });
    sendState({ ...state });
    expect(screen.getByRole("heading", { name: "操作" })).toBeTruthy();
    compose("Private draft");
    sendState({
      ...state,
      connection: {
        ...state.connection,
        profile: { ...state.connection.profile, account: "another-user" },
      },
    });
    expect(screen.queryByRole("textbox", { name: "回复或备注" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "回复" }));
    expect(screen.getByRole("textbox", { name: "回复或备注" }).textContent).toBe("");
  });

  it("blocks logging hours that would finish the task and submits a valid entry", async () => {
    const postMessage = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const [task] = state.workbench.tasks;
    if (!task) throw new Error("missing Task fixture");
    state.workbench.selected = {
      ...task,
      description: "详情",
      comments: [],
      images: [],
      estimateHours: 8,
      consumedHours: 4,
      remainingHours: 4,
      efforts: [{ id: 11, date: "2026-09-02", consumed: 4, left: 4, work: "第一部分" }],
      availableActions: ["log-hours"],
    };
    sendState(state);
    expect(screen.getByText("工时记录 (1)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "记录工时" }));
    const [consumedInput, leftInput] = screen.getAllByPlaceholderText("请输入");
    if (!consumedInput || !leftInput) throw new Error("missing hour inputs");
    fireEvent.change(consumedInput, { target: { value: "4" } });
    const work = document.querySelector("textarea");
    if (!work) throw new Error("missing work textarea");
    fireEvent.change(work, { target: { value: "接口联调" } });
    // Remaining follows to 0: a normal note, not an error; the Host confirms finishing before writing.
    expect(await screen.findByText("剩余为 0 会同时完成任务, 提交前会确认")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "提交工时" }));
    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({
        type: "workbench/submit-action",
        payload: expect.objectContaining({ action: "log-hours", currentConsumed: 4, left: 0 }),
      }),
    );
    postMessage.mockClear();

    fireEvent.change(leftInput, { target: { value: "2" } });
    expect(screen.queryByText("剩余为 0 会同时完成任务, 提交前会确认")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "提交工时" }));

    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({
        type: "workbench/submit-action",
        payload: expect.objectContaining({
          action: "log-hours",
          kind: "task",
          id: 12,
          currentConsumed: 4,
          left: 2,
          work: "接口联调",
          date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        }),
      }),
    );

    // The form closes only after the host reports the write finished cleanly.
    sendState({ ...state, workbench: { ...state.workbench, submitting: true } });
    expect(screen.getByText("提交工时")).toBeTruthy();
    sendState({ ...state, workbench: { ...state.workbench, submitting: false } });
    expect(screen.queryByText("提交工时")).toBeNull();
    postMessage.mockRestore();
  });

  it.each([
    ["wait", 0, undefined, undefined],
    ["doing", 0, "2026-01-02 10:00", 0],
    ["doing", 3, "2026-01-02 10:00:01", 1.5],
    ["doing", 3, "2026-01-02 10:00:01", undefined],
  ] as const)(
    "finishes a %s task with %s prior hours, start %s and optional effort %s",
    async (statusKey, consumedHours, realStarted, hours) => {
      const postMessage = vi.spyOn(vscodeApi, "postMessage");
      render(<App />);
      const state = readyState();
      const [task] = state.workbench.tasks;
      if (!task) throw new Error("missing Task fixture");
      state.workbench.selected = {
        ...task,
        status: statusKey === "wait" ? "未开始" : "进行中",
        statusKey,
        startDate: "2020-01-01",
        realStarted,
        consumedHours,
        description: "详情",
        comments: [],
        images: [],
        availableActions: ["finish-task"],
      };
      sendState(state);
      fireEvent.click(screen.getByRole("button", { name: "完成" }));
      expect(screen.getByText("实际开始时间")).toBeTruthy();
      expect(screen.getByText("实际完成时间")).toBeTruthy();
      const input = screen.getByPlaceholderText("选填, 留空或填 0 不增加工时");
      if (hours !== undefined) {
        fireEvent.change(input, { target: { value: String(hours) } });
        fireEvent.blur(input);
      }
      expect(screen.queryByDisplayValue("2020-01-01")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "完成" }));

      await waitFor(() =>
        expect(postMessage).toHaveBeenCalledWith({
          type: "workbench/submit-action",
          payload: expect.objectContaining({
            action: "finish-task",
            kind: "task",
            id: 12,
            realStarted: realStarted ? realStarted.padEnd(19, ":00") : expect.any(String),
            finishedDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
          }),
        }),
      );
      const submitted = postMessage.mock.calls.find(
        ([m]) => m.type === "workbench/submit-action",
      )?.[0];
      if (submitted?.type !== "workbench/submit-action") throw new Error("Missing finish request");
      expect(submitted.payload.currentConsumed).toBe(hours);
      if (!realStarted) expect(submitted.payload.realStarted).toBe(submitted.payload.finishedDate);
      expect(screen.queryByText(/确定要将任务 #12 执行/)).toBeNull();
      postMessage.mockRestore();
    },
  );

  it("resolves a bug directly from the form using the default resolution", async () => {
    const postMessage = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const [bug] = state.workbench.bugs;
    if (!bug) throw new Error("missing Bug fixture");
    state.workbench.selected = {
      ...bug,
      description: "详情",
      comments: [],
      images: [],
      availableActions: ["resolve-bug"],
    };
    sendState(state);

    fireEvent.click(screen.getByRole("button", { name: "解决" }));
    expect(screen.getByText("解决方案")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "解决" }));

    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({
        type: "workbench/submit-action",
        payload: expect.objectContaining({
          action: "resolve-bug",
          kind: "bug",
          id: 21,
          resolution: "fixed",
          resolvedBuild: "trunk",
        }),
      }),
    );
    expect(screen.queryByText(/确定要将 Bug #21 执行/)).toBeNull();
    postMessage.mockRestore();
  });

  it.each([
    ["bydesign", "设计如此"],
    ["duplicate", "重复Bug"],
    ["external", "外部原因"],
    ["notrepro", "无法重现"],
    ["postponed", "延期处理"],
    ["willnotfix", "不予解决"],
    ["tostory", "转为需求"],
  ])(
    "submits %s with an optional visible build field and resets canceled forms",
    async (resolution, label) => {
      const post = vi.spyOn(vscodeApi, "postMessage");
      render(<App />);
      const state = readyState();
      const bug = state.workbench.bugs[0];
      if (!bug) throw new Error("Missing Bug fixture");
      state.workbench.selected = {
        ...bug,
        description: "Details",
        images: [],
        comments: [],
        availableActions: ["resolve-bug"],
      };
      sendState(state);
      fireEvent.click(screen.getByRole("button", { name: "解决" }));
      fireEvent.click(screen.getByPlaceholderText("请选择解决方案"));
      fireEvent.click(await screen.findByText(label));
      expect(screen.getByText("解决版本")).toBeTruthy();
      const build = screen.getByPlaceholderText("主干 (trunk) 或版本 ID");
      const buildControl = build.closest(".t-input");
      if (!buildControl) throw new Error("Missing build control");
      fireEvent.mouseEnter(buildControl);
      const clearBuild = buildControl.querySelector(".t-input__suffix-clear");
      if (!clearBuild) throw new Error("Missing build clear action");
      fireEvent.click(clearBuild);
      if (resolution === "notrepro") {
        const textarea = document.querySelector(".comment-input [role=textbox]");
        if (!textarea) throw new Error("Missing note input");
        fireEvent.paste(textarea, {
          clipboardData: {
            items: [],
            getData: (type: string) =>
              type === "text/plain" ? "Verified in test environment" : "",
          },
        });
        const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "screen.png", {
          type: "image/png",
        });
        fireEvent.paste(textarea, {
          clipboardData: {
            getData: () => "",
            items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
          },
        });
        await screen.findByRole("img", { name: "截图 1" });
      }
      if (resolution === "duplicate") {
        fireEvent.click(screen.getByRole("button", { name: "解决" }));
        await screen.findByText("请输入重复 Bug ID");
        expect(post).toHaveBeenCalledWith({ type: "workbench/load-resolve-builds", id: 21 });
        expect(post).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "workbench/submit-action" }),
        );
        const input = screen.getByPlaceholderText("输入重复 Bug ID");
        fireEvent.change(input, { target: { value: "42" } });
        fireEvent.blur(input);
      }
      fireEvent.click(screen.getByRole("button", { name: "解决" }));
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith({
          type: "workbench/submit-action",
          payload: expect.objectContaining({
            action: "resolve-bug",
            resolution,
            resolvedBuild: undefined,
            duplicateBugId: resolution === "duplicate" ? 42 : undefined,
            comment: resolution === "notrepro" ? "Verified in test environment" : undefined,
            images:
              resolution === "notrepro"
                ? [{ dataUrl: expect.stringMatching(/^data:image\/png;base64,/) }]
                : undefined,
          }),
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      fireEvent.click(screen.getByRole("button", { name: "解决" }));
      expect(screen.getByText("解决版本")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "解决" }));
      await waitFor(() =>
        expect(post).toHaveBeenLastCalledWith({
          type: "workbench/submit-action",
          payload: expect.objectContaining({
            resolution: "fixed",
            resolvedBuild: "trunk",
            duplicateBugId: undefined,
          }),
        }),
      );
      post.mockRestore();
    },
  );

  it("hides stale close and resolve actions on a closed Bug", () => {
    render(<App />);
    const state = readyState();
    const bug = state.workbench.bugs[0];
    if (!bug) throw new Error("Missing Bug fixture");
    state.workbench.selected = {
      ...bug,
      status: "已关闭",
      statusKey: "closed",
      description: "Details",
      images: [],
      comments: [],
      availableActions: ["comment", "activate-bug", "close-bug", "resolve-bug"],
    };
    sendState(state);
    expect(screen.getByRole("button", { name: "回复" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "激活" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();
    expect(screen.queryByRole("button", { name: "解决" })).toBeNull();
  });

  it("runs parameter-less actions immediately from the action row", () => {
    const postMessage = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const [bug] = state.workbench.bugs;
    if (!bug) throw new Error("missing Bug fixture");
    state.workbench.selected = {
      ...bug,
      description: "详情",
      comments: [],
      images: [],
      availableActions: ["activate-bug"],
      statusKey: "resolved",
    };
    sendState(state);

    fireEvent.click(screen.getByRole("button", { name: "激活" }));

    expect(postMessage).toHaveBeenCalledWith({
      type: "workbench/submit-action",
      payload: { kind: "bug", id: 21, action: "activate-bug" },
    });
    expect(screen.queryByRole("heading", { name: "激活" })).toBeNull();
    postMessage.mockRestore();
  });

  it("orders common Bug actions last and assigns from a searchable member list", async () => {
    const postMessage = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const [bug] = state.workbench.bugs;
    if (!bug) throw new Error("missing Bug fixture");
    state.workbench.selected = {
      ...bug,
      description: "详情",
      comments: [],
      images: [],
      statusKey: "active",
      availableActions: ["comment", "resolve-bug", "confirm-bug", "assign-bug"],
    };
    sendState(state);
    // Primary resolution action leads on the left with secondary actions beside it.
    const row = document.querySelector(".action-buttons");
    expect(
      [...(row?.querySelectorAll("button") ?? [])].map((button) => button.textContent),
    ).toEqual(["解决", "确认", "回复", "指派"]);

    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(postMessage).toHaveBeenCalledWith({
      type: "workbench/submit-action",
      payload: { kind: "bug", id: 21, action: "confirm-bug" },
    });
    fireEvent.click(screen.getByRole("button", { name: "指派" }));
    expect(postMessage).toHaveBeenLastCalledWith({ type: "workbench/load-assignees", id: 21 });
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        assignees: {
          bugId: 21,
          loading: false,
          members: [
            { account: "zhangsan", displayName: "张三", search: "张三 zhangsan zhangsan zs" },
            { account: "lisi", displayName: "李四", search: "李四 lisi lisi ls" },
          ],
        },
      },
    });
    // Nobody chosen yet: the form refuses to submit.
    fireEvent.click(screen.getByRole("button", { name: "指派" }));
    expect(await screen.findByText("请选择指派给谁")).toBeTruthy();
    const input = screen.getByPlaceholderText("搜索姓名, 账号, 全拼或拼音首字母");
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: "zs" } });
    expect(await screen.findByText("张三 (zhangsan)")).toBeTruthy();
    expect(screen.queryByText("李四 (lisi)")).toBeNull();
    fireEvent.click(screen.getByText("张三 (zhangsan)"));
    fireEvent.click(screen.getByRole("button", { name: "指派" }));
    await waitFor(() =>
      expect(postMessage).toHaveBeenLastCalledWith({
        type: "workbench/submit-action",
        payload: expect.objectContaining({ action: "assign-bug", id: 21, assignedTo: "zhangsan" }),
      }),
    );
    postMessage.mockRestore();
  });

  it("edits an existing effort with the other fields prefilled", async () => {
    const postMessage = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const [task] = state.workbench.tasks;
    if (!task) throw new Error("missing Task fixture");
    state.workbench.selected = {
      ...task,
      description: "详情",
      comments: [],
      images: [],
      consumedHours: 4,
      remainingHours: 4,
      efforts: [{ id: 11, date: "2026-09-02", consumed: 4, left: 4, work: "第一部分" }],
      availableActions: ["log-hours"],
    };
    sendState(state);

    fireEvent.click(screen.getByRole("button", { name: "工时记录 (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "修改工时记录 11" }));
    const work = document.querySelector("textarea");
    if (!work) throw new Error("missing work textarea");
    expect(work.value).toBe("第一部分");
    fireEvent.change(work, { target: { value: "第一部分, 提交 abc1234" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({
        type: "workbench/submit-action",
        payload: expect.objectContaining({
          action: "edit-hours",
          effortId: 11,
          date: "2026-09-02",
          currentConsumed: 4,
          left: 4,
          work: "第一部分, 提交 abc1234",
        }),
      }),
    );

    // A failed write keeps the form open; a clean round-trip closes it.
    sendState({ ...state, workbench: { ...state.workbench, submitting: true } });
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        submitting: false,
        actionError: {
          kind: "task",
          id: 12,
          action: "edit-hours",
          effortId: 11,
          message: "禅道拒绝了本次操作",
        },
      },
    });
    expect(screen.getByText("保存修改")).toBeTruthy();
    expect(screen.getByRole("alert").closest("form")).toBe(work.closest("form"));
    sendState({ ...state, workbench: { ...state.workbench, submitting: true } });
    sendState({ ...state, workbench: { ...state.workbench, submitting: false, error: undefined } });
    expect(screen.queryByText("保存修改")).toBeNull();
    postMessage.mockRestore();
  });

  it("exposes Markdown copy in the detail menu without submitting a lifecycle write", async () => {
    const postMessage = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const [task] = state.workbench.tasks;
    if (!task) throw new Error("missing Task fixture");
    state.workbench.selected = {
      ...task,
      description: "详情",
      comments: [],
      images: [],
      availableActions: [],
    };
    sendState(state);

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByText("复制 Markdown"));
    expect(postMessage).toHaveBeenCalledWith({
      type: "workbench/copy-summary",
      kind: "task",
      id: 12,
    });
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "workbench/submit-action" }),
    );
    postMessage.mockRestore();
  });

  it("toggles reminders from the detail toolbar and keeps copy links directly accessible", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    state.workbench.selected = {
      ...task,
      description: "Details",
      comments: [],
      images: [],
      availableActions: [],
    };
    sendState(state);
    fireEvent.click(screen.getByRole("button", { name: "复制链接" }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/copy-link", kind: "task", id: 12 });
    fireEvent.click(screen.getByRole("button", { name: "复制给 Agent" }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/copy-agent", kind: "task", id: 12 });
    const ignore = screen.getByRole("button", { name: "忽略提醒" });
    expect(ignore.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(ignore);
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/ignore-reminder",
      kind: "task",
      id: 12,
    });
    state.workbench.selected.reminderIgnored = true;
    sendState({ ...state });
    const restore = screen.getByRole("button", { name: "恢复提醒" });
    expect(restore.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(restore);
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/restore-reminder",
      kind: "task",
      id: 12,
    });
    post.mockRestore();
  });

  it("copies the stable work-item reference when the detail ID is double-clicked", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    state.workbench.selected = {
      ...task,
      description: "Details",
      comments: [],
      images: [],
      availableActions: [],
    };
    sendState(state);
    fireEvent.doubleClick(screen.getByText("任务 #12"));
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/copy-reference",
      kind: "task",
      id: 12,
    });
    expect(screen.getByText("任务 #12").getAttribute("title")).toBe("双击复制 task#12");
    post.mockRestore();
  });

  it("shows an immediate detail preview when opening a list item and clears it on back, load or error", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    sendState(state);

    fireEvent.click(screen.getByRole("button", { name: /#12.*完成接口/ }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/select-item", kind: "task", id: 12 });
    expect(screen.getByRole("heading", { name: "完成接口" })).toBeTruthy();
    expect(screen.getByText("任务 #12")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("正在加载详情");
    expect(screen.getByRole("main").getAttribute("aria-busy")).toBe("true");
    expect((screen.getByRole("button", { name: "刷新详情" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // Canceling while loading returns to the list immediately.
    fireEvent.click(screen.getByRole("button", { name: "← 返回" }));
    expect(post).toHaveBeenLastCalledWith({ type: "workbench/clear-selection" });
    expect(screen.queryByText("正在加载详情...")).toBeNull();
    expect(screen.getByRole("heading", { name: "工作台" })).toBeTruthy();

    // Error notification while waiting for detail drops the preview instead of hanging.
    fireEvent.click(screen.getByRole("button", { name: /#12.*完成接口/ }));
    expect(screen.getByRole("status").textContent).toContain("正在加载详情");
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "notification", level: "error", message: "加载详情失败" },
        }),
      );
    });
    expect(screen.queryByText("正在加载详情...")).toBeNull();
    expect(screen.getByRole("heading", { name: "工作台" })).toBeTruthy();

    // Real detail state replaces the preview shell.
    fireEvent.click(screen.getByRole("button", { name: /#12.*完成接口/ }));
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        selected: {
          ...task,
          description: "完整任务说明",
          images: [],
          comments: [],
          availableActions: [],
        },
      },
    });
    expect(screen.queryByText("正在加载详情...")).toBeNull();
    expect(screen.getByText("完整任务说明")).toBeTruthy();
    post.mockRestore();
  });

  it("edits only an editable comment inline, preserves existing images and closes after submit", () => {
    const post = vi.spyOn(vscodeApi, "postMessage");
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    state.workbench.selected = {
      ...task,
      description: "说明",
      images: [],
      comments: [
        { id: "10", actor: "其他人", date: "2026-09-01", content: "他人备注" },
        {
          id: "11",
          actor: "开发者",
          date: "2026-09-02",
          content: "原备注",
          editable: true,
          blocks: [
            { type: "text", content: "原备注" },
            {
              type: "image",
              image: {
                alt: "旧截图",
                source: "/zentao/file-read-9.png",
                webviewUri: "data:image/png;base64,iVBORw0KGgo=",
              },
            },
          ],
        },
      ],
      availableActions: ["comment"],
    };
    sendState(state);

    // Only the editable comment renders the edit trigger.
    const editButtons = screen.getAllByRole("button", { name: "编辑备注" });
    expect(editButtons).toHaveLength(1);
    fireEvent.click(editButtons[0] as HTMLElement);

    // Saving immediately keeps the prefilled text and existing image reference.
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(post).toHaveBeenLastCalledWith({
      type: "workbench/submit-action",
      payload: {
        kind: "task",
        id: 12,
        action: "edit-comment",
        actionId: 11,
        comment: "原备注",
        images: undefined,
        commentContent: [
          { type: "text", text: "原备注" },
          { type: "existing-image", ref: "/zentao/file-read-9.png", alt: "旧截图" },
        ],
      },
    });

    // Server error keeps the editor open and displays the error inline.
    sendState({ ...state, workbench: { ...state.workbench, submitting: true } });
    sendState({
      ...state,
      workbench: {
        ...state.workbench,
        submitting: false,
        actionError: {
          kind: "task",
          id: 12,
          action: "edit-comment",
          actionId: 11,
          message: "无编辑备注权限",
        },
      },
    });
    expect(screen.getByText("无编辑备注权限")).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存" })).toBeTruthy();

    // Successful submit closes the inline editor.
    sendState({
      ...state,
      workbench: { ...state.workbench, submitting: true, actionError: undefined },
    });
    sendState({
      ...state,
      workbench: { ...state.workbench, submitting: false, actionError: undefined },
    });
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    post.mockRestore();
  });

  it("filters system history entries when toggling comment-only view", () => {
    render(<App />);
    const state = readyState();
    const task = state.workbench.tasks[0];
    if (!task) throw new Error("Missing task fixture");
    state.workbench.selected = {
      ...task,
      description: "说明",
      images: [],
      comments: [
        { id: "10", actor: "系统", content: "2026-09-01 10:00, 由 张三 创建.", hasComment: false },
        { id: "11", actor: "开发者", content: "已定位根因", hasComment: true },
      ],
      availableActions: ["comment"],
    };
    sendState(state);

    expect(screen.getByText("2026-09-01 10:00, 由 张三 创建.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "仅看评论" }));
    expect(screen.queryByText("2026-09-01 10:00, 由 张三 创建.")).toBeNull();
    expect(screen.getByText("已定位根因")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "显示全部" }));
    expect(screen.getByText("2026-09-01 10:00, 由 张三 创建.")).toBeTruthy();
  });
});
