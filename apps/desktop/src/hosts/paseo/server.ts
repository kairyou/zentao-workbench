import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { startAssignmentReminders } from "../../assignment-reminders";
import { draftDirectory, filePanelStorage } from "../../desktop-storage";
import { PanelArchives } from "../../panel-archives";
import { PanelSession } from "../../panel-session";
import { archiveChunkRpc, panelRpc } from "./rpc";

export default function contribute(server: PluginServerContext) {
  const archives = new PanelArchives();
  const home = process.env.PASEO_HOME;
  const storage = filePanelStorage(
    home && isAbsolute(home)
      ? join(home, "zentao-workbench", "preferences")
      : join(homedir(), ".zentao-workbench", "preferences", "paseo"),
  );
  const panel = new PanelSession({
    archives,
    storage,
    backgroundListRefresh: true,
    agentImageCacheDirectory: join(tmpdir(), "zentao-workbench-images"),
    draftDirectory:
      home && isAbsolute(home) ? join(home, "zentao-workbench", "drafts") : draftDirectory("paseo"),
  });
  const assignments = startAssignmentReminders(panel, {
    storage,
    async notify(notice) {
      const result = await server.notifications.send({
        key: notice.id,
        title: notice.title,
        body: notice.body,
        open: {
          type: "screen",
          screenId: "zentao",
          params: { assignment: JSON.stringify(notice.target), notice: notice.id },
        },
      });
      return result.status === "sent";
    },
  });
  server.handle(panelRpc, (request, { paseo }) =>
    assignments.request(request, undefined, undefined, {
      repositoryDirectory: async () => {
        if (!request.workspaceId) return;
        const workspace = await paseo.workspaces.ref(request.workspaceId).refresh();
        return workspace?.workspaceDirectory;
      },
    }),
  );
  server.handle(archiveChunkRpc, ({ id, offset }) => archives.read(id, offset));
  return async () => {
    const stopping = assignments.dispose();
    panel.dispose();
    await stopping;
    await archives.dispose();
  };
}
