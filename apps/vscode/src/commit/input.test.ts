import { prepareCommitInput } from "@zentao-workbench/workbench/commit-input";
import { validCommitTitle } from "@zentao-workbench/workbench/commit-prompt";
import { expect, it } from "vitest";

const source =
  "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n";
const lock = (name = "pnpm-lock.yaml") =>
  `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1,2000 @@\n-old\n${"+dependency-version-data\n".repeat(2000)}`;

it("summarizes large mixed lockfiles while retaining complete source and file metadata", () => {
  const result = prepareCommitInput(source + lock());
  expect(result.summarizedFiles).toBe(1);
  const diff = JSON.parse(result.input.slice(result.input.indexOf("{"))).stagedDiff;
  expect(diff).toContain(source);
  expect(diff).toContain("+++ b/pnpm-lock.yaml");
  expect(diff).toContain("+2000 / -1 lines");
  expect(diff).not.toContain("dependency-version-data");
  expect(result.sentDiffBytes).toBeLessThan(result.sourceBytes);
});

it("preserves dependency-only, small, custom-prompt and unrecognized diffs", () => {
  for (const [diff, compact] of [
    [lock(), true],
    [source, true],
    [source + lock(), false],
    [source + lock("pnpm-lock.yaml.ts"), true],
  ] as const) {
    const result = prepareCommitInput(diff, compact);
    expect(result.summarizedFiles).toBe(0);
    expect(JSON.parse(result.input.slice(result.input.indexOf("{"))).stagedDiff).toBe(diff);
  }
});

it("summarizes the largest files first until the diff fits the input limit, and rejects what still does not fit", () => {
  const file = (name: string, lines: number) =>
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -0,0 +1,${lines} @@\n${"+source line content\n".repeat(lines)}`;
  const big = file("src/big.ts", 3000);
  const medium = file("src/medium.ts", 1500);
  const small = file("src/small.ts", 20);
  const result = prepareCommitInput(big + medium + small, true, 32);
  const diff = JSON.parse(result.input.slice(result.input.indexOf("{"))).stagedDiff;
  expect(result.summarizedSources).toBe(1);
  expect(diff).toContain("+++ b/src/big.ts\n[Large file details summarized: +3000 / -0 lines.");
  expect(diff).toContain(medium);
  expect(diff).toContain(small);
  expect(result.sentDiffBytes).toBeLessThanOrEqual(32 * 1024);
  // Diffs under the limit are left alone, and custom prompts are never summarized.
  expect(prepareCommitInput(big + medium + small, true, 180).summarizedFiles).toBe(0);
  expect(() => prepareCommitInput(big, false, 32)).toThrow("自定义提示词不精简输入");
  const many = Array.from({ length: 2000 }, (_, i) => file(`src/f${i}.ts`, 1)).join("");
  expect(() => prepareCommitInput(many, true, 16)).toThrow(/精简后仍有 \d+ KB, 超过最大输入 16 KB/);
});

it("does not treat a lockfile header inside source content as file metadata", () => {
  const diff = `${source}+++ b/pnpm-lock.yaml\n${"+source contents\n".repeat(3000)}`;
  const result = prepareCommitInput(diff);
  expect(result.summarizedFiles).toBe(0);
  expect(JSON.parse(result.input.slice(result.input.indexOf("{"))).stagedDiff).toBe(diff);
});

it("preserves deletion and rename metadata without treating them as a dependency upgrade", () => {
  const renamed = lock().replace(
    "--- a/pnpm-lock.yaml",
    "similarity index 80%\nrename from old.lock\nrename to pnpm-lock.yaml\n--- a/old.lock",
  );
  const deleted =
    "diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-deleted\n";
  const result = prepareCommitInput(deleted + renamed);
  const diff = JSON.parse(result.input.slice(result.input.indexOf("{"))).stagedDiff;
  expect(diff).toContain(deleted);
  expect(diff).toContain("rename from old.lock\nrename to pnpm-lock.yaml");
});

it("accepts one Unicode-aware Conventional Commit title and rejects lists or explanations", () => {
  for (const text of [
    "feat: 增加筛选",
    "fix(ui)!: 修复布局",
    "docs: 更新说明",
    `feat: ${"字".repeat(68)}`,
  ])
    expect(validCommitTitle(text)).toBe(true);
  for (const text of [
    "建议使用 feat: 增加筛选",
    "1. feat: 增加筛选",
    "feat: 标题\nfix: 另一条",
    "```\nfeat: 标题\n```",
    `feat: ${"字".repeat(69)}`,
    "feat: 标题\u2028另一个标题",
  ])
    expect(validCommitTitle(text)).toBe(false);
});

it("never sends the content of secret files, whatever the prompt, and keeps examples and source", () => {
  const file = (path: string, line: string) =>
    `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n-old\n+${line}\n+second\n`;
  const diff = [
    file(".env", "DB_PASSWORD=hunter2"),
    file("config/.env.production", "API_KEY=prod-key"),
    file("deploy/server.pem", "-----BEGIN PRIVATE KEY-----"),
    file(".npmrc", "//registry/:_authToken=npm-token"),
    file(".env.example", "DB_PASSWORD=change-me"),
    file("src/app.ts", "export const ready = true;"),
  ].join("");
  for (const compact of [true, false]) {
    const result = prepareCommitInput(diff, compact);
    expect(result.withheldFiles).toBe(4);
    for (const secret of ["hunter2", "prod-key", "BEGIN PRIVATE KEY", "npm-token"])
      expect(result.input).not.toContain(secret);
    expect(result.input).toContain("diff --git a/.env b/.env");
    expect(result.input).toContain("Sensitive file, content not sent: +2 / -1 lines.");
    expect(result.input).toContain("change-me");
    expect(result.input).toContain("export const ready = true;");
  }
});
