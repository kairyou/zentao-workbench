import { createHash, randomUUID } from "node:crypto";
import {
  type AssignmentBaselines,
  assignmentIdentityKey,
  observeAssignments,
  zenTaoFailure,
} from "@zentao-workbench/workbench/service";
import { logWorkbench } from "./logging";
import type { AssignmentNotification, PanelEvent } from "./panel-protocol";
import type { PanelSession, PanelStorage } from "./panel-session";

const STATE_KEY = "zentao.newAssignments.v1";
export const ASSIGNMENT_INTERVAL_MS = 60_000;

function noticeToken(identity: string, items: string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([identity, [...items].sort()]))
    .digest("hex");
}

interface SavedAssignments extends AssignmentBaselines {
  unseen?: Record<string, string[]>;
}

function assignmentSummary(tasks: number, bugs: number): string {
  return [tasks ? `${tasks} 个任务` : "", bugs ? `${bugs} 个 Bug` : ""].filter(Boolean).join(", ");
}

export interface AssignmentHost {
  storage: PanelStorage;
  notify(notice: AssignmentNotification): Promise<boolean>;
  updatePending?(counts: {
    tasks: number;
    bugs: number;
    newTasks: number;
    newBugs: number;
  }): Promise<void>;
}

export function startAssignmentReminders(panel: PanelSession, host: AssignmentHost) {
  let assignmentTimer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let writes = Promise.resolve();
  let pending: { tasks: number; bugs: number; newTasks: number; newBugs: number } | undefined;
  let lastIdentity: string | undefined;
  let lastCheckAt = -Infinity;
  let disposed = false;
  const refreshList = () => {
    if (!disposed)
      void panel.refreshPersonalList().catch((error) => {
        logWorkbench("error", `[list refresh] ${zenTaoFailure(error)}`);
      });
  };

  async function setPending(items: string[], unseen: string[] = []) {
    const tasks = items.filter((item) => item.startsWith("task:")).length;
    const bugs = items.length - tasks;
    const newTasks = unseen.filter((item) => item.startsWith("task:")).length;
    const newBugs = unseen.length - newTasks;
    if (
      disposed ||
      (pending?.tasks === tasks &&
        pending.bugs === bugs &&
        pending.newTasks === newTasks &&
        pending.newBugs === newBugs)
    )
      return;
    try {
      await host.updatePending?.({ tasks, bugs, newTasks, newBugs });
      pending = { tasks, bugs, newTasks, newBugs };
    } catch {
      logWorkbench("error", "[assignment reminder] status bar update failed");
    }
  }

  function updateStoredAssignments<T>(update: (stored: SavedAssignments | null) => Promise<T>) {
    const result = writes.then(async () => {
      const value = await host.storage.read(STATE_KEY);
      const stored = value as SavedAssignments | null;
      return update(stored?.version === 1 ? stored : null);
    });
    writes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function storeAssignments(baseline: AssignmentBaselines, unseen: Record<string, string[]>) {
    await host.storage.write(STATE_KEY, {
      version: baseline.version,
      identities: baseline.identities,
      ...(Object.keys(unseen).length ? { unseen } : {}),
    });
  }

  function check(force = false, reuseAssignmentsSince?: number): Promise<void> | undefined {
    if (disposed || running) return running;
    clearTimeout(assignmentTimer);
    running = (async () => {
      if (pending === undefined) await setPending([]);
      if (disposed) return;
      const source = await panel.assignmentSource();
      const key = source && assignmentIdentityKey(source.identity);
      if (key !== lastIdentity) {
        lastIdentity = key;
        await setPending([]);
      }
      if (!source || !key) return;
      const current = () => !disposed && source.current();
      lastCheckAt = Date.now();
      const snapshot = await source.read(force, reuseAssignmentsSince);
      if (!snapshot.live || !current()) {
        if (current()) logWorkbench("info", "[assignment reminder] skipped cached snapshot");
        return;
      }
      const added = await updateStoredAssignments(async (stored) => {
        if (!current()) return [];
        const { baseline, added } = observeAssignments(
          source.identity,
          [...snapshot.tasks, ...snapshot.bugs],
          stored,
        );
        const items = baseline.identities[key] ?? [];
        const unseen = { ...stored?.unseen };
        const newIds = new Set([
          ...(unseen[key] ?? []),
          ...added.map(({ kind, id }) => `${kind}:${id}`),
        ]);
        const unread = items.filter((item) => newIds.has(item));
        if (unread.length) unseen[key] = unread;
        else delete unseen[key];
        for (const identity of Object.keys(unseen)) {
          if (!Object.hasOwn(baseline.identities, identity)) delete unseen[identity];
        }
        await storeAssignments(baseline, unseen);
        if (current()) await setPending(items, unread);
        const tasks = items.filter((item) => item.startsWith("task:")).length;
        logWorkbench(
          "info",
          `[assignment reminder] checked: baseline=${stored?.identities?.[key] ? "existing" : "initialized"}, tasks=${tasks}, bugs=${items.length - tasks}, added=${added.length}, unread=${unread.length}`,
        );
        return added;
      });
      if (!added.length || !current()) return;
      const tasks = added.filter(({ kind }) => kind === "task").length;
      const bugs = added.length - tasks;
      const first = added[0];
      const body =
        added.length === 1 && first
          ? `${first.kind === "task" ? "任务" : "Bug"} #${first.id}: ${first.title.replace(/\s+/g, " ").trim().slice(0, 160)}`
          : assignmentSummary(tasks, bugs);
      logWorkbench("info", `[assignment reminder] detected tasks=${tasks}, bugs=${bugs}`);
      const delivered = await host.notify({
        id: randomUUID(),
        title: "禅道有新分配",
        body,
        target: {
          identity: key,
          kind: tasks ? "task" : "bug",
          ...(added.length === 1 && first ? { id: first.id } : {}),
        },
      });
      logWorkbench(
        "info",
        `[assignment reminder] host notification ${delivered ? "submitted" : "unavailable"}`,
      );
    })()
      .catch((error) => logWorkbench("error", `[assignment reminder] ${zenTaoFailure(error)}`))
      .finally(() => {
        running = undefined;
        if (!disposed) assignmentTimer = setTimeout(check, ASSIGNMENT_INTERVAL_MS);
      });
    return running;
  }

  const listTimer = setInterval(refreshList, 30_000);
  void check()?.then(refreshList);

  function checkOnForeground() {
    return Date.now() - lastCheckAt >= ASSIGNMENT_INTERVAL_MS ? check(true) : running;
  }

  async function pendingNotice(): Promise<
    { message: string; assignmentToken: string } | undefined
  > {
    try {
      const source = await panel.assignmentSource();
      if (!source || disposed) return;
      const key = assignmentIdentityKey(source.identity);
      return await updateStoredAssignments(async (stored) => {
        const unread = stored?.unseen?.[key];
        if (!stored || !unread?.length || disposed || !source.current()) return;
        const tasks = unread.filter((item) => item.startsWith("task:")).length;
        return {
          message: `禅道新分配给你: ${assignmentSummary(tasks, unread.length - tasks)}`,
          assignmentToken: noticeToken(key, unread),
        };
      });
    } catch (error) {
      logWorkbench("error", `[assignment reminder] ${zenTaoFailure(error)}`);
    }
  }

  const reminders = {
    connectionChanged() {
      if (running) void running.then(() => check());
      else void check();
    },
    async acknowledge(token: unknown): Promise<void> {
      if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return;
      const source = await panel.assignmentSource();
      if (!source || disposed) return;
      const key = assignmentIdentityKey(source.identity);
      await updateStoredAssignments(async (stored) => {
        const unread = stored?.unseen?.[key];
        if (
          !stored ||
          !unread?.length ||
          !source.current() ||
          disposed ||
          noticeToken(key, unread) !== token
        )
          return;
        const remaining = { ...stored.unseen };
        delete remaining[key];
        await storeAssignments(stored, remaining);
        if (!disposed && source.current()) await setPending(stored.identities[key] ?? []);
        logWorkbench("info", `[assignment reminder] notice displayed: count=${unread.length}`);
      });
    },
    async opened(manualRefreshStartedAt?: number) {
      // Read the saved notice without waiting on a new ZenTao request.
      if (manualRefreshStartedAt !== undefined) await check(true, manualRefreshStartedAt);
      else void checkOnForeground();
      return pendingNotice();
    },
    async foregrounded() {
      const notice = await pendingNotice();
      const check = checkOnForeground();
      if (notice || !check) return notice;
      await check;
      return pendingNotice();
    },
    async request(...args: Parameters<PanelSession["request"]>): Promise<PanelEvent[]> {
      const [input] = args;
      const type = input && typeof input === "object" && "type" in input ? input.type : undefined;
      if (type === "desktop/snapshot") return panel.request(...args);
      if (type === "desktop/ack-assignments") {
        await reminders.acknowledge((input as { token?: unknown }).token);
        return [];
      }
      if (type === "desktop/panel-foreground") {
        const notice = await reminders.foregrounded();
        return notice ? [{ type: "notification", level: "info", ...notice }] : [];
      }
      const refreshStartedAt = type === "workbench/refresh" ? Date.now() : undefined;
      const events = await panel.request(...args);
      if (type === "webview/ready" || type === "workbench/refresh") {
        const notice = await reminders.opened(refreshStartedAt);
        if (notice) events.push({ type: "notification", level: "info", ...notice });
      }
      if (
        type === "connection/save" ||
        type === "connection/retry" ||
        type === "connection/sign-out"
      )
        reminders.connectionChanged();
      return events;
    },
    async dispose() {
      disposed = true;
      clearTimeout(assignmentTimer);
      clearInterval(listTimer);
      await running;
      await writes;
    },
  };
  return reminders;
}
