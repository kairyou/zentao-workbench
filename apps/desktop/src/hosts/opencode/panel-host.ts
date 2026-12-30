import { type Context, Ipc } from "@opencode/plugin/gui";
import { Schema } from "effect";
import type { AssignmentTarget, PanelTransport } from "../../panel-protocol";
import { openCodeAgentHandoff } from "./agent-handoff";

export const panelRpc = Ipc.define({
  id: "zentao-workbench.rpc",
  methods: {
    panel: {
      input: Schema.Struct({ request: Schema.Unknown, directory: Schema.optional(Schema.String) }),
      output: Schema.Unknown,
    },
  },
  events: {
    assignment: Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      body: Schema.String,
      target: Schema.Struct({
        identity: Schema.String,
        kind: Schema.Literals(["task", "bug"]),
        id: Schema.optional(Schema.Number),
      }),
    }),
  },
});

export function openCodePanelTransport(ctx: Context): PanelTransport & {
  openAssignment(target: AssignmentTarget): Promise<void>;
} {
  const desktop = ctx.desktop;
  const listeners = new Set<() => void>();
  const transport: PanelTransport & { openAssignment(target: AssignmentTarget): Promise<void> } = {
    agentHandoff: openCodeAgentHandoff(ctx),
    checkAssignmentsOnForeground: true,
    onAssignmentsChanged(listener) {
      return ctx.main(panelRpc).on("assignment", () => listener());
    },
    onDidChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async openAssignment(target) {
      const current = ctx.sessions.current();
      const session = current ?? ctx.sessions.list()[0];
      if (!session) {
        ctx.toast.show({ title: "请先打开一个工作区, 再查看禅道分配" });
        return;
      }
      const events = await transport.request({ type: "desktop/open-assignment", target });
      if (Array.isArray(events)) {
        for (const event of events) {
          if (event.type === "notification") ctx.toast.show({ title: event.message });
        }
      }
      ctx.layout.open(`${ctx.id}:workbench`, session);
      if (!current) ctx.tabs.focus(session.tab);
      for (const listener of listeners) listener();
    },
    request(input) {
      const session = ctx.sessions.current();
      return ctx.main(panelRpc).panel({
        request: JSON.parse(JSON.stringify(input)),
        // Only the built-in server's paths belong to this Electron main process.
        directory: session?.server.builtin ? session.directory : undefined,
      });
    },
    openDirectory: desktop ? (directory) => desktop.launch(directory) : undefined,
    async copyText(text) {
      try {
        await ctx.system.copy(text);
        return true;
      } catch {
        return false;
      }
    },
    async openExternal(url) {
      ctx.system.openExternal(url);
    },
  };
  return transport;
}
