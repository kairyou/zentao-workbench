import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MessagePlugin } from "tdesign-react";
import { afterEach, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("@zentao-workbench/vscode-core/webview", () => ({
  connectWebview: () => () => {},
  getVsCodeApi: () => ({ postMessage: post }),
}));
// jsdom cannot mount MessagePlugin (reactRender error); the page only needs to call it.
vi.mock("tdesign-react", async (original) => ({
  ...(await original<typeof import("tdesign-react")>()),
  MessagePlugin: { success: vi.fn(), error: vi.fn(), closeAll: vi.fn() },
}));

import { CommitSettings } from "./CommitSettings";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  post.mockClear();
  vi.mocked(MessagePlugin.success).mockClear();
  vi.mocked(MessagePlugin.error).mockClear();
});
function message(data: unknown) {
  act(() => window.dispatchEvent(new MessageEvent("message", { data })));
}
function setup(overrides: Record<string, unknown> = {}) {
  render(<CommitSettings />);
  message({
    type: "commit-settings/state",
    data: {
      baseUrl: "http://gateway.example/v1",
      model: "first",
      protocol: "responses",
      modelField: "id",
      prompt: "custom",
      useDefaultPrompt: false,
      defaultPrompt: "default Chinese",
      hasKey: true,
      revision: 2,
      ...overrides,
    },
  });
}

it("keeps upgraded API users configured and preserves API drafts across source switches", () => {
  vi.useFakeTimers();
  setup({ agent: "pi", agentModel: "team/model", agents: [{ id: "pi", label: "Pi CLI" }] });
  const source = document.querySelector('input[name="commitSource"]') as HTMLInputElement;
  expect(source.value).toBe("模型 API");
  const apiKey = screen.getByPlaceholderText("已保存, 留空则继续使用") as HTMLInputElement;
  expect(apiKey.value).toBe("");
  fireEvent.change(apiKey, { target: { value: "fixture-draft-key" } });
  fireEvent.click(source);
  fireEvent.click(screen.getByText("Agent CLI"));
  act(() => vi.advanceTimersByTime(250));
  const request = post.mock.calls.at(-1)?.[0];
  expect(request.type).toBe("cli-models");
  expect(request.draft).toMatchObject({ source: "cli", agent: "pi", agentModel: "team/model" });
  expect(request.draft).not.toHaveProperty("key");
  expect(screen.queryByRole("button", { name: "验证连接" })).toBeNull();
  message({
    type: "commit-settings/result",
    id: request.id,
    catalog: {
      agents: [{ id: "pi", label: "Pi CLI", available: true }],
      models: [{ id: "team/other", label: "Other model" }],
    },
  });
  expect(document.querySelector<HTMLInputElement>('input[name="commitModel"]')?.value).toBe(
    "team/model",
  );
  fireEvent.click(screen.getByRole("button", { name: "保存模型配置" }));
  fireEvent.click(screen.getByText("确认保存"));
  const save = post.mock.calls.at(-1)?.[0];
  expect(save).toMatchObject({
    type: "save",
    draft: { source: "cli", agent: "pi", agentModel: "team/model" },
  });
  expect(save.draft).not.toHaveProperty("baseUrl");
  message({
    type: "commit-settings/result",
    id: save.id,
    error: "Fixture save failed",
    saved: {
      source: "api",
      agent: "pi",
      agentModel: "previous-model",
      revision: 3,
      hasKey: true,
    },
  });
  expect(document.querySelector<HTMLInputElement>('input[name="commitModel"]')?.value).toBe(
    "team/model",
  );
  fireEvent.click(screen.getByRole("button", { name: "保存模型配置" }));
  fireEvent.click(screen.getByText("确认保存"));
  const retry = post.mock.calls.at(-1)?.[0];
  expect(retry).toMatchObject({
    type: "save",
    revision: 3,
    draft: { source: "cli", agentModel: "team/model" },
  });
  message({ type: "commit-settings/result", id: retry.id, error: "Fixture save failed" });
  fireEvent.click(source);
  fireEvent.click(screen.getByText("模型 API"));
  expect(apiKey.value).toBe("fixture-draft-key");
  expect((screen.getByPlaceholderText("选择模型或手动输入名称") as HTMLInputElement).value).toBe(
    "first",
  );
  expect(screen.getByPlaceholderText("https://gateway.example/v1")).toHaveProperty(
    "value",
    "http://gateway.example/v1",
  );
});

it("ignores late API catalogs after choosing CLI and automatically discovers the selected runner", () => {
  vi.useFakeTimers();
  setup({ agent: "pi", agents: [{ id: "pi", label: "Pi CLI" }] });
  act(() => vi.advanceTimersByTime(800));
  const old = post.mock.calls.at(-1)?.[0];
  fireEvent.click(document.querySelector('input[name="commitSource"]') as HTMLInputElement);
  fireEvent.click(screen.getByText("Agent CLI"));
  expect(post.mock.calls.at(-1)?.[0].type).toBe("commit-settings/cancel");
  message({
    type: "commit-settings/result",
    id: old.id,
    models: [{ value: "obsolete-api-model" }],
  });
  act(() => vi.advanceTimersByTime(250));
  expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ type: "cli-models", draft: { agent: "pi" } });
  expect(document.querySelector<HTMLInputElement>('input[name="commitModel"]')?.value).toBe(
    "CLI 默认模型",
  );
});

it("never receives a saved key: an empty field defers to the Host for the saved gateway only", () => {
  setup();
  message({
    type: "commit-settings/key",
    id: "late",
    baseUrl: "http://gateway.example/v1",
    key: "fake-stored-key",
  });
  expect(post.mock.calls.some(([entry]) => String(entry.type).includes("key-request"))).toBe(false);
  const key = screen.getByPlaceholderText("已保存, 留空则继续使用") as HTMLInputElement;
  expect(key.value).toBe("");
  expect(key.type).toBe("password");
  fireEvent.click(screen.getByText("验证连接"));
  const verify = post.mock.calls.at(-1)?.[0];
  expect(verify.type).toBe("verify");
  expect(verify.draft.key).toBe("");
  message({ type: "commit-settings/result", id: verify.id, message: "连接验证成功" });
  const url = screen.getByPlaceholderText("https://gateway.example/v1");
  fireEvent.change(url, { target: { value: "https://other.example/v1" } });
  expect(key.placeholder).toBe("请输入此网关的 API Key");
  fireEvent.change(url, { target: { value: "http://gateway.example/v1/" } });
  expect(key.placeholder).toBe("已保存, 留空则继续使用");
  const eye = key.closest(".t-input")?.querySelector(".t-input__suffix-clear");
  if (!eye) throw new Error("Missing password visibility toggle");
  fireEvent.change(key, { target: { value: "fake-edited-key" } });
  fireEvent.click(eye);
  expect(key.type).toBe("text");
  fireEvent.click(screen.getByRole("button", { name: "保存模型配置" }));
  fireEvent.click(screen.getByText("确认保存"));
  const save = post.mock.calls.findLast(([entry]) => entry.type === "save")?.[0];
  expect(save.draft.key).toBe("fake-edited-key");
  message({
    type: "commit-settings/result",
    id: save.id,
    message: "模型配置已保存",
    saved: {
      ...save.draft,
      key: undefined,
      hasKey: true,
      prompt: "custom",
      useDefaultPrompt: false,
      defaultPrompt: "default Chinese",
      revision: 3,
    },
  });
  expect(key.value).toBe("");
});

it("discovers fields, remaps cached candidates and clears them when the gateway changes", () => {
  vi.useFakeTimers();
  setup({ modelField: "missing" });
  act(() => vi.advanceTimersByTime(800));
  const request = post.mock.calls.at(-1)?.[0];
  const fields = [
    { field: "id", example: "provider/model", models: [{ value: "provider/model" }], skipped: 0 },
    {
      field: "route_name",
      example: "route-model",
      models: [{ value: "route-model", id: "provider/model" }],
      skipped: 1,
    },
  ];
  message({ type: "commit-settings/result", id: request.id, fields, models: [], skipped: 2 });
  expect(screen.getByText(/未找到有效的 missing 字段/)).toBeTruthy();
  const input = screen.getByPlaceholderText("id") as HTMLInputElement;
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "route" } });
  expect(screen.getByText("示例: route-model")).toBeTruthy();
  fireEvent.click(screen.getByText("route_name"));
  expect(input.value).toBe("route_name");
  expect(screen.queryByText(/未找到有效的/)).toBeNull();
  expect(screen.getByText(/已跳过 1 条/)).toBeTruthy();
  const model = screen.getByPlaceholderText("选择模型或手动输入名称") as HTMLInputElement;
  expect(model.value).toBe("first");
  fireEvent.focus(model);
  fireEvent.change(model, { target: { value: "route" } });
  expect(screen.getByText("route-model")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1600));
  expect(post.mock.calls.filter(([m]) => m.type === "models")).toHaveLength(1);
  fireEvent.change(screen.getByPlaceholderText("https://gateway.example/v1"), {
    target: { value: "https://other.example/v1" },
  });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "route" } });
  expect(screen.queryByText("示例: route-model")).toBeNull();
  act(() => vi.advanceTimersByTime(800));
  // The saved key belongs to the saved gateway, so another gateway waits for its own key.
  expect(post.mock.calls.filter(([m]) => m.type === "models")).toHaveLength(1);
  fireEvent.change(screen.getByPlaceholderText("请输入此网关的 API Key"), {
    target: { value: "fake-other-key" },
  });
  act(() => vi.advanceTimersByTime(800));
  expect(post.mock.calls.filter(([m]) => m.type === "models")).toHaveLength(2);
});

it("uses the current field when it changes during a model request", () => {
  vi.useFakeTimers();
  setup();
  act(() => vi.advanceTimersByTime(800));
  const request = post.mock.calls.at(-1)?.[0];
  fireEvent.change(screen.getByPlaceholderText("id"), { target: { value: "route_name" } });
  message({
    type: "commit-settings/result",
    id: request.id,
    models: [{ value: "original" }],
    fields: [{ field: "route_name", example: "route", models: [{ value: "route" }], skipped: 0 }],
  });
  expect(screen.queryByText(/未找到有效的/)).toBeNull();
  act(() => vi.advanceTimersByTime(1600));
  expect(post.mock.calls.filter(([m]) => m.type === "models")).toHaveLength(1);
  expect(post.mock.calls.some(([m]) => m.type === "commit-settings/cancel")).toBe(false);
});

it("loads models automatically with a saved key and preserves the selected model without verifying or saving", () => {
  vi.useFakeTimers();
  setup();
  act(() => vi.advanceTimersByTime(800));
  const request = post.mock.calls.at(-1)?.[0];
  expect(request.type).toBe("models");
  expect(request.draft.key).toBe("");
  message({ type: "commit-settings/result", id: request.id, models: [{ value: "second" }] });
  expect((screen.getByPlaceholderText("选择模型或手动输入名称") as HTMLInputElement).value).toBe(
    "first",
  );
  fireEvent.change(screen.getByPlaceholderText("选择模型或手动输入名称"), {
    target: { value: "manual" },
  });
  fireEvent.change(screen.getByLabelText("提示词内容"), { target: { value: "new prompt" } });
  act(() => vi.advanceTimersByTime(5000));
  expect(
    post.mock.calls.filter(([m]) => ["models", "verify", "save", "save-prompt"].includes(m.type)),
  ).toHaveLength(1);
});

it("waits for valid credentials and debounces gateway edits", () => {
  vi.useFakeTimers();
  setup({ baseUrl: "", hasKey: false });
  act(() => vi.advanceTimersByTime(800));
  fireEvent.change(screen.getByPlaceholderText("https://gateway.example/v1"), {
    target: { value: "invalid" },
  });
  fireEvent.change(screen.getByPlaceholderText(/API Key|已保存, 留空则继续使用/), {
    target: { value: "fake-key" },
  });
  act(() => vi.advanceTimersByTime(800));
  expect(post.mock.calls.some(([m]) => m.type === "models")).toBe(false);
  fireEvent.change(screen.getByPlaceholderText("https://gateway.example/v1"), {
    target: { value: "https://gateway.example/v1" },
  });
  act(() => vi.advanceTimersByTime(600));
  fireEvent.change(screen.getByPlaceholderText("id"), { target: { value: "route_name" } });
  act(() => vi.advanceTimersByTime(200));
  const request = post.mock.calls.at(-1)?.[0];
  expect(request.type).toBe("models");
  expect(request.draft.modelField).toBe("route_name");
});

it("cancels outdated auto requests, ignores late results, and does not retry failures until requested", () => {
  vi.useFakeTimers();
  setup();
  act(() => vi.advanceTimersByTime(800));
  const old = post.mock.calls.at(-1)?.[0];
  const url = screen.getByPlaceholderText("https://gateway.example/v1") as HTMLInputElement;
  expect(url.disabled).toBe(false);
  fireEvent.change(url, { target: { value: "https://other.example/v1" } });
  expect(post.mock.calls.at(-1)?.[0].type).toBe("commit-settings/cancel");
  message({
    type: "commit-settings/result",
    id: old.id,
    models: [{ value: "obsolete" }],
    skipped: 99,
  });
  expect(screen.queryByText(/已跳过 99/)).toBeNull();
  fireEvent.change(screen.getByPlaceholderText("请输入此网关的 API Key"), {
    target: { value: "fake-other-key" },
  });
  act(() => vi.advanceTimersByTime(800));
  const next = post.mock.calls.at(-1)?.[0];
  expect(next.draft.baseUrl).toBe("https://other.example/v1");
  message({ type: "commit-settings/result", id: next.id, error: "HTTP 404" });
  expect(screen.getByText(/自动获取模型失败/)).toBeTruthy();
  expect((screen.getByPlaceholderText("选择模型或手动输入名称") as HTMLInputElement).disabled).toBe(
    false,
  );
  act(() => vi.advanceTimersByTime(5000));
  expect(post.mock.calls.filter(([m]) => m.type === "models")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "同步模型" }));
  expect(post.mock.calls.filter(([m]) => m.type === "models")).toHaveLength(3);
});
it("verifies draft data without saving and saves only after confirmation", () => {
  setup();
  expect(screen.getByPlaceholderText("已保存, 留空则继续使用")).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText(/API Key|已保存, 留空则继续使用/), {
    target: { value: "fake-draft-key" },
  });
  fireEvent.click(screen.getByText("验证连接"));
  const verify = post.mock.calls.at(-1)?.[0];
  expect(verify.type).toBe("verify");
  expect(verify.draft.key).toBe("fake-draft-key");
  expect(verify.draft).not.toHaveProperty("prompt");
  message({ type: "commit-settings/result", id: verify.id, message: "连接验证成功" });
  // Results show as window-level messages, seen wherever the page is scrolled; errors stay open.
  expect(MessagePlugin.success).toHaveBeenCalledWith("连接验证成功");
  fireEvent.click(screen.getByRole("button", { name: "保存模型配置" }));
  expect(post.mock.calls.at(-1)?.[0].type).toBe("verify");
  fireEvent.click(screen.getByText("确认保存"));
  expect(post.mock.calls.at(-1)?.[0].type).toBe("save");
});
it("offers visible diagnostic actions without changing or saving model configuration", () => {
  setup();
  fireEvent.click(screen.getByRole("switch", { name: "记录调用详情" }));
  const capture = post.mock.calls.at(-1)?.[0];
  expect(capture.type).toBe("set-diagnostics");
  expect(capture.enabled).toBe(true);
  message({ type: "commit-settings/result", id: capture.id, modelApiDetails: true });
  expect(screen.getByRole("switch", { name: "记录调用详情" }).getAttribute("aria-checked")).toBe(
    "true",
  );
  message({ type: "commit-settings/diagnostics", enabled: false });
  expect(screen.getByRole("switch", { name: "记录调用详情" }).getAttribute("aria-checked")).toBe(
    "false",
  );
  fireEvent.click(screen.getByRole("button", { name: "查看 API 日志" }));
  expect(post.mock.calls.at(-1)?.[0].type).toBe("show-log");
  expect(post.mock.calls.some(([m]) => m.type === "save")).toBe(false);
});
it("detects a pre-split extension host and blocks requests with a reload explanation", () => {
  render(<CommitSettings />);
  message({
    type: "commit-settings/state",
    data: {
      baseUrl: "http://gateway.example",
      model: "first",
      protocol: "responses",
      prompt: "old host",
      revision: 0,
    },
  });
  expect(screen.getByText(/后台与配置页面版本不一致/)).toBeTruthy();
  const sync = screen.getByLabelText("同步模型");
  fireEvent.click(sync);
  fireEvent.click(screen.getByText("验证连接"));
  expect(
    post.mock.calls.filter(([request]) => ["models", "verify"].includes(request.type)),
  ).toHaveLength(0);
});
it("retains draft keys on gateway changes and restores prompt only in the draft", async () => {
  setup();
  fireEvent.change(screen.getByPlaceholderText(/API Key|已保存, 留空则继续使用/), {
    target: { value: "fake-key" },
  });
  fireEvent.click(screen.getByRole("button", { name: "同步模型" }));
  message({
    type: "commit-settings/result",
    id: post.mock.calls.at(-1)?.[0].id,
    models: [{ value: "first" }, { value: "second" }],
  });
  fireEvent.change(screen.getByPlaceholderText("https://gateway.example/v1"), {
    target: { value: "http://other.example/v1" },
  });
  expect(
    (screen.getByPlaceholderText(/API Key|已保存, 留空则继续使用/) as HTMLInputElement).value,
  ).toBe("fake-key");
  const protocolInput = document.querySelector('input[name="commitProtocol"]') as HTMLInputElement;
  fireEvent.mouseDown(protocolInput);
  fireEvent.click(protocolInput);
  await Promise.resolve();
  fireEvent.click(await screen.findByText("Anthropic - Messages"));
  expect(
    (screen.getByPlaceholderText(/API Key|已保存, 留空则继续使用/) as HTMLInputElement).value,
  ).toBe("fake-key");
  fireEvent.click(
    within(screen.getByRole("region", { name: "通用提交规则配置" })).getByRole("radio", {
      name: "内置提示词",
    }),
  );
  expect((screen.getByLabelText("提示词内容") as HTMLTextAreaElement).value).toBe(
    "default Chinese",
  );
  expect(post.mock.calls.filter(([value]) => value.type === "save")).toHaveLength(0);
});
it("switches explicitly between readonly built-in and editable custom without losing a draft", () => {
  setup();
  const input = screen.getByLabelText("提示词内容") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "my unsaved prompt" } });
  fireEvent.click(
    within(screen.getByRole("region", { name: "通用提交规则配置" })).getByRole("radio", {
      name: "内置提示词",
    }),
  );
  expect(input.readOnly).toBe(true);
  expect(input.value).toBe("default Chinese");
  fireEvent.click(
    within(screen.getByRole("region", { name: "通用提交规则配置" })).getByRole("radio", {
      name: "自定义提示词",
    }),
  );
  expect(input.readOnly).toBe(false);
  expect(input.value).toBe("my unsaved prompt");
  expect(post.mock.calls.some(([message]) => message.type === "save-prompt")).toBe(false);
});
it("saves each form independently and preserves the other form's unsaved draft", () => {
  setup();
  fireEvent.change(screen.getByLabelText("提示词内容"), { target: { value: "unsaved custom" } });
  fireEvent.click(screen.getByRole("button", { name: "保存模型配置" }));
  fireEvent.click(screen.getByText("确认保存"));
  const gateway = post.mock.calls.at(-1)?.[0];
  expect(gateway.draft.prompt).toBeUndefined();
  const saved = {
    ...gateway.draft,
    hasKey: true,
    prompt: "custom",
    defaultPrompt: "default Chinese",
    useDefaultPrompt: false,
    revision: 3,
  };
  message({ type: "commit-settings/result", id: gateway.id, saved });
  expect((screen.getByLabelText("提示词内容") as HTMLTextAreaElement).value).toBe("unsaved custom");
  fireEvent.change(screen.getByPlaceholderText(/API Key|已保存, 留空则继续使用/), {
    target: { value: "unsaved-key" },
  });
  fireEvent.click(
    within(screen.getByRole("region", { name: "任务和 Bug 的补充规则配置" })).getByRole("radio", {
      name: "自定义提示词",
    }),
  );
  fireEvent.change(screen.getByLabelText("任务和 Bug 的补充规则"), {
    target: { value: "Work item draft" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存生成规则" }));
  fireEvent.click(screen.getByText("确认保存"));
  const prompt = post.mock.calls.at(-1)?.[0];
  expect(prompt.type).toBe("save-prompt");
  expect(prompt.draft).toEqual({
    prompt: "unsaved custom",
    useDefaultPrompt: false,
    workItemPrompt: "Work item draft",
    useDefaultWorkItemPrompt: false,
  });
  message({
    type: "commit-settings/result",
    id: prompt.id,
    saved: { ...saved, prompt: "unsaved custom", revision: 4 },
  });
  expect(
    (screen.getByPlaceholderText(/API Key|已保存, 留空则继续使用/) as HTMLInputElement).value,
  ).toBe("unsaved-key");
});
it("completes models and accepts a custom name in the same input", async () => {
  setup();
  fireEvent.change(await screen.findByPlaceholderText("id"), {
    target: { value: "route_name" },
  });
  fireEvent.click(screen.getByRole("button", { name: "同步模型" }));
  expect(post.mock.calls.at(-1)?.[0].draft.modelField).toBe("route_name");
  message({
    type: "commit-settings/result",
    id: post.mock.calls.at(-1)?.[0].id,
    models: [{ value: "first" }, { value: "second", id: "provider/second" }],
    skipped: 1,
  });
  const input = screen.getByPlaceholderText("选择模型或手动输入名称") as HTMLInputElement;
  expect(MessagePlugin.success).toHaveBeenCalledWith(expect.stringMatching(/已跳过 1 条/));
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "sec" } });
  fireEvent.click(
    await screen.findByText(
      (_text, element) =>
        element?.textContent === "second" &&
        !Array.from(element.children).some((child) => child.textContent === "second"),
    ),
  );
  expect(input.value).toBe("second");
  fireEvent.click(screen.getByText("验证连接"));
  const verify = post.mock.calls.at(-1)?.[0];
  expect(verify.draft.model).toBe("second");
  message({ type: "commit-settings/result", id: verify.id, message: "OK" });
  fireEvent.change(input, { target: { value: "custom-model" } });
  fireEvent.click(screen.getByText("验证连接"));
  expect(post.mock.calls.at(-1)?.[0].draft.model).toBe("custom-model");
});

it("uses the same builtin and custom interaction for task rules, preserves drafts and restores defaults", () => {
  setup();
  message({
    type: "commit-settings/state",
    data: {
      baseUrl: "",
      prompt: "default",
      defaultPrompt: "default",
      useDefaultPrompt: true,
      workItemPrompt: "",
      defaultWorkItemPrompt: "Built-in task rules",
      revision: 0,
    },
  });
  const rules = screen.getByLabelText("任务和 Bug 的补充规则") as HTMLTextAreaElement;
  expect(rules.value).toBe("Built-in task rules");
  expect(rules.readOnly).toBe(true);
  const modes = within(screen.getByRole("region", { name: "任务和 Bug 的补充规则配置" }));
  fireEvent.click(modes.getByRole("radio", { name: "自定义提示词" }));
  expect(rules.readOnly).toBe(false);
  expect(rules.value).toBe("Built-in task rules");
  fireEvent.change(rules, { target: { value: "Custom task rules" } });
  fireEvent.click(screen.getByRole("button", { name: "保存生成规则" }));
  fireEvent.click(screen.getByText("确认保存"));
  const sent = post.mock.calls.at(-1)?.[0];
  expect(sent.draft.useDefaultWorkItemPrompt).toBe(false);
  expect(sent.draft.workItemPrompt).toBe("Custom task rules");
  message({
    type: "commit-settings/result",
    id: sent.id,
    saved: {
      defaultWorkItemPrompt: "Built-in task rules",
      workItemPrompt: "Custom task rules",
      useDefaultPrompt: true,
      revision: 1,
    },
  });
  fireEvent.click(modes.getByRole("radio", { name: "内置提示词" }));
  expect(rules.readOnly).toBe(true);
  expect(rules.value).toBe("Built-in task rules");
  fireEvent.click(modes.getByRole("radio", { name: "自定义提示词" }));
  expect(rules.value).toBe("Custom task rules");
  fireEvent.click(modes.getByRole("radio", { name: "内置提示词" }));
  expect(rules.value).toBe("Built-in task rules");
  fireEvent.click(screen.getByRole("button", { name: "保存生成规则" }));
  fireEvent.click(screen.getByText("确认保存"));
  expect(post.mock.calls.at(-1)?.[0].draft.workItemPrompt).toBe("");
  expect(post.mock.calls.at(-1)?.[0].draft.useDefaultWorkItemPrompt).toBe(true);
});

it("retains failed prompt drafts while updating the saved revision for retry", () => {
  setup({ workItemPrompt: "Previous supplement", defaultWorkItemPrompt: "Builtin" });
  fireEvent.change(screen.getByLabelText("提示词内容"), { target: { value: "New common rules" } });
  fireEvent.change(screen.getByLabelText("任务和 Bug 的补充规则"), {
    target: { value: "New supplement" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存生成规则" }));
  fireEvent.click(screen.getByText("确认保存"));
  const sent = post.mock.calls.at(-1)?.[0];
  message({
    type: "commit-settings/result",
    id: sent.id,
    error: "Partial save",
    saved: {
      prompt: "New common rules",
      workItemPrompt: "Previous supplement",
      useDefaultPrompt: false,
      useDefaultWorkItemPrompt: false,
      revision: 3,
    },
  });
  expect(MessagePlugin.error).toHaveBeenCalledWith(
    expect.objectContaining({ content: "Partial save", duration: 0, closeBtn: true }),
  );
  expect((screen.getByLabelText("任务和 Bug 的补充规则") as HTMLTextAreaElement).value).toBe(
    "New supplement",
  );
  fireEvent.click(screen.getByRole("button", { name: "保存生成规则" }));
  fireEvent.click(screen.getByText("确认保存"));
  expect(post.mock.calls.at(-1)?.[0]).toMatchObject({
    revision: 3,
    draft: { workItemPrompt: "New supplement" },
  });
});
