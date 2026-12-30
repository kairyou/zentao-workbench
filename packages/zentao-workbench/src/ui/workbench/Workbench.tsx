import { workItemStatusOptions } from "@zentao-workbench/client/work-item-status";
import type {
  ExtensionViewState,
  WorkItemDetailView,
  WorkItemKind,
  WorkItemListItem,
} from "@zentao-workbench/protocol";
import {
  defaultWorkStatuses,
  navigationWorkItems,
  personalTabLoading,
  visibleWorkItems,
} from "@zentao-workbench/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FilterIcon, SearchIcon } from "tdesign-icons-react";
import { Button, Input, Loading, Popup, Select, Skeleton, Tag, Tooltip } from "tdesign-react";
import { PRIORITY_OPTIONS, SEVERITY_OPTIONS } from "../../view-model/options";
import { cachePresentation, formatPriority, formatSeverity } from "../../view-model/presentation";
import {
  DUE_OPTIONS,
  DUE_PREFIX,
  type DueFilter,
  type PersonalSort,
  useWorkbenchFilters,
} from "../../view-model/useWorkbenchFilters";
import type { ActionDrafts } from "./action-drafts";
import { useWorkbenchBridge } from "./bridge";
import { Detail } from "./Detail";
import { ErrorBanner } from "./ErrorBanner";
import { ProjectBrowser, type ProjectDisplayState } from "./ProjectBrowser";
import { ViewSwitcher } from "./ViewSwitcher";
import { WorkbenchMemberScope, WorkbenchNavBar } from "./WorkbenchNavBar";
import { WorkItemCard } from "./WorkItemCard";

// Input forwards DOM attributes; Select itself does not forward aria-label.
const STATUS_FILTER_INPUT = { name: "work-item-status", "aria-label": "工作项状态" };
const SINGLE_LINE_TAGS = { excessTagsDisplayType: "scroll" as const };
const PERSONAL_LIST_PAGE_SIZE = 50;
const selectInput = (label: string, id: string) => ({ name: id, id, "aria-label": label });

function previewDetailFromItem(item: WorkItemListItem): WorkItemDetailView {
  return {
    ...item,
    description: "",
    images: [],
    comments: [],
    availableActions: [],
  };
}

export function Workbench({
  state,
  drafts,
}: {
  state: ExtensionViewState;
  drafts: ActionDrafts;
}): React.JSX.Element {
  const { postMessage, subscribe, scrollContainer } = useWorkbenchBridge();
  const { workbench } = state;
  const projectDisplays = useRef(new Map<string, ProjectDisplayState>());
  const [opening, setOpening] = useState<{
    item: WorkItemListItem;
    fromState: ExtensionViewState;
    projectContext?: string;
  }>();
  const { memberView } = workbench;
  const kind = workbench.activeKind;
  const browse = workbench.browse?.[kind];
  const statuses = browse?.statuses ?? defaultWorkStatuses(kind);
  const statusOptions = workItemStatusOptions(
    kind,
    visibleWorkItems(workbench, kind).map((item) => ({
      status: item.statusKey,
      statusLabel: item.status,
    })),
  );
  const storiesLoaded = workbench.browse?.story?.loaded ?? workbench.storiesLoaded;
  const storiesLoading = workbench.browse?.story?.loading ?? workbench.storiesLoading;
  const listError = browse?.error ?? (kind === "story" ? workbench.storiesError : undefined);
  const updatedAt = browse?.updatedAt ?? (!memberView ? workbench.lastUpdatedAt : undefined);
  const scrollPositions = useRef(new Map<string, number>());
  const activeOpening =
    opening && !workbench.selected && (state === opening.fromState || workbench.loading)
      ? opening
      : undefined;
  useEffect(() => {
    if (!opening) return;
    if (workbench.selected || (state !== opening.fromState && !workbench.loading)) {
      setOpening(undefined);
    }
  }, [opening, state, workbench.loading, workbench.selected]);
  useEffect(() => {
    if (!opening) return;
    return subscribe((message) => {
      if (message.type === "notification" && message.level === "error") setOpening(undefined);
    });
  }, [opening, subscribe]);
  const selectItem = (item: WorkItemListItem, projectContext?: string) => {
    if (workbench.submitting) return;
    setOpening({ item, fromState: state, projectContext });
    postMessage({ type: "workbench/select-item", kind: item.kind, id: item.id });
  };
  const activeDetail =
    workbench.selected ?? (activeOpening ? previewDetailFromItem(activeOpening.item) : undefined);
  const selectedKey = activeDetail
    ? `${activeDetail.kind}:${activeDetail.id}`
    : workbench.viewMode === "project"
      ? `project:${workbench.projectBrowse?.programIds.join(",")}:${workbench.projectBrowse?.projectIds.join(",")}:${workbench.projectBrowse?.executionStatuses.join(",")}:${workbench.projectBrowse?.scopeIds?.join(",") ?? "all"}`
      : `list:${memberView?.member.id ?? "self"}:${kind}:${statuses.join(",")}`;
  useLayoutEffect(() => {
    const scrollElement = scrollContainer ?? document.documentElement;
    const scrollTarget = scrollContainer ?? window;
    scrollElement.scrollTop = scrollPositions.current.get(selectedKey) ?? 0;
    const remember = () => scrollPositions.current.set(selectedKey, scrollElement.scrollTop);
    scrollTarget.addEventListener("scroll", remember);
    return () => scrollTarget.removeEventListener("scroll", remember);
  }, [selectedKey, scrollContainer]);
  const listLoading = browse?.loading ?? (kind === "story" ? storiesLoading : workbench.loading);
  // The visible list comes from this tab's browse entry when it exists, else the personal lists.
  const cache = cachePresentation({
    cached: browse ? Boolean(browse.cached) : kind !== "story" && workbench.cached,
    offline: Boolean(state.connection.offline),
    loading: state.connection.status === "connecting" || Boolean(listLoading),
    refreshing: Boolean(browse ? browse.refreshing : workbench.refreshing),
    failed:
      state.connection.status === "connection-error" ||
      Boolean(browse ? browse.error : workbench.error),
  });
  const {
    items,
    source,
    filter,
    search,
    sort,
    priorities,
    severities,
    storyFilters,
    storyFilterGroups,
    setFilter,
    setSearch,
    setSort,
    setPriorities,
    setSeverities,
    setStoryFilter,
  } = useWorkbenchFilters(
    workbench.viewMode === "project" ? { ...workbench, viewMode: "personal" } : workbench,
  );
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [shown, setShown] = useState(PERSONAL_LIST_PAGE_SIZE);
  const listScopeKey = [
    memberView?.member.id ?? "self",
    kind,
    statuses.join(","),
    filter,
    search,
    sort,
    priorities.join(","),
    severities.join(","),
    JSON.stringify(storyFilters),
  ].join("|");
  const lastListScope = useRef(listScopeKey);
  if (lastListScope.current !== listScopeKey) {
    lastListScope.current = listScopeKey;
    if (shown !== PERSONAL_LIST_PAGE_SIZE) setShown(PERSONAL_LIST_PAGE_SIZE);
  }
  const visibleItems = items.slice(0, shown);
  const personalFilterCount =
    Number(sort !== "default") +
    Number(priorities.length > 0) +
    Number(kind === "bug" && severities.length > 0);
  const hasListData =
    browse?.loaded ??
    (kind === "story"
      ? Boolean(storiesLoaded)
      : Boolean(workbench.cached || workbench.lastUpdatedAt || source.length));
  if (activeDetail) {
    const isPreview = !workbench.selected;
    const detailItems = navigationWorkItems(workbench, activeDetail.kind);
    const detailIndex = detailItems.findIndex((item) => item.id === activeDetail.id);
    return (
      <Detail
        key={`${activeDetail.kind}:${activeDetail.id}`}
        detail={activeDetail}
        preview={isPreview}
        onBack={() => {
          setOpening(undefined);
          postMessage({ type: "workbench/clear-selection" });
        }}
        drafts={drafts}
        requestedAction={workbench.requestedAction}
        connectionReady={state.connection.status === "ready" && !state.connection.offline}
        viewingMember={workbench.viewMode === "project" ? undefined : memberView?.member}
        commitMessageEnabled={Boolean(workbench.commitMessageEnabled)}
        generatingCommit={Boolean(workbench.generatingCommit)}
        submitting={workbench.submitting}
        loading={isPreview || workbench.loading}
        connectionOffline={Boolean(state.connection.offline)}
        updatedAt={updatedAt}
        connecting={state.connection.status === "connecting"}
        assignees={workbench.assignees}
        resolveBuilds={workbench.resolveBuilds}
        openByIdKind={state.lastOpenedKind ?? activeDetail.kind}
        error={workbench.detailError}
        actionError={
          workbench.actionError?.kind === activeDetail.kind &&
          workbench.actionError.id === activeDetail.id
            ? workbench.actionError
            : undefined
        }
        canPrevious={detailIndex > 0}
        canNext={detailIndex >= 0 && detailIndex < detailItems.length - 1}
        position={detailIndex >= 0 ? `${detailIndex + 1} / ${detailItems.length}` : ""}
        projectContext={
          activeOpening?.projectContext ??
          (workbench.viewMode === "project" && activeDetail.kind === "task"
            ? (() => {
                const task = workbench.projectBrowse?.tasks.find(
                  (item) => item.id === activeDetail.id,
                );
                return task
                  ? [task.projectName, task.executionName ?? "项目任务"].join(" / ")
                  : undefined;
              })()
            : undefined)
        }
      />
    );
  }

  if (workbench.viewMode === "project")
    return (
      <ProjectBrowser state={state} displays={projectDisplays.current} onSelectItem={selectItem} />
    );

  return (
    <main className="workbench-shell">
      <div className="workbench-sticky-top">
        <WorkbenchNavBar
          title="工作台"
          switcher={<ViewSwitcher mode="personal" />}
          kind={state.lastOpenedKind ?? "task"}
          disabled={workbench.loading || workbench.submitting}
          cached={cache.badge}
          offline={Boolean(state.connection.offline)}
          updatedAt={updatedAt}
        />
        <WorkbenchMemberScope
          member={memberView?.member}
          selfName={state.connection.userDisplayName || state.connection.profile.account}
          disabled={workbench.loading || workbench.submitting}
          updatedAt={updatedAt}
          syncing={cache.syncing}
        />
        <nav className="kind-tabs" aria-label="工作项类型">
          {(["task", "bug", "story"] as const).map((tabKind) => (
            <KindTab
              key={tabKind}
              kind={tabKind}
              active={kind === tabKind}
              count={
                workbench.browse?.[tabKind]?.loaded
                  ? navigationWorkItems(workbench, tabKind).length
                  : !workbench.browse && !memberView && (tabKind !== "story" || storiesLoaded)
                    ? navigationWorkItems(workbench, tabKind).length
                    : undefined
              }
              loading={personalTabLoading(workbench, tabKind)}
            />
          ))}
        </nav>
      </div>
      <div className="workbench-content">
        {workbench.error || listError ? (
          <ErrorBanner
            retryDisabled={Boolean(listLoading)}
            onRetry={() => postMessage({ type: "workbench/refresh" })}
          >
            {/* 缓存和更新时间由顶栏标签说明; 没标缓存但列表里有旧数据时, 这里补一句. */}
            {!cache.badge && hasListData ? "刷新失败, 当前展示上次数据. " : ""}
            {workbench.error ?? listError}
          </ErrorBanner>
        ) : null}
        <div
          className={kind === "story" ? "workbench-controls story-controls" : "workbench-controls"}
        >
          <div className="toolbar story-toolbar">
            <Input
              value={search}
              clearable
              prefixIcon={<SearchIcon />}
              placeholder="搜索 ID / 标题 / 负责人"
              onChange={setSearch}
            />
          </div>
          <div className="native-filters">
            <div className="status-filter">
              <Select
                multiple
                clearable
                filterable
                minCollapsedNum={1}
                tagInputProps={SINGLE_LINE_TAGS}
                collapsedItems={({ collapsedSelectedItems, count }) => {
                  if (count <= 0) return null;
                  const labels = collapsedSelectedItems
                    .map((item) =>
                      typeof item === "object" && item !== null && "label" in item
                        ? String(item.label ?? "")
                        : "",
                    )
                    .filter(Boolean);
                  return (
                    <Tooltip content={labels.join(", ")}>
                      <Tag size="small">+{count}</Tag>
                    </Tooltip>
                  );
                }}
                filter={(query, option) =>
                  `${option.label ?? ""} ${"value" in option ? option.value : ""}`
                    .toLowerCase()
                    .includes(query.trim().toLowerCase())
                }
                inputProps={STATUS_FILTER_INPUT}
                placeholder={kind === "story" ? "全部状态" : "全部状态和截止日期"}
                disabled={!browse || browse.loading}
                value={
                  kind === "story" || filter === "all"
                    ? statuses
                    : [...statuses, DUE_PREFIX + filter]
                }
                options={
                  kind === "story"
                    ? statusOptions
                    : [
                        { group: "状态", children: statusOptions },
                        {
                          group: "截止日期 (单选)",
                          children: DUE_OPTIONS.map((option) => ({
                            value: DUE_PREFIX + option.value,
                            label: option.label,
                            content: option.content ?? option.label,
                          })),
                        },
                      ]
                }
                onChange={(value) => {
                  const values = Array.isArray(value) ? value.map(String) : [];
                  const due = values.filter((item) => item.startsWith(DUE_PREFIX));
                  // Single choice within the group: a newly picked deadline replaces the previous one.
                  const picked = due.find((item) => item !== DUE_PREFIX + filter) ?? due[0];
                  setFilter(picked ? (picked.slice(DUE_PREFIX.length) as DueFilter) : "all");
                  const next = values.filter((item) => !item.startsWith(DUE_PREFIX));
                  // Only a status change needs the Host to query again.
                  if (next.join("\n") !== statuses.join("\n"))
                    postMessage({ type: "workbench/select-statuses", statuses: next });
                }}
              />
            </div>
            <Popup
              trigger="click"
              placement="bottom-right"
              visible={filtersOpen}
              onVisibleChange={setFiltersOpen}
              content={
                <div
                  className="project-filter-popup"
                  role="dialog"
                  aria-label="排序与筛选"
                  onKeyDownCapture={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setFiltersOpen(false);
                      document.getElementById("personal-filters-trigger")?.focus();
                    }
                  }}
                >
                  <label htmlFor="personal-sort">排序</label>
                  <Select
                    value={sort}
                    inputProps={selectInput("排序", "personal-sort")}
                    options={[
                      { value: "default", label: "默认排序" },
                      ...(kind !== "story" ? [{ value: "deadline", label: "截止日期最近" }] : []),
                      { value: "priority", label: "优先级最高" },
                      ...(kind === "bug" ? [{ value: "severity", label: "严重程度最高" }] : []),
                    ]}
                    onChange={(value) => setSort((value as PersonalSort) ?? "default")}
                  />
                  <label htmlFor="personal-priority">优先级</label>
                  <Select
                    multiple
                    clearable
                    minCollapsedNum={2}
                    value={priorities}
                    placeholder="全部优先级"
                    options={PRIORITY_OPTIONS}
                    inputProps={selectInput("优先级", "personal-priority")}
                    onChange={(value) =>
                      setPriorities(Array.isArray(value) ? value.map(String) : [])
                    }
                  />
                  {kind === "bug" ? (
                    <>
                      <label htmlFor="personal-severity">严重程度</label>
                      <Select
                        multiple
                        clearable
                        minCollapsedNum={2}
                        value={severities}
                        placeholder="全部严重程度"
                        options={SEVERITY_OPTIONS}
                        inputProps={selectInput("严重程度", "personal-severity")}
                        onChange={(value) =>
                          setSeverities(Array.isArray(value) ? value.map(String) : [])
                        }
                      />
                    </>
                  ) : null}
                </div>
              }
            >
              <Button
                size="small"
                variant="outline"
                icon={<FilterIcon />}
                aria-expanded={filtersOpen}
                id="personal-filters-trigger"
              >
                筛选{personalFilterCount ? ` ${personalFilterCount}` : ""}
              </Button>
            </Popup>
          </div>
          {personalFilterCount > 0 ? (
            <div className="project-filter-tags">
              {sort !== "default" ? (
                <Tag closable onClose={() => setSort("default")}>
                  {sort === "deadline"
                    ? "按截止排序"
                    : sort === "priority"
                      ? "按优先级排序"
                      : "按严重程度排序"}
                </Tag>
              ) : null}
              {priorities.length ? (
                <Tag closable onClose={() => setPriorities([])}>
                  优先级: {priorities.map((v) => formatPriority(v) ?? v).join(", ")}
                </Tag>
              ) : null}
              {kind === "bug" && severities.length ? (
                <Tag closable onClose={() => setSeverities([])}>
                  严重程度: {severities.map((v) => formatSeverity(v) ?? v).join(", ")}
                </Tag>
              ) : null}
            </div>
          ) : null}
          {browse?.notice ? <p className="browse-hint muted">{browse.notice}</p> : null}
          {kind === "story" && storyFilterGroups.some((group) => group.options.length > 1) ? (
            <div className="story-filters">
              {storyFilterGroups
                .filter((group) => group.options.length > 1)
                .map((group) => (
                  <Select
                    key={group.key}
                    clearable
                    placeholder={`全部${group.name}`}
                    aria-label={`筛选${group.name}`}
                    value={storyFilters[group.key]}
                    options={group.options}
                    onChange={(value) => setStoryFilter(group.key, String(value ?? ""))}
                  />
                ))}
            </div>
          ) : null}
        </div>
        <section className="item-list" aria-busy={cache.syncing}>
          {listLoading && !hasListData ? <Skeleton animation="none" theme="paragraph" /> : null}
          {!listLoading && !listError && items.length === 0 && hasListData ? (
            <div className="empty-state">
              <span>没有符合条件的工作项</span>
              {search || priorities.length || (kind === "bug" && severities.length) ? (
                <Button
                  variant="text"
                  size="small"
                  onClick={() => {
                    setSearch("");
                    setPriorities([]);
                    if (kind === "bug") setSeverities([]);
                  }}
                >
                  {search && !priorities.length && !(kind === "bug" && severities.length)
                    ? "清空搜索"
                    : "清空筛选"}
                </Button>
              ) : null}
            </div>
          ) : null}
          {visibleItems.map((item) => (
            <WorkItemCard
              key={`${item.kind}-${item.id}`}
              item={item}
              onSelect={selectItem}
              viewing={
                workbench.memberView?.member ?? {
                  account: state.connection.profile.account,
                  displayName: state.connection.userDisplayName || state.connection.profile.account,
                }
              }
            />
          ))}
          {items.length > shown ? (
            <Button
              block
              variant="text"
              onClick={() => setShown((current) => current + PERSONAL_LIST_PAGE_SIZE)}
            >
              显示更多 ({items.length - shown})
            </Button>
          ) : null}
          {browse?.historyLimited && hasListData && !listLoading ? (
            <p className="browse-hint muted history-limit">
              创建, 完成, 关闭等历史只加载了最近的部分
              <Button
                variant="text"
                size="small"
                theme="primary"
                disabled={browse.refreshing}
                onClick={() => postMessage({ type: "workbench/load-all-history", kind })}
              >
                加载全部
              </Button>
            </p>
          ) : null}
        </section>
      </div>
    </main>
  );
}

function KindTab({
  kind,
  active,
  count,
  loading,
}: {
  kind: WorkItemKind;
  active: boolean;
  count?: number;
  loading?: boolean;
}): React.JSX.Element {
  const { postMessage } = useWorkbenchBridge();
  return (
    <button
      type="button"
      className={active ? "kind-tab active" : "kind-tab"}
      aria-busy={Boolean(loading)}
      onClick={() => {
        if (!active) postMessage({ type: "workbench/select-kind", kind });
      }}
    >
      {kind === "story" ? "需求" : kind === "task" ? "任务" : "Bug"}
      {loading ? <Loading size="small" /> : count !== undefined ? <span>{count}</span> : null}
    </button>
  );
}
