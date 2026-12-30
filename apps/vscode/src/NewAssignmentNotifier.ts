import type { WorkItemKind, WorkItemListItem } from "@zentao-workbench/protocol";
import {
  type AssignmentBaselines,
  type AssignmentIdentity,
  assignmentIdentityKey,
  observeAssignments,
} from "@zentao-workbench/workbench/service";
import * as vscode from "vscode";
import { htmlToPlainText } from "./shared/html";

const STATE_KEY = "zentao.newAssignments.v1";
const INTERVAL_MS = 5 * 60_000;
const FOCUS_INTERVAL_MS = 60_000;
interface Options {
  identity(): AssignmentIdentity | undefined;
  enabled(): boolean;
  refresh(): Promise<WorkItemListItem[]>;
  showItem(kind: WorkItemKind, id: number): Promise<void>;
}

/** Observes complete live personal snapshots, independently of due-date reminders. */
export class NewAssignmentNotifier implements vscode.Disposable {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private disposed = false;
  private started = false;
  private lastCheck = -Infinity;

  constructor(
    private readonly context: Pick<vscode.ExtensionContext, "globalState">,
    private readonly options: Options,
  ) {}

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.schedule();
  }

  onFocus(): void {
    if (this.started && Date.now() - this.lastCheck >= FOCUS_INTERVAL_MS) void this.check();
  }

  check(): Promise<void> {
    if (this.running) return this.running;
    const identity = this.options.identity();
    if (this.disposed || !identity || !this.options.enabled()) return Promise.resolve();
    this.lastCheck = Date.now();
    this.running = (async () => {
      try {
        const items = await this.options.refresh();
        await this.observe(identity, items);
      } catch {
        // Failed or incomplete reads keep the last complete baseline.
      }
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  observe(identity: AssignmentIdentity, items: WorkItemListItem[]): Promise<void> {
    const key = assignmentIdentityKey(identity);
    const write = this.writes.then(async () => {
      if (!this.isCurrent(key)) return;
      this.lastCheck = Date.now();
      const stored = this.context.globalState.get<AssignmentBaselines>(STATE_KEY);
      const { baseline, added } = observeAssignments(identity, items, stored);
      await this.context.globalState.update(STATE_KEY, baseline);
      if (added.length && this.isCurrent(key) && this.options.enabled())
        void this.notify(key, added).catch(() => undefined);
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private isCurrent(key: string): boolean {
    const current = this.options.identity();
    return !this.disposed && Boolean(current && assignmentIdentityKey(current) === key);
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.check().finally(() => {
        if (!this.disposed) this.schedule();
      });
    }, INTERVAL_MS);
  }

  private async notify(key: string, items: WorkItemListItem[]): Promise<void> {
    const first = items[0];
    if (!first) return;
    const title = (item: WorkItemListItem) =>
      htmlToPlainText(item.title).replace(/\s+/g, " ").trim().slice(0, 160);
    const label = (item: WorkItemListItem) =>
      `${item.kind === "task" ? "任务" : "Bug"} #${item.id}: ${title(item)}`;
    const tasks = items.filter((item) => item.kind === "task").length;
    const bugs = items.length - tasks;
    const message =
      items.length === 1
        ? `ZenTao 新分配给你: ${label(first)}`
        : `ZenTao 新分配给你: ${[tasks ? `${tasks} 个任务` : "", bugs ? `${bugs} 个 Bug` : ""].filter(Boolean).join(", ")}`;
    const action = await vscode.window.showInformationMessage(message, "查看工作项");
    if (action !== "查看工作项" || !this.isCurrent(key) || !this.options.enabled()) return;
    const selected =
      items.length === 1
        ? first
        : (
            await vscode.window.showQuickPick(
              items.map((item) => ({ label: label(item), item })),
              { title: "新分配给我的工作项", placeHolder: "选择要查看的任务或 Bug" },
            )
          )?.item;
    if (selected && this.isCurrent(key) && this.options.enabled())
      await this.options.showItem(selected.kind, selected.id);
  }
}
