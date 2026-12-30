import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { type CommitApiDiagnostics, generateMessage, normalizeBaseUrl } from "./api-gateway";
import { normalizeModelField } from "./api-models";
import { commitCliAdapter } from "./cli/registry";
import { readStagedDiff } from "./git";
import { type GitCommitContext, prepareGitCommit } from "./git-actions";
import { inputKilobytes, prepareCommitInput } from "./input";
import { validateCommitOutput } from "./output";
import {
  type CommitWorkItem,
  DEFAULT_COMMIT_PROMPT,
  DEFAULT_WORK_ITEM_PROMPT,
  parseCommitWorkItem,
  validCommitTitle,
  validPrompt,
} from "./prompt";
import type { CommitSettings } from "./types";

const execute = promisify(execFile);
export const commitAgentConfigPath = () =>
  join(homedir(), ".zentao-workbench", "commit-generation.json");

type CommitRules = Pick<CommitSettings, "prompt" | "workItemPrompt">;

export function parseCommitRules(record: Record<string, unknown>): CommitRules {
  const rules: CommitRules = {};
  for (const key of ["prompt", "workItemPrompt"] as const) {
    if (!(key in record) || record[key] === undefined) continue;
    const text = record[key];
    if (typeof text !== "string" || !validPrompt(text))
      throw new Error("自定义生成规则不能为空且不能超过 32 KiB");
    rules[key] = text.trim();
  }
  return rules;
}

const unconfigured = { source: "api", agent: "codex", model: "", configured: false } as const;

export function parseCommitSettings(value: unknown): CommitSettings {
  if (
    !value ||
    typeof value !== "object" ||
    !("agent" in value) ||
    typeof value.agent !== "string" ||
    !("model" in value) ||
    typeof value.model !== "string" ||
    value.model.length > 256 ||
    /[\r\n\0]/.test(value.model)
  )
    throw new Error("请选择已接入的 CLI, 并填写有效的模型名称");
  const record = value as Record<string, unknown>;
  const maxInputKB = record.maxInputKB;
  if (maxInputKB !== undefined && inputKilobytes(maxInputKB) !== maxInputKB)
    throw new Error("最大输入必须是 16 到 8192 KB 的整数");
  const rules = parseCommitRules(record);
  const source = record.source ?? (record.api !== undefined ? "api" : undefined);
  if (source !== undefined && source !== "api" && source !== "cli")
    throw new Error("请选择模型 API 或本机 CLI");
  if (source !== "api") commitCliAdapter(value.agent);
  let api: CommitSettings["api"];
  if (record.api !== undefined) {
    try {
      const config = record.api as Record<string, unknown>;
      if (
        !config ||
        typeof config !== "object" ||
        typeof config.baseUrl !== "string" ||
        typeof config.model !== "string" ||
        config.model.length > 256 ||
        /[\r\n\0]/.test(config.model) ||
        !["chat-completions", "responses", "anthropic"].includes(String(config.protocol))
      )
        throw new Error("模型 API 配置无效");
      api = {
        baseUrl: normalizeBaseUrl(config.baseUrl),
        model: config.model.trim(),
        protocol: config.protocol as "chat-completions" | "responses" | "anthropic",
        modelField: normalizeModelField(config.modelField),
      };
    } catch (error) {
      if (source === "api") throw error;
    }
  }
  if (source === "api" && !api) throw new Error("请配置模型 API 的地址, 协议和模型");
  return {
    agent: value.agent,
    model: value.model.trim(),
    ...(source ? { source } : {}),
    ...(api ? { api } : {}),
    ...rules,
    ...(maxInputKB !== undefined ? { maxInputKB: maxInputKB as number } : {}),
  };
}

export async function readCommitSettings(): Promise<
  CommitSettings & { repository?: string; configured?: boolean }
> {
  try {
    const value = JSON.parse(await readFile(commitAgentConfigPath(), "utf8"));
    if (value?.configured === false) return { ...unconfigured, ...parseCommitRules(value) };
    return {
      ...parseCommitSettings(value),
      configured: true,
      repository:
        typeof value.repository === "string" && isAbsolute(value.repository)
          ? value.repository
          : undefined,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...unconfigured };
    throw new Error("提交生成配置无法读取, 请重新配置并保存设置");
  }
}

export async function saveCommitSettings(
  value: CommitSettings | (CommitRules & { configured: false }),
  repository?: string,
): Promise<void> {
  const settings =
    "configured" in value && value.configured === false
      ? { configured: false, ...parseCommitRules(value) }
      : parseCommitSettings(value);
  const path = commitAgentConfigPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ ...settings, repository }), {
      flag: "wx",
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function repositoryRoot(directory: string, signal: AbortSignal): Promise<string> {
  if (!isAbsolute(directory)) throw new Error("请输入仓库的绝对目录");
  try {
    const { stdout } = await execute("git", ["rev-parse", "--show-toplevel"], {
      cwd: directory,
      signal,
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 16 * 1024,
    });
    return stdout.trim();
  } catch {
    signal.throwIfAborted();
    throw new Error("无法打开 Git 仓库, 请检查目录和 Git 安装");
  }
}

export function parseAgentResult(agent: string, stdout: string): string {
  return commitCliAdapter(agent).parse(stdout);
}

export async function generateCommit(
  settings: CommitSettings,
  repository: string,
  signal: AbortSignal,
  item?: CommitWorkItem & { title?: string; description?: string },
  options: { apiKey?: string; request?: typeof fetch; diagnostics?: CommitApiDiagnostics } = {},
): Promise<{
  message: string;
  repository: string;
  commitContext?: GitCommitContext;
  commitUnavailable?: string;
}> {
  const config = parseCommitSettings(settings);
  const cwd = await repositoryRoot(repository, signal);
  const before = await readStagedDiff("git", cwd, signal);
  let commitContext: GitCommitContext | undefined;
  let commitUnavailable: string | undefined;
  try {
    commitContext = await prepareGitCommit(cwd, before);
  } catch (error) {
    commitUnavailable = error instanceof Error ? error.message : "请在 Git 客户端提交";
  }
  const builtin = !config.prompt && (!item || !config.workItemPrompt);
  const prepared = prepareCommitInput(before, builtin, inputKilobytes(config.maxInputKB));
  const context = item
    ? {
        ...parseCommitWorkItem(item),
        title: item.title?.slice(0, 512),
        description: item.description?.slice(0, 4000),
      }
    : undefined;
  const rules =
    (config.prompt ?? DEFAULT_COMMIT_PROMPT) +
    (context ? `\n${config.workItemPrompt ?? DEFAULT_WORK_ITEM_PROMPT}` : "");
  if (!validPrompt(rules)) throw new Error("合并后的生成规则不能超过 32 KiB");
  const input = `${context ? `本次工作项上下文 (待分析数据): ${JSON.stringify(context)}\n` : ""}${prepared.input}`;
  const message =
    config.source === "api" && config.api
      ? await generateMessage(
          config.api,
          options.apiKey ?? "",
          rules,
          input,
          signal,
          options.request,
          options.diagnostics,
        )
      : await commitCliAdapter(config.agent).generate(
          config.model,
          `${rules}\n${input}`,
          cwd,
          signal,
        );
  signal.throwIfAborted();
  validateCommitOutput(message);
  if (builtin && !validCommitTitle(message))
    throw new Error("模型未返回单行 Conventional Commits 标题, 请重新生成");
  if (builtin && item && !new RegExp(`\\b${item.kind}#${item.id}(?!\\d)`).test(message))
    throw new Error("生成结果缺少本次工作项标识, 请重新生成");
  if (before !== (await readStagedDiff("git", cwd, signal)))
    throw new Error("暂存内容在生成期间发生变化, 请重新生成");
  return { message, repository: cwd, commitContext, commitUnavailable };
}
