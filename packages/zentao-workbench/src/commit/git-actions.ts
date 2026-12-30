import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { readStagedDiff } from "./git";
import { validateCommitOutput } from "./output";

const execute = promisify(execFile);
async function git(repository: string, args: string[]) {
  return (
    await execute("git", args, {
      cwd: repository,
      windowsHide: true,
      timeout: 45_000,
      maxBuffer: 1024 * 1024,
    })
  ).stdout.trim();
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const optionalGit = (repository: string, args: string[]) => git(repository, args).catch(() => "");

export interface GitCommitContext {
  repository: string;
  branch: string;
  head: string;
  diff: string;
  author: string;
  committer: string;
  remote: string;
  remoteUrl: string;
  remoteRef: string;
}

export function displayRemote(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return value.replace(/^[^@/]+@/, "");
  }
}

export async function prepareGitCommit(
  repository: string,
  diff: string,
): Promise<GitCommitContext> {
  const branch = await optionalGit(repository, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch) throw new Error("当前处于 detached HEAD, 请先切换到分支后重新生成");
  const identity = async (name: string) => {
    const value = await optionalGit(repository, ["var", name]);
    const identity = value.replace(/ \d+ [+-]\d{4}$/, "");
    if (!identity) throw new Error("请先配置当前仓库的 Git 提交身份后重新生成");
    return identity;
  };
  const remote =
    (await optionalGit(repository, ["config", "--get", `branch.${branch}.remote`])) || "origin";
  const remoteRef =
    (await optionalGit(repository, ["config", "--get", `branch.${branch}.merge`])) ||
    `refs/heads/${branch}`;
  const urls = await optionalGit(repository, ["remote", "get-url", "--push", "--all", remote]);
  // A button represents exactly one remote destination.
  const remoteUrl =
    remote !== "." && urls && !urls.includes("\n") && remoteRef.startsWith("refs/heads/")
      ? urls
      : "";
  return {
    repository,
    branch,
    head: await optionalGit(repository, ["rev-parse", "--verify", "HEAD"]),
    diff: digest(diff),
    author: await identity("GIT_AUTHOR_IDENT"),
    committer: await identity("GIT_COMMITTER_IDENT"),
    remote,
    remoteUrl,
    remoteRef,
  };
}

async function verifyContext(context: GitCommitContext, includeStaged: boolean) {
  const current = await prepareGitCommit(
    context.repository,
    includeStaged
      ? await readStagedDiff("git", context.repository, new AbortController().signal)
      : "",
  );
  if (
    current.head !== context.head ||
    current.branch !== context.branch ||
    (includeStaged && current.diff !== context.diff)
  )
    throw new Error("仓库分支或暂存内容已变化, 请重新生成后再提交");
  if (current.author !== context.author || current.committer !== context.committer)
    throw new Error("Git 提交身份已变化, 请重新生成后再提交");
  return current;
}

export async function commitStaged(context: GitCommitContext, message: string): Promise<string> {
  validateCommitOutput(message);
  if (!message.trim()) throw new Error("请输入提交信息");
  await verifyContext(context, true);
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      "git",
      ["commit", "--cleanup=verbatim", "--file=-"],
      {
        cwd: context.repository,
        windowsHide: true,
        timeout: 45_000,
        maxBuffer: 1024 * 1024,
      },
      (error) =>
        error
          ? reject(new Error("Git 提交未能确认, 请检查仓库状态和 Git hooks 后重新生成"))
          : resolve(),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(message, "utf8");
  });
  return git(context.repository, ["rev-parse", "--verify", "HEAD"]);
}

export async function pushCommit(context: GitCommitContext, commit: string): Promise<void> {
  if (!context.remoteUrl) throw new Error("没有唯一的推送目标, 请先配置当前分支的远端后重新生成");
  const current = await verifyContext({ ...context, head: commit }, false);
  if (
    current.remote !== context.remote ||
    current.remoteUrl !== context.remoteUrl ||
    current.remoteRef !== context.remoteRef
  )
    throw new Error("推送目标已变化, 请检查仓库后重试");
  try {
    await git(context.repository, [
      "-c",
      "push.followTags=false",
      "push",
      "--porcelain",
      "--",
      context.remote,
      `${commit}:${context.remoteRef}`,
    ]);
  } catch {
    throw new Error("提交已保存, 推送未能确认. 请检查网络, 认证和远端状态后重试推送");
  }
}
