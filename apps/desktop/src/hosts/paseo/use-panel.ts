import { useComposers, useRpc } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import type { ExtensionViewState, WorkMember } from "@zentao-workbench/protocol";
import { type RequestDraft, useActionDrafts } from "@zentao-workbench/workbench/action-drafts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Linking } from "react-native";
import { browseNavigation, previewBrowseNavigation } from "../../panel/browse-navigation";
import { nextListRefreshAt } from "../../panel/list-refresh";
import { useAgentHandoff } from "../../panel/use-agent-handoff";
import {
  type CommitReply,
  type CommitRequest,
  isExportRequest,
  type PanelEvent,
  type PanelRequest,
  prepareAgentContent,
  requestPanelDraft,
} from "../../panel-protocol";
import { createPanelStateClient } from "../../panel-state";
import { paseoAgentHandoff } from "./agent-handoff";
import { canDownloadArchive, prepareArchiveDownload } from "./client/web";
import { archiveChunkRpc, panelRpc } from "./rpc";

type Confirmation = Extract<PanelEvent, { type: "desktop/confirmation" }>;
type Notice = Pick<
  Extract<PanelEvent, { type: "notification" }>,
  "message" | "level" | "assignmentToken"
>;
export type Send = (message: PanelRequest) => Promise<boolean>;

export function usePanel(workspaceId?: string, initialAssignment?: string) {
  const rpc = useRpc(panelRpc);
  const archiveRpc = useRpc(archiveChunkRpc);
  const call = useRef<(request: PanelRequest) => ReturnType<typeof rpc>>(rpc);
  call.current = (request) => rpc({ ...request, workspaceId });
  const [requestState] = useState(() =>
    createPanelStateClient((request) =>
      call.current(JSON.parse(JSON.stringify(request)) as PanelRequest),
    ),
  );
  const readArchive = useRef(archiveRpc);
  readArchive.current = archiveRpc;
  const archiveRequest = useRef<AbortController>(undefined);
  const sending = useRef(false);
  const confirmedState = useRef<ExtensionViewState>(undefined);
  const [state, setState] = useState<ExtensionViewState>();
  const requestCommit = useCallback(async (input: CommitRequest): Promise<CommitReply> => {
    const events = await call.current(input);
    const result = events.find((event) => event.type === "desktop/commit-result");
    if (result?.type !== "desktop/commit-result") throw new Error("Invalid commit reply");
    return result;
  }, []);
  const requestDraft: RequestDraft = useCallback(
    (request) =>
      requestPanelDraft(
        (message) => call.current(JSON.parse(JSON.stringify(message)) as PanelRequest),
        request,
      ),
    [],
  );
  const { drafts, error: draftError } = useActionDrafts(
    state?.connection.profile.baseUrl ?? "",
    state?.connection.profile.account ?? "",
    state?.actionDraftsAvailable ? requestDraft : undefined,
  );
  const draftStore = useRef(drafts);
  draftStore.current = drafts;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [members, setMembers] = useState<WorkMember[]>();
  const [preparedCopy, setPreparedCopy] = useState<string>();
  const [archiveSupported, setArchiveSupported] = useState(false);
  const [exportingArchive, setExportingArchive] = useState(false);
  const [preparedArchive, setPreparedArchive] =
    useState<Awaited<ReturnType<typeof prepareArchiveDownload>>>();
  const [writeVersion, setWriteVersion] = useState(0);
  const composers = useComposers({ focused: true });
  const focused = useRef(composers);
  focused.current = composers;
  const handoffHost = useMemo(() => paseoAgentHandoff(() => focused.current), []);
  const handoff = useAgentHandoff({
    host: composers.length === 1 ? handoffHost : undefined,
    identity: JSON.stringify([
      state?.connection.profile.baseUrl,
      state?.connection.profile.account,
      state?.connection.status,
      workspaceId,
    ]),
    prepare: (item) => prepareAgentContent((request) => call.current(request), item),
    notice: (level, message) => setNotice({ level, message }),
  });

  const copy = useCallback(async (text: string) => {
    try {
      await copyText(text);
      setPreparedCopy(undefined);
      setNotice({ level: "success", message: "已复制" });
      return true;
    } catch {
      setPreparedCopy(text);
      return false;
    }
  }, []);

  const send: Send = useCallback(
    async (request) => {
      if (sending.current) return false;
      sending.current = true;
      const quiet =
        request.type === "desktop/refresh-visible" || request.type === "desktop/panel-foreground";
      if (!quiet) setBusy(true);
      const current = confirmedState.current;
      const navigation = browseNavigation(current, request);
      if (current && navigation) setState(previewBrowseNavigation(current, navigation));
      const exporting = isExportRequest(request.type) ? new AbortController() : undefined;
      archiveRequest.current = exporting;
      if (exporting) setExportingArchive(true);
      if (!quiet) {
        setNotice(undefined);
        setPreparedCopy(undefined);
        setPreparedArchive(undefined);
      }
      try {
        const reply = await requestState(request);
        if (!Array.isArray(reply)) throw new Error("Invalid panel reply");
        for (const event of reply as PanelEvent[]) {
          switch (event.type) {
            case "state/update":
              confirmedState.current = event.state;
              setState(event.state);
              if (event.capabilities) setArchiveSupported(event.capabilities.canExport);
              break;
            case "notification":
              setNotice(event);
              if (
                event.level === "success" &&
                (request.type === "workbench/submit-action" || request.type === "desktop/confirm")
              ) {
                const selected = current?.workbench.selected;
                if (selected) draftStore.current.delete(`${selected.kind}:${selected.id}`, false);
                setWriteVersion((version) => version + 1);
              }
              break;
            case "workbench/open-id-result":
              if (event.error) setNotice({ level: "error", message: event.error });
              break;
            case "desktop/confirmation":
              setConfirmation(event);
              break;
            case "desktop/member-picker":
              setMembers(event.members);
              break;
            case "desktop/copy":
              await copy(event.text);
              break;
            case "desktop/export-archive":
              try {
                if (exporting) {
                  const archive = await prepareArchiveDownload(
                    event,
                    (offset) => readArchive.current({ id: event.id, offset }),
                    exporting.signal,
                  );
                  if (!exporting.signal.aborted) setPreparedArchive(archive);
                }
              } finally {
                void call.current({ type: "desktop/release-export", id: event.id }).catch(() => {});
              }
              break;
            case "desktop/open-url":
              await Linking.openURL(event.url);
              break;
          }
        }
        return true;
      } catch {
        if (!quiet && !exporting?.signal.aborted)
          setNotice({
            level: "error",
            message: exporting ? "导出传输失败, 请重新导出" : "禅道工作台请求失败, 请稍后重试",
          });
        return false;
      } finally {
        if (navigation) setState(confirmedState.current);
        sending.current = false;
        archiveRequest.current = undefined;
        if (exporting) setExportingArchive(false);
        if (!quiet) setBusy(false);
      }
    },
    [copy, requestState],
  );

  useEffect(() => {
    let active = true;
    void send({ type: "webview/ready" }).then(async (ready) => {
      if (!ready || !active || !initialAssignment) return;
      try {
        const target = JSON.parse(initialAssignment);
        await send({ type: "desktop/open-assignment", target });
      } catch {
        setNotice({ level: "error", message: "分配提醒已失效, 请从列表打开" });
      }
    });
    return () => {
      active = false;
      archiveRequest.current?.abort();
    };
  }, [send, initialAssignment]);

  useEffect(() => {
    const token = notice?.assignmentToken;
    if (token && AppState.currentState !== "background")
      void call.current({ type: "desktop/ack-assignments", token }).catch(() => {});
  }, [notice]);

  useEffect(() => {
    const check = () => {
      if (AppState.currentState !== "background") void send({ type: "desktop/panel-foreground" });
    };
    const timer = setInterval(check, 30_000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [send]);

  const refreshAt = state ? nextListRefreshAt(state) : Infinity;
  useEffect(() => {
    if (!Number.isFinite(refreshAt) || confirmation) return;
    const timer = setInterval(() => {
      if (Date.now() >= refreshAt && AppState.currentState !== "background")
        void send({ type: "desktop/refresh-visible" });
    }, 30_000);
    return () => clearInterval(timer);
  }, [refreshAt, confirmation, send]);

  useEffect(() => {
    if (!confirmation) return;
    const timer = setTimeout(() => setConfirmation(undefined), 60_000);
    return () => clearTimeout(timer);
  }, [confirmation]);

  return {
    agentHandoff: handoff.action,
    state,
    busy,
    notice,
    confirmation,
    members,
    preparedCopy,
    canExport: archiveSupported && canDownloadArchive(),
    exportingArchive,
    preparedArchive,
    downloadArchive() {
      if (!preparedArchive) return;
      try {
        preparedArchive.download();
        setPreparedArchive(undefined);
      } catch {
        setNotice({ level: "error", message: "无法开始下载, 请重试" });
      }
    },
    writeVersion,
    requestCommit,
    requestTemplate: (input: Extract<PanelRequest, { type: "desktop/agent-template" }>) =>
      call.current(input),
    drafts,
    draftError,
    send,
    copy,
    async answer(accepted: boolean) {
      if (!confirmation) return;
      if (await send({ type: "desktop/confirm", token: confirmation.token, accepted }))
        setConfirmation(undefined);
    },
    selectMember(id: number | null) {
      setMembers(undefined);
      void send({ type: "desktop/select-member", id });
    },
    closeMembers: () => setMembers(undefined),
  };
}
