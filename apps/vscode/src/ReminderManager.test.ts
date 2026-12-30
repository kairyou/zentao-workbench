import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  showInformationMessage: vi.fn(async () => undefined),
  showQuickPick: vi.fn(async () => undefined),
}));

vi.mock("vscode", () => ({
  window: mocks,
}));

import { ReminderManager } from "./ReminderManager";

function context() {
  const values = new Map<string, unknown>();
  return {
    globalState: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      update: vi.fn(async (key: string, value: unknown) => {
        values.set(key, value);
      }),
    },
  } as never;
}

const item = {
  kind: "task" as const,
  id: 1,
  title: "Prepare release",
  status: "进行中",
  statusKey: "doing",
  assignee: "me",
  dueState: "today" as const,
  terminal: false,
  deadline: new Date().toISOString().slice(0, 10),
  url: "http://zentao.local/task-view-1.html",
};

afterEach(() => {
  vi.useRealTimers();
  mocks.showInformationMessage.mockClear();
  mocks.showQuickPick.mockClear();
});

it("confirms status separately from ordinary alerts, once per phase, respecting ignore and snooze", async () => {
  vi.useFakeTimers();
  const saved = context();
  const options = {
    refresh: vi.fn(async () => [{ ...item, deadline: "2026-10-15" }]),
    showItem: vi.fn(),
    copyAgent: vi.fn(),
    onUpdated: vi.fn(),
    statusCheck: () => ({ morning: "08:30", evening: "20:30" }),
  };
  let manager = ReminderManager.create(saved, options);
  try {
    vi.setSystemTime(new Date(2026, 9, 15, 10));
    await manager.refreshNow();
    vi.setSystemTime(new Date(2026, 9, 15, 20, 30));
    await manager.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("如已完成, 请及时更新禅道状态."),
      "查看工作项",
      "稍后提醒",
    );
    await manager.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date(2026, 9, 16, 8, 10));
    await manager.refreshNow(); // Ordinary overdue alert does not consume the morning check.
    vi.setSystemTime(new Date(2026, 9, 16, 8, 30));
    await manager.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(4);
    manager.dispose();
    manager = ReminderManager.create(saved, options);
    await manager.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(4);
    await manager.ignore("task:1");
    await manager.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(4);
    await manager.restore("task:1");
    await manager.snooze("task:1", 3_600_000);
    await manager.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(4);
  } finally {
    manager.dispose();
  }
});

it("does not send a status check from cached items when refreshing fails", async () => {
  vi.useFakeTimers();
  const refresh = vi.fn(async () => [{ ...item, deadline: "2026-10-15" }]);
  const manager = ReminderManager.create(context(), {
    refresh,
    showItem: vi.fn(),
    copyAgent: vi.fn(),
    onUpdated: vi.fn(),
    statusCheck: () => ({ morning: "08:30" }),
  });
  try {
    vi.setSystemTime(new Date(2026, 9, 15, 10));
    await manager.refreshNow();
    vi.setSystemTime(new Date(2026, 9, 16, 8, 30));
    refresh.mockRejectedValueOnce(new Error("offline"));
    await manager.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    await manager.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(2);
  } finally {
    manager.dispose();
  }
});

describe("ReminderManager", () => {
  it("opens a work-item detail directly from a reminder notification", async () => {
    mocks.showInformationMessage.mockResolvedValueOnce("查看工作项" as never);
    const showItem = vi.fn(async () => undefined);
    const manager = ReminderManager.create(context(), {
      refresh: vi.fn(async () => [item]),
      showItem,
      copyAgent: vi.fn(),
      onUpdated: vi.fn(),
    });
    try {
      await manager.refreshNow();
      expect(showItem).toHaveBeenCalledWith("task", 1);
      expect(mocks.showQuickPick).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it("does not include software stories in task and bug reminders", () => {
    const manager = ReminderManager.create(context(), {
      refresh: vi.fn(),
      showItem: vi.fn(),
      copyAgent: vi.fn(),
      onUpdated: vi.fn(),
    });
    expect(manager.summarize([{ ...item, kind: "story" }]).reminderCount).toBe(0);
    manager.dispose();
  });
  it("ignores a refresh that finishes after the module is disposed", async () => {
    let finish: ((items: (typeof item)[]) => void) | undefined;
    const onUpdated = vi.fn();
    const manager = ReminderManager.create(context(), {
      refresh: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      showItem: vi.fn(),
      copyAgent: vi.fn(),
      onUpdated,
    });
    const pending = manager.refreshNow();
    await vi.waitFor(() => expect(finish).toBeDefined());
    manager.dispose();
    finish?.([item]);
    await pending;
    expect(onUpdated).not.toHaveBeenCalled();
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
  });
  it("deduplicates notifications for an unchanged reminder", async () => {
    const run = vi.fn(async () => [item]);
    const manager = ReminderManager.create(context(), {
      refresh: run,
      showItem: vi.fn(async () => undefined),
      copyAgent: vi.fn(async () => undefined),
      onUpdated: vi.fn(),
    });

    await manager.refreshNow();
    await manager.refreshNow();

    expect(run).toHaveBeenCalledTimes(2);
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(mocks.showInformationMessage).toHaveBeenCalledWith(
      expect.any(String),
      "查看工作项",
      "稍后提醒",
    );
    manager.dispose();
  });

  it("restores cached overdue presentation after restart", async () => {
    const saved = context();
    const onUpdated = vi.fn();
    const first = ReminderManager.create(saved, {
      refresh: vi.fn(async () => [item]),
      showItem: vi.fn(async () => undefined),
      copyAgent: vi.fn(async () => undefined),
      onUpdated,
    });
    await first.refreshNow();
    first.dispose();

    const restoredUpdates = vi.fn();
    const second = ReminderManager.create(saved, {
      refresh: vi.fn(async () => []),
      showItem: vi.fn(async () => undefined),
      copyAgent: vi.fn(async () => undefined),
      onUpdated: restoredUpdates,
    });
    second.start();

    expect(restoredUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ cached: true, overdueCount: 0 }),
    );
    second.dispose();
  });

  it("keeps active work in attention without showing a reminder", async () => {
    const activeBug = {
      ...item,
      kind: "bug" as const,
      status: "激活",
      statusKey: "active",
      deadline: undefined,
      dueState: "none" as const,
    };
    const onUpdated = vi.fn();
    const manager = ReminderManager.create(context(), {
      refresh: vi.fn(async () => [activeBug]),
      showItem: vi.fn(async () => undefined),
      copyAgent: vi.fn(async () => undefined),
      onUpdated,
    });

    await manager.refreshNow();

    expect(manager.attentionItems).toEqual([activeBug]);
    // In-progress work is listed but never counted on the badge.
    expect(onUpdated).toHaveBeenLastCalledWith(
      expect.objectContaining({ reminderCount: 0, inProgressCount: 1 }),
    );
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();
    manager.dispose();
  });
  it("offers snooze without invoking a lifecycle action", async () => {
    mocks.showInformationMessage.mockResolvedValueOnce("稍后提醒" as never);
    mocks.showQuickPick.mockResolvedValueOnce({ label: "1 小时", ms: 3_600_000 } as never);
    const showItem = vi.fn(async () => undefined);
    const copyAgent = vi.fn(async () => undefined);
    const manager = ReminderManager.create(context(), {
      refresh: vi.fn(async () => [item]),
      showItem,
      copyAgent,
      onUpdated: vi.fn(),
    });

    await manager.refreshNow();

    expect(mocks.showQuickPick).toHaveBeenCalledTimes(1);
    expect(showItem).not.toHaveBeenCalled();
    expect(copyAgent).not.toHaveBeenCalled();
    manager.dispose();
  });
});

it("shares ignore, snooze and shown reminders between windows instead of overwriting them", async () => {
  const saved = context();
  const options = () => ({
    refresh: vi.fn(async () => [item, { ...item, id: 2 }]),
    showItem: vi.fn(),
    copyAgent: vi.fn(),
    onUpdated: vi.fn(),
  });
  const first = ReminderManager.create(saved, options());
  const second = ReminderManager.create(saved, options());
  try {
    await first.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    // The other window does not show the same reminders again.
    await second.refreshNow();
    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1);
    await first.ignore("task:1");
    await second.snooze("task:2", 60 * 60_000);
    // Each window keeps the other's choice when it writes.
    expect(second.isIgnored("task:1")).toBe(true);
    await first.refreshNow();
    await second.refreshNow();
    const state = (saved as { globalState: { get: <T>(key: string) => T | undefined } })
      .globalState;
    const stored = state.get<{ ignoredItemKeys: string[]; snoozedUntil: object }>(
      "zentao.reminders.v1",
    );
    expect(stored?.ignoredItemKeys).toEqual(["task:1"]);
    expect(Object.keys(stored?.snoozedUntil ?? {})).toEqual(["task:2"]);
  } finally {
    first.dispose();
    second.dispose();
  }
});

it("retains ignored items across empty refreshes and restart until explicitly restored", async () => {
  const saved = context();
  const refresh = vi.fn().mockResolvedValue([item]);
  const onUpdated = vi.fn();
  const options = { refresh, showItem: vi.fn(), copyAgent: vi.fn(), onUpdated };
  let manager = ReminderManager.create(saved, options);
  try {
    await manager.refreshNow();
    await manager.ignore("task:1");
    expect(onUpdated).toHaveBeenLastCalledWith(expect.objectContaining({ reminderCount: 0 }));
    expect(manager.attentionItems).toEqual([]);
    refresh.mockResolvedValueOnce([]);
    await manager.refreshNow();
    manager.dispose();
    manager = ReminderManager.create(saved, options);
    await manager.refreshNow();
    expect(manager.isIgnored("task:1")).toBe(true);
    expect(manager.summarize([item]).reminderCount).toBe(0);
    await manager.restore("task:1");
    expect(manager.attentionItems).toEqual([item]);
    expect(onUpdated).toHaveBeenLastCalledWith(expect.objectContaining({ reminderCount: 1 }));
  } finally {
    manager.dispose();
  }
});

it("emits the cleared count when ignoring before the first reminder snapshot", async () => {
  const onUpdated = vi.fn();
  const manager = ReminderManager.create(context(), {
    refresh: vi.fn(),
    showItem: vi.fn(),
    copyAgent: vi.fn(),
    onUpdated,
  });
  try {
    await manager.ignore("task:1");
    expect(onUpdated).toHaveBeenLastCalledWith(expect.objectContaining({ reminderCount: 0 }));
  } finally {
    manager.dispose();
  }
});
