import type {
  DueFilter,
  WorkbenchViewState,
  WorkItemKind,
  WorkItemListItem,
} from "@zentao-workbench/protocol";
import {
  matchesDue,
  matchesWorkItemSearch,
  navigationWorkItems,
  visibleWorkItems,
  workItemRankOrder,
} from "@zentao-workbench/protocol";
import { useEffect, useMemo, useState } from "react";
import { itemStageLabel } from "./presentation";

export type PersonalSort = "default" | "deadline" | "priority" | "severity";

const STORY_FILTERS = [
  {
    key: "product",
    name: "产品",
    value: (item: WorkItemListItem) => String(item.productId || item.product || ""),
    label: (item: WorkItemListItem) => item.product || `产品 #${item.productId}`,
  },
  {
    key: "stage",
    name: "阶段",
    value: (item: WorkItemListItem) => item.stageKey ?? "",
    label: itemStageLabel,
  },
] as const;

export type { DueFilter };

// Deadline options live in the status select as a second, single-choice group.
export const DUE_PREFIX = "due:";
export const DUE_OPTIONS: Array<{ value: DueFilter; label: string; content?: string }> = [
  { value: "dated", label: "有截止日期", content: "有截止日期 (按截止排序)" },
  { value: "overdue", label: "已逾期" },
  { value: "today", label: "今天到期" },
  { value: "soon", label: "即将到期" },
  { value: "far", label: "截止较远" },
  { value: "unset", label: "无截止日期" },
];

/** Keeps list drafts local and independent of Host state updates. */
export function useWorkbenchFilters(workbench: WorkbenchViewState) {
  const kind = workbench.activeKind;
  const stories = visibleWorkItems(workbench, "story");
  const source = navigationWorkItems(workbench, kind);
  // Filter and search are view-local: keeping them here avoids a full
  // state/update round trip through the Extension Host on every keystroke.
  const [filters, setFilters] = useState<Record<WorkItemKind, DueFilter>>({
    task: "all",
    bug: "all",
    story: "all",
  });
  const [searches, setSearches] = useState<Record<WorkItemKind, string>>({
    task: "",
    bug: "",
    story: "",
  });
  const [sorts, setSorts] = useState<Record<WorkItemKind, PersonalSort>>({
    task: "default",
    bug: "default",
    story: "default",
  });
  const [prioritiesByKind, setPrioritiesByKind] = useState<Record<WorkItemKind, string[]>>({
    task: [],
    bug: [],
    story: [],
  });
  const [severities, setSeverities] = useState<string[]>([]);
  const [storyFilters, setStoryFilters] = useState({ product: "", stage: "" });
  const storyFilterGroups = useMemo(
    () =>
      STORY_FILTERS.map((group) => ({
        ...group,
        options: [
          ...new Map(
            stories
              .filter((item) => group.value(item))
              .map((item) => [
                group.value(item),
                { value: group.value(item), label: group.label(item) },
              ]),
          ).values(),
        ],
      })),
    [stories],
  );
  useEffect(() => {
    setStoryFilters((current) => {
      const next = { ...current };
      for (const group of storyFilterGroups) {
        if (
          group.options.length < 2 ||
          !group.options.some((option) => option.value === current[group.key])
        )
          next[group.key] = "";
      }
      return STORY_FILTERS.some((group) => next[group.key] !== current[group.key]) ? next : current;
    });
  }, [storyFilterGroups]);
  const filter = filters[kind];
  const search = searches[kind];
  const sort = sorts[kind];
  const priorities = prioritiesByKind[kind];
  const items = useMemo(() => {
    const matched = source.filter((item) => {
      if (
        kind === "story" &&
        storyFilterGroups.some(
          (group) =>
            group.options.length > 1 &&
            group.options.some((option) => option.value === storyFilters[group.key]) &&
            group.value(item) !== storyFilters[group.key],
        )
      )
        return false;
      if (kind !== "story" && !matchesDue(item, filter)) return false;
      if (priorities.length && (!item.priority || !priorities.includes(item.priority)))
        return false;
      if (
        kind === "bug" &&
        severities.length &&
        (!item.severity || !severities.includes(item.severity))
      )
        return false;
      return matchesWorkItemSearch(item, search);
    });
    if (sort === "deadline" || (sort === "default" && kind !== "story" && filter === "dated")) {
      return [...matched].sort(
        (a, b) => (a.deadline || "9999").localeCompare(b.deadline || "9999") || b.id - a.id,
      );
    }
    if (sort === "priority") {
      return [...matched].sort(
        (a, b) =>
          workItemRankOrder(a.priority) - workItemRankOrder(b.priority) ||
          (a.deadline || "9999").localeCompare(b.deadline || "9999") ||
          b.id - a.id,
      );
    }
    if (sort === "severity" && kind === "bug") {
      return [...matched].sort(
        (a, b) =>
          workItemRankOrder(a.severity) - workItemRankOrder(b.severity) ||
          workItemRankOrder(a.priority) - workItemRankOrder(b.priority) ||
          b.id - a.id,
      );
    }
    return matched;
  }, [filter, search, sort, priorities, severities, source, kind, storyFilters, storyFilterGroups]);

  return {
    items,
    source,
    filter,
    search,
    sort,
    priorities,
    severities,
    storyFilters,
    storyFilterGroups,
    setFilter: (value: DueFilter) => setFilters((current) => ({ ...current, [kind]: value })),
    setSearch: (value: string) => setSearches((current) => ({ ...current, [kind]: value })),
    setSort: (value: PersonalSort) => setSorts((current) => ({ ...current, [kind]: value })),
    setPriorities: (value: string[]) =>
      setPrioritiesByKind((current) => ({ ...current, [kind]: value })),
    setSeverities,
    setStoryFilter: (key: keyof typeof storyFilters, value: string) =>
      setStoryFilters((current) => ({ ...current, [key]: value })),
  };
}
