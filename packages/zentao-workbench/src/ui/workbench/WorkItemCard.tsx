import type { WorkItemListItem, WorkMember } from "@zentao-workbench/protocol";
import { FileExportIcon, JumpIcon, LinkIcon } from "tdesign-icons-react";
import { Button, Tag } from "tdesign-react";
import {
  formatPriority,
  formatSeverity,
  formatTaskHoursSummary,
  itemStageLabel,
  itemStatusLabel,
  priorityTone,
  severityTone,
} from "../../view-model/presentation";
import { AgentAction } from "./AgentAction";
import { useWorkbenchBridge } from "./bridge";

function statusTheme(
  item: WorkItemListItem,
): "default" | "primary" | "success" | "warning" | "danger" {
  const key = item.statusKey?.toLowerCase() ?? "";
  if (item.terminal || key === "done" || key === "closed" || key === "resolved") return "success";
  if (item.kind === "bug" && (key === "active" || key === "confirmed")) return "danger";
  if (key === "doing" || key === "active") return "primary";
  if (key === "pause" || key === "paused") return "warning";
  return "default";
}

function cardUrgency(item: WorkItemListItem): string {
  if (!item.terminal && item.dueState === "overdue") return "overdue";
  if (!item.terminal && (item.dueState === "today" || item.dueState === "soon")) return "today";
  const key = item.statusKey?.toLowerCase() ?? "";
  if (item.terminal || key === "done" || key === "closed" || key === "resolved") return "done";
  if (key === "doing" || key === "active") return "doing";
  return "neutral";
}

export function WorkItemCard({
  item,
  viewing,
  showAssignee,
  context,
  onSelect,
}: {
  item: WorkItemListItem;
  viewing: Pick<WorkMember, "account" | "displayName">;
  showAssignee?: boolean;
  context?: string;
  onSelect?: (item: WorkItemListItem) => void;
}): React.JSX.Element {
  const { postMessage, canExport } = useWorkbenchBridge();
  const assignee = item.assignee.trim();
  const sameAssignee = item.assigneeAccount
    ? item.assigneeAccount === viewing.account
    : Boolean(assignee && [viewing.account, viewing.displayName].includes(assignee));
  const assigneeLabel =
    sameAssignee && !showAssignee ? undefined : assignee ? `指派: ${assignee}` : "未指派";
  const status = itemStatusLabel(item);
  const priorityLabel = formatPriority(item.priority);
  const severityLabel = item.kind === "bug" ? formatSeverity(item.severity) : undefined;
  const hoursSummary = formatTaskHoursSummary(item);
  const dueLabel = { overdue: "已逾期", today: "今天到期", soon: "即将到期", none: "" }[
    item.dueState
  ];
  const openDetail = () => {
    if (onSelect) onSelect(item);
    else postMessage({ type: "workbench/select-item", kind: item.kind, id: item.id });
  };
  const hasSchedule =
    (!item.terminal && (item.startDate || item.deadline)) ||
    (item.kind === "story" && (item.product || item.productId));
  return (
    <article className="item-card" data-urgency={cardUrgency(item)}>
      <button type="button" className="item-card-main" onClick={openDetail}>
        <div className="item-title">
          <span className="item-id">#{item.id}</span>
          <span className="item-title-text">{item.title}</span>
        </div>
        {context ? (
          <div className="item-project-context" title={context}>
            {context}
          </div>
        ) : null}
        <div className="item-card-footer">
          <div className="item-meta">
            <Tag size="small" variant="light" theme={statusTheme(item)}>
              {status}
            </Tag>
            {priorityLabel ? (
              <span
                className="item-rank-pill"
                data-tone={priorityTone(item.priority)}
                title={`优先级 ${priorityLabel}`}
              >
                {priorityLabel}
              </span>
            ) : null}
            {severityLabel ? (
              <span
                className="item-rank-pill"
                data-tone={severityTone(item.severity)}
                title={`严重程度: ${severityLabel}`}
              >
                {severityLabel}
              </span>
            ) : null}
            {item.kind === "story" && item.stage ? <span>阶段: {itemStageLabel(item)}</span> : null}
            {!item.terminal && dueLabel ? (
              <Tag
                size="small"
                variant="light"
                theme={item.dueState === "overdue" ? "danger" : "warning"}
              >
                {dueLabel}
              </Tag>
            ) : null}
            {assigneeLabel ? (
              <span className="item-assignee" title={assigneeLabel}>
                {assigneeLabel}
              </span>
            ) : null}
            {hoursSummary ? (
              <span className="item-hours" title={hoursSummary.title}>
                {hoursSummary.label}
              </span>
            ) : null}
            {hasSchedule ? (
              <span className="item-schedule-inline">
                {item.kind === "story" && (item.product || item.productId) ? (
                  <span>{item.product || `产品 #${item.productId}`}</span>
                ) : null}
                {!item.terminal && item.startDate ? <span>预计开始 {item.startDate}</span> : null}
                {!item.terminal && item.deadline ? (
                  <span
                    className={item.dueState === "overdue" ? "item-deadline-overdue" : undefined}
                  >
                    截止 {item.deadline}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>
      </button>
      <fieldset className="item-card-actions" aria-label="工作项操作">
        <Button
          size="small"
          variant="text"
          shape="square"
          icon={<LinkIcon />}
          title="复制链接"
          aria-label="复制链接"
          onClick={() =>
            postMessage({
              type: "workbench/copy-link",
              kind: item.kind,
              id: item.id,
            })
          }
        />
        <Button
          size="small"
          variant="text"
          shape="square"
          icon={<JumpIcon />}
          title="在禅道中打开"
          aria-label="在禅道中打开"
          onClick={() => postMessage({ type: "workbench/open-item", url: item.url })}
        />
        <AgentAction item={item} square />
        {canExport && (
          <Button
            size="small"
            variant="text"
            shape="square"
            icon={<FileExportIcon />}
            title="导出详情"
            aria-label="导出详情"
            onClick={() =>
              postMessage({ type: "workbench/export-item", kind: item.kind, id: item.id })
            }
          />
        )}
      </fieldset>
    </article>
  );
}
