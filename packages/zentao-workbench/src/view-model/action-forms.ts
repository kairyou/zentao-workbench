import type {
  ActionFormData,
  WorkItemAction,
  WorkItemDetailView,
} from "@zentao-workbench/protocol";
import { localDateTime } from "./presentation";

export function taskActionTimes(
  action: WorkItemAction | undefined,
  detail: Pick<WorkItemDetailView, "startDate" | "realStarted">,
  saved?: ActionFormData,
) {
  const now = localDateTime();
  const finish =
    saved?.finishDate && saved.finishTime ? `${saved.finishDate} ${saved.finishTime}` : now;
  const actual = detail.realStarted?.trim();
  let start = detail.startDate ? detail.startDate.slice(0, 10) + now.slice(10) : now;
  if (action === "finish-task") {
    // A planned date is not evidence of when the task actually started.
    start = finish < now ? finish : now;
    if (actual && !actual.startsWith("0000-00-00")) {
      start = actual.length === 16 ? `${actual}:00` : actual;
    }
  }
  if (saved?.startDate && saved.startTime) start = `${saved.startDate} ${saved.startTime}`;
  return { start, finish };
}

const DIRECT_ACTIONS = new Set<WorkItemAction>([
  "pause-task",
  "resume-task",
  "activate-bug",
  "confirm-bug",
]);

/** Actions without form fields still go through the host's lifecycle confirmation. */
export function isDirectAction(action: WorkItemAction): boolean {
  return DIRECT_ACTIONS.has(action);
}

export function remainingAfterEffort(remaining: number, consumed: number): number {
  return Math.max(Math.round((remaining - consumed) * 10) / 10, 0);
}

/** A confirmed lifecycle outcome, not merely a missing permission or action. */
export function isActionCompleted(
  detail: Pick<WorkItemDetailView, "kind" | "statusKey">,
  action: WorkItemAction,
): boolean {
  if (detail.kind === "bug") {
    if (action === "resolve-bug") return ["resolved", "closed"].includes(detail.statusKey);
    if (action === "close-bug") return detail.statusKey === "closed";
  }
  if (detail.kind === "task") {
    if (action === "start-task")
      return ["doing", "pause", "paused", "done", "closed"].includes(detail.statusKey);
    if (action === "finish-task") return ["done", "closed"].includes(detail.statusKey);
  }
  return false;
}
