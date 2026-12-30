import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { generateCommit, readCommitSettings } from "@zentao-workbench/workbench/commit-generation";
import { workItemFromBranch } from "@zentao-workbench/workbench/commit-work-items";

async function main() {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  // Orca may pipe its native prompt. This command builds the shared, filtered staged input itself.
  process.stdin.resume();
  const repository = process.cwd();
  const { stdout } = await promisify(execFile)("git", ["branch", "--show-current"], {
    cwd: repository,
    windowsHide: true,
    timeout: 5000,
    signal: controller.signal,
  });
  const settings = await readCommitSettings();
  if (settings.configured === false) throw new Error("请先在 AI 配置中保存生成来源和模型");
  if (settings.source === "api" && !process.env.ZENTAO_COMMIT_API_KEY?.trim())
    throw new Error("独立提交命令使用 API 时需设置 ZENTAO_COMMIT_API_KEY, 或在工作台选择本机 CLI");
  const result = await generateCommit(
    settings,
    repository,
    controller.signal,
    workItemFromBranch(stdout.trim()),
    { apiKey: process.env.ZENTAO_COMMIT_API_KEY },
  );
  process.stdout.write(`${result.message}\n`);
}

void main()
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "生成提交失败"}\n`);
    process.exitCode = 1;
  })
  .finally(() => process.stdin.pause());
