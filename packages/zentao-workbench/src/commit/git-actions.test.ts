import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { readStagedDiff } from "./git";
import { commitStaged, displayRemote, prepareGitCommit, pushCommit } from "./git-actions";

const execute = promisify(execFile);
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "zentao-git-actions-"));
  const repository = join(root, "repository");
  const remote = join(root, "remote.git");
  await mkdir(repository);
  const git = async (...args: string[]) =>
    (await execute("git", args, { cwd: repository, windowsHide: true })).stdout.trim();
  await git("init", "--quiet", "--initial-branch=main");
  await git("config", "user.name", "Fixture User");
  await git("config", "user.email", "fixture@example.test");
  await writeFile(join(repository, "file.txt"), "staged\n", "utf8");
  await git("add", "file.txt");
  const context = () =>
    readStagedDiff("git", repository, new AbortController().signal).then((diff) =>
      prepareGitCommit(repository, diff),
    );
  return { root, repository, remote, git, context };
}

it("commits edited Unicode text and only staged content, then pushes the configured branch", async () => {
  const f = await fixture();
  try {
    await f.git("init", "--quiet", "--bare", f.remote);
    await f.git("remote", "add", "origin", f.remote);
    await f.git("config", "branch.main.remote", "origin");
    await f.git("config", "branch.main.merge", "refs/heads/review");
    const context = await f.context();
    await writeFile(join(f.repository, "file.txt"), "unstaged\n", "utf8");
    const message = "fix: 修复登录\n\n保留手动编辑的正文";
    const commit = await commitStaged(context, message);
    expect(await f.git("log", "-1", "--format=%B")).toBe(message);
    expect(await f.git("show", "HEAD:file.txt")).toBe("staged");
    expect(await readFile(join(f.repository, "file.txt"), "utf8")).toBe("unstaged\n");
    await pushCommit(context, commit);
    expect(await f.git("--git-dir", f.remote, "rev-parse", "refs/heads/review")).toBe(commit);
    expect(await f.git("log", "--oneline")).not.toContain("--file");
    expect(
      displayRemote("https://user:fixture-secret@example.test/repo.git?token=secret#fragment"),
    ).toBe("https://example.test/repo.git");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

it.each(["staged", "branch", "identity"] as const)(
  "blocks commits when %s changes after generation",
  async (change) => {
    const f = await fixture();
    try {
      const context = await f.context();
      if (change === "staged") {
        await writeFile(join(f.repository, "file.txt"), "changed\n", "utf8");
        await f.git("add", "file.txt");
      } else if (change === "branch") await f.git("symbolic-ref", "HEAD", "refs/heads/other");
      else await f.git("config", "user.email", "other@example.test");
      await expect(commitStaged(context, "fix: edited title")).rejects.toThrow("变化");
      await expect(f.git("rev-parse", "--verify", "HEAD")).rejects.toThrow();
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

it("keeps the commit on push failure and refuses a changed destination before retrying", async () => {
  const f = await fixture();
  try {
    await f.git("remote", "add", "origin", f.remote);
    const context = await f.context();
    const commit = await commitStaged(context, "fix: keep local commit");
    await expect(pushCommit(context, commit)).rejects.toThrow("提交已保存");
    expect(await f.git("rev-parse", "HEAD")).toBe(commit);
    await f.git("remote", "set-url", "--push", "origin", join(f.root, "other.git"));
    await expect(pushCommit(context, commit)).rejects.toThrow("推送目标已变化");
    await f.git("remote", "set-url", "--push", "origin", f.remote);
    await f.git("init", "--quiet", "--bare", f.remote);
    await pushCommit(context, commit);
    expect(await f.git("rev-list", "--count", "HEAD")).toBe("1");
    const tree = await f.git("--git-dir", f.remote, "rev-parse", "refs/heads/main^{tree}");
    const remoteCommit = await f.git(
      "--git-dir",
      f.remote,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit-tree",
      tree,
      "-p",
      commit,
      "-m",
      "remote change",
    );
    await f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", remoteCommit);
    await expect(pushCommit(context, commit)).rejects.toThrow("推送未能确认");
    expect(await f.git("--git-dir", f.remote, "rev-parse", "refs/heads/main")).toBe(remoteCommit);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
