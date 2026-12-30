import type { WorkItemListItem } from "@zentao-workbench/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  showInformationMessage: vi.fn(async (): Promise<string | undefined> => undefined),
  showQuickPick: vi.fn(),
}));
vi.mock("vscode", () => ({ window: mocks }));

import { NewAssignmentNotifier } from "./NewAssignmentNotifier";

const identity = { baseUrl: "https://zentao.example/", account: "alice" };
const task: WorkItemListItem = {
  id: 1,
  kind: "task",
  title: "New work",
  status: "未开始",
  statusKey: "wait",
  assignee: "张开发",
  assigneeAccount: "alice",
  terminal: false,
  dueState: "none",
  url: "https://zentao.example/task-view-1.html",
};
function savedState() {
  const values = new Map<string, unknown>();
  return {
    globalState: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      update: vi.fn(async (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
      }),
    },
  };
}
function fixture(saved = savedState()) {
  let current: typeof identity | undefined = { ...identity };
  let enabled = true;
  const refresh = vi.fn(async (): Promise<WorkItemListItem[]> => [task]);
  const showItem = vi.fn(async () => undefined);
  const notifier = new NewAssignmentNotifier(saved as never, {
    identity: () => current,
    enabled: () => enabled,
    refresh,
    showItem,
  });
  return {
    notifier,
    saved,
    refresh,
    showItem,
    switchTo: (next?: typeof identity) => {
      current = next;
    },
    enable: (next: boolean) => {
      enabled = next;
    },
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("new assignment notifications", () => {
  it("silently baselines existing work, persists across restart and reports newly assigned work once", async () => {
    const f = fixture();
    await f.notifier.check();
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    f.notifier.dispose();
    const next = fixture(f.saved);
    await next.notifier.check();
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    next.refresh.mockResolvedValue([task, { ...task, id: 2 }]);
    await next.notifier.check();
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      "ZenTao 新分配给你: 任务 #2: New work",
      "查看工作项",
    );
    await next.notifier.check();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    next.notifier.dispose();
  });

  it("compares direct account identity, excludes participants, stories and terminal work, and aggregates kinds", async () => {
    const f = fixture();
    await f.notifier.observe(identity, []);
    await f.notifier.observe(identity, [
      task,
      { ...task, kind: "bug" },
      { ...task, id: 2, assigneeAccount: "someone-else" },
      { ...task, id: 3, assigneeAccount: undefined },
      { ...task, kind: "story" },
      { ...task, id: 4, terminal: true },
      { ...task, id: 5, assigneeAccount: "ALICE" },
      task,
    ]);
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      "ZenTao 新分配给你: 2 个任务, 1 个 Bug",
      "查看工作项",
    );
    f.notifier.dispose();
  });

  it("opens one detail or offers a picker for multiple items, sanitizing titles", async () => {
    const f = fixture();
    mocks.showInformationMessage.mockResolvedValue("查看工作项");
    await f.notifier.observe(identity, []);
    await f.notifier.observe(identity, [{ ...task, title: "<b>标题</b>\n第二行" }]);
    await vi.waitFor(() => expect(f.showItem).toHaveBeenCalledWith("task", 1));
    expect(mocks.showInformationMessage).toHaveBeenLastCalledWith(
      "ZenTao 新分配给你: 任务 #1: 标题 第二行",
      "查看工作项",
    );
    expect(mocks.showQuickPick).not.toHaveBeenCalled();
    mocks.showQuickPick.mockImplementation(async (choices) => choices[1]);
    await f.notifier.observe(identity, [task, { ...task, id: 2 }, { ...task, kind: "bug", id: 3 }]);
    await vi.waitFor(() => expect(f.showItem).toHaveBeenLastCalledWith("bug", 3));
    f.notifier.dispose();
  });

  it("keeps baselines isolated by server/account and drops results and notification actions after a switch", async () => {
    const f = fixture();
    await f.notifier.observe(identity, []);
    const other = { ...identity, account: "other" };
    f.switchTo(other);
    await f.notifier.observe(other, [{ ...task, assigneeAccount: "other" }]);
    f.switchTo({ ...identity, baseUrl: "https://other.example" });
    await f.notifier.check();
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    f.switchTo(identity);
    let dismiss!: (action: string) => void;
    mocks.showInformationMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          dismiss = resolve;
        }),
    );
    await f.notifier.observe(identity, [task]);
    f.switchTo(other);
    dismiss("查看工作项");
    await Promise.resolve();
    expect(f.showItem).not.toHaveBeenCalled();
    await f.notifier.observe(identity, [{ ...task, id: 2 }]);
    f.switchTo(identity);
    mocks.showInformationMessage.mockResolvedValue(undefined);
    await f.notifier.observe(identity, [task, { ...task, id: 2 }]);
    expect(mocks.showInformationMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("#2"),
      "查看工作项",
    );
    f.notifier.dispose();
  });

  it("keeps the baseline through failed or partial reads and recognizes an observed reassignment back", async () => {
    const f = fixture();
    await f.notifier.check();
    f.refresh.mockRejectedValueOnce(new Error("second page failed"));
    await f.notifier.check();
    f.refresh.mockResolvedValue([task, { ...task, id: 2 }]);
    await f.notifier.check();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    await f.notifier.observe(identity, [{ ...task, assigneeAccount: "other" }]);
    await f.notifier.observe(identity, [task]);
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(2);
    f.notifier.dispose();
  });

  it("coalesces reads, polls every five minutes without waiting for dismissal and stops after disposal", async () => {
    vi.useFakeTimers();
    const f = fixture();
    let finish!: (items: WorkItemListItem[]) => void;
    f.refresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const one = f.notifier.check();
    expect(f.notifier.check()).toBe(one);
    finish([]);
    await one;
    f.notifier.start();
    f.notifier.start();
    mocks.showInformationMessage.mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(f.refresh).toHaveBeenCalledTimes(3);
    f.notifier.onFocus(); // A successful snapshot just completed.
    expect(f.refresh).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    f.notifier.onFocus();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.refresh).toHaveBeenCalledTimes(4);
    f.notifier.dispose();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(f.refresh).toHaveBeenCalledTimes(4);
  });

  it("keeps one timer when started again during a pending scheduled check", async () => {
    vi.useFakeTimers();
    const f = fixture();
    let finish!: (items: WorkItemListItem[]) => void;
    f.refresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.notifier.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    f.notifier.start();
    finish([]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(f.refresh).toHaveBeenCalledTimes(2);
    f.notifier.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("silently observes while disabled and does not replay those assignments when enabled", async () => {
    const f = fixture();
    f.enable(false);
    await f.notifier.check();
    expect(f.refresh).not.toHaveBeenCalled();
    await f.notifier.observe(identity, []);
    await f.notifier.observe(identity, [task]);
    f.enable(true);
    await f.notifier.check();
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    f.notifier.dispose();
  });

  it("drops in-flight reads and delayed actions when disposed", async () => {
    const f = fixture();
    await f.notifier.observe(identity, []);
    let finish!: (items: WorkItemListItem[]) => void;
    f.refresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const read = f.notifier.check();
    f.notifier.dispose();
    finish([task]);
    await read;
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    expect(f.saved.globalState.update).toHaveBeenCalledTimes(1);
  });

  it("does not seed a failed initial read or a superseded account's result", async () => {
    const f = fixture();
    f.refresh.mockRejectedValueOnce(new Error("offline"));
    await f.notifier.check();
    expect(f.saved.globalState.update).not.toHaveBeenCalled();
    await f.notifier.check();
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    let finish!: (items: WorkItemListItem[]) => void;
    f.refresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const read = f.notifier.check();
    f.switchTo({ ...identity, account: "other" });
    finish([task, { ...task, id: 2 }]);
    await read;
    expect(f.saved.globalState.update).toHaveBeenCalledTimes(1);
    f.switchTo(identity);
    f.refresh.mockResolvedValue([task, { ...task, id: 2 }]);
    await f.notifier.check();
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining("#2"),
      "查看工作项",
    );
    f.notifier.dispose();
  });

  it("does not consume an assignment or show a notification when saving its baseline fails", async () => {
    const f = fixture();
    await f.notifier.observe(identity, []);
    f.saved.globalState.update.mockRejectedValueOnce(new Error("disk full"));
    await expect(f.notifier.observe(identity, [task])).rejects.toThrow("disk full");
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    await f.notifier.observe(identity, [task]);
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    f.notifier.dispose();
  });

  it("rereads the shared baseline before comparing a second window", async () => {
    const f = fixture();
    const other = fixture(f.saved);
    await f.notifier.observe(identity, []);
    await f.notifier.observe(identity, [task]);
    await other.notifier.observe(identity, [task]);
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    f.notifier.dispose();
    other.notifier.dispose();
  });
});
