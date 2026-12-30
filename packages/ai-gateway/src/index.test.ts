import { describe, expect, it, vi } from "vitest";
import {
  buildRequest,
  complete,
  extractText,
  type GatewayConfig,
  GatewayError,
  listModels,
  ModelListError,
  normalizeModelField,
} from "./index.js";

const base: GatewayConfig = {
  protocol: "chat-completions",
  baseUrl: "http://gw.example/v1/",
  model: "gpt-x",
  apiKey: "sk-secret",
};
const prompt = { system: "sys", user: "hello" };

it("builds protocol-specific requests with credentials in the right header", () => {
  const chat = buildRequest(base, prompt);
  expect(chat.url).toBe("http://gw.example/v1/chat/completions");
  expect(chat.headers.Authorization).toBe("Bearer sk-secret");
  expect(chat.body).toMatchObject({
    model: "gpt-x",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
    ],
  });
  const responses = buildRequest({ ...base, protocol: "responses", maxOutputTokens: 99 }, prompt);
  expect(responses.url).toBe("http://gw.example/v1/responses");
  expect(responses.body).toMatchObject({
    instructions: "sys",
    input: "hello",
    max_output_tokens: 99,
  });
  const anthropic = buildRequest(
    { ...base, protocol: "anthropic", baseUrl: "http://gw.example" },
    prompt,
  );
  expect(anthropic.url).toBe("http://gw.example/v1/messages");
  expect(anthropic.headers["x-api-key"]).toBe("sk-secret");
  expect(anthropic.headers.Authorization).toBeUndefined();
  expect(anthropic.body).toMatchObject({ system: "sys", max_tokens: 4096 });
  expect(() => buildRequest({ ...base, baseUrl: "http://gw.example/?x=1" }, prompt)).toThrow(
    GatewayError,
  );
  expect(() => buildRequest({ ...base, apiKey: " " }, prompt)).toThrow("apiKey");
});

it("writes the reasoning effort and the output limit as each protocol's own field", () => {
  const body = (protocol: GatewayConfig["protocol"], reasoningEffort?: "low") =>
    buildRequest({ ...base, protocol, reasoningEffort }, prompt).body;
  expect(body("chat-completions", "low")).toMatchObject({ reasoning_effort: "low" });
  expect(body("responses", "low")).toMatchObject({ reasoning: { effort: "low" } });
  expect(body("anthropic", "low")).toMatchObject({ output_config: { effort: "low" } });
  expect(buildRequest({ ...base, maxOutputTokens: 8192 }, prompt).body).toMatchObject({
    max_completion_tokens: 8192,
  });
  expect(body("chat-completions")).not.toHaveProperty("max_completion_tokens");
  expect(body("chat-completions")).not.toHaveProperty("max_tokens");
  for (const protocol of ["chat-completions", "responses", "anthropic"] as const) {
    expect(body(protocol)).not.toHaveProperty("reasoning_effort");
    expect(body(protocol)).not.toHaveProperty("reasoning");
    expect(body(protocol)).not.toHaveProperty("output_config");
  }
});

it("extracts the final text for each protocol and rejects incomplete or empty results", () => {
  expect(
    extractText("chat-completions", {
      choices: [{ finish_reason: "stop", message: { content: " 概述 " } }],
    }),
  ).toBe("概述");
  expect(
    extractText("responses", {
      status: "completed",
      output: [
        { type: "reasoning", content: [{ type: "reasoning_text", text: "thinking" }] },
        { type: "message", status: "completed", content: [{ type: "output_text", text: "done" }] },
      ],
    }),
  ).toBe("done");
  expect(
    extractText("anthropic", {
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "t" },
        { type: "text", text: "ok" },
      ],
    }),
  ).toBe("ok");
  expect(() =>
    extractText("chat-completions", {
      choices: [{ finish_reason: "length", message: { content: "cut" } }],
    }),
  ).toThrow("token 上限");
  expect(() =>
    extractText("chat-completions", {
      choices: [{ finish_reason: "stop", message: { content: "", reasoning_content: "r" } }],
    }),
  ).toThrow("只返回了推理内容");
  expect(() => extractText("anthropic", { stop_reason: "refusal", content: [] })).toThrow("拒绝");
  expect(() => extractText("responses", { error: { message: "x" } })).toThrow("错误");
  expect(() =>
    extractText("chat-completions", {
      choices: [{ finish_reason: "stop", message: { content: "bad\u0000" } }],
    }),
  ).toThrow("控制字符");
});

it("completes a request and maps transport failures without leaking the key", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "hi" } }] }),
      ),
    );
  expect(await complete(base, prompt, request)).toBe("hi");
  const [url, init] = request.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("http://gw.example/v1/chat/completions");
  expect(init.redirect).toBe("error");
  expect(JSON.parse(String(init.body))).toMatchObject({ model: "gpt-x" });
  request.mockResolvedValueOnce(new Response("sk-secret", { status: 502 }));
  await expect(complete(base, prompt, request)).rejects.toMatchObject({
    message: "模型网关 HTTP 502",
    retryable: true,
  });
  request.mockRejectedValueOnce(new Error("sk-secret leaked"));
  await expect(complete(base, prompt, request)).rejects.toThrow(/^连接模型网关失败: 网络错误$/);
  request.mockResolvedValueOnce(new Response("not json"));
  await expect(complete(base, prompt, request)).rejects.toThrow("不是 JSON");
});

describe("listModels", () => {
  const json = (data: unknown, init?: ResponseInit) => new Response(JSON.stringify(data), init);

  it.each([
    ["chat-completions", "http://gw.example/v1", "http://gw.example/v1/models", "Authorization"],
    ["responses", "http://gw.example/v1", "http://gw.example/v1/models", "Authorization"],
    ["anthropic", "http://gw.example", "http://gw.example/v1/models", "x-api-key"],
  ] as const)(
    "lists %s models from the gateway's models endpoint",
    async (protocol, baseUrl, url, header) => {
      const request = vi.fn<typeof fetch>(async () =>
        json({ data: [{ id: "beta" }, { id: "alpha" }, { id: "beta" }, { name: "only-name" }] }),
      );
      const result = await listModels({ protocol, baseUrl, apiKey: "k" }, { request });
      expect(result.models).toEqual([
        { value: "alpha", id: "alpha" },
        { value: "beta", id: "beta" },
      ]);
      expect(result.skipped).toBe(1);
      expect(request.mock.calls[0]?.[0]).toBe(url);
      const init = request.mock.calls[0]?.[1];
      expect(init?.redirect).toBe("error");
      expect(init?.body).toBeUndefined();
      expect(init?.headers).toHaveProperty(header);
    },
  );

  it("reads models from another field and lists every usable field", async () => {
    const request = vi.fn<typeof fetch>(async () =>
      json({ data: [{ id: "a", route: "r-a", created: 1 }, { id: "b" }, null] }),
    );
    const result = await listModels(
      { protocol: "responses", baseUrl: "http://gw.example/v1", apiKey: "k" },
      { request, field: " route " },
    );
    expect(result.models).toEqual([{ value: "r-a", id: "a" }]);
    expect(result.skipped).toBe(2);
    expect(result.fields.map((f) => f.field)).toEqual(["id", "route"]);
    expect(normalizeModelField(" ")).toBe("id");
    expect(() => normalizeModelField("a\nb")).toThrow(GatewayError);
  });

  it("keeps one option per name and lists every id behind a shared name", async () => {
    const request = vi.fn<typeof fetch>(async () =>
      json({
        data: [
          { id: "glm-a", route: "glm" },
          { id: "glm-b", route: "glm" },
          { id: "glm-a", route: "glm" },
          { id: "qwen", route: "qwen" },
        ],
      }),
    );
    const result = await listModels(
      { protocol: "responses", baseUrl: "http://gw.example/v1", apiKey: "k" },
      { request, field: "route" },
    );
    // One option per name (callers dedupe by name); a name shared by several ids says so.
    expect(result.models).toEqual([
      { value: "glm", id: "glm-a", ids: ["glm-a", "glm-b"] },
      { value: "qwen", id: "qwen" },
    ]);
  });

  it("hides upstream bodies and tells cancellation, timeout and other failures apart", async () => {
    const config = { protocol: "responses" as const, baseUrl: "http://gw.example/v1", apiKey: "k" };
    const failed = await listModels(config, {
      request: async () => new Response("secret upstream", { status: 404 }),
    }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(ModelListError);
    expect((failed as ModelListError).reason).toBe("failed");
    expect((failed as Error).message).toContain("手动填写");
    expect((failed as Error).message).not.toContain("secret");
    await expect(
      listModels(config, { request: async () => json({ models: [] }) }),
    ).rejects.toMatchObject({
      reason: "failed",
    });
    const huge = "x".repeat(1_048_577);
    await expect(
      listModels(config, { request: async () => new Response(`{"data":["${huge}"]}`) }),
    ).rejects.toMatchObject({ reason: "failed" });
    const controller = new AbortController();
    const cancelled = listModels(config, {
      signal: controller.signal,
      request: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ reason: "cancelled", message: "操作已取消" });
    await expect(
      listModels(config, {
        timeoutMs: 10,
        request: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      }),
    ).rejects.toMatchObject({ reason: "timeout", retryable: true });
    // 请求没发出去时说清连不上的原因, 不说成网关不支持; 原始错误消息不进提示.
    const certificate = Object.assign(new Error("k leaked"), { code: "SELF_SIGNED_CERT_IN_CHAIN" });
    await expect(
      listModels(config, {
        request: async () => {
          throw new TypeError("fetch failed", { cause: certificate });
        },
      }),
    ).rejects.toThrow(/^连接模型网关失败: HTTPS 证书不受信任 \(SELF_SIGNED_CERT_IN_CHAIN\)$/);
    // 地址不合法在发请求前就报出来.
    await expect(listModels({ ...config, baseUrl: "ftp://x" })).rejects.toThrow("baseUrl");
  });

  it("attaches status, bounded body and Retry-After on 429 without leaking raw body into message", async () => {
    const config = {
      protocol: "chat-completions" as const,
      baseUrl: "http://gw.example/v1",
      model: "m",
      apiKey: "k",
    };
    const body = JSON.stringify({ error: { code: "QUOTA_COST_LIMIT_EXCEEDED", cost_used: 50 } });
    const caught = await complete(
      config,
      { system: "s", user: "u" },
      async () => new Response(body, { status: 429, headers: { "retry-after": "30" } }),
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(GatewayError);
    const err = caught as GatewayError;
    expect(err.message).toBe("模型网关 HTTP 429");
    expect(err.message).not.toContain("QUOTA_COST_LIMIT_EXCEEDED");
    expect(err.status).toBe(429);
    expect(err.retryable).toBe(true);
    expect(err.retryAfter).toBe("30");
    expect(err.body).toContain("QUOTA_COST_LIMIT_EXCEEDED");
  });
});
