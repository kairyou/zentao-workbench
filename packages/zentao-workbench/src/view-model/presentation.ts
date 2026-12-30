import {
  bugResolutionLabel,
  bugSeverityLabel,
  bugTypeLabel,
  storySourceLabel,
  storyStageLabel,
  taskTypeLabel,
  workItemPriorityLabel,
  workItemStatusLabel,
} from "@zentao-workbench/client/work-item-status";
import type {
  WorkItemCommentView,
  WorkItemKind,
  WorkItemListItem,
} from "@zentao-workbench/protocol";

export function itemStatusLabel(item: WorkItemListItem): string {
  return workItemStatusLabel(item.kind, item.statusKey, item.status);
}

export type BadgeTone = "danger" | "warning" | "info" | "neutral";

export function formatPriority(priority: string | undefined): string | undefined {
  if (!priority) return undefined;
  return workItemPriorityLabel(priority) || undefined;
}

export function priorityTone(priority: string | undefined): BadgeTone {
  const key = priority?.trim().replace(/^P/i, "");
  if (key === "1") return "danger";
  if (key === "2") return "warning";
  if (key === "3") return "info";
  return "neutral";
}

export function formatSeverity(severity: string | undefined): string | undefined {
  if (!severity) return undefined;
  const label = bugSeverityLabel(severity);
  return label || undefined;
}

export function severityTone(severity: string | undefined): BadgeTone {
  const key = severity?.trim();
  if (key === "1") return "danger";
  if (key === "2") return "warning";
  return "neutral";
}

export function formatItemType(
  kind: WorkItemKind,
  type: string | undefined,
  label?: string,
): string | undefined {
  if (!type?.trim()) return label?.trim() || undefined;
  if (kind === "bug") return bugTypeLabel(type, label);
  if (kind === "task") return taskTypeLabel(type, label);
  return type.trim();
}

export function formatResolution(resolution: string | undefined): string | undefined {
  if (!resolution?.trim()) return undefined;
  return bugResolutionLabel(resolution);
}

export function formatStorySource(source: string | undefined): string | undefined {
  if (!source?.trim()) return undefined;
  return storySourceLabel(source);
}

export function formatPersonWithDate(name?: string, date?: string): string | undefined {
  const actor = name?.trim();
  const shortDate = date?.trim().slice(0, 10);
  if (actor && shortDate) return `${actor} (${shortDate})`;
  return actor || shortDate || undefined;
}

export function formatFileSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

export function hasHistoryHeading(comment: WorkItemCommentView): boolean {
  const firstText = comment.blocks?.length ? (comment.blocks[0]?.content ?? "") : comment.content;
  const date = comment.date?.trim();
  const actor = comment.actor.trim();
  if (!date || !actor) return false;
  const text = firstText.trimStart();
  if (!text.startsWith(date)) return false;
  // Match the server's complete history heading, not dates mentioned in a note.
  const remainder = text.slice(date.length).replace(/^[\s,\uFF0C]+/, "");
  if (!remainder.startsWith("由 ")) return false;
  const action = remainder.slice(2).trimStart();
  return action.startsWith(actor) && /^\s+\S/.test(action.slice(actor.length));
}
export function itemStageLabel(item: WorkItemListItem): string {
  return storyStageLabel(item.stageKey ?? item.stage ?? "", item.stage);
}

export function formatHours(value: number | undefined): string {
  return value === undefined ? "-" : `${Number(value.toFixed(1))} h`;
}

function shortHours(value: number): string {
  return String(Number(value.toFixed(1)));
}

/** Compact task work-hour summary for list cards; omitted when no hours are recorded or estimated. */
export function formatTaskHoursSummary(
  item: Pick<WorkItemListItem, "kind" | "estimateHours" | "consumedHours" | "remainingHours">,
): { label: string; title: string } | undefined {
  if (item.kind !== "task") return undefined;
  const estimate = item.estimateHours;
  const consumed = item.consumedHours;
  const remaining = item.remainingHours;
  const hasEstimate = estimate !== undefined && estimate > 0;
  const hasConsumed = consumed !== undefined && consumed > 0;
  const hasRemaining = remaining !== undefined && remaining > 0;
  if (!hasEstimate && !hasConsumed && !hasRemaining) return undefined;

  const label = hasEstimate
    ? `工时 ${shortHours(consumed ?? 0)}/${shortHours(estimate)}h`
    : hasConsumed
      ? `已耗 ${shortHours(consumed)}h`
      : `剩余 ${shortHours(remaining as number)}h`;
  const titleParts = [
    estimate !== undefined ? `预计 ${formatHours(estimate)}` : "",
    consumed !== undefined ? `已消耗 ${formatHours(consumed)}` : "",
    remaining !== undefined ? `剩余 ${formatHours(remaining)}` : "",
  ].filter(Boolean);
  return { label, title: titleParts.join(" · ") };
}

export function localToday(): string {
  return localDateTime().slice(0, 10);
}

export function localDateTime(): string {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60_000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * How the top bar presents cached data. While fresh data is loading it only says it is syncing;
 * the cache badge is reserved for offline or a failed refresh, so it does not flash on every
 * tab switch or detail open. Cached data with nothing in flight shows only its update time.
 */
export function cachePresentation({
  cached,
  offline,
  loading,
  refreshing,
  failed,
}: {
  cached: boolean;
  offline: boolean;
  /** A foreground load the user is waiting for, such as connecting or a first list load. */
  loading: boolean;
  /** A quiet background refresh; it is only worth mentioning while cached data is shown. */
  refreshing: boolean;
  failed: boolean;
}): { badge: boolean; syncing: boolean } {
  if (offline) return { badge: true, syncing: false };
  if (!cached) return { badge: false, syncing: loading };
  const inFlight = loading || refreshing;
  return { badge: !inFlight && failed, syncing: inFlight };
}

export function formatUpdatedAt(value: string | undefined): string {
  return value
    ? `更新于 ${new Date(value).toLocaleString(undefined, {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })}`
    : "尚未刷新";
}
