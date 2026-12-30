import { MenuItem, Panel, type PanelTab, Plugin } from "@opencode/plugin/gui";
import { Schema } from "effect";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { onCleanup } from "solid-js";
import { startAssignmentReminders } from "../../assignment-reminders";
import { localFolderExport } from "../../desktop-export";
import { draftDirectory } from "../../desktop-storage";
import { ShadowPanel } from "../../panel/ShadowPanel";
import type { PanelTransport } from "../../panel-protocol";
import { PanelSession, type PanelStorage } from "../../panel-session";
import { openCodeAssignmentNotifications } from "./assignment-notifications";
import { openCodePanelTransport, panelRpc } from "./panel-host";
import hostStyles from "./styles.scss?inline";

const tab: PanelTab = { id: "workbench", title: "禅道" };
function renderWorkbench(transport: PanelTransport): HTMLElement {
  const outer = document.createElement("div");
  outer.style.height = "100%";
  const root = createRoot(outer);
  root.render(createElement(ShadowPanel, { transport, hostStyles }));
  onCleanup(() => root.unmount());
  return outer;
}

export default Plugin.define({
  main(ctx) {
    const store = (key: string) => ctx.storage.store(key, { schema: Schema.Json, initial: null });
    const { exportRoot, agentImageCacheDirectory } = localFolderExport();
    const storage: PanelStorage = {
      read: async (key) => store(key).value,
      write: async (key, value) => store(key).set(value),
    };
    const panel = new PanelSession({
      exportRoot,
      agentImageCacheDirectory,
      draftDirectory: draftDirectory("opencode"),
      storage,
      backgroundListRefresh: true,
    });
    const provider = ctx.provide(panelRpc, {
      panel: ({ request, directory }) =>
        assignments.request(request, undefined, undefined, {
          repositoryDirectory: async () => directory,
        }),
    });
    const assignments = startAssignmentReminders(panel, {
      storage,
      notify: async (notice) => {
        provider.emit("assignment", notice);
        return true;
      },
    });
    ctx.onCleanup(() => {
      const stopping = assignments.dispose();
      panel.dispose();
      return stopping;
    });
  },
  setup(ctx) {
    if (ctx.app.platform !== "desktop") return;
    const transport = openCodePanelTransport(ctx);
    onCleanup(openCodeAssignmentNotifications(ctx, (target) => transport.openAssignment(target)));
    ctx.add(Panel, {
      id: tab.id,
      region: "side",
      list: (input) => (input.open.includes(tab.id) ? [tab] : []),
      render: () => renderWorkbench(transport),
    });
    ctx.add(MenuItem, (): MenuItem => {
      const session = ctx.sessions.current();
      const key = `${ctx.id}:${tab.id}`;
      return {
        menu: "session.panel",
        id: "open",
        title: "禅道",
        icon: "file-tree",
        opened: !!session && ctx.layout.state(key, session) !== "closed",
        run: () => {
          if (session) ctx.layout.open(key, session);
        },
      };
    });
  },
});
