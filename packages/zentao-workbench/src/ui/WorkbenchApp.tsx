import type { ExtensionViewState } from "@zentao-workbench/protocol";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { CloseIcon, InfoCircleIcon } from "tdesign-icons-react";
import { Skeleton } from "tdesign-react";
import { useWorkbenchBridge } from "./workbench/bridge";
import { ConnectionFailure, ConnectionPage } from "./workbench/ConnectionPage";
import { OpenIdRequest } from "./workbench/open-id-request";
import { useActionDrafts } from "./workbench/useActionDrafts";
import { Workbench } from "./workbench/Workbench";

interface Toast {
  id: number;
  level: "info" | "success" | "error";
  message: string;
}

const TOAST_DURATION_MS = 3600;
const ERROR_TOAST_DURATION_MS = 5000;
let nextToastId = 0;

export function WorkbenchApp(): React.JSX.Element {
  const { connect, subscribe, openLogs } = useWorkbenchBridge();
  const [state, setState] = useState<ExtensionViewState>();
  const [openIdRequested, setOpenIdRequested] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismissToast = (id: number) =>
    setToasts((current) => current.filter((entry) => entry.id !== id));

  useEffect(() => {
    const timers = new Set<number>();
    const disconnect = subscribe((message) => {
      if (message.type === "state/update") {
        // Fast replies can arrive in one React batch. Forms must observe the
        // write starting before its result so an accepted reply also resets.
        if (message.state.workbench.submitting) flushSync(() => setState(message.state));
        else setState(message.state);
        return;
      }
      if (message.type === "workbench/show-open-id") {
        setOpenIdRequested(true);
        return;
      }
      if (message.type !== "notification") return;
      const toast: Toast = {
        id: nextToastId++,
        level: message.level,
        message: message.message,
      };
      setToasts((current) => [...current, toast]);
      const timer = window.setTimeout(
        () => {
          timers.delete(timer);
          setToasts((current) => current.filter((entry) => entry.id !== toast.id));
        },
        toast.level === "error" ? ERROR_TOAST_DURATION_MS : TOAST_DURATION_MS,
      );
      timers.add(timer);
    });
    const disconnectHost = connect();
    return () => {
      disconnect();
      for (const timer of timers) window.clearTimeout(timer);
      disconnectHost();
    };
  }, [connect, subscribe]);

  return (
    <>
      <OpenIdRequest.Provider
        value={{ requested: openIdRequested, acknowledge: setOpenIdRequested }}
      >
        {state ? <AppContent state={state} /> : <WorkbenchSkeleton />}
      </OpenIdRequest.Provider>
      {toasts.length > 0 ? (
        <div className="toast-stack" role="status">
          {toasts.map((toast) => (
            <div className={`toast toast-${toast.level}`} key={toast.id}>
              <span className="toast-dot" aria-hidden="true" />
              <span className="toast-text">{toast.message}</span>
              {toast.level === "error" && openLogs ? (
                <button
                  type="button"
                  className="toast-close"
                  aria-label="查看运行日志"
                  title="查看运行日志"
                  onClick={() => {
                    dismissToast(toast.id);
                    openLogs();
                  }}
                >
                  <InfoCircleIcon aria-hidden="true" />
                </button>
              ) : null}
              <button
                type="button"
                className="toast-close"
                aria-label="关闭提示"
                onClick={() => dismissToast(toast.id)}
              >
                <CloseIcon aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function WorkbenchSkeleton(): React.JSX.Element {
  return (
    <main className="workbench-shell" aria-busy="true" aria-label="正在恢复工作台">
      <header className="workbench-header">
        <h1>我的工作项</h1>
      </header>
      <p className="muted" role="status">
        正在恢复工作台...
      </p>
      <Skeleton animation="none" theme="paragraph" />
    </main>
  );
}

function AppContent({ state }: { state: ExtensionViewState }): React.JSX.Element {
  const { baseUrl, account } = state.connection.profile;
  const { requestDraft } = useWorkbenchBridge();
  const { drafts, error } = useActionDrafts(
    baseUrl,
    account,
    state.actionDraftsAvailable ? requestDraft : undefined,
  );
  useEffect(() => {
    const flush = () => void drafts.flush();
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [drafts]);
  const hasContent = Boolean(
    state.workbench.cached ||
      state.workbench.lastUpdatedAt ||
      state.workbench.selected ||
      state.workbench.memberView ||
      state.workbench.projectBrowse?.projectsLoaded ||
      Object.values(state.workbench.browse ?? {}).some((entry) => entry.loaded) ||
      state.workbench.storiesLoaded ||
      state.workbench.stories?.length ||
      state.workbench.tasks.length ||
      state.workbench.bugs.length,
  );
  if (state.connection.status === "connecting" && !hasContent && !state.connection.showSettings) {
    return <WorkbenchSkeleton />;
  }
  const requiresConfiguration =
    state.connection.status === "unconfigured" ||
    state.connection.status === "authentication-error";
  if (state.connection.showSettings || requiresConfiguration)
    return <ConnectionPage state={state} canGoBack={!requiresConfiguration} />;
  if (state.connection.status === "connection-error" && !hasContent)
    return <ConnectionFailure state={state} />;
  return (
    <>
      {error && (
        <p role="alert">{error === "read" ? "草稿恢复失败" : "草稿保存失败, 请保留当前面板"}</p>
      )}
      <Workbench
        key={JSON.stringify([baseUrl, account, state.workbench.memberView?.member.id ?? "self"])}
        state={state}
        drafts={drafts}
      />
    </>
  );
}
