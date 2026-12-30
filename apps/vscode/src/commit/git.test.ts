import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { generateIntoInput, readStagedDiff, selectRepository } from "./git";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function repository(name = "one") {
  return {
    rootUri: { fsPath: `/repos/${name}`, toString: () => `file:///repos/${name}` },
    inputBox: { value: "draft" },
  };
}
it("reads only staged data, supports unborn HEAD and never changes the index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "commit-diff-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, windowsHide: true, encoding: "utf8" });
  git("init", "--quiet");
  writeFileSync(join(dir, "example.txt"), "staged content\n");
  git("add", "--", "example.txt");
  writeFileSync(join(dir, "example.txt"), "unstaged secret content\n");
  const before = git("ls-files", "--stage");
  const diff = await readStagedDiff("git", dir, new AbortController().signal);
  expect(diff).toContain("+staged content");
  expect(diff).not.toContain("unstaged secret");
  expect(git("ls-files", "--stage")).toBe(before);
  git("rm", "--cached", "-f", "--", "example.txt");
  await expect(readStagedDiff("git", dir, new AbortController().signal)).rejects.toThrow(
    "没有已暂存的改动",
  );
});
it("reads oversized diffs so the input layer can summarize them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "commit-large-"));
  dirs.push(dir);
  execFileSync("git", ["init", "--quiet"], { cwd: dir, windowsHide: true });
  writeFileSync(join(dir, "large.txt"), "x".repeat(200_000));
  execFileSync("git", ["add", "--", "large.txt"], { cwd: dir, windowsHide: true });
  await expect(readStagedDiff("git", dir, new AbortController().signal)).resolves.toContain(
    "large.txt",
  );
});
it("resolves the clicked repository without falling back to an unrelated repository", () => {
  const one = repository(),
    two = repository("two");
  expect(selectRepository([one, two], two.rootUri.toString())).toBe(two);
  expect(selectRepository([one, two])).toBeUndefined();
  expect(selectRepository([one], "file:///other")).toBeUndefined();
  expect(selectRepository([one])).toBe(one);
});
it("fills only the target input after rechecking the snapshot", async () => {
  const repo = repository();
  const read = vi.fn(async () => "staged diff");
  const generate = vi.fn(async () => "feat: 支持生成");
  await generateIntoInput(repo, read, generate, new AbortController().signal);
  expect(read).toHaveBeenCalledTimes(2);
  expect(generate).toHaveBeenCalledWith("staged diff");
  expect(repo.inputBox.value).toBe("feat: 支持生成");
});
it.each(["input", "index", "config", "cancel"])(
  "preserves user input when %s changes during generation",
  async (change) => {
    const repo = repository();
    const abort = new AbortController();
    const read = vi.fn(async () => "original diff");
    let current = true;
    await expect(
      generateIntoInput(
        repo,
        read,
        async () => {
          if (change === "input") repo.inputBox.value = "user typed";
          if (change === "index") read.mockResolvedValue("new diff");
          if (change === "config") current = false;
          if (change === "cancel") abort.abort();
          return "generated";
        },
        abort.signal,
        () => current,
      ),
    ).rejects.toThrow();
    expect(repo.inputBox.value).toBe(change === "input" ? "user typed" : "draft");
  },
);
it("does not call the model on failed or empty staged reads", async () => {
  const generate = vi.fn();
  await expect(
    generateIntoInput(
      repository(),
      async () => {
        throw new Error("no staged diff");
      },
      generate,
      new AbortController().signal,
    ),
  ).rejects.toThrow("no staged diff");
  expect(generate).not.toHaveBeenCalled();
});
