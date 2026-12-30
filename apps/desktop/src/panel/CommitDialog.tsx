import type { CommitGenerationInput } from "@zentao-workbench/workbench/commit-types";
import { useEffect, useRef, useState } from "react";
import { Button, Dialog, Input, Loading, Textarea } from "tdesign-react";
import type { CommitReply, CommitRequest } from "../panel-protocol";
import { useCommitGeneration } from "./use-commit-generation";

export function CommitDialog({
  item,
  request,
  copy,
  close,
  configure,
}: {
  item: Pick<CommitGenerationInput, "kind" | "id">;
  request(message: CommitRequest): Promise<CommitReply>;
  copy(text: string): Promise<boolean>;
  close(): void;
  configure(): void;
}) {
  const state = useCommitGeneration(item, request);
  const { repository, setRepository, message, error, setError, loading, busy, generate, cancel } =
    state;
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const [editingRepository, setEditingRepository] = useState(false);
  useEffect(
    () => () => {
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
    },
    [],
  );
  const hasSecondaryActions = Boolean(busy || message || (!state.committed && state.hasResult));
  return (
    <Dialog
      visible
      placement="center"
      className="desktop-commit-dialog"
      dialogClassName="desktop-commit-card"
      header={`生成提交: ${item.kind}#${item.id}`}
      width="min(580px, calc(100cqw - 24px))"
      closeOnOverlayClick={false}
      onClose={() => {
        if (!state.actionBusy) close();
      }}
      closeBtn={!state.actionBusy}
      closeOnEscKeydown={!state.actionBusy}
      footer={
        <>
          {hasSecondaryActions ? (
            <div className="commit-footer-secondary">
              {busy ? (
                <Button variant="outline" onClick={() => void cancel()}>
                  取消生成
                </Button>
              ) : null}
              {message ? (
                <Button
                  variant="outline"
                  onClick={() =>
                    void copy(message).then((ok) => {
                      if (copyTimer.current !== undefined) {
                        window.clearTimeout(copyTimer.current);
                        copyTimer.current = undefined;
                      }
                      setCopied(ok);
                      if (ok) {
                        copyTimer.current = window.setTimeout(() => {
                          copyTimer.current = undefined;
                          setCopied(false);
                        }, 2000);
                      } else {
                        setError("复制失败, 请选中文字复制");
                      }
                    })
                  }
                >
                  {copied ? "已复制" : "复制"}
                </Button>
              ) : null}
              {!state.committed && state.hasResult ? (
                <Button
                  tag="button"
                  theme="default"
                  variant="outline"
                  loading={busy || loading}
                  disabled={
                    loading ||
                    !state.ready ||
                    !state.configured ||
                    busy ||
                    state.actionBusy ||
                    Boolean(state.committed) ||
                    !repository.trim()
                  }
                  onClick={() => {
                    setCopied(false);
                    void generate();
                  }}
                >
                  重新生成
                </Button>
              ) : null}
            </div>
          ) : null}
          <div className="commit-footer-primary">
            {!state.committed && !state.hasResult && (
              <Button
                tag="button"
                theme="primary"
                variant="base"
                loading={busy || loading}
                disabled={
                  loading ||
                  !state.ready ||
                  !state.configured ||
                  busy ||
                  state.actionBusy ||
                  Boolean(state.committed) ||
                  !repository.trim()
                }
                onClick={() => {
                  setCopied(false);
                  void generate();
                }}
              >
                生成
              </Button>
            )}
            {state.commitAction && !state.committed && (
              <>
                <Button
                  theme="primary"
                  variant="outline"
                  disabled={busy || state.actionBusy || state.commitBlocked || !message.trim()}
                  onClick={() => void state.commit(false)}
                >
                  提交
                </Button>
                {state.commitAction.destination && (
                  <Button
                    theme="primary"
                    disabled={busy || state.actionBusy || state.commitBlocked || !message.trim()}
                    onClick={() => void state.commit(true)}
                  >
                    提交并推送
                  </Button>
                )}
              </>
            )}
            {state.committed && !state.pushed && state.commitAction?.destination && (
              <Button
                theme="primary"
                loading={state.actionBusy}
                disabled={state.actionBusy}
                onClick={() => void state.commit(true)}
              >
                推送
              </Button>
            )}
          </div>
        </>
      }
    >
      <div className="commit-generation-form">
        <div className="commit-context-card">
          {loading ? (
            <p className="muted" role="status">
              正在读取 AI 配置和当前仓库...
            </p>
          ) : state.repositorySource === "host" && !editingRepository ? (
            <div className="commit-catalog-status">
              <span className="commit-repository-summary" title={repository}>
                当前仓库: {repository}
              </span>
              <Button
                variant="text"
                size="small"
                onClick={() => setEditingRepository(true)}
                disabled={busy || state.actionBusy || Boolean(state.committed)}
              >
                更换仓库
              </Button>
            </div>
          ) : (
            <div className="commit-generation-field">
              <span>仓库目录</span>
              <Input
                aria-label="仓库目录"
                value={repository}
                onChange={setRepository}
                disabled={busy || loading || state.actionBusy || Boolean(state.committed)}
                placeholder="本机 Git 仓库的绝对路径"
              />
            </div>
          )}
          <div className="commit-catalog-status">
            <span>
              {state.sourceLabel}
              {state.ready ? ` / ${state.modelLabel}` : ""}
            </span>
            <Button
              variant="text"
              size="small"
              disabled={busy || loading || state.actionBusy}
              onClick={configure}
            >
              AI 配置
            </Button>
          </div>
          {state.commitAction && (
            <dl className="commit-git-meta muted">
              <div>
                <dt>分支</dt>
                <dd>{state.commitAction.branch}</dd>
              </div>
              <div>
                <dt>提交身份</dt>
                <dd>{state.commitAction.author}</dd>
              </div>
              {state.commitAction.committer !== state.commitAction.author && (
                <div>
                  <dt>提交者</dt>
                  <dd>{state.commitAction.committer}</dd>
                </div>
              )}
              {state.commitAction.destination && (
                <div>
                  <dt>推送到</dt>
                  <dd>
                    {state.commitAction.destination} / {state.commitAction.remote}
                  </dd>
                </div>
              )}
            </dl>
          )}
        </div>
        {!loading && state.ready && !state.configured && (
          <p className="muted">请先在 AI 配置中保存生成来源和模型.</p>
        )}
        {state.commitUnavailable && <p className="muted">{state.commitUnavailable}</p>}
        {(error || state.actionBusy || state.committed) && (
          <section
            className="commit-feedback"
            data-tone={error ? "error" : state.actionBusy ? "info" : "success"}
            role={error ? "alert" : "status"}
          >
            {state.committed && (
              <strong>
                已提交 {state.committed.slice(0, 8)}
                {state.pushed ? ", 已推送" : ", 未推送"}
              </strong>
            )}
            {state.actionBusy && <div>正在执行 Git 操作...</div>}
            {error && <div>{error}</div>}
          </section>
        )}
        {busy && !loading && !state.hasResult ? (
          <div className="desktop-dialog-loading" role="status">
            <Loading size="small" />
            <span>正在分析暂存改动并生成提交信息...</span>
          </div>
        ) : null}
        {state.hasResult ? (
          <Textarea
            aria-label="生成的提交信息"
            value={message}
            readonly={Boolean(state.committed)}
            disabled={busy || state.actionBusy}
            autosize
            onChange={(value) => {
              state.editMessage(value);
              setCopied(false);
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
