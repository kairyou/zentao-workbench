import {
  array,
  buildRequest,
  type GatewayRequest,
  hasControlCharacters,
  inspectResponse,
  normalizeBaseUrl as normalizeGatewayBaseUrl,
  OUTPUT_TOKENS_FIELD,
  object,
  type Protocol,
  REASONING_EFFORT_FIELD,
} from "@zentao-workbench/ai-gateway";

export interface CommitApiDiagnostics {
  log?(level: "info" | "error", message: string): void;
  trace?<T extends { status: number }>(
    url: string,
    method: string,
    run: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  capture?(key: string): { request(body: unknown): void; response(raw: string): void } | undefined;
}
function apiLogger(diagnostics?: CommitApiDiagnostics) {
  return (_channel: string, level: "info" | "error", message: string) =>
    diagnostics?.log?.(level, message);
}

export type { Protocol };

// Reasoning counts toward the output limit too; this is not a character limit. With low effort a
// commit message needs far less, and 4096 is accepted by nearly every model (GitLens uses it too).
const OUTPUT_TOKENS = 4096;
const MAX_MESSAGE_CHARACTERS = 4096;
// A commit title needs no deliberation; without an effort some gateways reason without bound.
const REASONING_EFFORT = "low";
export class RetryableCommitMessageError extends Error {}
export class CommitMessageReasoningOnlyError extends RetryableCommitMessageError {
  constructor() {
    super(
      "网关将推理内容作为最终正文返回, 本次未填入提交框. 请检查网关适配或切换非推理模型后重新生成.",
    );
    this.name = "CommitMessageReasoningOnlyError";
  }
}
export class CommitMessageTooLongError extends RetryableCommitMessageError {
  constructor(characters: number, outputTokens?: number) {
    super(
      `模型返回内容过长: 本次正文 ${characters} 字符, 超过插件允许填入的 4096 字符.${outputTokens === undefined ? "" : ` 网关报告输出 ${outputTokens} tokens.`} 本次结果未填入提交框, 可点击重新生成.`,
    );
    this.name = "CommitMessageTooLongError";
  }
}
export interface GatewayConfig {
  baseUrl: string;
  model: string;
  protocol: Protocol;
  modelField?: string;
}

/** Shared commit-specific policy layered on the protocol-neutral API gateway. */
export function normalizeBaseUrl(value: string): string {
  try {
    new URL(value.trim());
  } catch {
    throw new Error("请配置有效的 Commit Message Base URL");
  }
  try {
    return normalizeGatewayBaseUrl(value);
  } catch {
    throw new Error("Base URL 仅支持 HTTP(S), 不能包含凭据, 查询参数或片段");
  }
}

export function gatewayRequest(
  config: GatewayConfig,
  key: string,
  prompt: string,
  input: string,
): GatewayRequest {
  const base = normalizeBaseUrl(config.baseUrl);
  if (!config.model.trim()) throw new Error("请配置 Commit Message Model");
  if (!key.trim()) throw new Error("请设置 Commit Message API Key");
  if (!["chat-completions", "responses", "anthropic"].includes(config.protocol))
    throw new Error("不支持的 Commit Message API 协议");
  return buildRequest(
    {
      protocol: config.protocol,
      baseUrl: base,
      model: config.model,
      apiKey: key,
      maxOutputTokens: OUTPUT_TOKENS,
      reasoningEffort: REASONING_EFFORT,
    },
    { system: prompt, user: input },
  );
}

function httpFailure(protocol: Protocol, status: number, input: string): GatewayError {
  // A 400 here is most often an input over the model's context, or a parameter it refuses.
  const hint =
    status === 400
      ? `. 可能是输入超过模型上下文 (本次约 ${Math.ceil(Buffer.byteLength(input) / 1024)} KB), 或模型不接受请求带的 ${REASONING_EFFORT_FIELD[protocol]}=${REASONING_EFFORT}, ${OUTPUT_TOKENS_FIELD[protocol]}=${OUTPUT_TOKENS}; 输入过大时可在 AI 配置里调小最大输入`
      : ", 请检查地址, Key, 模型和协议";
  return new GatewayError(`网关请求失败 (HTTP ${status})${hint}`);
}

export function extractMessage(
  protocol: Protocol,
  data: unknown,
  diagnostics?: CommitApiDiagnostics,
): string {
  const apiLog = apiLogger(diagnostics);
  let result: ReturnType<typeof inspectResponse>;
  try {
    result = inspectResponse(protocol, data);
  } catch {
    throw new Error("网关返回的正文格式异常, 请检查 API 协议和网关适配");
  }
  const { usage, reason } = result;
  const knownReasons = [
    "stop",
    "length",
    "tool_calls",
    "content_filter",
    "completed",
    "incomplete",
    "failed",
    "end_turn",
    "max_tokens",
    "stop_sequence",
    "refusal",
    "pause_turn",
  ];
  apiLog(
    "Model API",
    "info",
    `[completion] protocol=${protocol}, reason=${typeof reason === "string" && knownReasons.includes(reason) ? reason : "missing or unrecognized"}`,
  );
  apiLog(
    "Model API",
    "info",
    `[usage reported by gateway] inputTokens=${usage.input ?? "not provided"}, outputTokens=${usage.output ?? "not provided"}, totalTokens=${usage.total ?? "not provided"}, reasoningTokens=${usage.reasoning ?? "not provided"}. Tokens may include reasoning; not the final character count.`,
  );
  const usageDetail = `网关报告输入 ${usage.input ?? "未知"} tokens, 输出 ${usage.output ?? "未知"} tokens, 其中思考 ${usage.reasoning ?? "未知"} tokens.`;
  if (protocol === "responses") {
    const incompleteReason = object(object(data).incomplete_details).reason;
    apiLog(
      "Model API",
      "info",
      `[response status] incompleteReason=${incompleteReason === "max_output_tokens" || incompleteReason === "content_filter" ? incompleteReason : incompleteReason === undefined ? "not provided" : "unrecognized"}`,
    );
  }
  if (result.error) throw new Error("网关返回生成错误, 请检查模型和协议配置");
  if (result.refused) throw new Error("模型拒绝生成提交信息, 请检查提示词或模型限制");
  const message = result.text;
  const characters = [...message];
  const reasoningText = result.reasoning;
  apiLog(
    "Model API",
    "info",
    `[local validation] protocol=${protocol}, finalCharacters=${characters.length}, reasoningCharacters=${[...reasoningText].length}, maxFinalCharacters=${MAX_MESSAGE_CHARACTERS}`,
  );
  if (result.exhausted)
    throw new RetryableCommitMessageError(
      `模型达到输出 token 上限, 未完整生成提交信息. 本次正文 ${characters.length} 字符. ${usageDetail} 请减少暂存范围或切换非推理模型后重新生成.`,
    );
  if (!result.complete)
    throw new RetryableCommitMessageError(
      "模型未完整生成提交信息, 本次结果未填入提交框. 请查看 API 日志中的结束状态后重新生成.",
    );
  if (!message) {
    const hasReasoning = Boolean(reasoningText.trim()) || (usage.reasoning ?? 0) > 0;
    // Far below the limit the budget is not what ran out: the model stopped with nothing to say.
    const stoppedEarly = usage.output !== undefined && usage.output < OUTPUT_TOKENS / 2;
    throw new RetryableCommitMessageError(
      stoppedEarly
        ? `模型没有输出正文 (0 字符). ${usageDetail} 远未到输出上限 ${OUTPUT_TOKENS}, 不是预算用完. 常见原因是暂存改动太多, 超出模型实际能处理的范围, 或网关的协议适配有问题. 可减少暂存范围, 调小 AI 配置里的最大输入, 或换一种 API 协议后重新生成.`
        : hasReasoning
          ? `网关仅返回推理内容, 最终正文为空 (0 字符). ${usageDetail} 思考可能已耗尽输出预算, 网关却标记为完成. 请切换非推理模型或检查网关结束状态后重新生成.`
          : `网关返回的最终正文为空 (0 字符). ${usageDetail} 请检查模型或网关适配后重新生成.`,
    );
  }
  if (reasoningText.trim() && message === reasoningText.trim())
    throw new CommitMessageReasoningOnlyError();
  if (characters.length > MAX_MESSAGE_CHARACTERS)
    throw new CommitMessageTooLongError(characters.length, usage.output);
  if (hasControlCharacters(message)) throw new Error("生成的提交信息包含无效控制字符");
  return message;
}

export async function generateMessage(
  config: GatewayConfig,
  key: string,
  prompt: string,
  input: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  diagnostics?: CommitApiDiagnostics,
): Promise<string> {
  const apiLog = apiLogger(diagnostics);
  const beginModelCapture = diagnostics?.capture ?? (() => undefined);
  const traceHttp = <T extends { status: number }>(
    _channel: string,
    url: string,
    method: string,
    run: () => Promise<T>,
    signal?: AbortSignal,
  ) => (diagnostics?.trace ? diagnostics.trace(url, method, run, signal) : run());
  const payload = gatewayRequest(config, key, prompt, input);
  apiLog(
    "Model API",
    "info",
    `[request policy] protocol=${config.protocol}, stream=false, outputTokenBudget=${OUTPUT_TOKENS} (${OUTPUT_TOKENS_FIELD[config.protocol]}), reasoningEffort=${REASONING_EFFORT} (${REASONING_EFFORT_FIELD[config.protocol]}), maxFinalCharacters=${MAX_MESSAGE_CHARACTERS}, timeoutMs=90000`,
  );
  const capture = beginModelCapture(key);
  capture?.request(payload.body);
  const combined = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  try {
    const response = await traceHttp(
      "Model API",
      payload.url,
      "POST",
      () =>
        request(payload.url, {
          method: "POST",
          headers: payload.headers,
          body: JSON.stringify(payload.body),
          signal: combined,
          redirect: "error",
        }),
      combined,
    );
    if (!response.ok && !capture) {
      await response.body?.cancel();
      throw httpFailure(config.protocol, response.status, input);
    }
    if (response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
      await response.body?.cancel();
      throw new GatewayError("网关忽略 stream: false 并返回流式响应, 请检查网关协议适配");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new GatewayError("网关返回空响应");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 1_048_576) throw new GatewayError("网关响应过大, 已停止读取");
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    let data: unknown;
    const raw = Buffer.concat(chunks).toString("utf8");
    capture?.response(raw);
    if (!response.ok) throw httpFailure(config.protocol, response.status, input);
    try {
      data = JSON.parse(raw);
    } catch {
      throw new GatewayError("网关未返回有效 JSON, 请检查 API 协议和地址");
    }
    try {
      const root = object(data);
      const chatMessage = object(object(array(root.choices)[0]).message);
      const reasoning = chatMessage.reasoning_content ?? chatMessage.reasoning;
      const thinkingCharacters = array(root.content)
        .filter((part) => object(part).type === "thinking")
        .reduce<number>((sum, part) => {
          const thinking = object(part).thinking;
          return sum + (typeof thinking === "string" ? [...thinking].length : 0);
        }, 0);
      apiLog(
        "Model API",
        "info",
        `[response] protocol=${config.protocol}, bytes=${size}, chatReasoningCharacters=${typeof reasoning === "string" ? [...reasoning].length : 0}, anthropicThinkingCharacters=${thinkingCharacters}, responsesReasoningItems=${array(root.output).filter((part) => object(part).type === "reasoning").length}`,
      );
      return extractMessage(config.protocol, data, diagnostics);
    } catch (error) {
      apiLog("Model API", "error", `[local validation failed] ${(error as Error).message}`);
      if (error instanceof RetryableCommitMessageError) throw error;
      throw new GatewayError((error as Error).message);
    }
  } catch (error) {
    apiLog(
      "Model API",
      "error",
      signal.aborted
        ? "Generation cancelled"
        : combined.aborted
          ? "Generation timed out"
          : error instanceof GatewayError || error instanceof RetryableCommitMessageError
            ? error.message
            : "Generation transport failed",
    );
    if (signal.aborted) throw new Error("已取消生成提交信息");
    if (combined.aborted) throw new Error("生成提交信息超时, 请稍后重试");
    if (error instanceof GatewayError || error instanceof RetryableCommitMessageError) throw error;
    throw new Error("无法连接提交信息网关, 请检查网络, 代理和证书");
  }
}
class GatewayError extends Error {}
