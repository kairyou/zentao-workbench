import type { Context } from "@opencode/plugin/gui";
import type { AssignmentTarget } from "../../panel-protocol";
import { panelRpc } from "./panel-host";

export function openCodeAssignmentNotifications(
  ctx: Context,
  open: (target: AssignmentTarget) => Promise<void>,
) {
  return ctx.main(panelRpc).on("assignment", (notice) => {
    ctx.toast.show({
      title: notice.title,
      description: notice.body,
      duration: 12_000,
      actions: [
        {
          label: notice.target.id
            ? `查看${notice.target.kind === "task" ? "任务" : "Bug"} #${notice.target.id}`
            : "查看分配",
          run: () => {
            void open(notice.target).catch(() =>
              ctx.toast.show({ title: "打开禅道分配失败, 请重试" }),
            );
          },
        },
      ],
    });
    // The host deduplicates native notifications across windows and suppresses them while focused.
    void ctx.attention.notify({ id: notice.id, title: notice.title, message: notice.body });
  });
}
