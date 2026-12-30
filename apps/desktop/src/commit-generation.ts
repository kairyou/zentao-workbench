import { randomUUID } from "node:crypto";
import type { WorkItemDetailView } from "@zentao-workbench/protocol";
import {
  type CommitApiDiagnostics,
  normalizeBaseUrl,
} from "@zentao-workbench/workbench/commit-api-gateway";
import { listModels } from "@zentao-workbench/workbench/commit-api-models";
import { commitCliChoices } from "@zentao-workbench/workbench/commit-cli-registry";
import { discoverCommitCatalog } from "@zentao-workbench/workbench/commit-discovery";
import {
  generateCommit,
  parseCommitRules,
  parseCommitSettings,
  readCommitSettings,
  repositoryRoot,
  saveCommitSettings,
} from "@zentao-workbench/workbench/commit-generation";
import {
  commitStaged,
  displayRemote,
  type GitCommitContext,
  pushCommit,
} from "@zentao-workbench/workbench/commit-git-actions";
import { INPUT_KB_RANGE } from "@zentao-workbench/workbench/commit-input";
import type { CommitCatalog } from "@zentao-workbench/workbench/commit-types";
import { z } from "zod";
import { type CommitApiKeys, sessionCommitApiKeys } from "./commit-secrets";
import { logWorkbench } from "./logging";
import type { CommitReply, CommitRequest } from "./panel-protocol";

const operationId = z.string().min(1).max(128);
const keySchema = z
  .string()
  .max(4096)
  .refine((value) => !/[\r\n\0]/.test(value))
  .optional();
const apiSchema = z.object({
  baseUrl: z.string().max(4096),
  model: z.string().max(256),
  protocol: z.enum(["chat-completions", "responses", "anthropic"]),
  modelField: z.string().max(128).optional(),
});
const settingsSchema = z.object({
  source: z.enum(["api", "cli"]).optional(),
  agent: z.string().min(1).max(128),
  model: z.string().max(256),
  api: apiSchema.optional(),
  maxInputKB: z.number().int().min(INPUT_KB_RANGE[0]).max(INPUT_KB_RANGE[1]).optional(),
});
const requestSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("desktop/commit-save-rules"),
    rules: z.object({
      prompt: z.string().max(32768).optional(),
      workItemPrompt: z.string().max(32768).optional(),
    }),
  }),
  z.object({ type: z.literal("desktop/commit-release"), token: operationId }),
  z.object({
    type: z.literal("desktop/commit-execute"),
    token: operationId,
    message: z.string().min(1).max(16384),
    push: z.boolean(),
  }),
  z.object({ type: z.literal("desktop/commit-push"), token: operationId }),
  z.object({
    type: z.literal("desktop/commit-prepare"),
    configurationOnly: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal("desktop/commit-save-settings"),
    settings: settingsSchema,
    apiKey: keySchema,
    removeApiKey: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("desktop/commit-api-models"), config: apiSchema, apiKey: keySchema }),
  z.object({
    type: z.literal("desktop/commit-catalog"),
    agent: settingsSchema.shape.agent,
    repository: z.string().max(4096).optional(),
    force: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("desktop/commit-cancel"), operationId }),
  z.object({
    type: z.literal("desktop/commit-generate"),
    operationId,
    input: z.object({
      kind: z.enum(["task", "bug"]),
      id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      repository: z.string().min(1).max(4096),
      useWorkspaceRepository: z.literal(true).optional(),
    }),
  }),
]);

export class DesktopCommitGeneration {
  private commitAction?: {
    token: string;
    context: GitCommitContext;
    kind: "task" | "bug";
    id: number;
    hostRepository: boolean;
    committed?: string;
    busy?: boolean;
    attempted?: boolean;
    pushed?: boolean;
  };
  private running?: { id: string; abort: AbortController };
  private readonly lifetime = new AbortController();
  private readonly catalogs = new Map<string, { expires: number; value: Promise<CommitCatalog> }>();

  constructor(
    private readonly directory?: () => Promise<string | undefined>,
    private readonly apiKeys: CommitApiKeys = sessionCommitApiKeys(),
  ) {}

  private readonly diagnostics: CommitApiDiagnostics = {
    log: (level, message) => logWorkbench(level, `[commit api] ${message}`),
    trace: async (_url, method, run) => {
      const started = Date.now();
      try {
        return await run();
      } finally {
        logWorkbench("info", `[commit api] ${method} completed in ${Date.now() - started} ms`);
      }
    },
  };

  private async metadata(
    settings: import("@zentao-workbench/workbench/commit-types").CommitSettings,
  ) {
    return {
      hasApiKey: Boolean(settings.api && (await this.apiKeys.read(settings.api.baseUrl))),
      persistentApiKey: this.apiKeys.persistent,
    };
  }

  dispose(): void {
    this.running?.abort.abort();
    this.commitAction = undefined;
  }

  shutdown(): void {
    this.dispose();
    this.lifetime.abort();
    this.catalogs.clear();
  }

  async request(
    value: CommitRequest,
    detail: WorkItemDetailView | undefined,
    signal?: AbortSignal,
    directory = this.directory,
  ): Promise<CommitReply> {
    try {
      const parsed = requestSchema.safeParse(value);
      if (!parsed.success) throw new Error("提交生成参数无效, 请重新打开生成窗口");
      const request = parsed.data;
      if (request.type === "desktop/commit-release") {
        if (this.commitAction?.token === request.token && !this.commitAction.busy)
          this.commitAction = undefined;
        return {};
      }
      if (request.type === "desktop/commit-execute" || request.type === "desktop/commit-push") {
        const action = this.commitAction;
        if (
          !action ||
          action.token !== request.token ||
          detail?.kind !== action.kind ||
          detail.id !== action.id
        )
          throw new Error("生成结果已过期或工作项已变化, 请重新生成");
        if (action.busy || this.running) throw new Error("Git 操作正在执行, 请稍候");
        action.busy = true;
        try {
          if (action.hostRepository) {
            const current = await directory?.();
            if (
              !current ||
              (await repositoryRoot(current, this.lifetime.signal)) !== action.context.repository
            )
              throw new Error("当前工作区仓库已变化, 请重新生成");
          }
          if (request.type === "desktop/commit-execute" && !action.committed) {
            if (action.attempted)
              throw new Error("上次提交结果未能确认, 请检查 Git 状态后重新生成");
            if (request.push && !action.context.remoteUrl)
              throw new Error("请先配置唯一的推送目标");
            action.attempted = true;
            action.committed = await commitStaged(action.context, request.message);
          }
          if (!action.committed) throw new Error("尚未提交, 请先提交当前结果");
          if ((request.type === "desktop/commit-push" || request.push) && !action.pushed) {
            if (this.commitAction !== action)
              return {
                committed: action.committed,
                pushed: false,
                error: "工作台已关闭或连接已变化, 请检查仓库后推送",
              };
            try {
              await pushCommit(action.context, action.committed);
              action.pushed = true;
            } catch (error) {
              return {
                committed: action.committed,
                pushed: false,
                error: error instanceof Error ? error.message : "推送未能确认",
              };
            }
          }
          return { committed: action.committed, pushed: action.pushed ?? false };
        } finally {
          action.busy = false;
        }
      }
      if (request.type === "desktop/commit-api-models") {
        const config = { ...request.config, baseUrl: normalizeBaseUrl(request.config.baseUrl) };
        const key = request.apiKey?.trim() || (await this.apiKeys.read(config.baseUrl)) || "";
        const result = await listModels(
          config,
          key,
          signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
          fetch,
          this.diagnostics,
        );
        return {
          catalog: {
            agents: commitCliChoices(),
            models: result.models.map((model) => ({ id: model.value, label: model.value })),
            ...(result.skipped
              ? { warning: `已跳过 ${result.skipped} 条缺少有效取值字段的记录` }
              : {}),
          },
        };
      }
      if (request.type === "desktop/commit-catalog") {
        const key = JSON.stringify([request.agent, request.repository ?? ""]);
        let cached = this.catalogs.get(key);
        if (
          !cached ||
          ((request.force || cached.expires < Date.now()) && cached.expires !== Infinity)
        ) {
          if ([...this.catalogs.values()].filter((entry) => entry.expires === Infinity).length >= 2)
            throw new Error("正在读取模型列表, 请稍后重新检测");
          if (this.catalogs.size >= 16)
            this.catalogs.delete(this.catalogs.keys().next().value as string);
          const entry = {
            expires: Infinity,
            value: discoverCommitCatalog(request.agent, request.repository, this.lifetime.signal)
              .then((value) => {
                entry.expires = Date.now() + (value.warning ? 30_000 : 5 * 60_000);
                return value;
              })
              .catch((error) => {
                this.catalogs.delete(key);
                throw error;
              }),
          };
          this.catalogs.set(key, entry);
          cached = entry;
        }
        return { catalog: await cached.value };
      }
      if (request.type === "desktop/commit-cancel") {
        if (this.running?.id === request.operationId) this.dispose();
        return {};
      }
      if (request.type === "desktop/commit-prepare") {
        const settings = await readCommitSettings();
        const metadata = {
          ...(await this.metadata(settings)),
          catalog: { agents: commitCliChoices(), models: [] },
        };
        if (request.configurationOnly)
          return {
            settings,
            repository: settings.repository,
            configured: settings.configured ?? true,
            ...metadata,
          };
        try {
          const detected = await directory?.();
          const repository = directory
            ? detected
              ? await repositoryRoot(detected, signal ?? this.lifetime.signal)
              : undefined
            : settings.repository;
          return {
            settings,
            repository,
            repositorySource: repository && directory ? "host" : "manual",
            configured: settings.configured ?? true,
            ...metadata,
          };
        } catch (error) {
          return {
            settings,
            ...metadata,
            error: error instanceof Error ? error.message : "无法读取工作区目录",
          };
        }
      }
      if (request.type === "desktop/commit-save-rules") {
        if (this.running) throw new Error("正在生成提交, 请结束后再修改设置");
        const rules = parseCommitRules(request.rules);
        const { prompt, workItemPrompt, ...model } = await readCommitSettings();
        const settings = { ...model, ...rules };
        await saveCommitSettings(
          model.configured === false ? { configured: false, ...rules } : settings,
          model.repository,
        );
        return { settings };
      }
      if (request.type === "desktop/commit-save-settings") {
        if (this.running) throw new Error("正在生成提交, 请结束后再修改设置");
        const settings = parseCommitSettings(request.settings);
        if (settings.source === "api" && !settings.api?.model)
          throw new Error("请选择或填写模型 API 的模型名称");
        if (settings.api) {
          if (request.apiKey?.trim())
            await this.apiKeys.write(settings.api.baseUrl, request.apiKey.trim());
          else if (request.removeApiKey) await this.apiKeys.write(settings.api.baseUrl, undefined);
        }
        const previous = await readCommitSettings().catch(() => undefined);
        const merged = {
          ...settings,
          prompt: previous?.prompt,
          workItemPrompt: previous?.workItemPrompt,
        };
        await saveCommitSettings(merged, previous?.repository);
        return { settings: merged, ...(await this.metadata(merged)) };
      }
      const input = request.input;
      if (
        !detail ||
        detail.kind === "story" ||
        detail.id !== input.id ||
        detail.kind !== input.kind
      )
        throw new Error("当前工作项已变化, 请重新打开生成窗口");
      if (this.running) throw new Error("已有提交正在生成, 请稍候或取消");
      if (this.commitAction?.busy) throw new Error("Git 操作正在执行, 请稍候");
      this.commitAction = undefined;
      if (typeof input.repository !== "string") throw new Error("请输入仓库目录");
      const abort = new AbortController();
      this.running = { id: request.operationId, abort };
      try {
        // The settings page is authoritative. An old dialog must not overwrite a newer save.
        const settings = await readCommitSettings();
        if (settings.configured === false) throw new Error("请先在 AI 配置中保存生成来源和模型");
        if (input.useWorkspaceRepository) {
          const detected = await directory?.();
          if (!detected || (await repositoryRoot(detected, abort.signal)) !== input.repository)
            throw new Error("当前工作区仓库已变化, 请重新打开生成窗口");
        }
        abort.signal.throwIfAborted();
        let apiKey: string | undefined;
        if (settings.source === "api" && settings.api) {
          apiKey = await this.apiKeys.read(settings.api.baseUrl);
          if (!apiKey) throw new Error("请在 AI 配置中填写模型 API Key");
        }
        const result = await generateCommit(
          settings,
          input.repository,
          signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
          {
            kind: detail.kind,
            id: detail.id,
            title: detail.title,
            description: detail.description,
          },
          { apiKey, diagnostics: this.diagnostics },
        );
        const { commitContext, ...reply } = result;
        const token = randomUUID();
        if (commitContext)
          this.commitAction = {
            token,
            context: commitContext,
            kind: detail.kind,
            id: detail.id,
            hostRepository: Boolean(input.useWorkspaceRepository),
          };
        return {
          ...reply,
          settings,
          ...(await this.metadata(settings)),
          ...(commitContext
            ? {
                commitAction: {
                  token,
                  branch: commitContext.branch,
                  author: commitContext.author,
                  committer: commitContext.committer,
                  remote: displayRemote(commitContext.remoteUrl),
                  destination: commitContext.remoteUrl
                    ? `${commitContext.remote}/${commitContext.remoteRef.slice("refs/heads/".length)}`
                    : "",
                },
              }
            : {}),
        };
      } finally {
        this.running = undefined;
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : "生成提交失败, 请重试" };
    }
  }
}
