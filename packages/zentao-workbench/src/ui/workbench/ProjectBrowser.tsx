import { workItemStatusOptions } from "@zentao-workbench/client/work-item-status";
import {
  type DueFilter,
  type ExtensionViewState,
  initialProjectFilters,
  type ProjectTaskFilters,
  type ProjectWorkbench,
  projectList,
  projectListUpdatedAt,
  projectTaskScopes,
  projectWorkItems,
  type WorkItemKind,
  type WorkItemListItem,
} from "@zentao-workbench/protocol";
import { Fragment, useEffect, useState } from "react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  FilterIcon,
  RefreshIcon,
  SearchIcon,
} from "tdesign-icons-react";
import {
  Button,
  Input,
  Loading,
  Popup,
  Select,
  Skeleton,
  Tag,
  Tooltip,
  TreeSelect,
} from "tdesign-react";
import {
  executionStatusLabel,
  PRIORITY_OPTIONS,
  projectAssigneeOptions,
  projectProgramOptions,
  SEVERITY_OPTIONS,
} from "../../view-model/options";
import { formatPriority, formatSeverity } from "../../view-model/presentation";
import { DUE_OPTIONS, DUE_PREFIX } from "../../view-model/useWorkbenchFilters";
import { useWorkbenchBridge } from "./bridge";
import { ErrorBanner } from "./ErrorBanner";
import { ViewSwitcher } from "./ViewSwitcher";
import { WorkbenchNavBar } from "./WorkbenchNavBar";
import { WorkItemCard } from "./WorkItemCard";

const selectInput = (label: string, id?: string) => ({
  name: id ?? label,
  id,
  "aria-label": label,
});

export interface ProjectDisplayState {
  shown: number;
}

export function ProjectBrowser({
  state,
  displays,
  onSelectItem,
}: {
  state: ExtensionViewState;
  displays: Map<string, ProjectDisplayState>;
  onSelectItem?: (item: WorkItemListItem, projectContext?: string) => void;
}): React.JSX.Element | null {
  const project = state.workbench.projectBrowse;
  const scope = `${project?.programIds.join(",")}:${project?.projectIds.join(",")}:${project?.executionStatuses.join(",")}:${project?.scopeIds?.join(",") ?? "all"}:${project?.kind ?? "task"}`;
  if (!displays.has(scope)) displays.set(scope, { shown: 50 });
  return (
    <main className="workbench-shell project-shell">
      <div className="workbench-sticky-top">
        <WorkbenchNavBar
          title="工作台"
          switcher={<ViewSwitcher mode="project" />}
          kind={state.lastOpenedKind ?? "task"}
          disabled={state.workbench.submitting}
          cached={Boolean(project?.error && project.projectsLoaded)}
          offline={Boolean(state.connection.offline)}
          updatedAt={project && projectListUpdatedAt(project)}
          syncing={project?.loading}
        />
      </div>
      <div className="workbench-content">
        {project ? (
          <>
            <ScopePickers project={project} />
            <ProjectContent
              key={scope}
              state={state}
              display={displays.get(scope) as ProjectDisplayState}
              onSelectItem={onSelectItem}
            />
          </>
        ) : (
          <Skeleton theme="paragraph" />
        )}
      </div>
    </main>
  );
}

function ScopePickers({ project }: { project: ProjectWorkbench }): React.JSX.Element {
  const { postMessage } = useWorkbenchBridge();
  const [open, setOpen] = useState<string>();
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(undefined);
      }
    };
    document.addEventListener("keydown", close, true);
    return () => document.removeEventListener("keydown", close, true);
  }, [open]);
  const popup = (name: string) => ({
    popupVisible: open === name,
    onPopupVisibleChange: (visible: boolean) =>
      setOpen((current) => (visible ? name : current === name ? undefined : current)),
  });
  const options = projectProgramOptions(project.programs);
  const scopes = projectTaskScopes(project);
  const selectedProjects = project.projects.filter((item) => project.projectIds.includes(item.id));
  const selectedScopeCount = (project.scopeIds ?? scopes.map((scope) => scope.id)).length;
  const canCollapse = project.projectIds.length > 0;
  const isCollapsed = canCollapse && collapsed;
  const summaryTitle =
    selectedProjects.length === 1
      ? selectedProjects[0]?.name
      : selectedProjects.length > 1
        ? `${selectedProjects[0]?.name} 等 ${selectedProjects.length} 个项目`
        : "项目范围";
  return (
    <section className="project-scopes" aria-label="项目范围">
      {canCollapse ? (
        <div className="project-scope-summary">
          <button
            type="button"
            className="project-scope-toggle"
            aria-expanded={!isCollapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            <span className="project-scope-summary-text">
              <strong>{summaryTitle}</strong>
              <span className="muted">
                {selectedScopeCount} 个执行 ·{" "}
                {project.executionStatuses.length
                  ? project.executionStatuses.map(executionStatusLabel).join(", ")
                  : "全部状态"}
              </span>
            </span>
            <span className="project-scope-chevron">
              {isCollapsed ? "切换" : "收起"}
              {isCollapsed ? <ChevronDownIcon /> : <ChevronUpIcon />}
            </span>
          </button>
          <Button
            size="small"
            variant="text"
            shape="square"
            icon={<RefreshIcon />}
            loading={project.loading}
            aria-label="刷新项目数据"
            title="刷新项目数据"
            onClick={() => postMessage({ type: "workbench/refresh" })}
          />
        </div>
      ) : null}
      <div className="project-scopes-grid" hidden={isCollapsed}>
        <div className="project-scope-row">
          <Select
            {...popup("program")}
            multiple
            filterable
            clearable
            minCollapsedNum={1}
            placeholder="选择项目集 (多选)"
            inputProps={selectInput("选择项目集")}
            value={project.programIds}
            loading={project.loading && !project.programsLoaded}
            options={options}
            onChange={(value) =>
              postMessage({
                type: "workbench/select-programs",
                ids: Array.isArray(value) ? value.map(Number) : [],
              })
            }
          />
          {!canCollapse ? (
            <Button
              size="small"
              variant="text"
              shape="square"
              icon={<RefreshIcon />}
              loading={project.loading}
              aria-label="刷新项目数据"
              title="刷新项目数据"
              onClick={() => postMessage({ type: "workbench/refresh" })}
            />
          ) : null}
        </div>
        {project.programIds.length > 0 && (
          <Select
            {...popup("project")}
            multiple
            filterable
            clearable
            minCollapsedNum={1}
            className="project-scope-control"
            placeholder="选择项目 (多选)"
            inputProps={selectInput("选择项目")}
            value={project.projectIds}
            loading={project.loading && !project.projectsLoaded}
            options={project.projects.map((item) => ({ value: item.id, label: item.name }))}
            onChange={(value) =>
              postMessage({
                type: "workbench/select-projects",
                ids: Array.isArray(value) ? value.map(Number) : [],
              })
            }
          />
        )}
        {project.projectIds.length > 0 && (
          <>
            <Select
              {...popup("status")}
              multiple
              clearable
              minCollapsedNum={1}
              className="project-scope-control"
              label="执行状态"
              placeholder="全部状态"
              inputProps={selectInput("执行状态")}
              value={project.executionStatuses}
              options={[
                ...new Set([
                  "doing",
                  "wait",
                  "closed",
                  "suspended",
                  "done",
                  ...project.executions.map((item) => item.status),
                ]),
              ].map((status) => ({ value: status, label: executionStatusLabel(status) }))}
              onChange={(value) =>
                postMessage({
                  type: "workbench/execution-statuses",
                  statuses: Array.isArray(value) ? value.map(String) : [],
                })
              }
            />
            <TreeSelect
              {...popup("execution")}
              multiple
              filterable
              clearable
              minCollapsedNum={1}
              tagProps={{ maxWidth: "min(220px, calc(100cqw - 120px))", title: true }}
              className="project-scope-control"
              placeholder="选择执行 / 迭代 (多选)"
              inputProps={selectInput("选择执行")}
              value={project.scopeIds ?? scopes.map((scope) => scope.id)}
              loading={project.loading && !project.executionsLoaded}
              treeProps={{ valueMode: "onlyLeaf", expandAll: true, expandOnClickNode: true }}
              filter={(query, node) =>
                String(node.search ?? node.label)
                  .toLowerCase()
                  .includes(query.toLowerCase())
              }
              empty="没有符合状态的执行"
              data={project.projects
                .filter((item) => project.projectIds.includes(item.id))
                .map((item) => ({
                  value: `project:${item.id}`,
                  label: item.name,
                  disabled: !scopes.some((scope) => scope.projectId === item.id),
                  children: scopes
                    .filter((scope) => scope.projectId === item.id)
                    .map((scope) => {
                      const execution = project.executions.find(
                        (entry) => entry.id === scope.executionId,
                      );
                      const label = execution
                        ? `${execution.name} (${executionStatusLabel(execution.status)})`
                        : "项目任务 (无迭代)";
                      return { value: scope.id, label, search: `${item.name} ${label}` };
                    }),
                }))}
              onChange={(value) =>
                postMessage({
                  type: "workbench/select-scopes",
                  ids: Array.isArray(value)
                    ? value.filter((id): id is number => typeof id === "number")
                    : [],
                })
              }
            />
          </>
        )}
      </div>
    </section>
  );
}

const KIND_LABEL: Record<WorkItemKind, string> = { task: "任务", bug: "Bug", story: "需求" };

/** The project with one tab's filters replaced, so shared ordering and filtering apply. */
function withFilters(
  project: ProjectWorkbench,
  kind: WorkItemKind,
  filters: ProjectTaskFilters,
): ProjectWorkbench {
  return kind === "task"
    ? { ...project, filters }
    : kind === "bug"
      ? { ...project, bugFilters: filters }
      : { ...project, storyFilters: filters };
}

const DUE_COUNTS = [
  { value: "overdue", label: "已逾期" },
  { value: "today", label: "今天到期" },
  { value: "soon", label: "即将到期" },
] as const;

function ProjectContent({
  state,
  display,
  onSelectItem,
}: {
  state: ExtensionViewState;
  display: ProjectDisplayState;
  onSelectItem?: (item: WorkItemListItem, projectContext?: string) => void;
}): React.JSX.Element | null {
  const { postMessage } = useWorkbenchBridge();
  const project = state.workbench.projectBrowse;
  const kind = project?.kind ?? "task";
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filters, setFilters] = useState<ProjectTaskFilters>(
    project ? projectList(project, kind).filters : initialProjectFilters(kind),
  );
  const [shown, setShown] = useState(display.shown);
  if (!project) return null;
  const list = projectList(project, kind);
  const label = KIND_LABEL[kind];
  // Personal-view labels stay the same for tasks.
  const team = kind === "task" ? "团队任务" : `团队${label}`;
  const scoped = withFilters(project, kind, filters);
  const items = projectWorkItems(scoped, kind);
  const due = kind === "story" ? "all" : (filters.due ?? "all");
  // Counts ignore the deadline choice, so they show where the filtered items stand.
  const counted =
    kind === "story"
      ? []
      : projectWorkItems(withFilters(project, kind, { ...filters, due: "all" }), kind);
  const self = state.connection.profile.account;
  const update = (next: Partial<ProjectTaskFilters>) => {
    const value = { ...filters, ...next };
    if (!value.due || value.due === "all") delete value.due;
    setFilters(value);
    setShown(50);
    display.shown = 50;
    postMessage({ type: "workbench/project-filters", filters: value, kind });
  };
  const assignees = projectAssigneeOptions(list.items);
  const statusOptions = workItemStatusOptions(
    kind,
    list.items.map((item) => ({ status: item.statusKey, statusLabel: item.status })),
  );
  const refresh = () => postMessage({ type: "workbench/refresh" });
  const filterCount =
    Number(Boolean(filters.assignee)) +
    Number(filters.sort !== "deadline") +
    Number(Boolean(filters.groupBy)) +
    Number(Boolean(filters.priorities?.length)) +
    Number(kind === "bug" && Boolean(filters.severities?.length));
  const noScope = kind === "task" ? "项目任务" : "无迭代";
  return (
    <>
      {project.error || state.workbench.error ? (
        <ErrorBanner onRetry={refresh} retryDisabled={project.loading}>
          {project.error ?? state.workbench.error}
        </ErrorBanner>
      ) : null}
      {project.loading &&
      (!project.programsLoaded || (project.programIds.length > 0 && !project.projectsLoaded)) ? (
        <Skeleton theme="paragraph" />
      ) : null}
      {project.programsLoaded && !project.programIds.length ? (
        <div className="empty-state">
          {project.programs.length ? "选择项目集, 查看团队项目" : "当前账号没有可查看的项目集"}
        </div>
      ) : null}
      {project.projectsLoaded && !project.projects.length ? (
        <div className="empty-state">所选项目集下没有可查看的项目</div>
      ) : project.projectsLoaded && !project.projectIds.length ? (
        <div className="empty-state">选择项目, 查看团队任务</div>
      ) : null}
      {project.projectIds.length > 0 ? (
        <>
          <nav className="kind-tabs" aria-label="团队工作项类型">
            {(["task", "bug", "story"] as const).map((tabKind) => {
              const tab = projectList(project, tabKind);
              const loading = project.loading && tabKind === kind;
              return (
                <button
                  key={tabKind}
                  type="button"
                  className={tabKind === kind ? "kind-tab active" : "kind-tab"}
                  aria-busy={loading}
                  onClick={() => {
                    if (tabKind !== kind)
                      postMessage({ type: "workbench/project-kind", kind: tabKind });
                  }}
                >
                  {KIND_LABEL[tabKind]}
                  {loading ? (
                    <Loading size="small" />
                  ) : tab.loaded ? (
                    <span>
                      {tabKind === kind ? items.length : projectWorkItems(project, tabKind).length}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
          <div className="project-controls">
            <div className="project-search-row">
              <Input
                clearable
                prefixIcon={<SearchIcon />}
                value={filters.search}
                placeholder="搜索 ID / 标题 / 负责人"
                aria-label={`搜索${team}`}
                onChange={(search) => update({ search })}
              />
            </div>
            <div className="project-filter-row">
              <Select
                multiple
                clearable
                minCollapsedNum={1}
                tagInputProps={{ excessTagsDisplayType: "scroll" }}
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
                value={due === "all" ? filters.statuses : [...filters.statuses, DUE_PREFIX + due]}
                placeholder={kind === "story" ? "全部状态" : "全部状态和截止日期"}
                inputProps={selectInput(`${team}状态`)}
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
                  const picked = values.filter((item) => item.startsWith(DUE_PREFIX));
                  // Single choice within the group: a newly picked deadline replaces the previous one.
                  const next = picked.find((item) => item !== DUE_PREFIX + due) ?? picked[0];
                  update({
                    statuses: values.filter((item) => !item.startsWith(DUE_PREFIX)),
                    due: next ? (next.slice(DUE_PREFIX.length) as DueFilter) : undefined,
                  });
                }}
              />
              <Popup
                trigger="click"
                placement="bottom-right"
                visible={filtersOpen}
                onVisibleChange={setFiltersOpen}
                content={
                  <div
                    className="project-filter-popup"
                    role="dialog"
                    aria-label={`${team}筛选`}
                    onKeyDownCapture={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        setFiltersOpen(false);
                        document.getElementById("project-filters-trigger")?.focus();
                      }
                    }}
                  >
                    <label htmlFor="project-assignee">负责人</label>
                    <Select
                      clearable
                      filterable
                      value={filters.assignee}
                      placeholder="全部负责人"
                      options={assignees}
                      inputProps={selectInput(`${team}负责人`, "project-assignee")}
                      onChange={(value) => update({ assignee: String(value ?? "") })}
                    />
                    <label htmlFor="project-priority">优先级</label>
                    <Select
                      multiple
                      clearable
                      minCollapsedNum={2}
                      value={filters.priorities ?? []}
                      placeholder="全部优先级"
                      options={PRIORITY_OPTIONS}
                      inputProps={selectInput(`${team}优先级`, "project-priority")}
                      onChange={(value) => {
                        const list = Array.isArray(value) ? value.map(String) : [];
                        update({ priorities: list.length ? list : undefined });
                      }}
                    />
                    {kind === "bug" ? (
                      <>
                        <label htmlFor="project-severity">严重程度</label>
                        <Select
                          multiple
                          clearable
                          minCollapsedNum={2}
                          value={filters.severities ?? []}
                          placeholder="全部严重程度"
                          options={SEVERITY_OPTIONS}
                          inputProps={selectInput(`${team}严重程度`, "project-severity")}
                          onChange={(value) => {
                            const list = Array.isArray(value) ? value.map(String) : [];
                            update({ severities: list.length ? list : undefined });
                          }}
                        />
                      </>
                    ) : null}
                    <label htmlFor="project-sort">排序</label>
                    <Select
                      value={filters.sort}
                      inputProps={selectInput(`${team}排序`, "project-sort")}
                      options={[
                        { value: "deadline", label: "截止日期最近" },
                        { value: "priority", label: "优先级最高" },
                        ...(kind === "bug" ? [{ value: "severity", label: "严重程度最高" }] : []),
                        { value: "id", label: `${label} ID` },
                      ]}
                      onChange={(value) =>
                        update({
                          sort:
                            value === "deadline" ||
                            value === "priority" ||
                            value === "severity" ||
                            value === "id"
                              ? value
                              : "id",
                        })
                      }
                    />
                    <label htmlFor="project-group">分组</label>
                    <Select
                      value={filters.groupBy ?? "none"}
                      inputProps={selectInput(`${label}分组`, "project-group")}
                      options={[
                        { value: "none", label: "不分组" },
                        { value: "project", label: "按项目" },
                        { value: "execution", label: "按执行" },
                      ]}
                      onChange={(value) =>
                        update({
                          groupBy: value === "project" || value === "execution" ? value : undefined,
                        })
                      }
                    />
                  </div>
                }
              >
                <Button
                  size="small"
                  variant="outline"
                  icon={<FilterIcon />}
                  aria-expanded={filtersOpen}
                  id="project-filters-trigger"
                >
                  筛选{filterCount ? ` ${filterCount}` : ""}
                </Button>
              </Popup>
            </div>
          </div>
          {kind !== "story" && list.loaded && counted.length > 0 ? (
            <fieldset className="project-due-counts" aria-label="截止日期统计">
              {DUE_COUNTS.map((entry) => {
                const count = counted.filter((item) => item.dueState === entry.value).length;
                return (
                  <button
                    key={entry.value}
                    type="button"
                    aria-pressed={due === entry.value}
                    className={`project-due-count project-due-count--${entry.value}${due === entry.value ? " active" : ""}`}
                    onClick={() => update({ due: due === entry.value ? undefined : entry.value })}
                  >
                    {entry.label} <strong>{count}</strong>
                  </button>
                );
              })}
            </fieldset>
          ) : null}
          {filters.assignee ||
          filters.sort !== "deadline" ||
          filters.priorities?.length ||
          (kind === "bug" && filters.severities?.length) ? (
            <div className="project-filter-tags">
              {filters.assignee ? (
                <Tag closable onClose={() => update({ assignee: "" })}>
                  负责人:{" "}
                  {filters.assignee === self
                    ? "我"
                    : (assignees.find((item) => item.value === filters.assignee)?.label ??
                      filters.assignee)}
                </Tag>
              ) : null}
              {filters.priorities?.length ? (
                <Tag closable onClose={() => update({ priorities: undefined })}>
                  优先级: {filters.priorities.map((v) => formatPriority(v) ?? v).join(", ")}
                </Tag>
              ) : null}
              {kind === "bug" && filters.severities?.length ? (
                <Tag closable onClose={() => update({ severities: undefined })}>
                  严重程度: {filters.severities.map((v) => formatSeverity(v) ?? v).join(", ")}
                </Tag>
              ) : null}
              {filters.sort !== "deadline" ? (
                <Tag closable onClose={() => update({ sort: "deadline" })}>
                  {filters.sort === "priority"
                    ? "按优先级排序"
                    : filters.sort === "severity"
                      ? "按严重程度排序"
                      : "按 ID 排序"}
                </Tag>
              ) : null}
            </div>
          ) : null}
          {project.loading && !list.loaded ? <Skeleton theme="paragraph" /> : null}
          <section className="item-list" aria-label={team} aria-busy={project.loading}>
            {items.slice(0, shown).map((item, index) => {
              const previous = items[index - 1];
              const heading =
                filters.groupBy &&
                (!previous ||
                  previous.projectId !== item.projectId ||
                  (filters.groupBy === "execution" && previous.executionId !== item.executionId));
              return (
                <Fragment key={item.id}>
                  {heading ? (
                    <h3 className="project-task-group">
                      {item.projectName}
                      {filters.groupBy === "execution" ? ` / ${item.executionName ?? noScope}` : ""}
                    </h3>
                  ) : null}
                  <WorkItemCard
                    item={item}
                    showAssignee
                    onSelect={
                      onSelectItem
                        ? (selectedItem) =>
                            onSelectItem(
                              selectedItem,
                              item.kind === "task"
                                ? `${item.projectName} / ${item.executionName ?? "项目任务"}`
                                : undefined,
                            )
                        : undefined
                    }
                    context={
                      filters.groupBy === "execution"
                        ? undefined
                        : filters.groupBy === "project"
                          ? (item.executionName ?? noScope)
                          : `${item.projectName} / ${item.executionName ?? noScope}`
                    }
                    viewing={{
                      account: self,
                      displayName: state.connection.userDisplayName ?? self,
                    }}
                  />
                </Fragment>
              );
            })}
            {list.loaded && !items.length ? (
              <div className="empty-state">
                {list.items.length ? (
                  <>
                    没有符合条件的{label}{" "}
                    <Button
                      variant="text"
                      size="small"
                      onClick={() =>
                        update({
                          statuses: [],
                          assignee: "",
                          search: "",
                          due: undefined,
                          priorities: undefined,
                          severities: undefined,
                        })
                      }
                    >
                      清空筛选
                    </Button>
                  </>
                ) : project.scopeIds?.length === 0 ? (
                  `选择执行, 查看团队${label}`
                ) : !projectTaskScopes(project).length ? (
                  "没有符合状态的执行"
                ) : (
                  `暂无${label}`
                )}
              </div>
            ) : null}
            {items.length > shown ? (
              <Button
                block
                variant="text"
                onClick={() => {
                  display.shown = shown + 50;
                  setShown(display.shown);
                }}
              >
                显示更多 ({items.length - shown})
              </Button>
            ) : null}
          </section>
        </>
      ) : null}
    </>
  );
}
