import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Button, Dialog } from "tdesign-react";
import type { UpdateStatus } from "./update-state";

const SUCCESS_DURATION_MS = 4000;
type UpdateCheck = {
  build: number | null;
  dismissedBuild: number;
  retryAfterMs: number;
  failed?: true;
};
export interface UpdateController {
  check(): Promise<void>;
}

async function requestUpdate<T>(
  method: "check" | "status" | "install" | "dismiss",
  input?: unknown,
) {
  const { output } = await window.orca.host.call("plugin.request", {
    name: `zentao.update.${method}`,
    ...(input === undefined ? {} : { input }),
    timeoutMs: method === "install" ? 60_000 : 30_000,
  });
  return output as T;
}

export function UpdateBanner({
  ref,
  notify,
}: {
  ref?: Ref<UpdateController>;
  notify?: (level: "success" | "error", message: string) => void;
} = {}) {
  const [available, setAvailable] = useState<number | null>(null);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState<number>();
  const [dismissedBuild, setDismissedBuild] = useState<number>();
  const [expiredSuccess, setExpiredSuccess] = useState<number>();
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const manualCheck = useRef<(() => Promise<void>) | undefined>(undefined);
  useImperativeHandle(
    ref,
    () => ({
      check: async () => {
        await manualCheck.current?.();
      },
    }),
    [],
  );
  const installing = status?.state === "installing";
  const installedAt = status?.state === "installed" ? status.at : undefined;
  const releaseChanged =
    status?.state === "failed" && status.reason === "release_changed" ? status : undefined;

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let revision = 0;
    const check = async (force = false) => {
      const current = ++revision;
      window.clearTimeout(timer);
      let delay = 60_000;
      try {
        const { build, dismissedBuild, retryAfterMs, failed } = await requestUpdate<UpdateCheck>(
          "check",
          force ? { force: true } : undefined,
        );
        if (!active || current !== revision) return;
        setAvailable(build);
        setDismissedBuild((current) =>
          force && build ? 0 : Math.max(current ?? 0, dismissedBuild ?? 0),
        );
        if (force && (failed || !build))
          notifyRef.current?.(
            failed ? "error" : "success",
            failed ? "检查更新失败, 请稍后重试" : "禅道工作台已是最新版本",
          );
        delay = Number.isFinite(retryAfterMs) ? Math.max(1000, retryAfterMs) : 30 * 60_000;
      } catch {
        if (current !== revision) return;
        if (active && force) notifyRef.current?.("error", "检查更新失败, 请稍后重试");
        // Retry if Orca was reloading the panel or its worker.
      }
      if (active) timer = window.setTimeout(() => void check(), delay);
    };
    let manual: Promise<void> | undefined;
    manualCheck.current = () =>
      (manual ??= check(true).finally(() => {
        manual = undefined;
      }));
    void check();
    if (!releaseChanged) {
      void requestUpdate<UpdateStatus | null>("status")
        .then((result) => {
          if (active) setStatus((current) => current ?? result);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      manualCheck.current = undefined;
      window.clearTimeout(timer);
    };
  }, [releaseChanged]);

  useEffect(() => {
    if (!installing) return;
    let active = true;
    let timer: number | undefined;
    const read = async () => {
      try {
        const result = await requestUpdate<UpdateStatus | null>("status");
        if (active && result && result.state !== "installing") {
          setStatus(result);
          return;
        }
      } catch {
        // Orca can briefly interrupt the bridge while reloading the installed plugin.
      }
      if (active) timer = window.setTimeout(read, 1000);
    };
    void read();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [installing]);

  useEffect(() => {
    if (installedAt === undefined) return;
    const remaining = installedAt + SUCCESS_DURATION_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setExpiredSuccess(installedAt), remaining);
    return () => window.clearTimeout(timer);
  }, [installedAt]);

  async function install(build: number, approve = false) {
    setBusy(true);
    try {
      const result = await requestUpdate<UpdateStatus>("install", { build, approve });
      setStatus(result);
    } catch {
      setStatus({ state: "failed", build, at: Date.now(), reason: "request_failed" });
    } finally {
      setBusy(false);
    }
  }

  const approval =
    status?.state === "approval" &&
    dismissedBuild !== undefined &&
    status.build > dismissedBuild &&
    (!available || available === status.build)
      ? status
      : undefined;
  const target =
    status?.state === "installed" && available !== null && available <= status.build
      ? null
      : available;
  const working = busy || installing;
  const failure =
    status?.state === "failed" && (!target || status.build === target) ? status : null;
  const dismissibleBuild = !working ? (approval?.build ?? target ?? failure?.build) : undefined;
  const visible =
    working ||
    (dismissibleBuild !== undefined &&
      dismissedBuild !== undefined &&
      dismissibleBuild > dismissedBuild);
  const showSuccess =
    installedAt !== undefined &&
    expiredSuccess !== installedAt &&
    Date.now() - installedAt < SUCCESS_DURATION_MS;
  let title = "发现新版本";
  let detail: string | undefined;
  if (working) title = "正在升级...";
  else if (approval) title = "升级需要授权";
  else if (failure) {
    title = "升级失败";
    if (failure.reason === "install_timeout") detail = "安装超时, 请重试.";
    else if (failure.reason === "release_changed") detail = "可用版本已变化, 请重试.";
    else if (failure.reason === "worker_start_rolled_back")
      detail = "新版后台启动失败, 已恢复上个版本.";
    else if (failure.reason === "worker_rollback_failed")
      detail = "旧版安装文件已恢复, 请重新安装.";
    else detail = "可在 Orca 插件日志查看原因.";
  }
  return (
    <>
      {visible && (
        <div className="orca-update-notice" data-error={Boolean(failure && !working)}>
          <span className="orca-update-label" role="status">
            <strong>{title}</strong>
            {detail && <span>{detail}</span>}
          </span>
          {!installing && (
            <div className="orca-update-actions">
              {approval && !busy ? (
                <Button size="small" theme="primary" onClick={() => setDismissed(undefined)}>
                  查看授权
                </Button>
              ) : target ? (
                <Button
                  size="small"
                  theme="primary"
                  loading={busy}
                  onClick={() => void install(target)}
                >
                  {failure ? "重试" : "立即升级"}
                </Button>
              ) : null}
              {dismissibleBuild !== undefined && (
                <Button
                  size="small"
                  variant="text"
                  shape="square"
                  aria-label="关闭升级提示"
                  title="关闭升级提示"
                  onClick={() => {
                    setDismissedBuild(dismissibleBuild);
                    void requestUpdate("dismiss", dismissibleBuild).catch(() => {});
                  }}
                >
                  <span aria-hidden="true">&times;</span>
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {showSuccess && (
        <div className="orca-update-notice" role="status">
          禅道工作台已升级
        </div>
      )}
      {approval && (
        <Dialog
          visible={!working && dismissed !== approval.at}
          header="确认 Orca 插件升级"
          confirmBtn="授权并升级"
          onConfirm={() => void install(approval.build, true)}
          onClose={() => setDismissed(approval.at)}
        >
          <div className="orca-update-permissions">{approval.details}</div>
        </Dialog>
      )}
    </>
  );
}
