import { z } from "zod";

interface CommitHost {
  call(method: string, params: object): Promise<unknown>;
}
const contextSchema = z.object({ workspaceId: z.string().optional() }).nullable();
const workspacesSchema = z.object({
  workspaces: z.array(
    z.object({
      id: z.string(),
      path: z.string(),
      hostId: z.string().nullable(),
    }),
  ),
});

export async function orcaCommitDirectory(host: CommitHost): Promise<string | undefined> {
  const context = contextSchema.parse(await host.call("workspace.readContext", {}));
  if (!context?.workspaceId) return undefined;
  const { workspaces } = workspacesSchema.parse(await host.call("workspace.list", {}));
  const workspace = workspaces.find((item) => item.id === context.workspaceId);
  if (!workspace) return undefined;
  if (workspace.hostId && workspace.hostId !== "local")
    throw new Error("当前 Orca 工作区在远程主机, 本机工作台无法读取其暂存改动");
  const latest = contextSchema.parse(await host.call("workspace.readContext", {}));
  if (latest?.workspaceId !== context.workspaceId)
    throw new Error("当前 Orca 工作区已变化, 请重新打开生成窗口");
  return workspace.path;
}
