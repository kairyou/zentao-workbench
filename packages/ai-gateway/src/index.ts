/**
 * 模型网关的最小封装: 三种协议 (OpenAI Chat Completions / OpenAI Responses / Anthropic Messages)
 * 的请求拼装和响应解读. 不含日志和业务规则, 由调用方决定提示词, 重试和错误文案.
 */

import { networkReason } from "@zentao-workbench/net-kit";

export type Protocol = "chat-completions" | "responses" | "anthropic";
export type ReasoningEffort = "low" | "medium" | "high";

export interface GatewayConfig {
  protocol: Protocol;
  /** 网关根地址, 如 https://api.openai.com/v1 或自托管代理; 不能带查询参数. */
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs?: number;
  /** 输出上限 (含推理). Anthropic 和 Responses 不填时用 4096; Chat Completions 只在填了时才发. */
  maxOutputTokens?: number;
  /** 推理强度, 按协议写成各自的参数; 不填时不发, 由网关决定. 不支持推理参数的模型可能拒绝请求. */
  reasoningEffort?: ReasoningEffort;
}

/** The request field each protocol uses for the output limit. */
export const OUTPUT_TOKENS_FIELD: Record<Protocol, string> = {
  "chat-completions": "max_completion_tokens",
  responses: "max_output_tokens",
  anthropic: "max_tokens",
};

/** The request field each protocol uses for the reasoning effort. */
export const REASONING_EFFORT_FIELD: Record<Protocol, string> = {
  "chat-completions": "reasoning_effort",
  responses: "reasoning.effort",
  anthropic: "output_config.effort",
};

export interface Prompt {
  system: string;
  user: string;
}

export interface GatewayRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** retryable 表示换模型或缩短输入后可能成功, 调用方可据此决定是否提示重试. */
export class GatewayError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly status?: number,
    /** 仅在 429/402 时保留截断后的响应体供调用方识别限流/配额类型, 永不拼进 message. */
    readonly body?: string,
    readonly retryAfter?: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

export function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new GatewayError("baseUrl 不是合法地址");
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new GatewayError("baseUrl 仅支持 HTTP(S), 不能包含凭据, 查询参数或片段");
  return url.href.replace(/\/+$/, "");
}

export function buildRequest(config: GatewayConfig, prompt: Prompt): GatewayRequest {
  const base = normalizeBaseUrl(config.baseUrl);
  const model = config.model.trim();
  if (!model) throw new GatewayError("model 不能为空");
  if (!config.apiKey.trim()) throw new GatewayError("apiKey 不能为空");
  const maxTokens = config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const effort = config.reasoningEffort;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.protocol === "anthropic") {
    headers["x-api-key"] = config.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    return {
      url: `${base.endsWith("/v1") ? base : `${base}/v1`}/messages`,
      headers,
      body: {
        model,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        max_tokens: maxTokens,
        stream: false,
        ...(effort && { output_config: { effort } }),
      },
    };
  }
  headers.Authorization = `Bearer ${config.apiKey}`;
  if (config.protocol === "responses")
    return {
      url: `${base}/responses`,
      headers,
      body: {
        model,
        instructions: prompt.system,
        input: prompt.user,
        max_output_tokens: maxTokens,
        stream: false,
        store: false,
        ...(effort && { reasoning: { effort } }),
      },
    };
  if (config.protocol !== "chat-completions") throw new GatewayError("不支持的协议");
  return {
    url: `${base}/chat/completions`,
    headers,
    body: {
      model,
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
      stream: false,
      // max_tokens is refused by OpenAI's reasoning models; gateways that do not know
      // max_completion_tokens usually ignore it.
      ...(config.maxOutputTokens !== undefined && {
        max_completion_tokens: config.maxOutputTokens,
      }),
      ...(effort && { reasoning_effort: effort }),
    },
  };
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function textBlocks(value: unknown, type: string): string {
  return array(value)
    .filter((part) => object(part).type === type)
    .map((part) => {
      const text = object(part).text;
      if (typeof text !== "string") throw new GatewayError("网关返回的文本块格式异常");
      return text;
    })
    .join("");
}

export interface TokenUsage {
  input?: number;
  output?: number;
  total?: number;
  reasoning?: number;
}

/** 三种协议响应的统一解读; 不做取舍, 让调用方按自己的规则决定成功失败和文案. */
export interface ResponseInspection {
  /** 最终正文, 已 trim. */
  text: string;
  /** 推理 / thinking 内容, 没有则为空串. */
  reasoning: string;
  /** 网关层面的错误对象. */
  error: boolean;
  refused: boolean;
  /** 输出 token 预算耗尽, 正文可能被截断. */
  exhausted: boolean;
  /** 结束状态表示生成完整. */
  complete: boolean;
  /** 协议原始结束原因, 只用于日志. */
  reason: unknown;
  usage: TokenUsage;
}

export function inspectResponse(protocol: Protocol, data: unknown): ResponseInspection {
  const root = object(data);
  const usageRoot = object(root.usage);
  const count = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const usage: TokenUsage = {
    input: count(
      protocol === "chat-completions" ? usageRoot.prompt_tokens : usageRoot.input_tokens,
    ),
    output: count(
      protocol === "chat-completions" ? usageRoot.completion_tokens : usageRoot.output_tokens,
    ),
    total: count(usageRoot.total_tokens),
    reasoning: count(
      protocol === "chat-completions"
        ? object(usageRoot.completion_tokens_details).reasoning_tokens
        : object(usageRoot.output_tokens_details).reasoning_tokens,
    ),
  };
  const outputItems = array(root.output).map(object);
  const responseBlocks = outputItems
    .filter((row) => row.type === "message")
    .flatMap((row) => array(row.content));
  const chatMessage = object(object(array(root.choices)[0]).message);
  const incompleteReason = object(root.incomplete_details).reason;
  let reason: unknown;
  let refused = false;
  let text: unknown;
  let reasoning = "";
  if (protocol === "chat-completions") {
    reason = object(array(root.choices)[0]).finish_reason;
    refused = Boolean(chatMessage.refusal) || reason === "content_filter";
    const raw = chatMessage.reasoning_content ?? chatMessage.reasoning;
    reasoning = typeof raw === "string" ? raw : "";
    text = Array.isArray(chatMessage.content)
      ? textBlocks(chatMessage.content, "text")
      : chatMessage.content;
  } else if (protocol === "responses") {
    reason = root.status;
    refused =
      responseBlocks.some((part) => object(part).type === "refusal") ||
      incompleteReason === "content_filter";
    text = textBlocks(responseBlocks, "output_text");
    reasoning = textBlocks(
      outputItems.filter((row) => row.type === "reasoning").flatMap((row) => array(row.content)),
      "reasoning_text",
    );
  } else {
    reason = root.stop_reason;
    refused = reason === "refusal";
    text = textBlocks(root.content, "text");
    reasoning = array(root.content)
      .filter((part) => object(part).type === "thinking")
      .map((part) => String(object(part).thinking ?? ""))
      .join("");
  }
  if (text != null && typeof text !== "string") throw new GatewayError("网关返回的正文格式异常");
  const exhausted =
    protocol === "chat-completions"
      ? reason === "length"
      : protocol === "anthropic"
        ? reason === "max_tokens"
        : reason === "incomplete" && incompleteReason === "max_output_tokens";
  const complete =
    protocol === "chat-completions"
      ? reason === "stop"
      : protocol === "anthropic"
        ? reason === "end_turn"
        : reason === "completed" &&
          outputItems.every((row) => row.status === undefined || row.status === "completed");
  return {
    text: typeof text === "string" ? text.trim() : "",
    reasoning,
    error: Boolean(root.error),
    refused,
    exhausted,
    complete,
    reason,
    usage,
  };
}

/** 从网关响应里取最终正文; 拒答, 截断, 只有推理没有正文都视为失败. */
export function extractText(protocol: Protocol, data: unknown): string {
  const result = inspectResponse(protocol, data);
  if (result.error) throw new GatewayError("网关返回错误, 请检查模型和协议配置");
  if (result.refused) throw new GatewayError("模型拒绝生成, 请检查提示词或模型限制");
  if (result.exhausted) throw new GatewayError("模型达到输出 token 上限, 内容不完整", true);
  if (!result.complete) throw new GatewayError("模型未完整生成", true);
  if (!result.text)
    throw new GatewayError(
      result.reasoning.trim() ? "网关只返回了推理内容, 正文为空" : "网关返回的正文为空",
      true,
    );
  if (result.reasoning.trim() && result.text === result.reasoning.trim())
    throw new GatewayError("网关把推理内容当成了正文", true);
  if (hasControlCharacters(result.text)) throw new GatewayError("正文包含无效控制字符");
  return result.text;
}

export function hasControlCharacters(text: string): boolean {
  return [...text].some((ch) => {
    const code = ch.charCodeAt(0);
    return (code < 32 && !"\t\n\r".includes(ch)) || code === 127;
  });
}

/** 一次非流式调用; 网络错误和 HTTP 错误统一成不含密钥的 GatewayError. */
export async function complete(
  config: GatewayConfig,
  prompt: Prompt,
  request: typeof fetch = fetch,
): Promise<string> {
  const { url, headers, body } = buildRequest(config, prompt);
  let response: Response;
  try {
    response = await request(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    throw new GatewayError(`连接模型网关失败: ${networkReason(error)}`, true);
  }
  if (!response.ok) {
    const inspectable = response.status === 429 || response.status === 402;
    const raw = inspectable ? (await response.text().catch(() => "")).slice(0, 4096) : undefined;
    if (!inspectable) void response.body?.cancel();
    const retryAfter = inspectable ? (response.headers.get("retry-after") ?? undefined) : undefined;
    throw new GatewayError(
      `模型网关 HTTP ${response.status}`,
      response.status >= 500 || response.status === 429,
      response.status,
      raw,
      retryAfter,
    );
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new GatewayError("模型网关返回的不是 JSON");
  }
  return extractText(config.protocol, data);
}

// ---- 模型列表 ----
// 和上面放在同一个文件: 拆成两个模块会循环引用, ModelListError 继承 GatewayError 时它还没初始化.

/**
 * 拉网关的模型列表 (OpenAI 兼容和 Anthropic 都是 GET .../models, 响应形如 { data: [...] }).
 * 只负责请求, 限制和解析; 日志, 取消按钮和界面文案由调用方决定.
 */

export interface ModelOption {
  /** 填进配置的模型名, 来自所选字段. */
  value: string;
  /** 同一条记录的 id, 和 value 不同时用来辅助辨认. */
  id?: string;
  /** 多条记录的这个字段取值相同但 id 不同时, 全部的 id (第一个就是 `id`); 只有一个时不给. */
  ids?: string[];
}

/** 响应里每个可当模型名的字符串字段, 及它能给出的模型. */
export interface ModelCatalogField {
  field: string;
  example: string;
  models: ModelOption[];
  /** 这个字段缺失或取值无效的记录数. */
  skipped: number;
}

export interface ModelList {
  models: ModelOption[];
  skipped: number;
  fields: ModelCatalogField[];
}

export type ModelListFailure = "cancelled" | "timeout" | "failed";

/** 拉列表失败; reason 区分调用方主动取消, 超时和其他 (HTTP 错误, 响应不是 { data: [] } 等). */
export class ModelListError extends GatewayError {
  /** network: 请求没发出去时连不上的原因 (如证书不受信任), 这时不是网关不支持. */
  constructor(
    readonly reason: ModelListFailure,
    network?: string,
  ) {
    super(
      reason === "cancelled"
        ? "操作已取消"
        : network
          ? `连接模型网关失败: ${network}`
          : "无法获取模型列表, 网关可能不支持此接口; 可以手动填写模型名称",
      reason === "timeout",
    );
    this.name = "ModelListError";
  }
}

const MAX_BYTES = 1_048_576;
const MODELS_TIMEOUT_MS = 20_000;

/** 模型名取自哪个字段; 默认 id, 空白也算 id. 字段名过长或含控制字符视为无效. */
export function normalizeModelField(value: unknown): string {
  if (value === undefined) return "id";
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    throw new GatewayError("模型列表取值字段无效, 请填写字段名");
  return value.trim() || "id";
}

/** 生成请求同一个网关的模型列表地址: 把生成接口的路径换成 /models. */
export function modelsUrl(config: { protocol: Protocol; baseUrl: string; apiKey: string }): {
  url: string;
  headers: Record<string, string>;
} {
  const request = buildRequest({ ...config, model: "models" }, { system: "", user: "" });
  return {
    url: request.url.replace(/\/(chat\/completions|responses|messages)$/, "/models"),
    headers: request.headers,
  };
}

const validValue = (value: unknown): value is string =>
  typeof value === "string" &&
  Boolean(value.trim()) &&
  value.length <= 200 &&
  [...value].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);

/** 把 { data: [...] } 整理成按字段分组的目录; 每条记录里所有有效的字符串字段都算候选. */
export function parseModelCatalog(data: unknown, field: string): ModelList {
  const rows = data && typeof data === "object" && "data" in data ? data.data : undefined;
  if (!Array.isArray(rows)) throw new ModelListError("failed");
  const catalog = new Map<string, { models: Map<string, ModelOption>; count: number }>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const id = validValue(row.id) ? row.id.trim() : undefined;
    for (const [name, value] of Object.entries(row)) {
      if (!validValue(value) || !name.trim() || name !== name.trim()) continue;
      try {
        normalizeModelField(name);
      } catch {
        continue;
      }
      const entry = catalog.get(name) ?? { models: new Map(), count: 0 };
      entry.count++;
      const model = value.trim();
      const existing = entry.models.get(model);
      if (!existing) entry.models.set(model, { value: model, id });
      else if (id && existing.id && id !== existing.id && !existing.ids?.includes(id))
        existing.ids = [...(existing.ids ?? [existing.id]), id];
      catalog.set(name, entry);
    }
  }
  const fields: ModelCatalogField[] = [...catalog]
    .map(([name, entry]) => ({
      field: name,
      example: entry.models.values().next().value?.value ?? "",
      models: [...entry.models.values()].sort((a, b) => a.value.localeCompare(b.value)),
      skipped: rows.length - entry.count,
    }))
    .sort((a, b) => a.field.localeCompare(b.field));
  const selected = fields.find((entry) => entry.field === field);
  return {
    models: selected?.models ?? [],
    skipped: selected?.skipped ?? rows.length,
    fields,
  };
}

/** 读响应体, 超过 1MB 就放弃, 免得一个异常网关把内存撑爆. */
async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new ModelListError("failed");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_BYTES) throw new ModelListError("failed");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * 拉模型列表. 地址, key 不合法时抛 GatewayError (请求前就能发现); 请求和解析失败统一抛
 * ModelListError, 错误文案不含上游响应正文.
 */
export async function listModels(
  config: { protocol: Protocol; baseUrl: string; apiKey: string },
  options: {
    /** 模型名取自哪个字段, 默认 id. */
    field?: unknown;
    signal?: AbortSignal;
    timeoutMs?: number;
    request?: typeof fetch;
  } = {},
): Promise<ModelList> {
  const field = normalizeModelField(options.field);
  const { url, headers } = modelsUrl(config);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? MODELS_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await (options.request ?? fetch)(url, { headers, signal, redirect: "error" });
  } catch (error) {
    if (options.signal?.aborted) throw new ModelListError("cancelled");
    if (timeout.aborted) throw new ModelListError("timeout");
    throw new ModelListError("failed", networkReason(error));
  }
  try {
    if (!response.ok) {
      await response.body?.cancel();
      throw new ModelListError("failed");
    }
    return parseModelCatalog(JSON.parse(await readLimited(response)), field);
  } catch {
    throw new ModelListError(
      options.signal?.aborted ? "cancelled" : timeout.aborted ? "timeout" : "failed",
    );
  }
}
