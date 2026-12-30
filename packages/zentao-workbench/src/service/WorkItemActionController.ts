import {
  applicableWorkItemActions,
  assigneeListMatches,
  type DraftScope,
  type ExtensionViewState,
  type SubmitActionPayload,
  type WorkItemDetailView,
} from "@zentao-workbench/protocol";
import type { WorkbenchService } from "./WorkbenchService";

interface ActionEnvironment {
  state(): ExtensionViewState;
  disposed(): boolean;
  service: Pick<WorkbenchService, "submitAction" | "safeError">;
  /** `assignee` is the display name picked for assign-bug. */
  confirm(
    payload: SubmitActionPayload,
    selected: WorkItemDetailView,
    assignee?: string,
  ): Promise<boolean>;
  refresh(payload: SubmitActionPayload, isCurrent: () => boolean): Promise<void>;
  clearDraft?(scope: DraftScope, draftId: string): Promise<void>;
  publish(): Promise<void>;
  notify(level: "success" | "error", message: string): Promise<void>;
}

/** Owns write guards and outcomes independently of VSCode view presentation. */
export class WorkItemActionController {
  private busy = false;

  constructor(private readonly environment: ActionEnvironment) {}

  async submit(request: SubmitActionPayload): Promise<void> {
    const env = this.environment;
    // finishTask is set here after confirmation, never taken from the Webview.
    const payload: SubmitActionPayload = {
      ...request,
      finishTask: undefined,
      ...(request.action === "assign-bug" || request.action === "assign-task"
        ? {}
        : { assignedTo: undefined }),
    };
    const { connection, workbench } = env.state();
    const { baseUrl, account } = connection.profile;
    const selected = workbench.selected;
    if (this.busy || env.disposed() || workbench.submitting) return;
    const refuse = async (message: string) => {
      const current = env.state().workbench;
      if (current.selected?.kind !== payload.kind || current.selected.id !== payload.id) {
        await env.notify("error", message);
        return;
      }
      current.actionError = {
        kind: payload.kind,
        id: payload.id,
        action: payload.action,
        effortId: payload.effortId,
        actionId: payload.actionId,
        message,
      };
      await env.publish();
    };
    if (connection.status !== "ready" || connection.offline || selected?.offline) {
      await refuse("连接或详情尚未恢复, 请刷新后再提交.");
      return;
    }
    if (!selected || selected.kind !== payload.kind || selected.id !== payload.id) {
      await refuse("当前工作项已变化, 请返回原工作项再提交.");
      return;
    }
    const offered =
      payload.action === "edit-hours"
        ? selected.efforts?.some((effort) => effort.id === payload.effortId) === true
        : payload.action === "edit-comment"
          ? selected.comments.some(
              (comment) => comment.editable === true && Number(comment.id) === payload.actionId,
            )
          : applicableWorkItemActions(selected).includes(payload.action);
    if (!offered) {
      await refuse("当前状态不支持此操作, 请刷新详情后确认.");
      return;
    }
    if (
      payload.action === "start-task" &&
      (typeof payload.left !== "number" || !Number.isFinite(payload.left) || payload.left < 0)
    ) {
      await refuse("请输入不小于 0 的预计剩余工时.");
      return;
    }

    const isCurrent = () =>
      !env.disposed() &&
      env.state().connection === connection &&
      connection.status === "ready" &&
      !connection.offline &&
      env.state().workbench.selected === selected &&
      !selected.offline;
    // Lock before awaiting confirmation, not just before the network write.
    this.busy = true;
    let started = false;
    try {
      let assignee: string | undefined;
      if (payload.action === "assign-bug" || payload.action === "assign-task") {
        // Only accounts from the list the Host loaded for this item can be written.
        const { assignees } = env.state().workbench;
        const member =
          assigneeListMatches(assignees, selected.kind, selected.id) && !assignees?.loading
            ? assignees?.members.find((option) => option.account === payload.assignedTo)
            : undefined;
        if (!member) {
          await refuse("请从可指派名单中选择指派人");
          return;
        }
        assignee = member.displayName || member.account;
      }
      // Remaining hours set to 0 make ZenTao finish the task: that is a lifecycle change.
      const finishes =
        payload.left === 0 &&
        (payload.action === "log-hours" ||
          (payload.action === "edit-hours" &&
            selected.efforts?.find((effort) => effort.id === payload.effortId)?.left !== 0));
      if (
        (finishes ||
          !["comment", "edit-comment", "log-hours", "edit-hours"].includes(payload.action)) &&
        !(await env.confirm(payload, selected, assignee))
      )
        return;
      if (finishes) payload.finishTask = true;
      if (!isCurrent()) {
        await refuse("确认期间连接或工作项已变化, 本次没有提交. 请刷新后重试.");
        return;
      }
      workbench.loading = true;
      workbench.submitting = true;
      workbench.error = undefined;
      workbench.detailError = undefined;
      workbench.actionError = undefined;
      started = true;
      await env.publish();
      try {
        if (!isCurrent()) return;
        await env.service.submitAction(payload, isCurrent);
      } catch (error) {
        if (isCurrent()) await refuse(env.service.safeError(error));
        return;
      }
      if (payload.draftId)
        await env.clearDraft?.(
          { baseUrl, account, kind: payload.kind, id: payload.id },
          payload.draftId,
        );
      if (!isCurrent()) return;
      await env.notify("success", "禅道已更新");
      // An accepted write must never turn into a failed submission because
      // reading the updated view failed. That could encourage duplicate writes.
      try {
        await env.refresh(payload, isCurrent);
      } catch (error) {
        if (isCurrent())
          await env.notify(
            "error",
            `写入已成功, 但刷新失败: ${env.service.safeError(error)}. 请刷新查看最新数据, 不要重复提交.`,
          );
      }
    } finally {
      this.busy = false;
      if (
        started &&
        !env.disposed() &&
        env.state().connection === connection &&
        env.state().workbench.selected?.kind === payload.kind &&
        env.state().workbench.selected?.id === payload.id
      ) {
        env.state().workbench.loading = false;
        env.state().workbench.submitting = false;
        await env.publish();
      }
    }
  }
}
