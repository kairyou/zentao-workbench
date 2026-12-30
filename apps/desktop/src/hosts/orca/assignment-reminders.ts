import { startAssignmentReminders } from "../../assignment-reminders";
import { logWorkbench } from "../../logging";
import type { PanelSession } from "../../panel-session";
import { ORCA_ASSIGNMENTS_CHANGED } from "./assignment-events";

export interface AssignmentHost {
  call(method: "storage.get", params: { key: string }): Promise<{ value: unknown }>;
  call(method: "storage.set", params: { key: string; value: unknown }): Promise<unknown>;
  call(
    method: "notifications.show",
    params: { title: string; body: string },
  ): Promise<{ delivered: boolean }>;
  call(
    method: "statusBar.update",
    params: {
      id: string;
      visible: boolean;
      text: string;
      tooltip: string;
      tone: "accent" | "neutral";
    },
  ): Promise<unknown>;
}

export function orcaAssignmentReminders(
  panel: PanelSession,
  host: AssignmentHost,
  panels: { post(event: string, payload: unknown): void },
) {
  return startAssignmentReminders(panel, {
    storage: {
      read: async (key) => (await host.call("storage.get", { key })).value,
      write: (key, value) => host.call("storage.set", { key, value }),
    },
    async notify({ title, body }) {
      try {
        panels.post(ORCA_ASSIGNMENTS_CHANGED, {});
      } catch {
        logWorkbench("error", "[assignment reminder] panel push failed");
      }
      return (await host.call("notifications.show", { title, body })).delivered;
    },
    async updatePending({ tasks, bugs, newTasks, newBugs }) {
      const count = tasks + bugs;
      const unread = newTasks + newBugs;
      const summary = [newTasks ? `${newTasks} 个任务` : "", newBugs ? `${newBugs} 个 Bug` : ""]
        .filter(Boolean)
        .join(", ");
      await host.call("statusBar.update", {
        id: "assignments",
        visible: count > 0,
        text: unread ? `禅道 ${count} · 新 ${unread}` : `禅道 ${count}`,
        tone: unread ? "accent" : "neutral",
        tooltip: `${unread ? `新分配: ${summary}. ` : ""}待处理: ${tasks} 个任务, ${bugs} 个 Bug. 点击打开禅道工作台.`,
      });
    },
  });
}
