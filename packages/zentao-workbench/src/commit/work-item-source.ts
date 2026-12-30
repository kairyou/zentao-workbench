import type { CommitWorkItem } from "./prompt";

/** Where the work item of a generated commit title came from. */
export type WorkItemSource = "detail" | "input" | "branch" | "picked";

export const WORK_ITEM_SOURCE_LABELS: Record<WorkItemSource, string> = {
  detail: "来自详情",
  input: "来自输入框",
  branch: "来自分支名",
  picked: "已选择",
};

/** A task or Bug the user may link a commit to, from the ZenTao side's cached lists. */
export interface CommitWorkItemCandidate extends CommitWorkItem {
  title: string;
  /** Display status, as ZenTao names it. */
  status: string;
  statusKey: string;
  terminal: boolean;
}

/** The ZenTao side of commit linking. Absent or `undefined` when ZenTao is off or not set up. */
export interface CommitWorkItemSource {
  candidates(): Promise<
    | {
        items: CommitWorkItemCandidate[];
        /** The item last picked, started, generated from or copied, within 12 hours. */
        current?: CommitWorkItem;
        /** Up to three items used within seven days, newest first; listed before the rest. */
        recent?: CommitWorkItem[];
        /** Some lists are not cached yet and are loading in the background. */
        incomplete: boolean;
      }
    | undefined
  >;
  /** Records an item the user picked as the current work item. */
  remember(item: CommitWorkItem): Promise<void>;
}

function workItems(matches: Iterable<RegExpMatchArray>): Map<string, CommitWorkItem> {
  const found = new Map<string, CommitWorkItem>();
  for (const match of matches) {
    const kind = match[1]?.toLowerCase();
    const id = Number(match[2]);
    if ((kind !== "task" && kind !== "bug") || !Number.isSafeInteger(id) || id <= 0) continue;
    found.set(`${kind}#${id}`, { kind, id });
  }
  return found;
}

export function workItemsFromInput(text: string): CommitWorkItem[] {
  return [...workItems(text.matchAll(/(?<![\w#])(task|bug)#(\d{1,9})(?!\w)/gi)).values()];
}

/** A single `task#ID` or `bug#ID` the user already typed into the commit input. */
export function workItemFromInput(text: string): CommitWorkItem | undefined {
  const items = workItemsFromInput(text);
  return items.length === 1 ? items[0] : undefined;
}

/**
 * A work item named by the branch, such as `bug-123`, `fix/bug-123-login`,
 * `task/456`, `task#456` or `feature/TASK_456`. The prefix must start a
 * segment, so `debug-12` or `release-2024` never match.
 */
export function workItemFromBranch(name: string | undefined): CommitWorkItem | undefined {
  if (!name) return undefined;
  const items = workItems(name.matchAll(/(?:^|[/_.-])(task|bug)[-_#/]?(\d{1,9})(?=$|[/_.-])/gi));
  return items.size === 1 ? items.values().next().value : undefined;
}

/** The input holds nothing but a reference, so replacing it loses nothing. */
export function isOnlyReference(text: string): boolean {
  return /^(task|bug)#\d{1,9}$/i.test(text.trim());
}

/**
 * An item the user named explicitly: in the commit input, then in the branch
 * name. Anything else is the user's choice in the picker; nothing is guessed.
 */
export function explicitWorkItem(
  input: string,
  branch: string | undefined,
): { item: CommitWorkItem; source: WorkItemSource } | undefined {
  const typed = workItemFromInput(input);
  if (typed) return { item: typed, source: "input" };
  const named = workItemFromBranch(branch);
  return named ? { item: named, source: "branch" } : undefined;
}

export type CandidateGroup = "recent" | "active" | "pending" | "done";

export const CANDIDATE_GROUP_LABELS: Record<CandidateGroup, string> = {
  recent: "最近",
  active: "进行中 / 激活",
  pending: "其他未完成",
  done: "已完成 / 已解决 / 已关闭",
};

const GROUP_ORDER: readonly CandidateGroup[] = ["recent", "active", "pending", "done"];
/** Finished items are many and rarely picked; the newest are enough, and an ID can be typed. */
const DONE_LIMIT = 100;

function groupOf(item: CommitWorkItemCandidate): Exclude<CandidateGroup, "recent"> {
  if (item.terminal || (item.kind === "bug" && item.statusKey === "resolved")) return "done";
  if (item.kind === "task" ? item.statusKey === "doing" : item.statusKey === "active")
    return "active";
  return "pending";
}

export const sameItem = (a: CommitWorkItem, b: CommitWorkItem) =>
  a.kind === b.kind && a.id === b.id;

/**
 * Candidates in picker order: recently used items (newest use first), then work
 * in progress, other unfinished work and finished work, newest first within each group.
 * `preselect` is the current item, else the only item in progress, else none.
 */
export function arrangeCandidates(
  items: readonly CommitWorkItemCandidate[],
  current?: CommitWorkItem,
  recent: readonly CommitWorkItem[] = [],
): {
  groups: Array<{ group: CandidateGroup; items: CommitWorkItemCandidate[] }>;
  preselect?: CommitWorkItemCandidate;
} {
  const buckets = new Map<CandidateGroup, CommitWorkItemCandidate[]>(
    GROUP_ORDER.map((group) => [group, []]),
  );
  const used = [...(current ? [current] : []), ...recent].filter(
    (item, index, all) => all.findIndex((other) => sameItem(other, item)) === index,
  );
  for (const item of [...items].sort((a, b) => b.id - a.id || a.kind.localeCompare(b.kind)))
    if (!used.some((entry) => sameItem(entry, item))) buckets.get(groupOf(item))?.push(item);
  // Recent items keep the order of use; one outside the cached lists (typed by ID) is still offered.
  buckets.set(
    "recent",
    used.map(
      (entry) =>
        items.find((item) => sameItem(item, entry)) ?? {
          ...entry,
          title: "",
          status: "",
          statusKey: "",
          terminal: false,
        },
    ),
  );
  buckets.set("done", buckets.get("done")?.slice(0, DONE_LIMIT) ?? []);
  const groups = GROUP_ORDER.map((group) => ({ group, items: buckets.get(group) ?? [] })).filter(
    (entry) => entry.items.length,
  );
  const active = buckets.get("active") ?? [];
  return {
    groups,
    // Only a fresh current item is preselected; older recent items are just listed first.
    preselect: current ? buckets.get("recent")?.[0] : active.length === 1 ? active[0] : undefined,
  };
}

/** A reference typed into the picker's filter, for an item missing from the cached lists. */
export function typedReference(value: string): CommitWorkItem | undefined {
  const match = /^\s*(task|bug)#(\d{1,9})\s*$/i.exec(value);
  const id = Number(match?.[2]);
  const kind = match?.[1]?.toLowerCase();
  return (kind === "task" || kind === "bug") && Number.isSafeInteger(id) && id > 0
    ? { kind, id }
    : undefined;
}

/**
 * The reference being typed before the cursor in the commit input: `#`,
 * `#12`, `bug#` or `task#45`, starting the text or after a space or bracket.
 * `kind` narrows the list when the prefix is typed.
 */
export function referenceBeforeCursor(
  text: string,
): { start: number; kind?: CommitWorkItem["kind"] } | undefined {
  const match = /(?:^|[\s([{])((task|bug)?#[^\s#]*)$/i.exec(text);
  if (!match?.[1]) return undefined;
  const kind = match[2]?.toLowerCase();
  return {
    start: text.length - match[1].length,
    kind: kind === "task" || kind === "bug" ? kind : undefined,
  };
}
