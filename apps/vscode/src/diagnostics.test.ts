import { ZenTaoError } from "@zentao-workbench/client";
import { afterEach, expect, it } from "vitest";
import {
  CommitMessageTooLongError,
  extractMessage,
  generateMessage,
  type Protocol,
} from "./commit/gateway";
import {
  beginModelCapture,
  captureNextModelRequest,
  configureDiagnostics,
  traceHttp,
} from "./diagnostics";

let logging: ReturnType<typeof configureDiagnostics> | undefined;
afterEach(() => logging?.dispose());

it("logs budget, empty final size and incomplete reason without exposing model analysis", async () => {
  const lines: string[] = [];
  logging = configureDiagnostics((_service, _level, text) => lines.push(text));
  await expect(
    generateMessage(
      { baseUrl: "https://gateway.example/v1", protocol: "responses", model: "demo" },
      "fake-key",
      "private prompt",
      "private diff",
      new AbortController().signal,
      async () =>
        new Response(
          JSON.stringify({
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            output: [
              {
                type: "reasoning",
                content: [{ type: "reasoning_text", text: "private analysis" }],
              },
            ],
            usage: { output_tokens: 16384, output_tokens_details: { reasoning_tokens: 16384 } },
          }),
        ),
    ),
  ).rejects.toThrow("达到输出 token 上限");
  const output = lines.join("\n");
  expect(output).toContain("outputTokenBudget=4096 (max_output_tokens)");
  expect(output).toContain("incompleteReason=max_output_tokens");
  expect(output).toContain("finalCharacters=0");
  expect(output).toContain("reasoningTokens=16384");
  for (const secret of ["private prompt", "private diff", "private analysis", "fake-key"])
    expect(output).not.toContain(secret);
});

it("records consecutive calls while enabled and stops recording in-flight responses when disabled", () => {
  let enabled = true;
  const lines: string[] = [];
  logging = configureDiagnostics(
    (_service, _level, text) => lines.push(text),
    () => enabled,
  );
  const first = beginModelCapture("fake-key");
  first?.response(JSON.stringify({ content: "first detail" }));
  const second = beginModelCapture("fake-key");
  second?.response(JSON.stringify({ content: "second detail" }));
  expect(lines.join("\n")).toContain("first detail");
  expect(lines.join("\n")).toContain("second detail");
  enabled = false;
  second?.response(JSON.stringify({ content: "late detail" }));
  expect(lines.join("\n")).not.toContain("late detail");
  expect(beginModelCapture("fake-key")).toBeUndefined();
});

it("captures only the next model exchange, omitting staged input and redacting credentials", async () => {
  const lines: string[] = [];
  logging = configureDiagnostics((_service, _level, text) => lines.push(text));
  captureNextModelRequest();
  const gateway = {
    baseUrl: "https://gateway.example/v1",
    protocol: "chat-completions" as const,
    model: "route-model",
  };
  const invoke = (content: string) =>
    generateMessage(
      gateway,
      "fake-api-key",
      "actual configured prompt",
      "private staged input",
      new AbortController().signal,
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content } }],
            password: "private-password",
          }),
        ),
    );
  await invoke(
    'feat: first result fake-api-key Bearer private-bearer {"password":"embedded-password"}',
  );
  await invoke("second response not captured");
  const output = lines.join("\n");
  expect(output).toContain("route-model");
  expect(output).toContain("actual configured prompt");
  expect(output).toContain("feat: first result");
  expect(output).toContain('"finish_reason": "stop"');
  for (const secret of [
    "private staged input",
    "fake-api-key",
    "private-password",
    "private-bearer",
    "embedded-password",
    "second response not captured",
  ])
    expect(output).not.toContain(secret);
});

it("captures rejected model content and HTTP error bodies before validation", async () => {
  const lines: string[] = [];
  logging = configureDiagnostics((_service, _level, text) => lines.push(text));
  for (const status of [200, 400]) {
    captureNextModelRequest();
    await expect(
      generateMessage(
        { baseUrl: "https://gateway.example/v1", protocol: "chat-completions", model: "model" },
        "fake-key",
        "prompt",
        "private input",
        new AbortController().signal,
        async () =>
          new Response(
            JSON.stringify(
              status === 200
                ? {
                    choices: [
                      {
                        finish_reason: "length",
                        message: { content: "inspect incomplete result" },
                      },
                    ],
                  }
                : { error: { message: "inspect gateway error" } },
            ),
            { status },
          ),
      ),
    ).rejects.toThrow();
  }
  const output = lines.join("\n");
  expect(output).toContain("inspect incomplete result");
  expect(output).toContain("inspect gateway error");
  expect(output).toContain("reason=length");
});

it("logs HTTP status and timing for both services without credentials or arbitrary paths", async () => {
  const lines: string[] = [];
  logging = configureDiagnostics((service, level, text) =>
    lines.push(`${service} ${level} ${text}`),
  );
  const response = { status: 401, body: "secret-response" };
  expect(
    await traceHttp(
      "Model API",
      "https://user:secret-password@gateway.example/secret-prefix/models?key=secret-key#secret-fragment",
      "GET",
      async () => response,
    ),
  ).toBe(response);
  await traceHttp(
    "ZenTao API",
    "http://zentao.example/secret-prefix/user-login-secret-account.json?session=secret-session",
    "POST",
    async () => ({ status: 200 }),
  );
  expect(lines.join("\n")).toContain("HTTP 401");
  expect(lines.join("\n")).toContain("ZenTao API");
  expect(lines.join("\n")).toMatch(/HTTP 200, \d+ ms/);
  expect(lines.join("\n")).not.toContain("secret-");
});

it("logs bounded transport reasons and preserves the original error", async () => {
  const lines: string[] = [];
  logging = configureDiagnostics((_service, _level, text) => lines.push(text));
  const error = new Error("secret upstream details", { cause: { code: "ECONNREFUSED" } });
  await expect(
    traceHttp("Model API", "https://gateway.example/models", "GET", async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  expect(lines.join("\n")).toContain("ECONNREFUSED");
  expect(lines.join("\n")).not.toContain("secret");
});

it.each([
  ["timeout", new ZenTaoError("timeout", "secret-error")],
  ["ENOTFOUND", new ZenTaoError("network_error", "secret-error", { cause: { code: "ENOTFOUND" } })],
  [
    "network_error",
    new ZenTaoError("network_error", "secret-error", { cause: { code: "secret-code" } }),
  ],
])("classifies ZenTao transport failures as %s", async (reason, error) => {
  const lines: string[] = [];
  logging = configureDiagnostics((_service, _level, text) => lines.push(text));
  await expect(
    traceHttp("ZenTao API", "https://zentao.example/api", "GET", async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  expect(lines.at(-1)).toMatch(new RegExp(`\\] ${reason}, \\d+ ms$`));
  expect(lines.join("\n")).not.toContain("secret-");
});

it("distinguishes ZenTao list and detail routes while omitting sensitive URL components", async () => {
  const lines: string[] = [];
  logging = configureDiagnostics((_service, _level, text) => lines.push(text));
  for (const route of [
    "/api.php/v1/user",
    "/api.php/v1/users",
    "/my-profile.json",
    "/api.php/v1/bugs",
    "/api.php/v1/bugs/123",
    "/user-task-7.json",
    "/user-task-7-assignedTo-0-50-2.json",
    "/user-bug-7-assignedTo-id_desc-0-50-1.json",
    "/user-task-7-finishedBy-finishedDate_desc-0-50-1.json",
    "/task-view-456.json",
    "/user-story-42-story-assignedTo-id_desc-0-50-2.json",
  ]) {
    await traceHttp(
      "ZenTao API",
      `https://secret-user:secret-password@zentao.example/secret-prefix${route}?token=secret-token#secret-fragment`,
      "GET",
      async () => ({ status: 200 }),
    );
    expect(lines.at(-2)).toContain(`https://zentao.example/...${route}`);
  }
  await traceHttp(
    "ZenTao API",
    "https://zentao.example/api.php/v1/bugs/secret-token",
    "GET",
    async () => ({ status: 200 }),
  );
  await traceHttp(
    "ZenTao API",
    "https://zentao.example/user-task-secret-account-assignedTo-0-50-1.json",
    "GET",
    async () => ({ status: 200 }),
  );
  expect(lines.join("\n")).not.toContain("secret-");
});

it("distinguishes a successful HTTP response from local length rejection without logging model content", async () => {
  const lines: string[] = [];
  logging = configureDiagnostics((_service, _level, text) => lines.push(text));
  await expect(
    generateMessage(
      { baseUrl: "https://gateway.example/v1", protocol: "chat-completions", model: "model" },
      "secret-key",
      "secret-prompt",
      "secret-diff",
      new AbortController().signal,
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: "secret-content".repeat(400),
                  reasoning_content: "secret-reasoning",
                },
              },
            ],
          }),
        ),
    ),
  ).rejects.toBeInstanceOf(CommitMessageTooLongError);
  const output = lines.join("\n");
  expect(output).toContain("HTTP 200");
  expect(output).toContain("finalCharacters=5600");
  expect(output).toContain("chatReasoningCharacters=16");
  expect(output).toContain("[local validation failed]");
  expect(output).not.toContain("secret-");
});

it("does not let logging failures change request behavior", async () => {
  logging = configureDiagnostics(() => {
    throw new Error("disposed output");
  });
  await expect(
    traceHttp("ZenTao API", "https://zentao.example/api", "GET", async () => ({ status: 200 })),
  ).resolves.toEqual({ status: 200 });
});

it.each(["chat-completions", "responses", "anthropic"] as Protocol[])(
  "reports %s token usage without equating it to character count",
  (protocol) => {
    const lines: string[] = [];
    logging = configureDiagnostics((_service, _level, text) => lines.push(text));
    const content = "x".repeat(5000);
    const response =
      protocol === "chat-completions"
        ? {
            choices: [{ finish_reason: "stop", message: { content } }],
            usage: { prompt_tokens: 100, completion_tokens: 1800, total_tokens: 1900 },
          }
        : protocol === "responses"
          ? {
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: content }] }],
              usage: { input_tokens: 100, output_tokens: 1800, total_tokens: 1900 },
            }
          : {
              stop_reason: "end_turn",
              content: [{ type: "text", text: content }],
              usage: { input_tokens: 100, output_tokens: 1800 },
            };
    expect(() => extractMessage(protocol, response)).toThrow("网关报告输出 1800 tokens");
    expect(lines.join("\n")).toContain("inputTokens=100, outputTokens=1800");
    expect(lines.join("\n")).toContain("finalCharacters=5000");
  },
);

it("does not invent or print malformed token usage", () => {
  const lines: string[] = [];
  logging = configureDiagnostics((_service, _level, text) => lines.push(text));
  expect(() =>
    extractMessage("chat-completions", {
      choices: [{ finish_reason: "stop", message: { content: "x".repeat(5000) } }],
      usage: { prompt_tokens: -1, completion_tokens: "secret-value", total_tokens: 1.5 },
    }),
  ).toThrow("模型返回内容过长");
  expect(lines.join("\n")).toContain("outputTokens=not provided");
  expect(lines.join("\n")).not.toContain("secret-value");
});
