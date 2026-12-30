import type { CommitGenerationInput } from "@zentao-workbench/workbench/commit-types";
import { useEffect, useRef, useState } from "react";
import type { CommitActionInfo, RequestCommit } from "../panel-protocol";
import { useCommitConfiguration } from "./use-commit-configuration";

export type { RequestCommit } from "../panel-protocol";

export function useCommitGeneration(
  item: Pick<CommitGenerationInput, "kind" | "id">,
  request: RequestCommit,
) {
  const configuration = useCommitConfiguration(request);
  const { repository, setRepository } = configuration;
  const [message, setMessage] = useState("");
  const [hasResult, setHasResult] = useState(false);
  const [commitAction, setCommitAction] = useState<CommitActionInfo>();
  const actionToken = useRef<string | undefined>(undefined);
  actionToken.current = commitAction?.token;
  const [commitUnavailable, setCommitUnavailable] = useState<string>();
  const [actionBusy, setActionBusy] = useState(false);
  const [committed, setCommitted] = useState<string>();
  const [pushed, setPushed] = useState(false);
  const [commitBlocked, setCommitBlocked] = useState(false);
  const writing = useRef(false);
  const { setError } = configuration;
  const [busy, setBusy] = useState(false);
  const [owner] = useState(
    () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  );
  const sequence = useRef(0);
  const running = useRef<string | undefined>(undefined);
  const active = useRef(true);
  const autoStarted = useRef(false);
  const latestGenerate = useRef<(() => Promise<void>) | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (actionToken.current)
        void request({ type: "desktop/commit-release", token: actionToken.current }).catch(
          () => {},
        );
      if (running.current)
        void request({ type: "desktop/commit-cancel", operationId: running.current }).catch(
          () => {},
        );
    };
  }, [request]);

  const state = {
    ...configuration,
    setRepository(value: string) {
      if (writing.current || running.current) return;
      if (commitAction)
        void request({ type: "desktop/commit-release", token: commitAction.token }).catch(() => {});
      setRepository(value);
      setCommitAction(undefined);
      setHasResult(false);
      setMessage("");
      setCommitted(undefined);
      setPushed(false);
      setCommitBlocked(false);
    },
    message,
    hasResult,
    editMessage: setMessage,
    commitAction,
    commitUnavailable,
    actionBusy,
    committed,
    pushed,
    commitBlocked,
    async commit(push: boolean) {
      if (
        !commitAction ||
        writing.current ||
        running.current ||
        (!committed && (commitBlocked || !message.trim()))
      )
        return;
      writing.current = true;
      setActionBusy(true);
      setError("");
      try {
        const reply = await request(
          committed
            ? { type: "desktop/commit-push", token: commitAction.token }
            : { type: "desktop/commit-execute", token: commitAction.token, message, push },
        );
        if (!active.current) return;
        if (reply.committed) setCommitted(reply.committed);
        setPushed(reply.pushed === true);
        if (reply.error) {
          setError(reply.error);
          if (!reply.committed && !committed) setCommitBlocked(true);
        }
      } catch {
        if (active.current) {
          setError("Git 操作结果未能确认, 请检查仓库状态后再操作");
          if (!committed) setCommitBlocked(true);
        }
      } finally {
        writing.current = false;
        if (active.current) setActionBusy(false);
      }
    },
    busy,
    cancel: () =>
      running.current
        ? request({ type: "desktop/commit-cancel", operationId: running.current }).catch(() => {})
        : Promise.resolve(),
    async generate() {
      if (running.current || writing.current) return;
      const operationId = `${owner}-${++sequence.current}`;
      running.current = operationId;
      setBusy(true);
      setError("");
      setMessage("");
      setHasResult(false);
      setCommitAction(undefined);
      setCommitUnavailable(undefined);
      setCommitted(undefined);
      setPushed(false);
      setCommitBlocked(false);
      try {
        const result = await request({
          type: "desktop/commit-generate",
          operationId,
          input: {
            ...item,
            repository: repository.trim(),
            ...(configuration.repositorySource === "host"
              ? { useWorkspaceRepository: true as const }
              : {}),
          },
        });
        if (!active.current) return;
        setMessage(result.message ?? "");
        setHasResult(Boolean(result.message));
        setCommitAction(result.commitAction);
        setCommitUnavailable(result.commitUnavailable);
        if (result.repository && result.repository !== repository) setRepository(result.repository);
        setError(result.error ?? "");
        if (!result.error && result.message) configuration.acceptSaved(result);
      } catch {
        if (active.current) setError("生成请求失败, 请检查插件日志后重试");
      } finally {
        running.current = undefined;
        if (active.current) setBusy(false);
      }
    },
  };
  latestGenerate.current = state.generate;
  useEffect(() => {
    if (
      autoStarted.current ||
      configuration.loading ||
      !configuration.ready ||
      !configuration.configured ||
      configuration.error ||
      configuration.repositorySource !== "host" ||
      !repository.trim()
    )
      return;
    autoStarted.current = true;
    void latestGenerate.current?.();
  }, [
    configuration.loading,
    configuration.ready,
    configuration.configured,
    configuration.error,
    configuration.repositorySource,
    repository,
  ]);
  return state;
}
