import type { WorkItemDetailView } from "@zentao-workbench/protocol";
import { BrowseIcon, BrowseOffIcon, LinkIcon, MoreIcon } from "tdesign-icons-react";
import { Button, Dropdown } from "tdesign-react";
import { useWorkbenchBridge } from "./bridge";

export function DetailTools({
  detail,
  personal,
  busy,
}: {
  detail: WorkItemDetailView;
  personal: boolean;
  busy: boolean;
}): React.JSX.Element {
  const {
    postMessage,
    canExport,
    agentHandoff,
    canManageReminders: reminders,
  } = useWorkbenchBridge();
  const canManageReminder =
    reminders &&
    personal &&
    detail.kind !== "story" &&
    (Boolean(detail.reminderIgnored) || !detail.terminal);
  return (
    <div className="detail-tools">
      <Button
        size="small"
        variant="text"
        shape="square"
        icon={<LinkIcon />}
        aria-label="复制链接"
        title="复制链接"
        onClick={() =>
          postMessage({ type: "workbench/copy-link", kind: detail.kind, id: detail.id })
        }
      />
      {canManageReminder ? (
        <Button
          className={detail.reminderIgnored ? "detail-reminder-ignored" : undefined}
          size="small"
          variant="text"
          shape="square"
          icon={detail.reminderIgnored ? <BrowseOffIcon /> : <BrowseIcon />}
          aria-label={detail.reminderIgnored ? "恢复提醒" : "忽略提醒"}
          aria-pressed={Boolean(detail.reminderIgnored)}
          title={
            detail.reminderIgnored
              ? "已忽略提醒. 点击恢复提醒, 活动栏计数和状态栏关注列表"
              : "忽略提醒. 停止通知, 从活动栏计数和状态栏关注列表中移除"
          }
          onClick={() =>
            postMessage({
              type: detail.reminderIgnored
                ? "workbench/restore-reminder"
                : "workbench/ignore-reminder",
              kind: detail.kind,
              id: detail.id,
            })
          }
        />
      ) : null}
      <Dropdown
        trigger="click"
        placement="bottom-right"
        minColumnWidth={150}
        options={[
          ...(agentHandoff
            ? [
                {
                  content: "复制给 Agent",
                  value: "agent",
                  onClick: () =>
                    postMessage({ type: "workbench/copy-agent", kind: detail.kind, id: detail.id }),
                },
              ]
            : []),
          {
            content: "复制 Markdown",
            value: "markdown",
            divider: true,
            onClick: () =>
              postMessage({
                type: "workbench/copy-summary",
                kind: detail.kind,
                id: detail.id,
              }),
          },
          ...(canExport
            ? [
                {
                  content: "导出详情",
                  value: "export",
                  disabled: busy,
                  onClick: () => postMessage({ type: "workbench/export-detail" }),
                },
              ]
            : []),
          ...(detail.editUrl && !detail.offline
            ? [
                {
                  content: "在禅道中编辑",
                  value: "edit",
                  onClick: () =>
                    detail.editUrl &&
                    postMessage({ type: "workbench/open-item", url: detail.editUrl }),
                },
              ]
            : []),
        ]}
      >
        <Button
          size="small"
          variant="text"
          shape="square"
          icon={<MoreIcon />}
          aria-label="更多操作"
          title="更多操作: 复制, 导出和禅道编辑"
        />
      </Dropdown>
    </div>
  );
}
