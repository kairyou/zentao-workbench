import {
  DEFAULT_CONNECTION_PROFILE,
  EMPTY_WORKBENCH_STATE,
  type ExtensionViewState,
  type SubmitActionPayload,
} from "@zentao-workbench/protocol";
import { describe, expect, it, vi } from "vitest";
import { WorkItemActionController } from "./WorkItemActionController";

function setup() {
  const state: ExtensionViewState = {
    connection: {
      profile: { ...DEFAULT_CONNECTION_PROFILE },
      status: "ready",
      hasSavedPassword: true,
      showSettings: false,
    },
    workbench: {
      ...EMPTY_WORKBENCH_STATE,
      selected: {
        kind: "task",
        id: 12,
        title: "Task 12",
        status: "doing",
        statusKey: "doing",
        assignee: "developer",
        dueState: "none",
        terminal: false,
        url: "http://zentao.local/task-view-12.html",
        description: "",
        comments: [],
        images: [],
        availableActions: ["comment", "finish-task"],
      },
    },
  };
  const submitAction = vi.fn(async () => undefined);
  const confirm = vi.fn(async () => true);
  const refresh = vi.fn(async () => undefined);
  const notify = vi.fn(async () => undefined);
  const controller = new WorkItemActionController({
    state: () => state,
    disposed: () => false,
    service: { submitAction, safeError: () => "Request failed" },
    confirm,
    refresh,
    notify,
    publish: async () => undefined,
  });
  const payload: SubmitActionPayload = { kind: "task", id: 12, action: "finish-task" };
  return { state, controller, submitAction, confirm, refresh, notify, payload };
}

describe("WorkItemActionController", () => {
  it.each(["connection", "offline", "action"])(
    "reports a %s guard instead of silently ignoring a submission",
    async (reason) => {
      const { state, controller, submitAction, notify, payload } = setup();
      if (reason === "connection") state.connection.status = "connection-error";
      if (reason === "offline") state.connection.offline = true;
      if (reason === "action" && state.workbench.selected)
        state.workbench.selected.availableActions = [];
      await controller.submit(payload);
      expect(submitAction).not.toHaveBeenCalled();
      expect(state.workbench.actionError).toMatchObject({
        ...payload,
        message: expect.any(String),
      });
      expect(notify).not.toHaveBeenCalled();
      expect(state.workbench.submitting).toBe(false);
    },
  );
  it("writes only an assignee from the list loaded for this Bug and confirms it by name", async () => {
    const { state, controller, submitAction, confirm, notify } = setup();
    const selected = state.workbench.selected;
    if (!selected) throw new Error("Missing detail");
    state.workbench.selected = {
      ...selected,
      kind: "bug",
      statusKey: "active",
      availableActions: ["comment", "assign-bug"],
    };
    const assign = (assignedTo: string): SubmitActionPayload => ({
      kind: "bug",
      id: 12,
      action: "assign-bug",
      comment: "帮忙看下",
      assignedTo,
    });
    const members = [{ account: "lead", displayName: "组长", search: "组长 lead zuzhang zz" }];
    state.workbench.assignees = { bugId: 12, loading: true, members };
    await controller.submit(assign("lead"));
    state.workbench.assignees = { bugId: 12, loading: false, members };
    await controller.submit(assign("outsider"));
    state.workbench.assignees = { bugId: 99, loading: false, members };
    await controller.submit(assign("lead"));
    expect(confirm).not.toHaveBeenCalled();
    expect(submitAction).not.toHaveBeenCalled();
    expect(state.workbench.actionError?.message).toBe("请从可指派名单中选择指派人");
    expect(notify).not.toHaveBeenCalled();
    state.workbench.assignees = { bugId: 12, loading: false, members };
    await controller.submit(assign("lead"));
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ assignedTo: "lead" }),
      expect.anything(),
      "组长",
    );
    expect(submitAction).toHaveBeenCalledWith(assign("lead"), expect.any(Function));
  });

  it("writes only an assignee from the list loaded for this Task and confirms it by name", async () => {
    const { state, controller, submitAction, confirm } = setup();
    const selected = state.workbench.selected;
    if (!selected) throw new Error("Missing detail");
    state.workbench.selected = {
      ...selected,
      kind: "task",
      statusKey: "doing",
      availableActions: ["comment", "assign-task"],
    };
    const assign = (assignedTo: string): SubmitActionPayload => ({
      kind: "task",
      id: 12,
      action: "assign-task",
      comment: "转交给同事",
      assignedTo,
    });
    const members = [{ account: "dev2", displayName: "李四", search: "李四 dev2" }];
    // A Bug assignee list for the same numeric id must not authorize a Task assign.
    state.workbench.assignees = { bugId: 12, kind: "bug", itemId: 12, loading: false, members };
    await controller.submit(assign("dev2"));
    expect(confirm).not.toHaveBeenCalled();
    expect(submitAction).not.toHaveBeenCalled();
    expect(state.workbench.actionError?.message).toBe("请从可指派名单中选择指派人");

    state.workbench.assignees = { bugId: 12, kind: "task", itemId: 12, loading: false, members };
    await controller.submit(assign("dev2"));
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ action: "assign-task", assignedTo: "dev2" }),
      expect.anything(),
      "李四",
    );
    expect(submitAction).toHaveBeenCalledWith(assign("dev2"), expect.any(Function));
  });

  it("drops an assignee sent with any other action", async () => {
    const { controller, submitAction, payload } = setup();
    await controller.submit({ ...payload, assignedTo: "lead" });
    expect(submitAction).toHaveBeenCalledWith(
      { ...payload, assignedTo: undefined },
      expect.any(Function),
    );
  });

  it("serializes writes while confirmation is pending", async () => {
    const { controller, confirm, submitAction, payload } = setup();
    let resolveConfirmation: (confirmed: boolean) => void = () => undefined;
    confirm.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirmation = resolve;
        }),
    );
    const first = controller.submit(payload);
    await controller.submit(payload);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(submitAction).not.toHaveBeenCalled();
    resolveConfirmation(true);
    await first;
    expect(submitAction).toHaveBeenCalledTimes(1);
  });

  it("leaves screenshots unsubmitted when confirmation is cancelled and allows a retry", async () => {
    const { state, controller, confirm, submitAction, payload } = setup();
    payload.images = [{ dataUrl: "data:image/png;base64,c2NyZWVuc2hvdA==" }];
    confirm.mockImplementationOnce(async () => {
      state.workbench.loading = true;
      return false;
    });
    await controller.submit(payload);
    expect(state.workbench.loading).toBe(true);
    expect(submitAction).not.toHaveBeenCalled();
    await controller.submit(payload);
    expect(submitAction).toHaveBeenCalledExactlyOnceWith(payload, expect.any(Function));
  });

  it("reports rejected writes and never refreshes them", async () => {
    const { state, controller, submitAction, refresh, notify, payload } = setup();
    submitAction.mockRejectedValueOnce(new Error("Write rejected"));
    await controller.submit(payload);
    expect(state.workbench.actionError).toMatchObject({ ...payload, message: "Request failed" });
    expect(state.workbench.submitting).toBe(false);
    expect(state.workbench.loading).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("settles submission flags after a background update replaces the workbench", async () => {
    const { state, controller, submitAction, payload } = setup();
    submitAction.mockImplementationOnce(async () => {
      state.workbench = { ...state.workbench };
    });
    await controller.submit(payload);
    expect(state.workbench.submitting).toBe(false);
    expect(state.workbench.loading).toBe(false);
    expect(state.workbench.error).toBeUndefined();
  });

  it("allows edit-comment only for an editable comment and skips lifecycle confirmation", async () => {
    const { state, controller, confirm, submitAction } = setup();
    if (!state.workbench.selected) throw new Error("missing selected");
    state.workbench.selected.comments = [
      { id: "10", actor: "开发者", content: "早期备注" },
      { id: "11", actor: "开发者", content: "最新备注", editable: true },
    ];
    await controller.submit({
      kind: "task",
      id: 12,
      action: "edit-comment",
      actionId: 10,
      comment: "改旧备注",
    });
    expect(submitAction).not.toHaveBeenCalled();
    expect(state.workbench.actionError).toMatchObject({
      action: "edit-comment",
      actionId: 10,
    });

    await controller.submit({
      kind: "task",
      id: 12,
      action: "edit-comment",
      actionId: 11,
      comment: "改最新备注",
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(submitAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: "edit-comment", actionId: 11, comment: "改最新备注" }),
      expect.any(Function),
    );
  });
});
