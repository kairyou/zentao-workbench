import { isAbsolute } from "node:path";
import { commitCliAdapter, commitCliAdapters } from "./cli/registry";
import { runAgentCommand } from "./process";
import type { CommitCatalog } from "./types";
export async function discoverCommitCatalog(
  agent: string,
  directory: string | undefined,
  signal: AbortSignal,
): Promise<CommitCatalog> {
  const cwd = directory?.trim() || process.cwd();
  if (!isAbsolute(cwd)) throw new Error("请输入仓库的绝对目录");
  const adapter = commitCliAdapter(agent);
  const agents = await Promise.all(
    commitCliAdapters.map(async ({ id, label, command }) => ({
      id,
      label,
      available: await runAgentCommand(command, ["--version"], "", cwd, signal, 5000).then(
        () => true,
        () => false,
      ),
    })),
  );
  signal.throwIfAborted();
  if (!agents.find((row) => row.id === agent)?.available)
    return { agents, models: [], warning: "未检测到所选 Agent CLI, 请安装并登录后重新检测" };
  try {
    return { agents, models: await adapter.models(cwd, signal) };
  } catch {
    signal.throwIfAborted();
    return { agents, models: [], warning: "模型列表暂不可用, 可使用 CLI 默认模型或填写自定义模型" };
  }
}
