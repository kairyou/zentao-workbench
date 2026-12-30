import type { ReminderSummary, WorkItemKind, WorkItemListItem } from "@zentao-workbench/protocol";
import {
  evaluateReminders,
  itemReminderKey,
  matchesStatusCheck,
  pendingReminders,
  RefreshScheduler,
  type Reminder,
  type WorkItem as ReminderWorkItem,
  type StatusCheckSchedule,
  statusCheckPeriod,
  summarizeAttention,
} from "@zentao-workbench/reminder-core";
import * as vscode from "vscode";

const STATE_KEY = "zentao.reminders.v1";

interface ReminderState {
  version: 1;
  notifiedKeys: string[];
  snoozedUntil: Record<string, string>;
  ignoredItemKeys: string[];
  items: WorkItemListItem[];
  updatedAt?: string;
}

export interface ReminderManagerOptions {
  statusCheck?: () => StatusCheckSchedule;
  refresh: () => Promise<WorkItemListItem[]>;
  showItem: (kind: WorkItemKind, id: number) => Promise<void>;
  copyAgent: (kind: WorkItemKind, id: number) => Promise<void>;
  onUpdated: (summary: ReminderSummary) => void;
}

const DEFAULT_STATE: ReminderState = {
  version: 1,
  notifiedKeys: [],
  snoozedUntil: {},
  ignoredItemKeys: [],
  items: [],
};

const ATTENTION_PRIORITY: Record<WorkItemListItem["dueState"], number> = {
  overdue: 0,
  today: 1,
  soon: 2,
  none: 3,
};

const SNOOZE_OPTIONS = [
  { label: "1 小时", ms: 60 * 60_000 },
  { label: "4 小时", ms: 4 * 60 * 60_000 },
  { label: "明天上午 9:00", ms: () => tomorrowMorningDelay() },
];

/** Coordinates the pure reminder rules with VSCode lifecycle and persistence. */
export class ReminderManager implements vscode.Disposable {
  readonly #context: vscode.ExtensionContext;
  readonly #options: ReminderManagerOptions;
  readonly #scheduler: RefreshScheduler;
  #dueSoonDays = 3;
  #state: ReminderState;
  #disposed = false;

  private constructor(
    context: vscode.ExtensionContext,
    options: ReminderManagerOptions,
    state: ReminderState,
  ) {
    this.#context = context;
    this.#options = options;
    this.#state = state;
    this.#scheduler = new RefreshScheduler(() => this.#refreshAndNotify(), 60);
  }

  static create(
    context: vscode.ExtensionContext,
    options: ReminderManagerOptions,
  ): ReminderManager {
    const stored = context.globalState.get<ReminderState>(STATE_KEY);
    const state = stored?.version === 1 ? stored : DEFAULT_STATE;
    return new ReminderManager(context, options, {
      ...state,
      notifiedKeys: [...state.notifiedKeys],
      snoozedUntil: { ...state.snoozedUntil },
      ignoredItemKeys: [...(state.ignoredItemKeys ?? [])],
      items: [...state.items],
    });
  }

  start(intervalMinutes = 60): void {
    if (this.#state.items.length > 0) this.#emitCachedSummary();
    this.#scheduler.updateInterval(intervalMinutes);
    this.#scheduler.start();
  }

  updateInterval(intervalMinutes: number): void {
    this.#scheduler.updateInterval(intervalMinutes);
  }

  updateDueSoonDays(days: number): void {
    this.#dueSoonDays = Math.max(0, Number.isFinite(days) ? days : 3);
  }

  onFocus(): void {
    this.#scheduler.onFocus();
  }

  async refreshNow(): Promise<void> {
    await this.#scheduler.trigger();
  }

  dispose(): void {
    this.#disposed = true;
    this.#scheduler.dispose();
  }

  async ignore(itemKey: string): Promise<void> {
    this.#reload();
    if (!this.#state.ignoredItemKeys.includes(itemKey)) this.#state.ignoredItemKeys.push(itemKey);
    this.#forgetNotifications(itemKey);
    await this.#persist();
    this.#emitCachedSummary();
  }

  async restore(itemKey: string): Promise<void> {
    this.#reload();
    this.#state.ignoredItemKeys = this.#state.ignoredItemKeys.filter((key) => key !== itemKey);
    await this.#persist();
    this.#emitCachedSummary();
  }

  async snooze(itemKey: string, durationMs: number): Promise<void> {
    this.#reload();
    this.#state.snoozedUntil[itemKey] = new Date(Date.now() + durationMs).toISOString();
    this.#forgetNotifications(itemKey);
    await this.#persist();
  }

  /** Asks for a snooze duration once and applies it to every given item. */
  async promptSnooze(itemKeys: string[], placeHolder = "选择提醒时间"): Promise<boolean> {
    const choice = await vscode.window.showQuickPick(
      SNOOZE_OPTIONS.map(({ label }) => ({ label })),
      { placeHolder },
    );
    const option = SNOOZE_OPTIONS.find((candidate) => candidate.label === choice?.label);
    if (!option) return false;
    const durationMs = typeof option.ms === "function" ? option.ms() : option.ms;
    for (const itemKey of itemKeys) await this.snooze(itemKey, durationMs);
    return true;
  }

  isIgnored(itemKey: string): boolean {
    this.#reload();
    return this.#state.ignoredItemKeys.includes(itemKey);
  }

  /** Counts for the given list under the same rules the badge and hover use. */
  summarize(
    items: WorkItemListItem[],
    now = new Date(),
  ): Omit<ReminderSummary, "updatedAt" | "cached"> {
    const {
      reminderKeys,
      attentionKeys: _attention,
      ...counts
    } = summarizeAttention(this.#activeItems(items).map(toReminderItem), now, {
      dueSoonDays: this.#dueSoonDays,
    });
    return { ...counts, reminderCount: reminderKeys.size };
  }

  /** Items needing attention from the last refresh, most urgent first. */
  get attentionItems(): WorkItemListItem[] {
    const active = this.#activeItems(this.#state.items);
    const { attentionKeys } = summarizeAttention(active.map(toReminderItem), new Date(), {
      dueSoonDays: this.#dueSoonDays,
    });
    return active
      .filter((item) => attentionKeys.has(itemReminderKey(item)))
      .sort((a, b) => ATTENTION_PRIORITY[a.dueState] - ATTENTION_PRIORITY[b.dueState]);
  }

  get cachedItems(): WorkItemListItem[] {
    return [...this.#state.items];
  }

  get cachedSummary(): ReminderSummary {
    return {
      ...this.summarize(this.#state.items),
      updatedAt: this.#state.updatedAt ?? new Date().toISOString(),
      cached: true,
    };
  }

  /** Keep manual refreshes and their attention presentation on the same snapshot. */
  async updateItems(items: WorkItemListItem[], updatedAt: string): Promise<void> {
    this.#state.items = [...items];
    this.#state.updatedAt = updatedAt;
    await this.#persist();
  }

  #activeItems(items: WorkItemListItem[]): Array<WorkItemListItem & { kind: "task" | "bug" }> {
    const ignored = new Set(this.#state.ignoredItemKeys);
    return items.filter(
      (item): item is WorkItemListItem & { kind: "task" | "bug" } =>
        item.kind !== "story" && !ignored.has(itemReminderKey({ ...item, kind: item.kind })),
    );
  }

  /**
   * Every VSCode window runs its own manager over one shared global state. Each
   * change is written at once, so the stored ignore, snooze and notified lists
   * are the newest: read them before using or changing them, so one window
   * neither overwrites another's choice nor repeats a reminder it already showed.
   */
  #reload(): void {
    const stored = this.#context.globalState.get<ReminderState>(STATE_KEY);
    if (stored?.version !== 1) return;
    this.#state.notifiedKeys = [...(stored.notifiedKeys ?? [])];
    this.#state.snoozedUntil = { ...(stored.snoozedUntil ?? {}) };
    this.#state.ignoredItemKeys = [...(stored.ignoredItemKeys ?? [])];
  }

  #forgetNotifications(itemKey: string): void {
    this.#state.notifiedKeys = this.#state.notifiedKeys.filter(
      (key) => !key.startsWith(`${itemKey}:`),
    );
  }

  #emitCachedSummary(): void {
    if (this.#disposed) return;
    this.#options.onUpdated(this.cachedSummary);
  }

  async #refreshAndNotify(): Promise<void> {
    if (this.#disposed) return;
    let items: WorkItemListItem[];
    try {
      items = await this.#options.refresh();
    } catch {
      if (this.#disposed) return;
      this.#emitCachedSummary();
      return;
    }
    if (this.#disposed) return;
    this.#reload();

    const now = new Date();
    // List omission is not evidence that a user wants to restore attention.
    // Keep ignored keys until an explicit restore, including across empty refreshes.
    for (const [itemKey, until] of Object.entries(this.#state.snoozedUntil)) {
      const timestamp = new Date(until).getTime();
      if (!Number.isFinite(timestamp) || timestamp <= now.getTime()) {
        delete this.#state.snoozedUntil[itemKey];
      }
    }
    // Notifications respect snooze; the summary does not (see summarizeAttention).
    const reminders = evaluateReminders(this.#activeItems(items).map(toReminderItem), now, {
      dueSoonDays: this.#dueSoonDays,
      snoozedUntil: this.#state.snoozedUntil,
    });
    const phase = statusCheckPeriod(now, this.#options.statusCheck?.() ?? {});
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const checks = phase
      ? reminders
          .filter((reminder) => matchesStatusCheck(reminder.item, now, phase))
          .map((reminder) => ({
            ...reminder,
            key: `${reminder.key}:status-check:${date}:${phase}`,
          }))
      : [];
    const checkPending = pendingReminders(checks, new Set(this.#state.notifiedKeys));
    const checkItems = new Set(checks.map((reminder) => reminder.itemKey));
    // A regular alert and a status check for the same item share one notification at this refresh.
    const pending = [
      ...pendingReminders(
        reminders.filter((reminder) => !checkItems.has(reminder.itemKey)),
        new Set(this.#state.notifiedKeys),
      ),
      ...checkPending,
    ];
    const updatedAt = now.toISOString();
    this.#state.items = [...items];
    this.#state.updatedAt = updatedAt;
    this.#options.onUpdated({ ...this.summarize(items, now), updatedAt, cached: false });

    for (const reminder of pending) {
      this.#state.notifiedKeys = appendKey(this.#state.notifiedKeys, reminder.key);
    }
    for (const reminder of reminders.filter((reminder) => checkItems.has(reminder.itemKey)))
      this.#state.notifiedKeys = appendKey(this.#state.notifiedKeys, reminder.key);
    await this.#persist();
    if (pending.length > 0 && !this.#disposed) await this.#notify(pending, checkPending.length > 0);
  }

  async #notify(reminders: Reminder[], statusCheck = false): Promise<void> {
    const counts = new Map<Reminder["reason"], number>();
    for (const reminder of reminders) {
      counts.set(reminder.reason, (counts.get(reminder.reason) ?? 0) + 1);
    }
    const summary = [...counts.entries()]
      .map(([reason, count]) => `${reasonLabel(reason)} ${count} 个`)
      .join(" · ");
    const action = await vscode.window.showInformationMessage(
      statusCheck
        ? `ZenTao 有 ${reminders.length} 个工作项需要关注: ${summary}. 如已完成, 请及时更新禅道状态.`
        : `ZenTao 有 ${reminders.length} 个工作项需要关注: ${summary}`,
      "查看工作项",
      "稍后提醒",
    );
    if (this.#disposed) return;
    if (action === "查看工作项") {
      const first = reminders[0];
      if (first) await this.#options.showItem(first.item.kind, Number(first.item.id));
    } else if (action === "稍后提醒") {
      await this.promptSnooze(reminders.map((reminder) => reminder.itemKey));
    }
  }

  async #persist(): Promise<void> {
    if (this.#disposed) return;
    await this.#context.globalState.update(STATE_KEY, this.#state);
  }
}

function toReminderItem(item: WorkItemListItem & { kind: "task" | "bug" }): ReminderWorkItem {
  return {
    id: String(item.id),
    kind: item.kind,
    title: item.title,
    status: item.statusKey,
    url: item.url,
    deadline: item.deadline,
    startDate: item.startDate,
    terminal: item.terminal,
  };
}

function appendKey(keys: string[], key: string): string[] {
  const next = [...keys.filter((value) => value !== key), key];
  return next.length > 500 ? next.slice(-500) : next;
}

function reasonLabel(reason: Reminder["reason"]): string {
  switch (reason) {
    case "overdue":
      return "已逾期";
    case "due-today":
      return "今天截止";
    case "due-soon":
      return "即将到期";
    case "not-started":
      return "应开始未开始";
  }
}

function tomorrowMorningDelay(now = new Date()): number {
  const target = new Date(now);
  target.setDate(target.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  return Math.max(60_000, target.getTime() - now.getTime());
}
