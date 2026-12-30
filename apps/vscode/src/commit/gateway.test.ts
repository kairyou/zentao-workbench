import { describe, expect, it, vi } from "vitest";
import {
  CommitMessageReasoningOnlyError,
  extractMessage,
  gatewayRequest,
  generateMessage,
  normalizeBaseUrl,
  type Protocol,
  RetryableCommitMessageError,
} from "./gateway";

const base = { baseUrl: "https://gateway.example/proxy/v1/", model: "internal-model" };
const key = "fake-test-key";
const fixtures = {
  "chat-completions": {
    choices: [{ finish_reason: "stop", message: { content: "feat(app): 增加提交生成" } }],
  },
  responses: {
    status: "completed",
    output: [
      { type: "reasoning", summary: [{ text: "hidden" }] },
      { type: "message", content: [{ type: "output_text", text: "feat(app): 增加提交生成" }] },
    ],
  },
  anthropic: {
    stop_reason: "end_turn",
    content: [
      { type: "thinking", thinking: "hidden" },
      { type: "text", text: "feat(app): 增加提交生成" },
    ],
  },
};

describe("commit gateway protocols", () => {
  it("reports completed reasoning-only Responses as empty final output, not character overflow", () => {
    const response = {
      status: "completed",
      output: [
        {
          type: "reasoning",
          status: "completed",
          content: [{ type: "reasoning_text", text: "unfinished analysis".repeat(500) }],
        },
        { type: "message", status: "completed", content: [{ type: "output_text", text: "" }] },
      ],
      usage: { output_tokens: 4096, output_tokens_details: { reasoning_tokens: 4096 } },
    };
    expect(() => extractMessage("responses", response)).toThrow(RetryableCommitMessageError);
    expect(() => extractMessage("responses", response)).toThrow("最终正文为空 (0 字符)");
    expect(() => extractMessage("responses", response)).toThrow(
      "输出 4096 tokens, 其中思考 4096 tokens",
    );
    // Far below the limit, the message must not blame the budget.
    const early = {
      ...response,
      usage: {
        input_tokens: 50_000,
        output_tokens: 17,
        output_tokens_details: { reasoning_tokens: 16 },
      },
    };
    expect(() => extractMessage("responses", early)).toThrow(
      /模型没有输出正文.*输入 50000 tokens, 输出 17 tokens.*不是预算用完/,
    );
  });
  it.each([
    [
      "chat-completions",
      { choices: [{ finish_reason: "length", message: { content: "feat: partial" } }] },
    ],
    [
      "responses",
      {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [{ type: "message", content: [{ type: "output_text", text: "feat: partial" }] }],
      },
    ],
    [
      "anthropic",
      { stop_reason: "max_tokens", content: [{ type: "text", text: "feat: partial" }] },
    ],
  ] as [Protocol, unknown][])(
    "rejects partial %s titles at the token limit with a recoverable diagnosis",
    (protocol, data) => {
      expect(() => extractMessage(protocol, data)).toThrow(RetryableCommitMessageError);
      expect(() => extractMessage(protocol, data)).toThrow("达到输出 token 上限");
    },
  );
  it("rejects unfinished Responses items even when the top-level status is completed", () => {
    expect(() =>
      extractMessage("responses", {
        status: "completed",
        output: [
          {
            type: "message",
            status: "incomplete",
            content: [{ type: "output_text", text: "feat: partial" }],
          },
        ],
      }),
    ).toThrow("未完整生成");
  });
  it("keeps refusal distinct from empty output and does not echo refusal text", () => {
    expect(() =>
      extractMessage("responses", {
        status: "completed",
        output: [{ type: "message", content: [{ type: "refusal", refusal: key }] }],
      }),
    ).toThrow("模型拒绝");
  });
  it("sends every protocol the same low reasoning effort and output limit, in its own fields", () => {
    // Without an effort some gateways reason without bound.
    const body = (protocol: Protocol) => gatewayRequest({ ...base, protocol }, key, "p", "d").body;
    expect(body("chat-completions")).toMatchObject({
      reasoning_effort: "low",
      max_completion_tokens: 4096,
    });
    expect(body("responses")).toMatchObject({
      reasoning: { effort: "low" },
      max_output_tokens: 4096,
    });
    expect(body("anthropic")).toMatchObject({ output_config: { effort: "low" }, max_tokens: 4096 });
    expect(body("chat-completions")).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("temperature");
  });
  it("rejects a completed Responses message that duplicates reasoning instead of treating it as a title", () => {
    const thinking = "analysis without a final answer";
    const response = {
      status: "completed",
      usage: { output_tokens: 4096, output_tokens_details: { reasoning_tokens: 4096 } },
      output: [
        { type: "reasoning", content: [{ type: "reasoning_text", text: thinking }] },
        { type: "message", content: [{ type: "output_text", text: thinking }] },
      ],
    };
    expect(() => extractMessage("responses", response)).toThrow(CommitMessageReasoningOnlyError);
    response.output[1] = {
      type: "message",
      content: [{ type: "output_text", text: "feat: actual final message" }],
    };
    expect(extractMessage("responses", response)).toBe("feat: actual final message");
  });
  it("accepts text blocks without using reasoning as the final message", () => {
    expect(
      extractMessage("chat-completions", {
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: [
                { type: "reasoning", text: "hidden" },
                { type: "text", text: "feat: " },
                { type: "text", text: "支持生成" },
              ],
            },
          },
        ],
      }),
    ).toBe("feat: 支持生成");
    expect(() =>
      extractMessage("chat-completions", {
        choices: [
          {
            finish_reason: "stop",
            message: { content: null, reasoning_content: "private reasoning" },
          },
        ],
      }),
    ).toThrow("仅返回推理内容");
  });
  it("distinguishes invalid final content without exposing response values", () => {
    for (const [content, error] of [
      ["", "正文为空"],
      [{ secret: key }, "正文格式异常"],
      ["x".repeat(4097), "正文 4097 字符"],
      ["text\u0000", "控制字符"],
      [[{ type: "text", text: { secret: key } }], "正文格式异常"],
    ]) {
      expect(() =>
        extractMessage("chat-completions", {
          choices: [{ finish_reason: "stop", message: { content } }],
        }),
      ).toThrow(String(error));
    }
    expect(() =>
      extractMessage("responses", {
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: { secret: key } }] }],
      }),
    ).toThrow("正文格式异常");
  });
  it("reports unexpected streaming even though the request disables it", async () => {
    await expect(
      generateMessage(
        { ...base, protocol: "chat-completions" },
        key,
        "p",
        "d",
        new AbortController().signal,
        async () =>
          new Response("data: secret", { headers: { "Content-Type": "text/event-stream" } }),
      ),
    ).rejects.toThrow("网关忽略 stream: false");
  });
  it("checks the trimmed final message length without counting separate reasoning", () => {
    const data = (content: string) => ({
      choices: [
        {
          finish_reason: "stop",
          message: { content, reasoning_content: "private reasoning".repeat(1000) },
        },
      ],
    });
    expect(extractMessage("chat-completions", data(`${"\n".repeat(4096)}feat: fix\n`))).toBe(
      "feat: fix",
    );
    const text = "\u{20000}".repeat(4096);
    expect(extractMessage("chat-completions", data(text))).toBe(text);
    expect(() => extractMessage("chat-completions", data(`${text}a`))).toThrow("正文 4097 字符");
  });
  it.each(["chat-completions", "responses", "anthropic"] as Protocol[])(
    "sends one %s request with only the matching authentication",
    async (protocol) => {
      const request = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify(fixtures[protocol])),
      );
      expect(
        await generateMessage(
          { ...base, protocol },
          key,
          "custom prompt",
          "staged data",
          new AbortController().signal,
          request,
        ),
      ).toBe("feat(app): 增加提交生成");
      expect(request).toHaveBeenCalledTimes(1);
      const [url, init] = request.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe("internal-model");
      expect(body.stream).toBe(false);
      expect(init.redirect).toBe("error");
      if (protocol === "anthropic") {
        expect(url).toBe("https://gateway.example/proxy/v1/messages");
        expect(init.headers).toEqual({
          "Content-Type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        });
        expect(body.system).toBe("custom prompt");
        expect(body.messages[0].content).toBe("staged data");
        expect(body.max_tokens).toBeGreaterThan(0);
      } else {
        expect(init.headers).toEqual({
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        });
        expect(url).toBe(
          `https://gateway.example/proxy/v1/${protocol === "responses" ? "responses" : "chat/completions"}`,
        );
        if (protocol === "responses") {
          expect(body.instructions).toBe("custom prompt");
          expect(body.input).toBe("staged data");
          expect(body.store).toBe(false);
        } else
          expect(body.messages).toEqual([
            { role: "system", content: "custom prompt" },
            { role: "user", content: "staged data" },
          ]);
      }
    },
  );
  it("appends the Anthropic version path only when absent and rejects unsafe base URLs", () => {
    expect(
      gatewayRequest(
        { ...base, baseUrl: "http://gateway.example/proxy", protocol: "anthropic" },
        key,
        "p",
        "d",
      ).url,
    ).toBe("http://gateway.example/proxy/v1/messages");
    for (const url of [
      "file:///tmp/test",
      "https://user:pass@gateway.example",
      "https://gateway.example?key=secret",
      "https://gateway.example#token",
      "invalid",
    ])
      expect(() => normalizeBaseUrl(url)).toThrow();
  });
  it.each([
    [
      "chat-completions",
      { choices: [{ finish_reason: "length", message: { content: "partial" } }] },
    ],
    ["responses", { status: "incomplete", output: [] }],
    ["anthropic", { stop_reason: "max_tokens", content: [] }],
    ["chat-completions", { choices: [{ finish_reason: "stop", message: { content: "" } }] }],
    [
      "responses",
      {
        status: "completed",
        output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }],
      },
    ],
  ] as [Protocol, unknown][])("rejects truncated, empty or refused %s output", (protocol, data) => {
    expect(() => extractMessage(protocol, data)).toThrow();
  });
  it("does not leak upstream errors or retry failed requests", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(`secret ${key}`, { status: 401 }));
    await expect(
      generateMessage(
        { ...base, protocol: "responses" },
        key,
        "p",
        "d",
        new AbortController().signal,
        request,
      ),
    ).rejects.toThrow("HTTP 401");
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(new Response("bad", { status: 400 }));
    await expect(
      generateMessage(
        { ...base, protocol: "responses" },
        key,
        "p",
        "d",
        new AbortController().signal,
        request,
      ),
    ).rejects.toThrow(/输入超过模型上下文.*reasoning\.effort=low, max_output_tokens=4096/);
    request.mockRejectedValueOnce(new Error(`network ${key}`));
    await expect(
      generateMessage(
        { ...base, protocol: "responses" },
        key,
        "p",
        "d",
        new AbortController().signal,
        request,
      ),
    ).rejects.toThrow("无法连接提交信息网关");
  });
  it("rejects non-JSON and oversized responses", async () => {
    for (const body of ["<html>not API</html>", "x".repeat(1_048_577)]) {
      await expect(
        generateMessage(
          { ...base, protocol: "responses" },
          key,
          "p",
          "d",
          new AbortController().signal,
          async () => new Response(body),
        ),
      ).rejects.toThrow(/JSON|响应过大/);
    }
  });
  it("propagates cancellation to the gateway without writing or retrying", async () => {
    const abort = new AbortController();
    const request = vi.fn<typeof fetch>(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    const pending = generateMessage(
      { ...base, protocol: "responses" },
      key,
      "p",
      "d",
      abort.signal,
      request,
    );
    abort.abort();
    await expect(pending).rejects.toThrow("已取消");
    expect(request).toHaveBeenCalledTimes(1);
  });
});
