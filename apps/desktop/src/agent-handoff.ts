import type { AgentHandoffContent, AgentWorkItem } from "@zentao-workbench/workbench/view-model";

export interface AgentDestination {
  id: string;
  label: string;
  localFiles: boolean;
  current(): boolean | Promise<boolean>;
  deliver(content: AgentHandoffContent): Promise<void>;
}

export interface AgentHandoffHost {
  mode: "current" | "choose";
  available?(): Promise<boolean>;
  destinations(): Promise<AgentDestination[]>;
}

export interface AgentHandoffState {
  busy: boolean;
  item?: AgentWorkItem;
  destinations?: AgentDestination[];
  error?: string;
}

/** Target capture and preparation are shared by DOM and native renderers. */
export function createAgentHandoff(
  host: AgentHandoffHost,
  prepare: (item: AgentWorkItem, signal: AbortSignal) => Promise<AgentHandoffContent>,
  changed: (state: AgentHandoffState) => void,
  notice: (level: "success" | "error", message: string) => void,
  current: () => boolean,
) {
  let operation:
    | { controller: AbortController; item: AgentWorkItem; destinations?: AgentDestination[] }
    | undefined;
  let delivering = false;
  const live = (job: NonNullable<typeof operation>) =>
    operation === job && !job.controller.signal.aborted && current();
  const fail = (error: unknown, job: NonNullable<typeof operation>) => {
    const message =
      error instanceof Error ? error.message : "无法交给 Agent, 请重试或使用复制给 Agent";
    if (host.mode === "choose") {
      job.controller.abort();
      operation = undefined;
      delivering = false;
      changed({ busy: false, item: job.item, destinations: [], error: message });
    } else notice("error", message);
  };
  const cancel = () => {
    operation?.controller.abort();
    operation = undefined;
    delivering = false;
    changed({ busy: false });
  };
  const select = async (id: string) => {
    const job = operation;
    const destination = job?.destinations?.find((entry) => entry.id === id);
    if (!job || !destination || delivering || !live(job)) return;
    delivering = true;
    changed({
      busy: true,
      ...(host.mode === "choose" ? { item: job.item, destinations: job.destinations } : {}),
    });
    try {
      if (!(await destination.current()) || !live(job))
        throw new Error("目标会话已变化, 请重新选择");
      const content = await prepare(job.item, job.controller.signal);
      if (!live(job)) return;
      if (content.kind !== job.item.kind || content.id !== job.item.id)
        throw new Error("工作项已变化, 请重新操作");
      if (content.missingImages || (content.imageCount && !destination.localFiles))
        throw new Error("目标会话无法读取完整图片. 请使用导出详情, 或复制给 Agent 后补充原图");
      if (!(await destination.current()) || !live(job))
        throw new Error("目标会话已变化, 请重新选择");
      await destination.deliver(content);
      if (live(job))
        notice(
          "success",
          host.mode === "current"
            ? "已添加到当前对话, 可在输入框确认后发送"
            : "已发送给所选 Agent, 忙碌时由宿主排队处理",
        );
    } catch (error) {
      if (live(job)) fail(error, job);
    } finally {
      if (operation === job) cancel();
    }
  };
  return {
    cancel,
    select,
    async start(item: AgentWorkItem) {
      if (operation || !current()) return;
      const job = {
        controller: new AbortController(),
        item,
        destinations: undefined as AgentDestination[] | undefined,
      };
      operation = job;
      changed({ busy: true, ...(host.mode === "choose" ? { item, destinations: [] } : {}) });
      try {
        const destinations = await host.destinations();
        if (!live(job)) return;
        if (!destinations.length)
          throw new Error("没有可接收的 Agent 会话. 请先打开会话, 或使用复制给 Agent");
        if (host.mode === "current" && destinations.length !== 1)
          throw new Error("无法确定当前会话, 请使用复制给 Agent");
        job.destinations = destinations;
        if (host.mode === "current" && destinations[0]) await select(destinations[0].id);
        else changed({ busy: false, item, destinations });
      } catch (error) {
        if (live(job)) fail(error, job);
        if (operation === job) cancel();
      }
    },
  };
}
