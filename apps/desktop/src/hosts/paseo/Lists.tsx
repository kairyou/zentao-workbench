import { workItemStatusOptions } from "@zentao-workbench/client/work-item-status";
import {
  type DueFilter,
  defaultWorkStatuses,
  type ExtensionViewState,
  type ProjectTaskFilters,
  type ProjectTaskView,
  type ProjectWorkbench,
  personalTabLoading,
  projectList,
  projectTaskScopes,
  projectWorkItems,
  type WorkItemKind,
  type WorkItemListItem,
} from "@zentao-workbench/protocol";
import {
  DUE_OPTIONS,
  executionStatusLabel,
  formatPriority,
  formatSeverity,
  formatTaskHoursSummary,
  itemStageLabel,
  itemStatusLabel,
  type PersonalSort,
  PRIORITY_OPTIONS,
  projectAssigneeOptions,
  projectProgramOptions,
  SEVERITY_OPTIONS,
  type useWorkbenchFilters,
} from "@zentao-workbench/workbench/view-model";
import { Fragment, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Action, ChoiceField, Field, useStyles } from "./controls";
import type { Send } from "./use-panel";

export const KIND_LABELS: Record<WorkItemKind, string> = {
  task: "任务",
  bug: "Bug",
  story: "需求",
};
const kinds = ["task", "bug", "story"] as const;
const dueChoices = [{ value: "all" as const, label: "全部截止日期" }, ...DUE_OPTIONS];
const PAGE_SIZE = 50;

export function KindTabs({
  kind,
  disabled,
  project,
  personal,
  onChange,
}: {
  kind: WorkItemKind;
  disabled: boolean;
  project?: ProjectWorkbench;
  personal?: ExtensionViewState["workbench"];
  onChange(kind: WorkItemKind): void;
}) {
  const s = useStyles();
  return (
    <View style={s.row}>
      {kinds.map((item) => {
        const active = item === kind;
        const loading = personal
          ? personalTabLoading(personal, item)
          : active && Boolean(project?.loading);
        const count =
          project && !loading && projectList(project, item).loaded
            ? projectWorkItems(project, item).length
            : undefined;
        return (
          <Action
            key={item}
            label={count === undefined ? KIND_LABELS[item] : `${KIND_LABELS[item]} ${count}`}
            selected={active}
            disabled={disabled}
            loading={loading}
            onPress={() => {
              if (!active) onChange(item);
            }}
          />
        );
      })}
    </View>
  );
}

interface ListProps {
  state: ExtensionViewState;
  busy: boolean;
  send: Send;
}

export function PersonalList({
  state,
  busy,
  send,
  filter,
}: ListProps & { filter: ReturnType<typeof useWorkbenchFilters> }) {
  const s = useStyles();
  const { workbench } = state;
  const { activeKind: kind } = workbench;
  const list = workbench.browse?.[kind];
  return (
    <>
      <View style={s.row}>
        <Action
          label={
            workbench.memberView
              ? `成员: ${workbench.memberView.member.displayName}`
              : "切换查看成员"
          }
          disabled={busy}
          onPress={() => void send({ type: "workbench/select-member" })}
        />
      </View>
      <KindTabs
        kind={kind}
        disabled={busy}
        personal={workbench}
        onChange={(value) => void send({ type: "workbench/select-kind", kind: value })}
      />
      {kind !== "story" ? (
        <>
          <ChoiceField
            label="状态"
            options={statusOptions(kind, list?.items ?? [])}
            values={list?.statuses ?? defaultWorkStatuses(kind)}
            multiple
            disabled={busy}
            empty="全部状态"
            onChange={(statuses) => void send({ type: "workbench/select-statuses", statuses })}
          />
          <ChoiceField
            label="截止日期"
            options={dueChoices}
            values={[filter.filter]}
            onChange={([value]) => filter.setFilter(value ?? "all")}
          />
        </>
      ) : (
        filter.storyFilterGroups
          .filter(({ options }) => options.length > 1)
          .map((group) => (
            <ChoiceField
              key={group.key}
              label={group.name}
              options={[{ value: "", label: "全部" }, ...group.options]}
              values={[filter.storyFilters[group.key]]}
              onChange={([value]) => filter.setStoryFilter(group.key, value ?? "")}
            />
          ))
      )}
      <Field
        label="搜索列表"
        placeholder="ID / 标题 / 负责人"
        value={filter.search}
        onChangeText={filter.setSearch}
      />
      <ChoiceField<PersonalSort>
        label="排序"
        options={[
          { value: "default", label: "默认排序" },
          ...(kind !== "story" ? [{ value: "deadline" as const, label: "按截止日期" }] : []),
          { value: "priority", label: "按优先级" },
          ...(kind === "bug" ? [{ value: "severity" as const, label: "按严重程度" }] : []),
        ]}
        values={[filter.sort]}
        onChange={([sort]) => filter.setSort(sort ?? "default")}
      />
      <ChoiceField
        label="优先级"
        options={PRIORITY_OPTIONS}
        values={filter.priorities}
        multiple
        empty="全部优先级"
        onChange={filter.setPriorities}
      />
      {kind === "bug" && (
        <ChoiceField
          label="严重程度"
          options={SEVERITY_OPTIONS}
          values={filter.severities}
          multiple
          empty="全部严重程度"
          onChange={filter.setSeverities}
        />
      )}
      {!!(list?.error || workbench.error) && (
        <Text accessibilityRole="alert" style={s.error}>
          {list?.error ?? workbench.error}
        </Text>
      )}
      {list?.notice && <Text style={s.muted}>{list.notice}</Text>}
      {list?.historyLimited && (
        <Action
          label="加载全部历史"
          disabled={busy}
          onPress={() => void send({ type: "workbench/load-all-history", kind })}
        />
      )}
      <Results
        key={JSON.stringify([
          kind,
          filter.search,
          filter.filter,
          filter.sort,
          filter.priorities,
          filter.severities,
          filter.storyFilters,
          list?.statuses,
          workbench.memberView?.member.id,
        ])}
        items={filter.items}
        busy={busy}
        loading={personalTabLoading(workbench, kind)}
        send={send}
      />
    </>
  );
}

export function ProjectList({ state, busy, send }: ListProps) {
  const project = state.workbench.projectBrowse;
  const s = useStyles();
  if (!project) return <Text style={s.muted}>正在读取项目集...</Text>;
  const scopeKey = JSON.stringify([
    project.programIds,
    project.projectIds,
    project.executionStatuses,
    project.scopeIds,
    project.kind,
  ]);
  return (
    <>
      <ProjectScope project={project} busy={busy} send={send} />
      {!!project.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {project.error}
        </Text>
      )}
      {project.projectIds.length > 0 ? (
        <ProjectResults key={scopeKey} project={project} busy={busy} send={send} />
      ) : (
        <Text style={s.muted}>
          {project.programIds.length ? "选择项目, 查看团队工作项" : "选择项目集, 查看团队项目"}
        </Text>
      )}
    </>
  );
}

function ProjectScope({
  project,
  busy,
  send,
}: {
  project: ProjectWorkbench;
  busy: boolean;
  send: Send;
}) {
  const scopes = projectTaskScopes(project);
  return (
    <>
      <ChoiceField
        label="项目集"
        options={projectProgramOptions(project.programs)}
        values={project.programIds}
        disabled={busy}
        multiple
        onChange={(ids) => void send({ type: "workbench/select-programs", ids })}
      />
      {project.programIds.length > 0 && (
        <ChoiceField
          label="项目"
          options={project.projects.map(({ id, name }) => ({ value: id, label: name }))}
          values={project.projectIds}
          disabled={busy}
          multiple
          onChange={(ids) => void send({ type: "workbench/select-projects", ids })}
        />
      )}
      {project.projectIds.length > 0 && (
        <>
          <ChoiceField
            label="执行状态"
            options={[
              ...new Set([
                "doing",
                "wait",
                "closed",
                "suspended",
                "done",
                ...project.executions.map(({ status }) => status),
              ]),
            ].map((value) => ({ value, label: executionStatusLabel(value) }))}
            values={project.executionStatuses}
            disabled={busy}
            multiple
            empty="全部状态"
            onChange={(statuses) => void send({ type: "workbench/execution-statuses", statuses })}
          />
          <ChoiceField
            label="执行 / 迭代"
            options={scopes.map((scope) => ({
              value: scope.id,
              label: `${scope.projectName} / ${scope.executionName ?? "项目工作项 (无迭代)"}`,
            }))}
            values={project.scopeIds ?? scopes.map(({ id }) => id)}
            disabled={busy}
            multiple
            empty={scopes.length ? "未选择执行" : "没有符合条件的执行"}
            onChange={(ids) => void send({ type: "workbench/select-scopes", ids })}
          />
        </>
      )}
    </>
  );
}

function ProjectResults({
  project,
  busy,
  send,
}: {
  project: ProjectWorkbench;
  busy: boolean;
  send: Send;
}) {
  const kind = project.kind ?? "task";
  const { filters, items: available } = projectList(project, kind);
  const [search, setSearch] = useState(filters.search);
  const [expanded, setExpanded] = useState(false);
  const s = useStyles();
  const update = (change: Partial<ProjectTaskFilters>) =>
    void send({ type: "workbench/project-filters", kind, filters: { ...filters, ...change } });
  const searchList = () => update({ search: search.trim() });
  return (
    <>
      <KindTabs
        kind={kind}
        disabled={busy}
        project={project}
        onChange={(value) => void send({ type: "workbench/project-kind", kind: value })}
      />
      <Field
        label="搜索团队工作项"
        value={search}
        placeholder="ID / 标题 / 负责人"
        onChangeText={setSearch}
        onSubmitEditing={searchList}
        editable={!busy}
      />
      <View style={s.row}>
        <Action
          label="搜索"
          disabled={busy || search.trim() === filters.search}
          onPress={searchList}
        />
        <Action
          label={expanded ? "收起筛选" : "筛选"}
          selected={expanded}
          onPress={() => setExpanded(!expanded)}
        />
      </View>
      {expanded && (
        <View style={s.section}>
          <ChoiceField
            label="工作项状态"
            options={statusOptions(kind, available)}
            values={filters.statuses}
            disabled={busy}
            multiple
            empty="全部状态"
            onChange={(statuses) => update({ statuses })}
          />
          {kind !== "story" && (
            <ChoiceField
              label="截止日期"
              options={dueChoices}
              values={[filters.due ?? "all"]}
              disabled={busy}
              onChange={([due]: DueFilter[]) => update({ due })}
            />
          )}
          <ChoiceField
            label="指派给"
            options={[{ value: "", label: "所有成员" }, ...projectAssigneeOptions(available)]}
            values={[filters.assignee]}
            disabled={busy}
            onChange={([assignee]) => update({ assignee: assignee ?? "" })}
          />
          <ChoiceField
            label="优先级"
            options={PRIORITY_OPTIONS}
            values={filters.priorities ?? []}
            disabled={busy}
            multiple
            empty="全部优先级"
            onChange={(priorities) =>
              update({ priorities: priorities.length ? priorities : undefined })
            }
          />
          {kind === "bug" && (
            <ChoiceField
              label="严重程度"
              options={SEVERITY_OPTIONS}
              values={filters.severities ?? []}
              disabled={busy}
              multiple
              empty="全部严重程度"
              onChange={(severities) =>
                update({ severities: severities.length ? severities : undefined })
              }
            />
          )}
          <ChoiceField<ProjectTaskFilters["sort"]>
            label="排序"
            options={[
              { value: "deadline", label: "按截止日期" },
              { value: "priority", label: "按优先级" },
              ...(kind === "bug" ? [{ value: "severity" as const, label: "按严重程度" }] : []),
              { value: "id", label: "按 ID" },
            ]}
            values={[filters.sort]}
            disabled={busy}
            onChange={([sort]) => update({ sort })}
          />
          <ChoiceField<"none" | NonNullable<ProjectTaskFilters["groupBy"]>>
            label="分组"
            options={[
              { value: "none", label: "不分组" },
              { value: "project", label: "按项目" },
              { value: "execution", label: "按执行" },
            ]}
            values={[filters.groupBy ?? "none"]}
            disabled={busy}
            onChange={([group]) => update({ groupBy: group === "none" ? undefined : group })}
          />
        </View>
      )}
      <Results
        key={JSON.stringify(filters)}
        items={projectWorkItems(project, kind)}
        groupBy={filters.groupBy}
        busy={busy}
        loading={project.loading}
        send={send}
      />
    </>
  );
}

const statusOptions = (kind: WorkItemKind, items: WorkItemListItem[]) =>
  workItemStatusOptions(
    kind,
    items.map((item) => ({ status: item.statusKey, statusLabel: item.status })),
  );

function resultGroup(
  item: WorkItemListItem,
  groupBy: ProjectTaskFilters["groupBy"],
): string | undefined {
  if (!groupBy || !("projectName" in item)) return undefined;
  const project = item as ProjectTaskView;
  return groupBy === "project"
    ? project.projectName
    : `${project.projectName} / ${project.executionName ?? "无迭代"}`;
}

function Results({
  items,
  busy,
  loading = busy,
  send,
  groupBy,
}: {
  items: WorkItemListItem[];
  busy: boolean;
  loading?: boolean;
  send: Send;
  groupBy?: ProjectTaskFilters["groupBy"];
}) {
  const s = useStyles();
  const [shown, setShown] = useState(PAGE_SIZE);
  if (!items.length)
    return <Text style={s.muted}>{loading ? "正在读取..." : "没有符合条件的工作项"}</Text>;
  return (
    <>
      {items.slice(0, shown).map((item, index) => {
        const group = resultGroup(item, groupBy);
        const previous = index
          ? resultGroup(items[index - 1] as WorkItemListItem, groupBy)
          : undefined;
        const key = item.statusKey?.toLowerCase() ?? "";
        const isDone = item.terminal || key === "done" || key === "closed" || key === "resolved";
        const isOverdue = !item.terminal && item.dueState === "overdue";
        const isWarn = !item.terminal && (item.dueState === "today" || item.dueState === "soon");
        const isActive = !isDone && (key === "doing" || key === "active");
        const dueLabel = { overdue: "已逾期", today: "今天到期", soon: "即将到期", none: "" }[
          item.dueState
        ];
        const statusTone = isDone
          ? "success"
          : item.kind === "bug" && (key === "active" || key === "confirmed")
            ? "danger"
            : isActive
              ? "info"
              : "neutral";
        const accentStyle = isOverdue
          ? s.itemOverdue
          : isWarn
            ? s.itemWarning
            : isDone
              ? s.itemDone
              : isActive
                ? s.itemActive
                : undefined;
        return (
          <Fragment key={`${item.kind}:${item.id}`}>
            {group && group !== previous && (
              <Text accessibilityRole="header" style={s.groupHeading}>
                {group}
              </Text>
            )}
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              style={[s.item, accentStyle]}
              onPress={() =>
                void send({ type: "workbench/select-item", kind: item.kind, id: item.id })
              }
            >
              <View style={s.itemHeader}>
                <Text style={s.idText}>#{item.id}</Text>
                <Text style={s.cardTitle} numberOfLines={2}>
                  {item.title}
                </Text>
              </View>
              <View style={s.row}>
                <View
                  style={[
                    s.badge,
                    statusTone === "danger" && s.badgeDanger,
                    statusTone === "info" && s.badgeInfo,
                    statusTone === "success" && s.badgeSuccess,
                  ]}
                >
                  <Text
                    style={[
                      s.badgeText,
                      statusTone === "danger" && s.badgeDangerText,
                      statusTone === "info" && s.badgeInfoText,
                      statusTone === "success" && s.badgeSuccessText,
                    ]}
                  >
                    {itemStatusLabel(item)}
                  </Text>
                </View>
                {!item.terminal && dueLabel ? (
                  <View style={[s.badge, isOverdue ? s.badgeDanger : s.badgeWarning]}>
                    <Text style={[s.badgeText, isOverdue ? s.badgeDangerText : s.badgeWarningText]}>
                      {dueLabel}
                    </Text>
                  </View>
                ) : null}
                {formatPriority(item.priority) ? (
                  <View
                    style={[
                      s.badge,
                      item.priority === "1"
                        ? s.badgeDanger
                        : item.priority === "2"
                          ? s.badgeWarning
                          : undefined,
                    ]}
                  >
                    <Text
                      style={[
                        s.badgeText,
                        item.priority === "1"
                          ? s.badgeDangerText
                          : item.priority === "2"
                            ? s.badgeWarningText
                            : undefined,
                      ]}
                    >
                      {formatPriority(item.priority)}
                    </Text>
                  </View>
                ) : null}
                {item.kind === "bug" && formatSeverity(item.severity) ? (
                  <View
                    style={[
                      s.badge,
                      item.severity === "1"
                        ? s.badgeDanger
                        : item.severity === "2"
                          ? s.badgeWarning
                          : undefined,
                    ]}
                  >
                    <Text
                      style={[
                        s.badgeText,
                        item.severity === "1"
                          ? s.badgeDangerText
                          : item.severity === "2"
                            ? s.badgeWarningText
                            : undefined,
                      ]}
                    >
                      {formatSeverity(item.severity)}
                    </Text>
                  </View>
                ) : null}
                {item.kind === "bug" && item.confirmed === false ? (
                  <View style={[s.badge, s.badgeWarning]}>
                    <Text style={[s.badgeText, s.badgeWarningText]}>未确认</Text>
                  </View>
                ) : null}
                <Text style={s.muted} numberOfLines={1}>
                  {[
                    item.kind === "story" ? itemStageLabel(item) : "",
                    item.assignee || "",
                    formatTaskHoursSummary(item)?.label ?? "",
                    !item.terminal && item.deadline ? `截止 ${item.deadline}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
            </Pressable>
          </Fragment>
        );
      })}
      {items.length > shown && (
        <Action label="显示更多" onPress={() => setShown(shown + PAGE_SIZE)} />
      )}
    </>
  );
}
