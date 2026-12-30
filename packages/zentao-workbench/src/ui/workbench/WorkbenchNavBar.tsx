import type { WorkItemKind, WorkMember } from "@zentao-workbench/protocol";
import type { ReactNode } from "react";
import { LinkUnlinkIcon, RefreshIcon, SettingIcon } from "tdesign-icons-react";
import { Button } from "tdesign-react";
import { formatUpdatedAt } from "../../view-model/presentation";
import { useWorkbenchBridge } from "./bridge";
import { MemberScopeButton } from "./MemberScopeButton";
import { OpenByIdButton } from "./OpenByIdButton";

/**
 * 首页和详情共用的顶栏. "数据来自缓存 / 离线"只在这里用一个标签表示, 悬停看更新时间和限制;
 * 页面里的错误条只写错误原因和重试, 不再重复缓存信息.
 */
export function WorkbenchNavBar({
  title,
  switcher,
  navigation,
  actions,
  kind,
  disabled,
  cached,
  offline,
  updatedAt,
  syncing,
  member,
  selfName,
  cacheHint,
  onBack,
}: {
  /** 首页的标题; 详情页不传, 工作项自己的标题就是页面标题. */
  title?: string;
  /** 紧凑的个人 / 项目视角切换条, 放在顶栏左侧以压缩顶部高度. */
  switcher?: ReactNode;
  /** 返回按钮右边的内容, 详情页放"第几条"和上一条 / 下一条. */
  navigation?: ReactNode;
  /** 顶栏右侧自定义操作组 (详情页放刷新/链接/更多等图标工具). */
  actions?: ReactNode;
  kind: WorkItemKind;
  disabled: boolean;
  cached: boolean;
  offline: boolean;
  updatedAt?: string;
  syncing?: boolean;
  member?: WorkMember;
  selfName?: string;
  /** 缓存标签悬停时追加的说明, 比如详情页的"联网刷新后可提交操作". */
  cacheHint?: string;
  onBack?: () => void;
}): React.JSX.Element {
  const { panelControls, postMessage } = useWorkbenchBridge();
  const showMeta = Boolean(member || selfName);
  const fullTime = updatedAt ? new Date(updatedAt).toLocaleString() : undefined;
  const cacheTitle = [
    offline
      ? "网络不可用, 当前展示缓存数据. 网络恢复后会自动重连, 也可点刷新."
      : "当前展示缓存数据.",
    `更新于 ${fullTime ?? "未知时间"}.`,
    cacheHint,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <header className="workbench-header">
      <div className="workbench-heading">
        {onBack || navigation || switcher || title ? (
          <div className="workbench-title-row">
            {onBack ? (
              <Button size="small" variant="text" disabled={disabled} onClick={onBack}>
                ← 返回
              </Button>
            ) : null}
            {navigation}
            {switcher}
            {title ? <h1 className={switcher ? "visually-hidden" : undefined}>{title}</h1> : null}
          </div>
        ) : null}
        {showMeta ? (
          <WorkbenchMemberScope
            member={member}
            selfName={selfName}
            disabled={disabled}
            updatedAt={updatedAt}
            syncing={syncing}
          />
        ) : null}
      </div>
      <div className="workbench-header-actions">
        {!showMeta && syncing ? (
          <span className="workbench-syncing" role="status">
            正在同步...
          </span>
        ) : null}
        {cached || offline ? (
          <span className="cache-status" role="status" title={cacheTitle} aria-label={cacheTitle}>
            {offline ? <LinkUnlinkIcon aria-hidden="true" /> : null}
            {offline ? "离线 · 缓存" : "缓存"}
          </span>
        ) : null}
        {actions}
        <OpenByIdButton kind={kind} disabled={disabled} iconOnly={Boolean(onBack)} />
        {panelControls && !onBack && (
          <Button
            size="small"
            variant="text"
            shape="square"
            disabled={disabled}
            icon={<RefreshIcon />}
            aria-label="刷新"
            title="刷新"
            onClick={() => postMessage({ type: "workbench/refresh" })}
          />
        )}
        {panelControls && (
          <Button
            size="small"
            variant="text"
            shape="square"
            disabled={disabled}
            icon={<SettingIcon />}
            aria-label="禅道设置"
            title="禅道设置"
            onClick={() => postMessage({ type: "connection/show-settings" })}
          />
        )}
      </div>
    </header>
  );
}

export function WorkbenchMemberScope({
  member,
  selfName,
  disabled,
  updatedAt,
  syncing,
}: {
  member?: WorkMember;
  selfName?: string;
  disabled?: boolean;
  updatedAt?: string;
  syncing?: boolean;
}): React.JSX.Element {
  return (
    <div className="workbench-meta personal-scope-row">
      <MemberScopeButton member={member} selfName={selfName} disabled={disabled} />
      <span className="meta-separator" aria-hidden="true">
        ·
      </span>
      <span
        className="workbench-update"
        role="status"
        title={updatedAt ? new Date(updatedAt).toLocaleString() : undefined}
      >
        {syncing
          ? "正在同步..."
          : member && !updatedAt
            ? "以当前账号权限查看"
            : formatUpdatedAt(updatedAt)}
      </span>
    </div>
  );
}
