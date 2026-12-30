import "tdesign-react/es/_util/react-19-adapter.js";
import type { ExtensionToWebviewMessage, WorkMember } from "@zentao-workbench/protocol";
import { PageFind, WorkbenchApp, WorkbenchBridgeContext } from "@zentao-workbench/workbench/ui";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { Button, ConfigProvider, Dialog, Input, type InputRef, Loading } from "tdesign-react";
import {
  clearDiagnosticLogs,
  type DiagnosticLogEntry,
  formatDiagnosticLogs,
  hostRequestFailure,
  logWorkbench,
  panelOperation,
  panelTrace,
  readDiagnosticLogs,
} from "../logging";
import {
  type CommitReply,
  type CommitRequest,
  type ExportArchive,
  isExportRequest,
  isTransferRequest,
  type PanelCapabilities,
  type PanelEvent,
  type PanelRequest,
  type PanelTransport,
  prepareAgentContent,
  requestPanelDraft,
} from "../panel-protocol";
import { createPanelStateClient } from "../panel-state";
import {
  type BrowseNavigation,
  browseNavigation,
  previewBrowseNavigation,
} from "./browse-navigation";
import { PanelImageLoader } from "./image-loader";
import { nextListRefreshAt } from "./list-refresh";
import { useAgentHandoff } from "./use-agent-handoff";

const CommitDialog = lazy(() =>
  import("./CommitDialog").then((module) => ({ default: module.CommitDialog })),
);
const CommitSettings = lazy(() =>
  import("./CommitSettings").then((module) => ({ default: module.CommitSettings })),
);
const ImagePreview = lazy(() =>
  import("./ImagePreview").then((module) => ({ default: module.ImagePreview })),
);

function SearchGlyph(): React.JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </svg>
  );
}

function CheckGlyph(): React.JSX.Element {
  return (
    <svg
      className="desktop-picker-check"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function parseAgentTargetLabel(
  label: string,
):
  | { title: string; agent: string; status: string; tone: "success" | "warning" | "info" }
  | undefined {
  const match = /^(.+?)\s+\(([^,()]+),\s*([^()]+)\)$/.exec(label);
  if (!match) return undefined;
  const [, title, agent, status] = match;
  if (!title || !agent || !status) return undefined;
  const tone = status.includes("进行中") ? "warning" : status.includes("等待") ? "info" : "success";
  return { title, agent, status, tone };
}

type Confirmation = Extract<PanelEvent, { type: "desktop/confirmation" }>;
type ExportResult = Extract<PanelEvent, { type: "desktop/export" }>;
type PreparedArchive = ExportArchive & { save(): Promise<boolean> };
type Transfer = Extract<PanelEvent, { type: "desktop/copy" }> | ExportResult | PreparedArchive;
type StateUpdate = Extract<PanelEvent, { type: "state/update" }>;
type Listener = (message: ExtensionToWebviewMessage) => void;
const LIST_HEARTBEAT_MS = 30_000;

export function SharedPanel({
  transport,
  colorScheme = "light",
  footer,
  settingsHeaderActions,
  settingsFooter,
}: {
  transport: PanelTransport;
  colorScheme?: "light" | "dark";
  footer?:
    | ReactNode
    | ((notify: (level: "success" | "error", message: string) => void) => ReactNode);
  settingsHeaderActions?: ReactNode;
  settingsFooter?: ReactNode;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const [page, setPage] = useState<HTMLDivElement | null>(null);
  const bindPage = useCallback((element: HTMLDivElement | null) => {
    pageRef.current = element;
    setPage(element);
  }, []);
  const [capabilities, setCapabilities] = useState<PanelCapabilities>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [members, setMembers] = useState<WorkMember[]>();
  const [activeMemberId, setActiveMemberId] = useState<number | null>(null);
  const [memberCursor, setMemberCursor] = useState(0);
  const [query, setQuery] = useState("");
  const [prepared, setPrepared] = useState<Transfer>();
  const [exporting, setExporting] = useState(false);
  const [savingArchive, setSavingArchive] = useState(false);
  const [image, setImage] = useState<string>();
  const [commit, setCommit] = useState<{ kind: "task" | "bug"; id: number }>();
  const [handoffIdentity, setHandoffIdentity] = useState("");
  const [agentSearch, setAgentSearch] = useState("");
  const [agentCursor, setAgentCursor] = useState(0);
  const agentSearchRef = useRef<InputRef>(null);
  const memberSearchRef = useRef<InputRef>(null);
  const agentListRef = useRef<HTMLDivElement>(null);
  const memberListRef = useRef<HTMLDivElement>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logEntries, setLogEntries] = useState<DiagnosticLogEntry[]>([]);
  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const reply = await transport.request({ type: "desktop/read-logs" }).catch(() => []);
      const workerEntries = Array.isArray(reply)
        ? ((reply as PanelEvent[]).find((event) => event.type === "desktop/logs")?.entries ?? [])
        : [];
      const merged = [...workerEntries, ...readDiagnosticLogs("panel")].sort((a, b) =>
        a.at.localeCompare(b.at),
      );
      setLogEntries(merged);
    } finally {
      setLogsLoading(false);
    }
  }, [transport]);
  const openLogs = useCallback(() => {
    setLogsOpen(true);
    void loadLogs();
  }, [loadLogs]);
  const clearLogs = useCallback(async () => {
    clearDiagnosticLogs();
    await transport.request({ type: "desktop/clear-logs" }).catch(() => {});
    setLogEntries([]);
  }, [transport]);
  const commitRequest = useMemo(
    () =>
      async (message: CommitRequest): Promise<CommitReply> => {
        const events = await transport.request(message);
        const result = Array.isArray(events)
          ? (events as PanelEvent[]).find((event) => event.type === "desktop/commit-result")
          : undefined;
        if (result?.type !== "desktop/commit-result") throw new Error("Invalid commit reply");
        return result;
      },
    [transport],
  );
  const returnFocus = useRef<HTMLElement>(null);
  const images = useMemo(() => new PanelImageLoader(transport), [transport]);
  const requestDraft = useMemo(
    () => (message: Parameters<typeof requestPanelDraft>[1]) =>
      requestPanelDraft((request) => transport.request(request), message),
    [transport],
  );
  const requestState = useMemo(
    () => createPanelStateClient(transport.request.bind(transport)),
    [transport],
  );
  useEffect(() => () => void images.retain([]), [images]);
  const channel = useMemo(() => {
    const listeners = new Set<Listener>();
    let intersecting = typeof IntersectionObserver === "undefined";
    let displayedAssignmentToken: string | undefined;
    let onVisible: (() => void) | undefined;
    const visible = () => {
      const element = pageRef.current;
      return (
        intersecting &&
        !document.hidden &&
        Boolean(element?.getClientRects().length) &&
        !element?.closest("[inert]")
      );
    };
    let refreshAt = Infinity;
    let writing = false;
    let transferring = false;
    let exportRequest: AbortController | undefined;
    let connectionKey = "";
    let latestState: StateUpdate | undefined;
    let navigationVersion = 0;
    let confirmedNavigationVersion = 0;
    let requestedNavigation: { request: BrowseNavigation; connectionKey: string } | undefined;
    const emit = (message: ExtensionToWebviewMessage) => {
      for (const listener of listeners) listener(message);
    };
    const displayState = () => {
      const state = latestState?.state;
      const navigation = requestedNavigation;
      return state && navigation?.connectionKey === connectionKey && !state.connection.showSettings
        ? previewBrowseNavigation(state, navigation.request)
        : state;
    };
    const publishState = () => {
      const state = displayState();
      if (!latestState || !state) return;
      refreshAt = nextListRefreshAt(state);
      emit({ ...latestState, state });
    };
    const report = (message: string) => emit({ type: "notification", level: "error", message });
    const success = (message: string) => emit({ type: "notification", level: "success", message });
    const dismissPrepared = (file: Transfer) => {
      setPrepared((current) => (current === file ? undefined : current));
    };
    const copy = async (text: string, missing?: number) => {
      const copied = await transport.copyText(text).catch(() => false);
      if (copied) success(missing ? `已复制, ${missing} 张图片未能读取` : "已复制");
      return copied;
    };
    const send = async (request: PanelRequest) => {
      const isWrite =
        request.type === "workbench/submit-action" || request.type === "desktop/confirm";
      if (isWrite && writing) return;
      const isTransfer = isTransferRequest(request.type);
      if (isTransfer && transferring) return;
      const isExport = isExportRequest(request.type);
      const exporting = isExport ? new AbortController() : undefined;
      if (isWrite) writing = true;
      if (isTransfer) {
        transferring = true;
        setPrepared(undefined);
      }
      if (exporting) {
        exportRequest = exporting;
        setExporting(true);
      }
      const key = connectionKey;
      const browsing = writing ? undefined : browseNavigation(displayState(), request);
      const navigation = browsing && { request: browsing, connectionKey: key };
      if (navigation) {
        requestedNavigation = navigation;
        navigationVersion++;
        publishState();
      }
      const version = navigationVersion;
      const started = performance.now();
      const operation = transport.correlateRequests ? panelOperation(request.type) : undefined;
      const traceId = operation
        ? Array.from(crypto.getRandomValues(new Uint32Array(2)), (part) =>
            part.toString(16).padStart(8, "0"),
          ).join("")
        : undefined;
      const trace = traceId && operation ? panelTrace(traceId, operation) : undefined;
      let stage = "host request";
      try {
        const reply = await requestState(
          request.type === "workbench/copy-agent" && transport.localExportAvailable === false
            ? { ...request, textOnly: true }
            : request,
          traceId,
        );
        stage = "host reply validation";
        if (!Array.isArray(reply)) throw new Error("Expected an array of panel events");
        const events = reply as PanelEvent[];
        stage = "panel event handling";
        for (const event of events) {
          switch (event.type) {
            case "desktop/agent-content":
            case "desktop/agent-template-result":
              break;
            case "notification":
              if (event.level === "error") logWorkbench("error", `[notice] ${event.message}`);
              if (!event.assignmentToken) {
                emit(event);
                break;
              }
              // Hidden frames must leave the durable notice unread for the next visible panel.
              if (!visible() || !listeners.size) break;
              if (displayedAssignmentToken !== event.assignmentToken) {
                flushSync(() => emit(event));
                displayedAssignmentToken = event.assignmentToken;
              }
              await transport
                .request({ type: "desktop/ack-assignments", token: event.assignmentToken })
                .catch(() =>
                  logWorkbench("error", "[assignment reminder] display acknowledgement failed"),
                );
              break;
            case "state/update":
              // A delayed reply from before a confirmed switch must not restore its view.
              if (version < confirmedNavigationVersion) break;
              if (navigation) {
                confirmedNavigationVersion = version;
                if (requestedNavigation === navigation) requestedNavigation = undefined;
              }
              latestState = event;
              if (event.capabilities) setCapabilities(event.capabilities);
              {
                const { baseUrl, account } = event.state.connection.profile;
                const nextKey = JSON.stringify([baseUrl, account, event.state.connection.status]);
                if (connectionKey !== nextKey) {
                  connectionKey = nextKey;
                  setHandoffIdentity(nextKey);
                  exportRequest?.abort();
                  setPrepared(undefined);
                  setCommit(undefined);
                }
              }
              setActiveMemberId(event.state.workbench.memberView?.member.id ?? null);
              if (images.retain(event.state.workbench.selected?.images ?? [])) setImage(undefined);
              if (
                isWrite &&
                events.some(
                  (message) => message.type === "notification" && message.level === "success",
                )
              ) {
                // Shared forms reset only after a successful submit round-trip.
                flushSync(() =>
                  emit({
                    ...event,
                    state: {
                      ...event.state,
                      workbench: { ...event.state.workbench, submitting: true },
                    },
                  }),
                );
              }
              publishState();
              break;
            case "desktop/member-picker":
              setQuery("");
              setMemberCursor(0);
              setMembers(event.members);
              break;
            case "desktop/confirmation":
              setConfirmation(event);
              break;
            case "desktop/copy":
              if (
                connectionKey === key &&
                !(await copy(event.text, event.missing)) &&
                connectionKey === key
              ) {
                setPrepared(event);
              }
              break;
            case "desktop/export":
              if (connectionKey === key && !exporting?.signal.aborted) setPrepared(event);
              break;
            case "desktop/export-archive":
              try {
                if (exporting && !exporting.signal.aborted && transport.prepareArchive) {
                  stage = "archive transfer";
                  const save = await transport.prepareArchive(event, exporting.signal);
                  if (!exporting.signal.aborted) setPrepared({ ...event, save });
                }
              } finally {
                void transport
                  .request({ type: "desktop/release-export", id: event.id })
                  .catch(() => {});
              }
              break;
            case "desktop/export-directory-opened":
              if (connectionKey === key)
                setPrepared((current) =>
                  current?.type === "desktop/export" && current.name === event.name
                    ? undefined
                    : current,
                );
              break;
            case "desktop/open-url":
              await transport.openExternal(event.url);
              break;
            case "desktop/image-chunk":
            case "desktop/image-error":
            case "desktop/logs":
            case "desktop/commit-result":
              break;
            default:
              emit(event);
          }
        }
        trace?.("frame", "reply applied", started);
      } catch (cause) {
        if (exporting?.signal.aborted) return;
        const reason = stage === "host request" ? hostRequestFailure(cause) : `${stage} failed`;
        if (trace) trace("frame", reason, started, "error");
        else
          logWorkbench(
            "error",
            `[panel request] ${request.type}: ${reason}, ${Math.round(performance.now() - started)} ms`,
          );
        const error =
          request.type === "desktop/open-export-directory"
            ? "打开目录失败, 请重试或复制目录路径"
            : isExport
              ? "导出请求失败, 请稍后重试"
              : "禅道工作台请求失败, 请稍后重试";
        if (navigation && requestedNavigation !== navigation) return;
        if (request.type === "workbench/open-id")
          emit({ type: "workbench/open-id-result", requestId: request.requestId, error });
        else if (request.type !== "desktop/panel-foreground") report(error);
      } finally {
        if (navigation && requestedNavigation === navigation) {
          requestedNavigation = undefined;
          publishState();
        }
        if (isWrite) writing = false;
        if (isTransfer) transferring = false;
        if (exporting) {
          exportRequest = undefined;
          setExporting(false);
        }
      }
    };
    return {
      notifyAgentHandoff: (level: "success" | "error", message: string) =>
        emit({ type: "notification", level, message }),
      observePage(element: HTMLDivElement | null) {
        if (typeof IntersectionObserver === "undefined" || !element) {
          intersecting = typeof IntersectionObserver === "undefined";
          return () => {};
        }
        const observer = new IntersectionObserver((entries) => {
          intersecting = entries.some((entry) => entry.isIntersecting);
          if (visible()) onVisible?.();
        });
        observer.observe(element);
        return () => observer.disconnect();
      },
      panelControls: true,
      loadImage: (imageId: string) => images.load(imageId),
      copyImage: transport.copyImage?.bind(transport),
      openImage(uri: string) {
        const root = pageRef.current?.getRootNode();
        const focused = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
        returnFocus.current = focused instanceof HTMLElement ? focused : null;
        setImage(uri);
      },
      postMessage: (message: PanelRequest) => {
        if (message.type === "workbench/generate-commit") {
          setCommit({ kind: message.kind, id: message.id });
          return;
        }
        if (message.type === "workbench/copy-reference") {
          // The detail already has the reference. Copy inside the input gesture.
          void copy(`${message.kind}#${message.id}`).then((copied) => {
            if (!copied) report("复制工作项标识失败, 请重试");
          });
          return;
        }
        void send(message);
      },
      deliverPrepared: (file: Transfer) => {
        if (transferring) return;
        if (file.type === "desktop/export-archive") {
          transferring = true;
          setSavingArchive(true);
          void file
            .save()
            .then((saved) => {
              if (saved) {
                dismissPrepared(file);
                success(file.missing ? `ZIP 已保存, ${file.missing} 张图片未能下载` : "ZIP 已保存");
              }
            })
            .catch(() => report("无法保存 ZIP, 请重试"))
            .finally(() => {
              transferring = false;
              setSavingArchive(false);
            });
          return;
        }
        const text = file.type === "desktop/copy" ? file.text : file.directory;
        void copy(text, file.type === "desktop/copy" ? file.missing : undefined).then((copied) => {
          if (!copied) report("复制失败, 请重试");
          else dismissPrepared(file);
        });
      },
      openPreparedDirectory: (file: ExportResult) => {
        if (!transport.openDirectory) {
          void send({ type: "desktop/open-export-directory", name: file.name });
          return;
        }
        void transport.openDirectory(file.directory).then(
          () => dismissPrepared(file),
          () => report("打开目录失败, 请重试或复制目录路径"),
        );
      },
      subscribe(listener: Listener) {
        listeners.add(listener);
        return () => {
          exportRequest?.abort();
          listeners.delete(listener);
        };
      },
      connect() {
        let disconnected = false;
        let readyResolved = false;
        const ready = send({ type: "webview/ready" }).finally(() => {
          readyResolved = true;
        });
        if (transport.snapshot && !latestState) {
          void transport
            .snapshot()
            .then((reply) => {
              if (disconnected || readyResolved || latestState || !Array.isArray(reply)) return;
              const event = (reply as PanelEvent[]).find(
                (item): item is StateUpdate => item.type === "state/update",
              );
              if (!event) return;
              latestState = event;
              if (event.capabilities) setCapabilities(event.capabilities);
              const { baseUrl, account } = event.state.connection.profile;
              const nextKey = JSON.stringify([baseUrl, account, event.state.connection.status]);
              if (connectionKey !== nextKey) {
                connectionKey = nextKey;
                setHandoffIdentity(nextKey);
              }
              setActiveMemberId(event.state.workbench.memberView?.member.id ?? null);
              publishState();
            })
            .catch(() => {});
        }
        const unsubscribe = transport.onDidChange?.(() => {
          void send({ type: "webview/ready" });
        });
        let nextAttemptAt = 0;
        let refreshing = false;
        let checkingAssignments = false;
        let assignmentsChanged = false;
        const refresh = () => {
          const now = Date.now();
          if (now < refreshAt || now < nextAttemptAt || refreshing || !visible()) return;
          refreshing = true;
          nextAttemptAt = now + LIST_HEARTBEAT_MS;
          void send({ type: "desktop/refresh-visible" }).finally(() => {
            refreshing = false;
          });
        };
        const checkAssignments = () => {
          if (disconnected || checkingAssignments || !visible()) return;
          assignmentsChanged = false;
          checkingAssignments = true;
          void send({ type: "desktop/panel-foreground" }).finally(() => {
            checkingAssignments = false;
            if (assignmentsChanged) checkAssignments();
          });
        };
        const unsubscribeAssignments = transport.onAssignmentsChanged?.(() => {
          assignmentsChanged = true;
          checkAssignments();
        });
        const timer = setInterval(() => {
          refresh();
          if (transport.checkAssignmentsOnForeground) checkAssignments();
        }, LIST_HEARTBEAT_MS);
        onVisible = () => {
          refresh();
          if (transport.checkAssignmentsOnForeground) checkAssignments();
        };
        document.addEventListener("visibilitychange", refresh);
        if (transport.checkAssignmentsOnForeground) {
          void ready.then(checkAssignments);
          document.addEventListener("visibilitychange", checkAssignments);
          window.addEventListener("focus", checkAssignments);
        }
        return () => {
          disconnected = true;
          onVisible = undefined;
          unsubscribeAssignments?.();
          unsubscribe?.();
          clearInterval(timer);
          document.removeEventListener("visibilitychange", refresh);
          document.removeEventListener("visibilitychange", checkAssignments);
          window.removeEventListener("focus", checkAssignments);
        };
      },
    };
  }, [images, transport, requestState]);
  useEffect(() => channel.observePage(page), [channel, page]);
  const handoff = useAgentHandoff({
    host: transport.agentHandoff,
    identity: handoffIdentity,
    prepare: (item) => prepareAgentContent(transport.request.bind(transport), item),
    notice: channel.notifyAgentHandoff,
  });
  const localExportAvailable = transport.localExportAvailable !== false;
  const bridge = useMemo(
    () => ({
      ...channel,
      scrollContainer: page ?? undefined,
      ...capabilities,
      requestDraft,
      agentHandoff: handoff.action,
      openLogs,
      settingsHeaderActions: (
        <>
          {settingsHeaderActions}
          <Button variant="outline" size="small" onClick={openLogs}>
            运行日志
          </Button>
        </>
      ),
      settingsFooter: (
        <>
          <Suspense fallback={null}>
            <CommitSettings
              request={commitRequest}
              agentAction={handoff.action?.label}
              requestTemplate={(input) => transport.request(input)}
            />
          </Suspense>
          {settingsFooter}
        </>
      ),
      canExport: localExportAvailable && capabilities?.canExport,
    }),
    [
      channel,
      page,
      capabilities,
      localExportAvailable,
      requestDraft,
      openLogs,
      settingsHeaderActions,
      settingsFooter,
      commitRequest,
      transport,
      handoff.action,
    ],
  );

  useLayoutEffect(() => {
    if (image) return;
    returnFocus.current?.focus({ preventScroll: true });
    returnFocus.current = null;
  }, [image]);

  useEffect(() => {
    if (!confirmation) return;
    const timeout = setTimeout(() => setConfirmation(undefined), 60_000);
    return () => clearTimeout(timeout);
  }, [confirmation]);

  const answer = (accepted: boolean) => {
    if (!confirmation) return;
    bridge.postMessage({ type: "desktop/confirm", token: confirmation.token, accepted });
    setConfirmation(undefined);
  };
  const selectMember = useCallback(
    (id: number | null) => {
      bridge.postMessage({ type: "desktop/select-member", id });
      setMembers(undefined);
    },
    [bridge],
  );
  const filter = query.trim().toLowerCase();
  const filteredMembers = useMemo(
    () =>
      (members ?? []).filter((member) =>
        `${member.displayName} ${member.account}`.toLowerCase().includes(filter),
      ),
    [members, filter],
  );
  const memberOptions = useMemo(
    () => [null, ...filteredMembers.map((member) => member.id)],
    [filteredMembers],
  );
  const boundedMemberCursor = Math.min(memberCursor, Math.max(0, memberOptions.length - 1));
  const agentFilter = agentSearch.trim().toLowerCase();
  const filteredAgents = useMemo(
    () =>
      (handoff.state.destinations ?? []).filter((target) =>
        target.label.toLowerCase().includes(agentFilter),
      ),
    [handoff.state.destinations, agentFilter],
  );
  const boundedAgentCursor = Math.min(agentCursor, Math.max(0, filteredAgents.length - 1));
  const agentPickerOpen = Boolean(
    handoff.state.destinations && !handoff.state.busy && !handoff.state.error,
  );
  const closeAgentPicker = useCallback(() => {
    handoff.cancel();
    setAgentSearch("");
    setAgentCursor(0);
  }, [handoff]);
  const confirmAgentChoice = useCallback(
    (id: string) => {
      setAgentSearch("");
      setAgentCursor(0);
      handoff.select(id);
    },
    [handoff],
  );
  useEffect(() => {
    if (!agentPickerOpen) return;
    const frame = window.requestAnimationFrame(() => agentSearchRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [agentPickerOpen]);
  useEffect(() => {
    if (!handoff.state.destinations || handoff.state.busy || logsOpen || image) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeAgentPicker();
        return;
      }
      if (!agentPickerOpen) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        setAgentCursor((current) =>
          filteredAgents.length ? (current + 1) % filteredAgents.length : 0,
        );
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        setAgentCursor((current) =>
          filteredAgents.length ? (current - 1 + filteredAgents.length) % filteredAgents.length : 0,
        );
      } else if (event.key === "Enter" || event.key === "NumpadEnter") {
        const origin = event.composedPath?.()[0] ?? event.target;
        if (origin instanceof Element && origin.closest(".t-dialog__close")) return;
        event.preventDefault();
        event.stopPropagation();
        const chosen = filteredAgents[boundedAgentCursor];
        if (chosen) confirmAgentChoice(chosen.id);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    handoff.state.destinations,
    handoff.state.busy,
    logsOpen,
    image,
    agentPickerOpen,
    filteredAgents,
    boundedAgentCursor,
    closeAgentPicker,
    confirmAgentChoice,
  ]);
  useEffect(() => {
    if (!agentPickerOpen) return;
    const active = agentListRef.current?.children[boundedAgentCursor];
    if (active instanceof HTMLElement && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest" });
    }
  }, [agentPickerOpen, boundedAgentCursor]);
  useEffect(() => {
    if (!members) return;
    const frame = window.requestAnimationFrame(() => memberSearchRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [members]);
  useEffect(() => {
    if (!members || logsOpen || image || handoff.state.destinations) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMembers(undefined);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        setMemberCursor((current) =>
          memberOptions.length ? (current + 1) % memberOptions.length : 0,
        );
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        setMemberCursor((current) =>
          memberOptions.length ? (current - 1 + memberOptions.length) % memberOptions.length : 0,
        );
      } else if (event.key === "Enter" || event.key === "NumpadEnter") {
        const origin = event.composedPath?.()[0] ?? event.target;
        if (origin instanceof Element && origin.closest(".t-dialog__close")) return;
        event.preventDefault();
        event.stopPropagation();
        if (memberOptions.length) selectMember(memberOptions[boundedMemberCursor] ?? null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    members,
    logsOpen,
    image,
    handoff.state.destinations,
    memberOptions,
    boundedMemberCursor,
    selectMember,
  ]);
  useEffect(() => {
    if (!members) return;
    const active = memberListRef.current?.children[boundedMemberCursor];
    if (active instanceof HTMLElement && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest" });
    }
  }, [members, boundedMemberCursor]);
  const exported = prepared?.type === "desktop/export" ? prepared : undefined;
  const archive = prepared?.type === "desktop/export-archive" ? prepared : undefined;
  const canOpenDirectory = Boolean(
    exported && (transport.openDirectory || exported.canOpenDirectory),
  );
  const exportStatus = exported
    ? `${exported.archiveTooLarge ? "ZIP 超出另存为上限, " : ""}已导出 ${exported.name}`
    : archive
      ? `已准备 ${archive.name}`
      : "内容已准备好";
  const missing = (exported ?? archive)?.missing ?? 0;

  return (
    <div className={`desktop-workbench theme-${colorScheme}`} ref={mountRef}>
      <ConfigProvider notSet globalConfig={{ attach: () => mountRef.current ?? document.body }}>
        <div className="desktop-workbench-layout" inert={Boolean(image)}>
          <div className="desktop-workbench-content">
            <div className="desktop-workbench-page" ref={bindPage}>
              <WorkbenchBridgeContext.Provider value={bridge}>
                <PageFind scope={page ?? undefined}>
                  <WorkbenchApp />
                </PageFind>
              </WorkbenchBridgeContext.Provider>
            </div>
            {(exporting || prepared) && !image ? (
              <div className="desktop-prepared-action">
                <span role="status" title={exported?.directory}>
                  {exporting
                    ? "正在导出详情和图片..."
                    : `${exportStatus}${missing ? `, ${missing} 张图片未能下载` : ""}`}
                </span>
                {prepared && (
                  <div className="desktop-prepared-actions">
                    {exported && canOpenDirectory && (
                      <Button
                        size="small"
                        theme="primary"
                        onClick={() => bridge.openPreparedDirectory(exported)}
                      >
                        打开目录
                      </Button>
                    )}
                    <Button
                      size="small"
                      theme={canOpenDirectory ? "default" : "primary"}
                      variant={canOpenDirectory ? "text" : "base"}
                      loading={savingArchive}
                      onClick={() => bridge.deliverPrepared(prepared)}
                    >
                      {archive ? "另存为 ZIP" : exported ? "复制目录路径" : "复制"}
                    </Button>
                    <Button
                      size="small"
                      variant="text"
                      disabled={savingArchive}
                      aria-label={exported ? "关闭" : undefined}
                      title={exported ? "关闭" : undefined}
                      onClick={() => setPrepared(undefined)}
                    >
                      {exported ? <span aria-hidden="true">&times;</span> : "取消"}
                    </Button>
                  </div>
                )}
              </div>
            ) : null}
          </div>
          {typeof footer === "function" ? footer(bridge.notifyAgentHandoff) : footer}
        </div>
        {image && (
          <Suspense fallback={null}>
            <ImagePreview
              key={image}
              uri={image}
              copyImage={bridge.copyImage}
              notify={bridge.notifyAgentHandoff}
              onClose={() => setImage(undefined)}
            />
          </Suspense>
        )}
        <Dialog
          visible={Boolean(handoff.state.destinations)}
          header="发送给 Agent"
          width="min(480px, calc(100cqw - 24px))"
          footer={false}
          closeOnOverlayClick={!handoff.state.busy}
          onOpened={() => {
            if (agentPickerOpen) agentSearchRef.current?.focus();
          }}
          onClose={closeAgentPicker}
        >
          {handoff.state.error ? (
            <section className="commit-feedback" data-tone="error" role="alert">
              <strong>无法发送给 Agent</strong>
              <pre className="agent-handoff-error">{handoff.state.error}</pre>
              <div className="inline-actions">
                {handoff.state.item ? (
                  <Button
                    size="small"
                    theme="primary"
                    onClick={() => {
                      const targetItem = handoff.state.item;
                      handoff.cancel();
                      setAgentSearch("");
                      setAgentCursor(0);
                      if (targetItem) {
                        bridge.postMessage({
                          type: "workbench/copy-agent",
                          kind: targetItem.kind,
                          id: targetItem.id,
                        });
                      }
                    }}
                  >
                    复制给 Agent
                  </Button>
                ) : null}
                <Button size="small" variant="outline" onClick={() => handoff.retry()}>
                  重新读取会话
                </Button>
                <Button
                  size="small"
                  variant="outline"
                  onClick={() =>
                    void transport
                      .copyText(handoff.state.error ?? "")
                      .then((copied) =>
                        bridge.notifyAgentHandoff(
                          copied ? "success" : "error",
                          copied ? "已复制错误信息" : "复制失败, 可选中文字复制",
                        ),
                      )
                  }
                >
                  复制错误信息
                </Button>
                <Button size="small" variant="outline" onClick={openLogs}>
                  查看日志
                </Button>
              </div>
            </section>
          ) : handoff.state.busy ? (
            <div className="desktop-dialog-loading" role="status">
              <Loading size="small" />
              <span>正在准备 Agent 会话和内容...</span>
            </div>
          ) : (
            <div className="desktop-picker-dialog">
              <p>
                选择接收 {handoff.state.item?.kind}#{handoff.state.item?.id} 的会话. 选择后发送,
                忙碌时排队.
              </p>
              <Input
                ref={agentSearchRef}
                value={agentSearch}
                clearable
                prefixIcon={<SearchGlyph />}
                onChange={(next) => {
                  setAgentSearch(next);
                  setAgentCursor(0);
                }}
                placeholder="搜索会话"
              />
              <div className="desktop-agent-list" ref={agentListRef}>
                {filteredAgents.map((target, index) => {
                  const parsed = parseAgentTargetLabel(target.label);
                  return (
                    <Button
                      key={target.id}
                      variant="text"
                      className={index === boundedAgentCursor ? "is-active" : undefined}
                      onMouseEnter={() => setAgentCursor(index)}
                      onFocus={() => setAgentCursor(index)}
                      onClick={() => confirmAgentChoice(target.id)}
                    >
                      {parsed ? (
                        <span className="desktop-agent-row">
                          <span className="desktop-agent-main">
                            <strong className="desktop-agent-title">{parsed.title}</strong>
                            <small className="desktop-agent-meta">{parsed.agent}</small>
                          </span>
                          <span className="desktop-agent-status" data-tone={parsed.tone}>
                            {parsed.status}
                          </span>
                        </span>
                      ) : (
                        target.label
                      )}
                    </Button>
                  );
                })}
                {handoff.state.destinations && filteredAgents.length === 0 && (
                  <p className="muted">没有匹配的会话</p>
                )}
              </div>
              {filteredAgents.length > 0 ? (
                <div className="desktop-picker-footer muted">
                  <span>↑↓ 切换 · Enter 发送 · Esc 关闭</span>
                  <span>{filteredAgents.length} 个会话</span>
                </div>
              ) : null}
            </div>
          )}
        </Dialog>
        {commit && (
          <Suspense fallback={null}>
            <CommitDialog
              item={commit}
              request={commitRequest}
              copy={transport.copyText.bind(transport)}
              close={() => setCommit(undefined)}
              configure={() => {
                setCommit(undefined);
                channel.postMessage({ type: "connection/show-settings" });
              }}
            />
          </Suspense>
        )}
        <Dialog
          visible={Boolean(confirmation)}
          header={confirmation?.title}
          onConfirm={() => answer(true)}
          onClose={() => answer(false)}
        >
          {confirmation?.message}
        </Dialog>
        <Dialog
          visible={Boolean(members)}
          header="选择成员"
          width="min(420px, calc(100cqw - 24px))"
          footer={false}
          onOpened={() => memberSearchRef.current?.focus()}
          onClose={() => setMembers(undefined)}
        >
          <div className="desktop-picker-dialog">
            <Input
              ref={memberSearchRef}
              value={query}
              onChange={(next) => {
                setQuery(next);
                setMemberCursor(0);
              }}
              clearable
              prefixIcon={<SearchGlyph />}
              placeholder="姓名或账号"
            />
            <div className="desktop-member-list" ref={memberListRef}>
              <Button
                variant="text"
                className={
                  activeMemberId === null
                    ? "is-selected"
                    : boundedMemberCursor === 0
                      ? "is-active"
                      : undefined
                }
                onMouseEnter={() => setMemberCursor(0)}
                onFocus={() => setMemberCursor(0)}
                onClick={() => selectMember(null)}
              >
                <span className="desktop-picker-avatar" aria-hidden="true">
                  我
                </span>
                <span className="desktop-picker-label">
                  <strong>我的工作项</strong>
                  <small>当前登录账号</small>
                </span>
                {activeMemberId === null ? <CheckGlyph /> : null}
              </Button>
              {filteredMembers.map((member, index) => {
                const isSelected = activeMemberId === member.id;
                const isActive = boundedMemberCursor === index + 1;
                return (
                  <Button
                    key={member.id}
                    variant="text"
                    className={
                      isSelected
                        ? isActive
                          ? "is-selected is-active"
                          : "is-selected"
                        : isActive
                          ? "is-active"
                          : undefined
                    }
                    onMouseEnter={() => setMemberCursor(index + 1)}
                    onFocus={() => setMemberCursor(index + 1)}
                    onClick={() => selectMember(member.id)}
                  >
                    <span className="desktop-picker-avatar" aria-hidden="true">
                      {Array.from(member.displayName.trim())[0] ?? "?"}
                    </span>
                    <span className="desktop-picker-label">
                      <strong>{member.displayName}</strong>
                      <small>({member.account})</small>
                    </span>
                    {isSelected ? <CheckGlyph /> : null}
                  </Button>
                );
              })}
            </div>
            <div className="desktop-picker-footer muted" aria-hidden="true">
              <span>↑↓ 移动 · Enter 选择</span>
              <span>Esc 关闭</span>
            </div>
          </div>
        </Dialog>
        <Dialog
          visible={logsOpen}
          header="运行日志"
          width="min(560px, calc(100cqw - 24px))"
          footer={false}
          onClose={() => setLogsOpen(false)}
        >
          <div className="diagnostic-log-dialog">
            <div className="diagnostic-log-toolbar">
              <span className="muted">
                最近 {logEntries.length} 条记录 (已自动脱敏, 不含密码或 Token)
              </span>
              <div className="diagnostic-log-actions">
                <Button
                  size="small"
                  variant="outline"
                  loading={logsLoading}
                  onClick={() => void loadLogs()}
                >
                  刷新
                </Button>
                <Button
                  size="small"
                  theme="primary"
                  disabled={!logEntries.length}
                  onClick={() =>
                    void transport
                      .copyText(formatDiagnosticLogs(logEntries))
                      .then((copied) =>
                        bridge.notifyAgentHandoff(
                          copied ? "success" : "error",
                          copied ? "已复制运行日志" : "复制失败, 可选中文本复制",
                        ),
                      )
                  }
                >
                  复制日志
                </Button>
                <Button
                  size="small"
                  variant="outline"
                  disabled={!logEntries.length}
                  onClick={() => void clearLogs()}
                >
                  清空
                </Button>
              </div>
            </div>
            {logEntries.length ? (
              <pre className="diagnostic-log-viewer">{formatDiagnosticLogs(logEntries)}</pre>
            ) : (
              <p className="muted">{logsLoading ? "正在读取日志..." : "暂无运行日志"}</p>
            )}
          </div>
        </Dialog>
      </ConfigProvider>
    </div>
  );
}
