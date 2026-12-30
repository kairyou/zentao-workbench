export { RefreshScheduler } from "./scheduler.js";

export type WorkItemKind = "task" | "bug";

export interface WorkItem {
  id: string;
  kind: WorkItemKind;
  title: string;
  status: string;
  url: string;
  deadline?: string;
  startDate?: string;
  terminal?: boolean;
}

export type ReminderReason = "overdue" | "due-today" | "due-soon" | "not-started";
export type DeadlineState = ReminderReason | "future" | "missing" | "invalid";

export interface Reminder {
  item: WorkItem;
  reason: ReminderReason;
  daysUntilDeadline: number;
  key: string;
  itemKey: string;
}

export interface ReminderOptions {
  dueSoonDays?: number;
  snoozedUntil?: Record<string, string>;
}

const TERMINAL_STATUSES = new Set(["done", "closed", "cancel", "canceled"]);
const IN_PROGRESS_STATUSES: Record<WorkItemKind, ReadonlySet<string>> = {
  task: new Set(["doing", "pause", "paused"]),
  bug: new Set(["active", "reopened", "resolved"]),
};
const NOT_STARTED_STATUSES = new Set(["wait", "draft"]);
const DAY_MS = 24 * 60 * 60 * 1000;

function localDay(value: Date): number {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
}

function parseLocalDeadline(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.slice(0, 10));
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return undefined;
  }
  return date;
}

export function isTerminal(item: Pick<WorkItem, "status" | "terminal">): boolean {
  return item.terminal === true || TERMINAL_STATUSES.has(item.status.toLowerCase());
}

/** Work that is actively being handled: doing/paused Tasks, active/resolved Bugs. */
export function isInProgress(item: Pick<WorkItem, "kind" | "status" | "terminal">): boolean {
  return !isTerminal(item) && IN_PROGRESS_STATUSES[item.kind].has(item.status.toLowerCase());
}

/** A waiting Task whose planned start date is today or already past. */
export function isNotStarted(
  item: Pick<WorkItem, "kind" | "status" | "terminal" | "startDate">,
  now = new Date(),
): boolean {
  if (item.kind !== "task" || isTerminal(item)) return false;
  if (!NOT_STARTED_STATUSES.has(item.status.toLowerCase())) return false;
  const start = classifyDeadline(item.startDate, now, 0).state;
  return start === "overdue" || start === "due-today";
}

export function itemReminderKey(item: { kind: WorkItemKind; id: string | number }): string {
  return `${item.kind}:${item.id}`;
}

export function classifyDeadline(
  deadline: string | undefined,
  now = new Date(),
  dueSoonDays = 3,
): { state: DeadlineState; daysUntilDeadline?: number } {
  if (!deadline || deadline.startsWith("0000-00-00")) return { state: "missing" };
  const parsed = parseLocalDeadline(deadline);
  if (!parsed) return { state: "invalid" };
  const daysUntilDeadline = Math.round((localDay(parsed) - localDay(now)) / DAY_MS);
  if (daysUntilDeadline < 0) return { state: "overdue", daysUntilDeadline };
  if (daysUntilDeadline === 0) return { state: "due-today", daysUntilDeadline };
  if (daysUntilDeadline <= Math.max(0, dueSoonDays))
    return { state: "due-soon", daysUntilDeadline };
  return { state: "future", daysUntilDeadline };
}

export interface ConfiguredReminderRules {
  today: boolean;
  overdue: boolean;
  ahead?: boolean;
  aheadDays?: number;
  notStarted?: boolean;
  maxOverdueDays?: number;
}

/** `restDay`: the deadline falls on the rest days right after today, so today is the last workday before it. */
export type ConfiguredReminderReason = "today" | "overdue" | "restDay" | "ahead" | "notStarted";

export interface ConfiguredReminderOptions {
  /** Whether reminders go out on a local date (YYYY-MM-DD). Without it, rest-day deadlines are not moved forward. */
  isWorkday?: (dateKey: string) => boolean;
}

/** Longest run of rest days to look across, enough for any public holiday. */
const MAX_REST_DAYS = 31;

function localDateKey(value: Date): string {
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${value.getFullYear()}-${month}-${day}`;
}

/** Every day from tomorrow to the deadline is a rest day, so no reminder goes out before it. */
function dueOnRestDays(now: Date, days: number, isWorkday: (dateKey: string) => boolean): boolean {
  if (days < 1 || days > MAX_REST_DAYS) return false;
  for (let offset = 1; offset <= days; offset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    if (isWorkday(localDateKey(day))) return false;
  }
  return true;
}

/** One reason per item, with the same deadline-first precedence in each reminder app. */
export function classifyConfiguredReminder(
  item: Pick<WorkItem, "kind" | "status" | "terminal" | "deadline" | "startDate">,
  now: Date,
  rules: ConfiguredReminderRules,
  options: ConfiguredReminderOptions = {},
): { deadline: ReturnType<typeof classifyDeadline>; reason?: ConfiguredReminderReason } {
  const deadline = classifyDeadline(item.deadline, now, rules.aheadDays ?? 1);
  if (isTerminal(item)) return { deadline };
  // A deadline on a weekend or holiday is reminded on the workday before, under the "today" switch.
  const restDay =
    rules.today &&
    options.isWorkday !== undefined &&
    (deadline.state === "due-soon" || deadline.state === "future") &&
    dueOnRestDays(now, deadline.daysUntilDeadline ?? 0, options.isWorkday);
  const reason =
    deadline.state === "due-today" && rules.today
      ? "today"
      : deadline.state === "overdue" && rules.overdue
        ? "overdue"
        : restDay
          ? "restDay"
          : deadline.state === "due-soon" && rules.ahead
            ? "ahead"
            : rules.notStarted && isNotStarted(item, now)
              ? "notStarted"
              : undefined;
  if (
    reason === "overdue" &&
    (rules.maxOverdueDays ?? 0) > 0 &&
    -(deadline.daysUntilDeadline ?? 0) > (rules.maxOverdueDays ?? 0)
  )
    return { deadline };
  return { deadline, reason };
}

export function reminderKey(item: WorkItem, reason: ReminderReason): string {
  return `${itemReminderKey(item)}:${item.deadline ?? "none"}:${item.startDate ?? "none"}:${reason}`;
}

export function isSnoozed(
  item: Pick<WorkItem, "kind" | "id">,
  snoozedUntil: Record<string, string>,
  now = new Date(),
): boolean {
  const until = snoozedUntil[itemReminderKey(item)];
  if (!until) return false;
  const timestamp = new Date(until).getTime();
  return Number.isFinite(timestamp) && timestamp > now.getTime();
}

export function evaluateReminders(
  items: WorkItem[],
  now = new Date(),
  options: ReminderOptions = {},
): Reminder[] {
  const dueSoonDays = options.dueSoonDays ?? 3;
  const snoozedUntil = options.snoozedUntil ?? {};
  return items.flatMap((item): Reminder[] => {
    if (isTerminal(item) || isSnoozed(item, snoozedUntil, now)) return [];
    const deadline = classifyDeadline(item.deadline, now, dueSoonDays);
    if (
      deadline.state === "overdue" ||
      deadline.state === "due-today" ||
      deadline.state === "due-soon"
    ) {
      return [
        {
          item,
          reason: deadline.state,
          daysUntilDeadline: deadline.daysUntilDeadline ?? 0,
          key: reminderKey(item, deadline.state),
          itemKey: itemReminderKey(item),
        },
      ];
    }
    if (isNotStarted(item, now)) {
      return [
        {
          item,
          reason: "not-started",
          daysUntilDeadline: 0,
          key: reminderKey(item, "not-started"),
          itemKey: itemReminderKey(item),
        },
      ];
    }
    return [];
  });
}

export function pendingReminders(
  reminders: Reminder[],
  notifiedKeys: ReadonlySet<string>,
): Reminder[] {
  return reminders.filter((reminder) => !notifiedKeys.has(reminder.key));
}

export interface StatusCheckSchedule {
  morning?: string;
  evening?: string;
}
export type StatusCheckPeriod = keyof StatusCheckSchedule;

/** The hour after a configured time permits a late refresh/start without replaying old slots. */
export function statusCheckPeriod(
  now: Date,
  schedule: StatusCheckSchedule,
): StatusCheckPeriod | undefined {
  const current = now.getHours() * 60 + now.getMinutes();
  const slots = (["morning", "evening"] as const).flatMap((period) => {
    const time = schedule[period];
    if (!time || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return [];
    const [hour = 0, minute = 0] = time.split(":").map(Number);
    const elapsed = current - hour * 60 - minute;
    return elapsed >= 0 && elapsed < 60 ? [{ period, elapsed }] : [];
  });
  return slots.sort((a, b) => a.elapsed - b.elapsed)[0]?.period;
}

/** Confirm today's due work in the evening, and yesterday's unfinished work in the morning. */
export function matchesStatusCheck(
  item: Pick<WorkItem, "status" | "terminal" | "deadline">,
  now: Date,
  period: StatusCheckPeriod,
): boolean {
  if (isTerminal(item)) return false;
  return (
    classifyDeadline(item.deadline, now, 0).daysUntilDeadline === (period === "morning" ? -1 : 0)
  );
}

export interface AttentionSummary {
  overdueCount: number;
  dueTodayCount: number;
  dueSoonCount: number;
  notStartedCount: number;
  inProgressCount: number;
  /** Item keys (see itemReminderKey) with an active reminder; this is what a badge should count. */
  reminderKeys: ReadonlySet<string>;
  /** reminderKeys plus in-progress work: what an attention list should show. */
  attentionKeys: ReadonlySet<string>;
}

/**
 * Single definition of "needs attention" shared by badges, status bars, and
 * pickers. Snooze is deliberately ignored here: snoozing only quiets the
 * notification, the item still needs attention.
 */
export function summarizeAttention(
  items: WorkItem[],
  now = new Date(),
  options: Pick<ReminderOptions, "dueSoonDays"> = {},
): AttentionSummary {
  const summary = {
    overdueCount: 0,
    dueTodayCount: 0,
    dueSoonCount: 0,
    notStartedCount: 0,
    inProgressCount: 0,
  };
  const reminderKeys = new Set<string>();
  for (const reminder of evaluateReminders(items, now, { dueSoonDays: options.dueSoonDays })) {
    reminderKeys.add(reminder.itemKey);
    if (reminder.reason === "overdue") summary.overdueCount += 1;
    else if (reminder.reason === "due-today") summary.dueTodayCount += 1;
    else if (reminder.reason === "due-soon") summary.dueSoonCount += 1;
    else summary.notStartedCount += 1;
  }
  const attentionKeys = new Set(reminderKeys);
  for (const item of items) {
    if (!isInProgress(item)) continue;
    summary.inProgressCount += 1;
    attentionKeys.add(itemReminderKey(item));
  }
  return { ...summary, reminderKeys, attentionKeys };
}
