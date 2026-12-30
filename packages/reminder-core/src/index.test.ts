import { afterEach, describe, expect, it, vi } from "vitest";

import {
  classifyConfiguredReminder,
  classifyDeadline,
  evaluateReminders,
  matchesStatusCheck,
  pendingReminders,
  RefreshScheduler,
  reminderKey,
  statusCheckPeriod,
  summarizeAttention,
  type WorkItem,
} from "./index";

afterEach(() => vi.useRealTimers());

it("checks status only in the current time window and for the appropriate deadline", () => {
  const schedule = { morning: "08:30", evening: "20:30" };
  expect(statusCheckPeriod(new Date(2026, 9, 16, 8, 29), schedule)).toBeUndefined();
  expect(statusCheckPeriod(new Date(2026, 9, 16, 8, 30), schedule)).toBe("morning");
  expect(statusCheckPeriod(new Date(2026, 9, 16, 9, 29), schedule)).toBe("morning");
  expect(statusCheckPeriod(new Date(2026, 9, 16, 9, 30), schedule)).toBeUndefined();
  expect(statusCheckPeriod(new Date(2026, 9, 16, 20, 30), schedule)).toBe("evening");
  expect(statusCheckPeriod(new Date(2026, 9, 16, 20, 30), {})).toBeUndefined();
  const now = new Date(2026, 9, 16, 8, 30);
  expect(matchesStatusCheck({ status: "doing", deadline: "2026-10-15" }, now, "morning")).toBe(
    true,
  );
  for (const deadline of ["2026-10-14", "2026-10-16", undefined, "bad"])
    expect(matchesStatusCheck({ status: "doing", deadline }, now, "morning")).toBe(false);
  expect(matchesStatusCheck({ status: "done", deadline: "2026-10-15" }, now, "morning")).toBe(
    false,
  );
  expect(matchesStatusCheck({ status: "doing", deadline: "2026-10-16" }, now, "evening")).toBe(
    true,
  );
});

describe("evaluateReminders", () => {
  const baseItem: WorkItem = {
    id: "123",
    kind: "task",
    title: "Add runtime diagnostics",
    status: "doing",
    url: "https://zentao.example.com/task-view-123.html",
  };

  it("returns overdue and due-soon items", () => {
    const reminders = evaluateReminders(
      [
        { ...baseItem, id: "1", deadline: "2026-08-30" },
        { ...baseItem, id: "2", deadline: "2026-09-02" },
        { ...baseItem, id: "3", deadline: "2026-09-10" },
      ],
      new Date("2026-08-31T08:00:00Z"),
    );

    expect(reminders.map(({ reason }) => reason)).toEqual(["overdue", "due-soon"]);
  });

  it("reminds about tasks that should have started but are still waiting", () => {
    const reminders = evaluateReminders(
      [
        {
          ...baseItem,
          status: "wait",
          startDate: "2026-08-30",
          deadline: "2026-09-10",
        },
      ],
      new Date("2026-08-31T08:00:00Z"),
    );
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.reason).toBe("not-started");
  });

  it("does not treat started work or bugs as not-started on their start date", () => {
    const now = new Date("2026-08-31T08:00:00Z");
    const reminders = evaluateReminders(
      [
        { ...baseItem, id: "1", status: "doing", startDate: "2026-08-31" },
        { ...baseItem, id: "2", kind: "bug", status: "active", startDate: "2026-08-31" },
        { ...baseItem, id: "3", status: "wait", startDate: "2026-09-01" },
      ],
      now,
    );
    expect(reminders).toEqual([]);
  });

  it("summarizes attention with one rule for counts and keys", () => {
    const now = new Date("2026-08-31T08:00:00Z");
    const summary = summarizeAttention(
      [
        { ...baseItem, id: "1", status: "wait", deadline: "2026-08-30" },
        { ...baseItem, id: "2", status: "wait", startDate: "2026-08-30" },
        { ...baseItem, id: "3", kind: "bug", status: "active" },
        { ...baseItem, id: "4", status: "wait", deadline: "2026-09-20" },
      ],
      now,
    );
    expect(summary).toMatchObject({
      overdueCount: 1,
      notStartedCount: 1,
      inProgressCount: 1,
      dueTodayCount: 0,
      dueSoonCount: 0,
    });
    expect([...summary.reminderKeys].sort()).toEqual(["task:1", "task:2"]);
    expect([...summary.attentionKeys].sort()).toEqual(["bug:3", "task:1", "task:2"]);
  });

  it("ignores closed items", () => {
    const reminders = evaluateReminders(
      [{ ...baseItem, status: "closed", deadline: "2026-08-30" }],
      new Date("2026-08-31T08:00:00Z"),
    );

    expect(reminders).toEqual([]);
  });

  it("uses local calendar dates and handles today, future, missing, and invalid deadlines", () => {
    const now = new Date(2026, 7, 31, 23, 30);
    expect(classifyDeadline("2026-08-31", now)).toEqual({
      state: "due-today",
      daysUntilDeadline: 0,
    });
    expect(classifyDeadline("2026-09-03", now, 3)).toEqual({
      state: "due-soon",
      daysUntilDeadline: 3,
    });
    expect(classifyDeadline("2026-09-04", now, 3)).toEqual({
      state: "future",
      daysUntilDeadline: 4,
    });
    expect(classifyDeadline(undefined, now)).toEqual({ state: "missing" });
    expect(classifyDeadline("2026-02-31", now)).toEqual({ state: "invalid" });
  });

  it("treats done Tasks as terminal and honors snooze expiry", () => {
    const now = new Date("2026-08-31T08:00:00Z");
    const snoozedUntil = { "task:1": "2026-08-31T09:00:00Z" };
    expect(
      evaluateReminders(
        [
          { ...baseItem, id: "1", deadline: "2026-08-31" },
          { ...baseItem, id: "2", status: "done", deadline: "2026-08-30" },
        ],
        now,
        { snoozedUntil },
      ),
    ).toEqual([]);
    expect(
      evaluateReminders(
        [{ ...baseItem, id: "1", deadline: "2026-08-31" }],
        new Date("2026-08-31T10:00:00Z"),
        { snoozedUntil },
      ),
    ).toHaveLength(1);
  });

  it("changes deduplication keys when deadline or reminder level changes", () => {
    const item = { ...baseItem, deadline: "2026-09-01" };
    expect(reminderKey(item, "due-soon")).not.toBe(reminderKey(item, "due-today"));
    expect(reminderKey(item, "due-soon")).not.toBe(
      reminderKey({ ...item, deadline: "2026-09-02" }, "due-soon"),
    );
    const reminders = evaluateReminders([item], new Date(2026, 7, 31));
    expect(pendingReminders(reminders, new Set([reminders[0]?.key ?? ""]))).toEqual([]);
  });
});

describe("RefreshScheduler", () => {
  it("runs immediately, enforces the minimum interval, and never overlaps", async () => {
    vi.useFakeTimers();
    let running = 0;
    let maxRunning = 0;
    let release: (() => void) | undefined;
    const scheduler = new RefreshScheduler(async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      running -= 1;
    }, 1);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    const pendingTrigger = scheduler.trigger();
    expect(maxRunning).toBe(1);
    release?.();
    await pendingTrigger;
    release?.();
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(maxRunning).toBe(1);
    scheduler.dispose();
  });

  it("debounces focus refreshes", async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => undefined);
    const scheduler = new RefreshScheduler(run);
    scheduler.onFocus();
    scheduler.onFocus();
    await vi.advanceTimersByTimeAsync(999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });
});

describe("configured reminder rules", () => {
  const now = new Date(2026, 8, 3, 9);
  const rules = {
    today: true,
    overdue: true,
    ahead: true,
    aheadDays: 2,
    notStarted: true,
    maxOverdueDays: 2,
  };
  it.each([
    ["2026-09-03", "wait", "2026-09-01", "today"],
    ["2026-09-01", "wait", "2026-09-01", "overdue"],
    ["2026-08-31", "wait", "2026-09-01", undefined],
    ["2026-09-05", "doing", undefined, "ahead"],
    ["2026-09-06", "doing", undefined, undefined],
    [undefined, "wait", "2026-09-03", "notStarted"],
    [undefined, "wait", "2026-09-04", undefined],
    ["2026-09-03", "done", undefined, undefined],
  ])(
    "classifies deadline %s and status %s with precedence",
    (deadline, status, startDate, expected) => {
      expect(
        classifyConfiguredReminder({ kind: "task", status, deadline, startDate }, now, rules)
          .reason,
      ).toBe(expected);
    },
  );
  it("excludes bugs from planned-start rules and preserves unlimited overdue defaults", () => {
    expect(
      classifyConfiguredReminder(
        { kind: "bug", status: "wait", startDate: "2026-09-01" },
        now,
        rules,
      ).reason,
    ).toBeUndefined();
    expect(
      classifyConfiguredReminder({ kind: "task", status: "doing", deadline: "2020-01-01" }, now, {
        today: true,
        overdue: true,
      }).reason,
    ).toBe("overdue");
  });
  it("reminds deadlines on the coming rest days on the last workday before them", () => {
    // 2026-10-30 is a Friday; 2026-11-02 (Monday) is a holiday in this calendar.
    const friday = new Date(2026, 9, 30, 9);
    const isWorkday = (key: string) =>
      key !== "2026-11-02" && ![0, 6].includes(new Date(`${key}T12:00:00`).getDay());
    const reason = (deadline: string, extra: Partial<typeof rules> = {}, check = isWorkday) =>
      classifyConfiguredReminder(
        { kind: "task", status: "doing", deadline },
        friday,
        { ...rules, ahead: false, ...extra },
        { isWorkday: check },
      ).reason;
    expect(reason("2026-10-31")).toBe("restDay");
    expect(reason("2026-11-02")).toBe("restDay");
    // Tuesday gets its own reminder on Tuesday; ahead rules still apply as before.
    expect(reason("2026-11-03")).toBeUndefined();
    expect(reason("2026-11-03", { ahead: true, aheadDays: 5 })).toBe("ahead");
    // A make-up workday on Saturday is reminded on Saturday itself.
    expect(reason("2026-10-31", {}, (key) => key === "2026-10-31" || isWorkday(key))).toBe(
      undefined,
    );
    expect(reason("2026-10-31", { today: false })).toBeUndefined();
    expect(
      classifyConfiguredReminder(
        { kind: "task", status: "doing", deadline: "2026-10-31" },
        friday,
        {
          ...rules,
          ahead: false,
        },
      ).reason,
    ).toBeUndefined();
  });
});
