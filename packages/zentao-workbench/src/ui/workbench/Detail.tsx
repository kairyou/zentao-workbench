import type {
  AssigneeList,
  ResolveBuildList,
  WorkbenchViewState,
  WorkItemDetailView,
  WorkMember,
} from "@zentao-workbench/protocol";
import { useEffect, useState } from "react";
import {
  AiGitBranchIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  DownloadIcon,
  FileExportIcon,
  JumpIcon,
  RefreshIcon,
} from "tdesign-icons-react";
import { Button, Loading, Skeleton } from "tdesign-react";
import { isActionCompleted } from "../../view-model/action-forms";
import {
  cachePresentation,
  formatFileSize,
  formatHours,
  formatItemType,
  formatPersonWithDate,
  formatPriority,
  formatResolution,
  formatSeverity,
  formatStorySource,
  itemStageLabel,
  itemStatusLabel,
  priorityTone,
  severityTone,
} from "../../view-model/presentation";
import { ActionPanel } from "./ActionPanel";
import { AgentAction } from "./AgentAction";
import type { ActionDrafts } from "./action-drafts";
import { useWorkbenchBridge } from "./bridge";
import { DetailContent } from "./DetailContent";
import { DetailTools } from "./DetailTools";
import { EffortSection } from "./EffortSection";
import { ErrorBanner } from "./ErrorBanner";
import { useActionDraftReady, useCompletedActionDraft } from "./useActionDrafts";
import { useAfterSubmit } from "./useAfterSubmit";
import { WorkbenchNavBar } from "./WorkbenchNavBar";

export function Detail({
  detail,
  viewingMember,
  commitMessageEnabled,
  generatingCommit,
  submitting,
  error,
  actionError,
  canPrevious,
  canNext,
  position,
  loading,
  connectionOffline,
  updatedAt,
  connecting,
  openByIdKind,
  assignees,
  resolveBuilds,
  projectContext,
  connectionReady,
  drafts,
  requestedAction,
  preview = false,
  onBack,
}: {
  detail: WorkItemDetailView;
  viewingMember?: WorkMember;
  commitMessageEnabled: boolean;
  generatingCommit: boolean;
  submitting: boolean;
  error: string | undefined;
  actionError?: WorkbenchViewState["actionError"];
  canPrevious: boolean;
  canNext: boolean;
  position: string;
  loading: boolean;
  connectionOffline: boolean;
  updatedAt?: string;
  connecting: boolean;
  assignees?: AssigneeList;
  resolveBuilds?: ResolveBuildList;
  openByIdKind: WorkItemDetailView["kind"];
  projectContext?: string;
  connectionReady: boolean;
  drafts: ActionDrafts;
  requestedAction?: WorkbenchViewState["requestedAction"];
  preview?: boolean;
  onBack?: () => void;
}): React.JSX.Element {
  const { postMessage, canExport } = useWorkbenchBridge();
  const draftKey = `${detail.kind}:${detail.id}`;
  const draftReady = useActionDraftReady(drafts, draftKey);
  const completedRevision = useCompletedActionDraft(
    drafts,
    detail,
    draftReady &&
      connectionReady &&
      !connectionOffline &&
      !loading &&
      !connecting &&
      !submitting &&
      !error &&
      !actionError,
  );
  // Bumped after every accepted write so the action form resets instead of
  // sitting there with the submitted values (a second click would repeat it).
  const [resetSeq, setResetSeq] = useState(0);
  useAfterSubmit(submitting, actionError?.message, () => {
    drafts.delete(draftKey, false);
    setResetSeq((value) => value + 1);
  });
  // A form the Host asked for opens once, and never replaces a form the user already started.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each request is handled once by seq.
  useEffect(() => {
    const request = requestedAction;
    if (!draftReady || request?.kind !== detail.kind || request.id !== detail.id) return;
    if (!drafts.claimRequest(request.seq)) return;
    if (
      connectionReady &&
      !detail.offline &&
      !loading &&
      !connecting &&
      !error &&
      isActionCompleted(detail, request.action)
    )
      return;
    const key = `${detail.kind}:${detail.id}`;
    if (drafts.get(key)) return;
    drafts.set(key, {
      action: request.action,
      values: { comment: request.comment ?? "", resolution: "fixed", resolvedBuild: "trunk" },
      images: [],
      content: [],
    });
    setResetSeq((value) => value + 1);
  }, [requestedAction?.seq, detail.kind, detail.id, draftReady]);
  // The Host posts the saved snapshot first and replaces it with fresh data; only a snapshot
  // still shown after loading finished (offline or refresh failed) earns the cache badge.
  const cache = cachePresentation({
    cached: Boolean(detail.offline),
    offline: connectionOffline,
    loading: connecting,
    refreshing: loading,
    failed: true,
  });
  const reference = `${detail.kind}#${detail.id}`;
  const copyReference = () =>
    postMessage({ type: "workbench/copy-reference", kind: detail.kind, id: detail.id });
  const handleBack = () => {
    if (onBack) onBack();
    else postMessage({ type: "workbench/clear-selection" });
  };
  return (
    <main className="workbench-shell detail-shell" aria-busy={preview || loading || submitting}>
      {/* 返回, 第几条, 上一条 / 下一条和缓存标签合在一行并吸顶; 工作项标题就是页面标题. */}
      <div className="workbench-sticky-top detail-sticky-top">
        <WorkbenchNavBar
          kind={openByIdKind}
          disabled={preview ? false : submitting || loading}
          cached={preview ? false : cache.badge}
          offline={connectionOffline}
          updatedAt={detail.snapshotAt ?? updatedAt}
          // The page already shows "正在加载..." below; the bar only reports connecting.
          syncing={connecting}
          member={viewingMember}
          cacheHint={detail.offline ? "联网刷新后可提交操作." : undefined}
          onBack={handleBack}
          navigation={
            <>
              {position ? <span className="detail-position">{position}</span> : null}
              <span className="detail-navigation-arrows">
                <Button
                  size="small"
                  variant="text"
                  icon={<ArrowLeftIcon />}
                  disabled={preview || !canPrevious || submitting}
                  aria-label="上一个"
                  title="上一个工作项"
                  onClick={() => postMessage({ type: "workbench/previous-item" })}
                />
                <Button
                  size="small"
                  variant="text"
                  icon={<ArrowRightIcon />}
                  disabled={preview || !canNext || submitting}
                  aria-label="下一个"
                  title="下一个工作项"
                  onClick={() => postMessage({ type: "workbench/next-item" })}
                />
              </span>
            </>
          }
          actions={
            <>
              <Button
                tag="button"
                size="small"
                variant="text"
                shape="square"
                icon={<RefreshIcon />}
                disabled={preview || submitting || loading || connecting}
                aria-label="刷新详情"
                title={connecting ? "正在重连" : "刷新详情"}
                onClick={() => postMessage({ type: "workbench/refresh" })}
              />
              <DetailTools detail={detail} personal={!viewingMember} busy={loading || submitting} />
            </>
          }
        />
        {preview || loading || submitting ? (
          <div className="detail-loading-bar" aria-hidden="true" />
        ) : null}
      </div>
      <div className={loading && !preview ? "detail-content is-loading" : "detail-content"}>
        {projectContext ? (
          <Button
            className="detail-project-context"
            variant="text"
            size="small"
            title="返回团队任务列表"
            disabled={!preview && (submitting || loading)}
            onClick={handleBack}
          >
            {projectContext}
          </Button>
        ) : null}
        {submitting ? <Loading size="small" text="正在提交, 请稍候..." /> : null}
        {!preview && loading && !submitting ? <Loading size="small" text="正在加载..." /> : null}
        {error ? (
          <ErrorBanner
            retryDisabled={submitting || loading || connecting}
            onRetry={() => postMessage({ type: "workbench/refresh" })}
          >
            {error}
          </ErrorBanner>
        ) : null}
        <div className="detail-heading">
          <div className="detail-heading-row">
            <span className="detail-kind">
              <button
                type="button"
                className="detail-reference"
                aria-label={`复制工作项标识 ${reference}`}
                title={`双击复制 ${detail.kind}#${detail.id}`}
                onDoubleClick={(event) => {
                  event.preventDefault();
                  copyReference();
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  copyReference();
                }}
              >
                {detail.kind === "story" ? "需求" : detail.kind === "task" ? "任务" : "Bug"} #
                {detail.id}
              </button>
              <span
                className="detail-status-pill"
                data-tone={
                  detail.terminal
                    ? "success"
                    : detail.kind === "bug" && detail.statusKey === "active"
                      ? "danger"
                      : detail.statusKey === "doing"
                        ? "info"
                        : "neutral"
                }
              >
                {itemStatusLabel(detail)}
              </span>
              {formatPriority(detail.priority) ? (
                <span
                  className="detail-status-pill"
                  data-tone={priorityTone(detail.priority)}
                  title={`优先级 ${formatPriority(detail.priority)}`}
                >
                  {formatPriority(detail.priority)}
                </span>
              ) : null}
              {detail.kind === "bug" && formatSeverity(detail.severity) ? (
                <span
                  className="detail-status-pill"
                  data-tone={severityTone(detail.severity)}
                  title={`严重程度: ${formatSeverity(detail.severity)}`}
                >
                  {formatSeverity(detail.severity)}
                </span>
              ) : null}
              {detail.kind === "bug" && detail.confirmed === false ? (
                <span className="detail-status-pill" data-tone="warning">
                  未确认
                </span>
              ) : null}
              {!detail.terminal &&
              (detail.dueState === "overdue" || detail.dueState === "today") ? (
                <span
                  className="detail-status-pill"
                  data-tone={detail.dueState === "overdue" ? "danger" : "warning"}
                >
                  {detail.dueState === "overdue" ? "已逾期" : "今天到期"}
                </span>
              ) : null}
            </span>
            <div className="detail-heading-actions">
              <AgentAction item={detail} square />
              {commitMessageEnabled && detail.kind !== "story" ? (
                <Button
                  tag="button"
                  size="small"
                  variant="text"
                  shape="square"
                  icon={<AiGitBranchIcon />}
                  loading={generatingCommit}
                  disabled={loading || submitting || generatingCommit}
                  aria-label="生成提交"
                  title={`生成提交: 根据暂存改动生成提交信息, 关联 ${detail.kind}#${detail.id}`}
                  onClick={() => {
                    if (detail.kind !== "story")
                      postMessage({
                        type: "workbench/generate-commit",
                        kind: detail.kind,
                        id: detail.id,
                      });
                  }}
                />
              ) : null}
              {canExport ? (
                <Button
                  tag="button"
                  size="small"
                  variant="text"
                  shape="square"
                  icon={<FileExportIcon />}
                  disabled={preview || loading || submitting}
                  aria-label="导出详情"
                  title="导出详情"
                  onClick={() => postMessage({ type: "workbench/export-detail" })}
                />
              ) : null}
              <Button
                size="small"
                variant="text"
                shape="square"
                icon={<JumpIcon />}
                aria-label="在禅道中打开"
                title="在禅道中打开"
                onClick={() => postMessage({ type: "workbench/open-item", url: detail.url })}
              />
            </div>
          </div>
          <h1>{detail.title}</h1>
        </div>
        <dl className="detail-meta">
          {detail.kind === "story" ? (
            <Meta label="所处阶段" value={itemStageLabel(detail)} />
          ) : null}
          <Meta label="指派给" value={detail.assignee} />
          <Meta
            label="创建人"
            value={formatPersonWithDate(detail.openedBy, detail.openedAt)}
            title={detail.openedAt}
          />
          {detail.kind === "bug" ? (
            <Meta label="Bug 类型" value={formatItemType("bug", detail.type, detail.typeLabel)} />
          ) : null}
          {detail.kind === "task" ? (
            <Meta label="任务类型" value={formatItemType("task", detail.type, detail.typeLabel)} />
          ) : null}
          {detail.kind === "task" ? <Meta label="预计开始" value={detail.startDate} date /> : null}
          {detail.kind === "task" ? (
            <Meta label="实际开始" value={detail.realStarted?.slice(0, 10)} date />
          ) : null}
          {detail.kind !== "story" ? (
            <Meta
              label="截止日期"
              value={detail.deadline}
              date
              dateTone={
                !detail.terminal && detail.dueState === "overdue"
                  ? "danger"
                  : !detail.terminal && detail.dueState === "today"
                    ? "warning"
                    : undefined
              }
            />
          ) : null}
          <Meta label="所属产品" value={detail.product} />
          <Meta label="所属项目" value={detail.project} />
          <Meta label="所属执行" value={detail.execution} />
          <Meta label="所属模块" value={detail.module} />
          {detail.kind === "story" ? <Meta label="所属计划" value={detail.plan} /> : null}
          {detail.kind === "story" ? (
            <Meta label="需求来源" value={formatStorySource(detail.source)} />
          ) : null}
          {detail.kind === "story" && detail.estimateHours !== undefined ? (
            <Meta label="预计工时" value={formatHours(detail.estimateHours)} />
          ) : null}
          {detail.kind === "bug" ? <Meta label="影响版本" value={detail.openedBuild} /> : null}
          {detail.kind === "bug" && detail.activatedCount ? (
            <Meta label="激活次数" value={`${detail.activatedCount} 次`} />
          ) : null}
          {detail.kind === "bug" ? (
            <Meta label="解决方案" value={formatResolution(detail.resolution)} />
          ) : null}
          {detail.kind === "bug" ? <Meta label="解决版本" value={detail.resolvedBuild} /> : null}
          {detail.kind === "bug" ? (
            <Meta
              label="解决人"
              value={formatPersonWithDate(detail.resolvedBy, detail.resolvedAt)}
              title={detail.resolvedAt}
            />
          ) : null}
          {detail.kind === "task" ? (
            <Meta
              label="完成人"
              value={formatPersonWithDate(detail.finishedBy, detail.finishedAt)}
              title={detail.finishedAt}
            />
          ) : null}
        </dl>
        {preview ? (
          <>
            <section className="detail-section detail-skeleton-section" aria-label="正在加载详情">
              <h2>描述</h2>
              <Skeleton animation="gradient" theme="paragraph" />
            </section>
            <section className="detail-section detail-skeleton-section">
              <h2>历史记录</h2>
              <Skeleton animation="gradient" theme="paragraph" />
            </section>
          </>
        ) : (
          <>
            {detail.story || detail.task || detail.parentTask ? (
              <section className="detail-section related-items" aria-label="相关工作项">
                <h2>相关工作项</h2>
                <dl className="related-links">
                  {[
                    {
                      key: "parent",
                      kind: "task" as const,
                      label: "父任务",
                      item: detail.parentTask,
                    },
                    { key: "story", kind: "story" as const, label: "相关需求", item: detail.story },
                    { key: "task", kind: "task" as const, label: "相关任务", item: detail.task },
                  ].map(({ key, kind, label, item }) =>
                    item ? (
                      <div key={key}>
                        <dt>{label}</dt>
                        <dd>
                          <Button
                            variant="text"
                            disabled={submitting}
                            onClick={() =>
                              postMessage({ type: "workbench/open-related", kind, id: item.id })
                            }
                          >
                            #{item.id} {item.title}
                          </Button>
                        </dd>
                      </div>
                    ) : null,
                  )}
                </dl>
              </section>
            ) : null}
            {detail.kind === "task" ? (
              <EffortSection detail={detail} submitting={submitting} actionError={actionError} />
            ) : null}
            {detail.attachments?.length ? (
              <section className="detail-section detail-attachments" aria-label="附件">
                <h2>附件 ({detail.attachments.length})</h2>
                <ul className="detail-attachment-list">
                  {detail.attachments.map((file) => {
                    const size = formatFileSize(file.size);
                    return (
                      <li key={file.id} className="detail-attachment-row">
                        <Button
                          variant="text"
                          size="small"
                          className="detail-attachment-link"
                          icon={<DownloadIcon />}
                          title={`下载附件: ${file.name}`}
                          onClick={() =>
                            postMessage({
                              type: "workbench/download-attachment",
                              id: file.id,
                              name: file.name,
                              url: file.url,
                            })
                          }
                        >
                          <span className="detail-attachment-name">{file.name}</span>
                          {size ? <span className="detail-attachment-size">{size}</span> : null}
                        </Button>
                        <Button
                          variant="text"
                          size="small"
                          shape="square"
                          className="detail-attachment-open"
                          icon={<JumpIcon />}
                          aria-label={`在禅道中打开附件 ${file.name}`}
                          title="在禅道中打开"
                          onClick={() =>
                            postMessage({ type: "workbench/open-item", url: file.url })
                          }
                        />
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
            <DetailContent
              detail={detail}
              submitting={submitting}
              editDisabled={loading || connecting || !connectionReady || detail.offline}
              actionError={actionError}
            />
          </>
        )}
      </div>
      <div className="detail-sticky-footer">
        {preview ? (
          <div className="detail-footer-loading muted" role="status">
            <Loading size="small" /> 正在加载详情...
          </div>
        ) : draftReady ? (
          <ActionPanel
            key={`${detail.kind}:${detail.id}:${resetSeq}:${completedRevision}`}
            detail={detail}
            disabled={submitting}
            submissionBlocked={
              loading || connecting
                ? "正在刷新, 请稍候."
                : !connectionReady || detail.offline
                  ? "连接或详情尚未恢复, 请刷新后再提交."
                  : undefined
            }
            drafts={drafts}
            assignees={assignees}
            resolveBuilds={resolveBuilds}
            actionError={actionError}
            refreshing={loading || connecting}
          />
        ) : (
          <p className="muted" role="status">
            正在恢复草稿...
          </p>
        )}
      </div>
    </main>
  );
}

function Meta({
  label,
  value,
  title,
  date,
  dateTone,
  tone,
}: {
  label: string;
  value?: string;
  title?: string;
  date?: boolean;
  dateTone?: "danger" | "warning";
  tone?: "neutral" | "info" | "success" | "danger";
}): React.JSX.Element | null {
  return value ? (
    <div>
      <dt>{label}</dt>
      <dd
        className={tone ? "detail-meta-status" : date ? "detail-meta-date" : undefined}
        data-tone={tone ?? dateTone}
        title={title ?? (date ? value : undefined)}
      >
        {value}
      </dd>
    </div>
  ) : null;
}
