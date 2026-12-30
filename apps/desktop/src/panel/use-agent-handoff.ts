import type {
  AgentHandoffAction,
  AgentHandoffContent,
  AgentWorkItem,
} from "@zentao-workbench/workbench/view-model";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type AgentHandoffHost,
  type AgentHandoffState,
  createAgentHandoff,
} from "../agent-handoff";

export function useAgentHandoff(options: {
  host?: AgentHandoffHost;
  identity: string;
  prepare(item: AgentWorkItem, signal: AbortSignal): Promise<AgentHandoffContent>;
  notice(level: "success" | "error", message: string): void;
}) {
  const latest = useRef(options);
  latest.current = options;
  const [state, setState] = useState<AgentHandoffState>({ busy: false });
  const [enabled, setEnabled] = useState<AgentHandoffHost>();
  const { host, identity } = options;
  const controller = useMemo(
    () =>
      host &&
      createAgentHandoff(
        host,
        (item, signal) => latest.current.prepare(item, signal),
        setState,
        (level, message) => latest.current.notice(level, message),
        () => latest.current.host === host && latest.current.identity === identity,
      ),
    [host, identity],
  );
  useEffect(() => {
    let active = true;
    if (host)
      void (host.available?.() ?? Promise.resolve(true)).then(
        (available) => {
          if (active) setEnabled(available ? host : undefined);
        },
        () => {
          if (active) setEnabled(undefined);
        },
      );
    return () => {
      active = false;
    };
  }, [host]);
  useEffect(() => () => controller?.cancel(), [controller]);
  const action: AgentHandoffAction | undefined =
    host && enabled === host && controller
      ? {
          label: host.mode === "current" ? "添加到当前对话" : "发送给 Agent",
          busy: state.busy,
          run: (item) => void controller.start(item),
        }
      : undefined;
  return {
    action,
    state,
    select: (id: string) => void controller?.select(id),
    cancel: () => controller?.cancel(),
    retry: () => {
      if (state.item) void controller?.start(state.item);
    },
  };
}
