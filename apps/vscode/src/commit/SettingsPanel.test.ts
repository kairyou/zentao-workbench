import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handler: undefined as ((message: unknown) => void) | undefined,
  change: undefined as
    | ((event: { affectsConfiguration(key: string): boolean }) => void)
    | undefined,
  values: new Map<string, unknown>(),
  secrets: new Map<string, string>(),
  post: vi.fn(),
  update: vi.fn(),
  store: vi.fn(),
  verify: vi.fn(),
  models: vi.fn(),
  cliModels: vi.fn(),
  remoteName: undefined as string | undefined,
  folders: undefined as { uri: { scheme: string; fsPath: string } }[] | undefined,
  reveal: vi.fn(),
  panelOptions: vi.fn(),
  command: vi.fn(async () => undefined),
  html: vi.fn(async () => '<div id="root"></div>'),
}));
vi.mock("vscode", () => ({
  env: {
    get remoteName() {
      return mocks.remoteName;
    },
  },
  ExtensionKind: { UI: 1, Workspace: 2 },
  commands: { executeCommand: mocks.command },
  Uri: { joinPath: () => ({}) },
  ViewColumn: { One: 1 },
  ConfigurationTarget: { Global: 1 },
  workspace: {
    isTrusted: true,
    get workspaceFolders() {
      return mocks.folders;
    },
    getConfiguration: (section: string) => ({
      get: (name: string, fallback: unknown) =>
        section === "devToolkit.features" ? true : (mocks.values.get(name) ?? fallback),
      update: mocks.update,
    }),
    onDidChangeConfiguration: (listener: typeof mocks.change) => {
      mocks.change = listener;
      return { dispose() {} };
    },
  },
  window: {
    onDidChangeActiveColorTheme: () => ({ dispose() {} }),
    activeColorTheme: {},
    createWebviewPanel: (_type: string, _title: string, _column: number, options: unknown) => {
      mocks.panelOptions(options);
      return {
        reveal: mocks.reveal,
        dispose() {},
        onDidDispose() {},
        webview: {
          html: "",
          postMessage: mocks.post,
          onDidReceiveMessage: (listener: typeof mocks.handler) => {
            mocks.handler = listener;
          },
        },
      };
    },
  },
}));
vi.mock("@zentao-workbench/vscode-core/extension", () => ({
  createWebviewHtml: mocks.html,
  themeKindFromColorTheme: () => "light",
}));
vi.mock("./gateway", async (original) => ({
  ...(await original<typeof import("./gateway")>()),
  generateMessage: mocks.verify,
}));
vi.mock("./models", async (original) => ({
  ...(await original<typeof import("./models")>()),
  listModels: mocks.models,
}));
vi.mock("@zentao-workbench/workbench/commit-discovery", () => ({
  discoverCommitCatalog: mocks.cliModels,
}));

import { SettingsPanel } from "./SettingsPanel";

it("shares one settings panel and routes only settings messages to the ZenTao bridge", async () => {
  const bridge = {
    attach: vi.fn(async () => ({ dispose() {} })),
    message: vi.fn(async () => undefined),
  };
  const panel = new SettingsPanel(
    { extensionUri: {}, secrets: { get: vi.fn(async () => "test-password") } } as never,
    (value) => value,
    bridge,
  );
  await panel.open("connection");
  expect(mocks.panelOptions).toHaveBeenLastCalledWith(
    expect.objectContaining({ enableFindWidget: true }),
  );
  expect(bridge.attach).toHaveBeenCalledTimes(1);
  mocks.handler?.({ type: "settings/ready" });
  await vi.waitFor(() => expect(bridge.message).toHaveBeenCalledWith({ type: "settings/ready" }));
  mocks.handler?.({ type: "settings/prefetch", enabled: false });
  await vi.waitFor(() =>
    expect(bridge.message).toHaveBeenCalledWith({ type: "settings/prefetch", enabled: false }),
  );
  mocks.handler?.({ type: "settings/list-refresh", minutes: 10 });
  await vi.waitFor(() =>
    expect(bridge.message).toHaveBeenCalledWith({ type: "settings/list-refresh", minutes: 10 }),
  );
  mocks.handler?.({ type: "settings/sync", dueSoonDays: 7 });
  await vi.waitFor(() =>
    expect(bridge.message).toHaveBeenCalledWith({ type: "settings/sync", dueSoonDays: 7 }),
  );
  // The removed password prefill request is ignored and never answered with the saved password.
  mocks.handler?.({ type: "settings/password-request", id: "password-request" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.stringify(mocks.post.mock.calls)).not.toContain("test-password");
  expect(bridge.message).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "settings/password-request" }),
  );
  bridge.message.mockClear();
  mocks.handler?.({ type: "workbench/submit-action", payload: {} });
  expect(bridge.message).not.toHaveBeenCalled();
  await panel.open("ai");
  expect(bridge.attach).toHaveBeenCalledTimes(1);
  expect(mocks.reveal).toHaveBeenCalled();
  expect(mocks.post).toHaveBeenCalledWith({ type: "settings/section", section: "ai" });
  panel.dispose();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.values.clear();
  mocks.secrets.clear();
  mocks.remoteName = undefined;
  mocks.folders = undefined;
  mocks.values.set("baseUrl", "http://gateway.example/v1");
  mocks.secrets.set("http://gateway.example/v1", "saved-secret");
  mocks.update.mockImplementation(async (name, value) => {
    mocks.values.set(name, value);
    mocks.change?.({ affectsConfiguration: () => true });
  });
  mocks.store.mockImplementation(async (name, value) => {
    mocks.secrets.set(name, value);
  });
  mocks.verify.mockResolvedValue("OK");
  mocks.models.mockResolvedValue({ models: [{ value: "first", id: "first" }], skipped: 0 });
});
async function panel(extensionKind?: number) {
  const instance = new SettingsPanel(
    {
      extensionUri: {},
      extension: { extensionKind, packageJSON: { version: "test" } },
      secrets: { get: async (key: string) => mocks.secrets.get(key), store: mocks.store },
    } as never,
    (base) => base,
  );
  await instance.open();
  return instance;
}
const draft = {
  baseUrl: "http://gateway.example/v1",
  model: "first",
  protocol: "responses",
  key: "",
};
it("defaults legacy users to API and preserves their gateway, key and rules across CLI switches", async () => {
  mocks.values.set("model", "first");
  mocks.values.set("protocol", "responses");
  mocks.values.set("prompt", "Existing rules");
  const instance = await panel();
  const initial = (await send("commit-settings/ready")).data;
  expect(initial).toMatchObject({
    source: "api",
    hasKey: true,
    model: "first",
    prompt: "Existing rules",
  });
  expect(mocks.update).not.toHaveBeenCalled();
  const cli = await send("save", {
    draft: { source: "cli", agent: "pi", agentModel: "team/model", maxInputKB: 256 },
  });
  expect(cli.saved).toMatchObject({
    source: "cli",
    agent: "pi",
    agentModel: "team/model",
    baseUrl: draft.baseUrl,
    model: "first",
    hasKey: true,
  });
  expect(mocks.store).not.toHaveBeenCalled();
  expect(mocks.values.get("prompt")).toBe("Existing rules");
  const api = await send("save", {
    draft: { ...draft, source: "api" },
    revision: cli.saved.revision,
  });
  expect(api.error).toBeUndefined();
  expect(api.saved).toMatchObject({
    source: "api",
    hasKey: true,
    agent: "pi",
    agentModel: "team/model",
  });
  expect(mocks.secrets.get(draft.baseUrl)).toBe("saved-secret");
  expect(JSON.stringify(mocks.post.mock.calls)).not.toContain("saved-secret");
  instance.dispose();
});

it("discovers CLI metadata without API credentials and rejects unregistered runner settings", async () => {
  const instance = await panel();
  mocks.cliModels.mockResolvedValue({
    agents: [{ id: "pi", label: "Pi CLI", available: true }],
    models: [{ id: "team/model", label: "Team model" }],
  });
  const result = await send("cli-models", {
    draft: { source: "cli", agent: "pi", agentModel: "" },
  });
  expect(result.catalog.models[0].id).toBe("team/model");
  expect(mocks.cliModels).toHaveBeenCalledWith("pi", undefined, expect.any(AbortSignal));
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(mocks.models).not.toHaveBeenCalled();
  expect(mocks.store).not.toHaveBeenCalled();
  expect(
    (await send("save", { draft: { source: "cli", agent: "unknown", agentModel: "" } })).error,
  ).toContain("未接入");
  expect(mocks.update).not.toHaveBeenCalled();
  instance.dispose();
});

it("blocks local CLI probes for remote workspaces and probes the remote host when installed there", async () => {
  mocks.remoteName = "ssh-remote";
  mocks.folders = [{ uri: { scheme: "vscode-remote", fsPath: "/workspace/repo" } }];
  const local = await panel(1);
  const draft = { source: "cli", agent: "pi", agentModel: "" };
  expect((await send("cli-models", { draft })).error).toContain("安装到远程环境");
  expect(mocks.cliModels).not.toHaveBeenCalled();
  local.dispose();
  mocks.cliModels.mockResolvedValue({ agents: [], models: [] });
  const remote = await panel(2);
  expect((await send("cli-models", { draft })).error).toBeUndefined();
  expect(mocks.cliModels).toHaveBeenCalledWith("pi", "/workspace/repo", expect.any(AbortSignal));
  remote.dispose();
});

it("keeps API active after a partial CLI save and allows a retry with the actual revision", async () => {
  const instance = await panel();
  mocks.update
    .mockImplementationOnce(async (name, value) => {
      mocks.values.set(name, value);
      mocks.change?.({ affectsConfiguration: () => true });
    })
    .mockRejectedValueOnce(new Error("Settings file is locked"));
  const cli = { source: "cli", agent: "pi", agentModel: "team/model" };
  const failed = await send("save", { draft: cli });
  expect(failed.error).toContain("未完整保存");
  expect(failed.saved).toMatchObject({ source: "api", revision: 1, hasKey: true });
  expect(mocks.secrets.get(draft.baseUrl)).toBe("saved-secret");
  const retried = await send("save", { draft: cli, revision: failed.saved.revision });
  expect(retried.error).toBeUndefined();
  expect(retried.saved).toMatchObject({ source: "cli", agent: "pi", agentModel: "team/model" });
  instance.dispose();
});

it("persists the diagnostics switch independently of the model and prompt settings", async () => {
  await panel();
  mocks.update.mockImplementation(async (name, value) => {
    mocks.values.set(name, value);
    mocks.change?.({
      affectsConfiguration: (key) => key === "devToolkit.diagnostics.modelApiDetails",
    });
  });
  const changed = await send("set-diagnostics", { draft: undefined, enabled: true });
  expect(changed.modelApiDetails).toBe(true);
  expect(mocks.update).toHaveBeenCalledWith("modelApiDetails", true, 1);
  const state = await send("commit-settings/ready");
  expect(state.data.modelApiDetails).toBe(true);
  expect(state.data.revision).toBe(0);
  const disabled = await send("set-diagnostics", { draft: undefined, enabled: false });
  expect(disabled.modelApiDetails).toBe(false);
  await send("show-log", { draft: undefined });
  expect(mocks.command).toHaveBeenCalledWith("devToolkit.showModelApiLog");
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(mocks.update.mock.calls.every(([key]) => key === "modelApiDetails")).toBe(true);
});
async function send(type: string, { keep = false, ...extra }: Record<string, unknown> = {}) {
  if (!keep) mocks.post.mockClear();
  const before = mocks.post.mock.calls.length;
  mocks.handler?.({ type, id: 1, draft, revision: 0, ...extra });
  const expectedType =
    type === "commit-settings/ready" ? "commit-settings/state" : "commit-settings/result";
  await vi.waitFor(() =>
    expect(
      mocks.post.mock.calls.slice(before).some(([message]) => message.type === expectedType),
    ).toBe(true),
  );
  return mocks.post.mock.calls.findLast(([message]) => message.type === expectedType)?.[0];
}
it("keeps stored keys out of general state and reuses the same panel", async () => {
  const instance = await panel();
  await instance.open();
  expect(mocks.reveal).toHaveBeenCalled();
  const state = await send("commit-settings/ready");
  expect(state.data.hasKey).toBe(true);
  expect(JSON.stringify(state)).not.toContain("saved-secret");
  instance.dispose();
});
it("never posts a saved key to the Webview, whatever it asks for", async () => {
  const instance = await panel();
  mocks.post.mockClear();
  for (const type of ["settings/ready", "webview/ready", "commit-settings/ready"])
    mocks.handler?.({ type });
  // The removed prefill request is ignored.
  mocks.handler?.({ type: "commit-settings/key-request", id: "request-1", baseUrl: draft.baseUrl });
  for (const type of ["models", "verify", "save"]) await send(type, { keep: true });
  await vi.waitFor(() => expect(mocks.store).toHaveBeenCalled());
  expect(mocks.verify.mock.calls[0]?.[1]).toBe("saved-secret");
  expect(mocks.post.mock.calls.some(([message]) => message.type === "commit-settings/key")).toBe(
    false,
  );
  expect(JSON.stringify(mocks.post.mock.calls)).not.toContain("saved-secret");
  instance.dispose();
});

it("reassigns the settings document on a Vite reload without losing its page identity", async () => {
  const instance = await panel();
  expect(instance.webviewHtml).toContain('data-page="commit-settings"');
  mocks.handler?.({ type: "webview/reload" });
  await vi.waitFor(() => expect(mocks.html).toHaveBeenCalledTimes(2));
  expect(instance.webviewHtml).toContain('data-page="commit-settings"');
  instance.dispose();
});
it("uses the saved key server-side when the key field is empty for verification and models", async () => {
  const instance = await panel();
  expect((await send("verify")).error).toBeUndefined();
  expect(mocks.verify.mock.calls[0]?.[1]).toBe("saved-secret");
  expect(mocks.verify.mock.calls[0]?.[3]).toBe("Connection test. Reply OK.");
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.store).not.toHaveBeenCalled();
  expect((await send("models")).error).toBeUndefined();
  expect(mocks.models).toHaveBeenCalledTimes(1);
  expect(mocks.models.mock.calls[0]?.[1]).toBe("saved-secret");
  instance.dispose();
});
it("never sends a saved key to a gateway it was not saved for", async () => {
  const instance = await panel();
  const other = { ...draft, baseUrl: "http://other.example/v1" };
  for (const type of ["verify", "models", "save"])
    expect((await send(type, { draft: other })).error).toBe("请填写此网关的 API Key");
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(mocks.models).not.toHaveBeenCalled();
  expect(mocks.store).not.toHaveBeenCalled();
  mocks.secrets.set(other.baseUrl, "other-secret");
  expect((await send("verify", { draft: other })).error).toBeUndefined();
  expect(mocks.verify.mock.calls[0]?.[1]).toBe("other-secret");
  instance.dispose();
});
it("saves keys only in SecretStorage and rejects stale or malformed drafts", async () => {
  const instance = await panel();
  const response = await send("save", { draft: { ...draft, key: "new-secret" } });
  expect(response.saved.hasKey).toBe(true);
  expect(JSON.stringify(response)).not.toContain("new-secret");
  expect(mocks.store).toHaveBeenCalledWith(draft.baseUrl, "new-secret");
  expect(mocks.update.mock.calls.map(([name]) => name)).toEqual([
    "baseUrl",
    "model",
    "protocol",
    "modelField",
  ]);
  expect((await send("save")).error).toContain("其他位置修改");
  expect((await send("verify", { draft: { ...draft, protocol: "unsupported" } })).error).toBe(
    "不支持的 API 协议, 请重新选择",
  );
  instance.dispose();
});
it("saving the gateway never persists a prompt snapshot or touches an existing custom prompt", async () => {
  const instance = await panel();
  const first = await send("save", { draft: { ...draft, prompt: "" } });
  expect(first.saved.useDefaultPrompt).toBe(true);
  expect(mocks.values.has("prompt")).toBe(false);
  mocks.values.set("prompt", "existing custom");
  await send("save", { revision: first.saved.revision });
  expect(mocks.values.get("prompt")).toBe("existing custom");
  expect(mocks.update.mock.calls.some(([name]) => name === "prompt")).toBe(false);
  instance.dispose();
});
it("saves prompts without gateway credentials and removes custom overrides when using built-in", async () => {
  const instance = await panel();
  mocks.secrets.clear();
  mocks.values.set("baseUrl", "");
  const custom = await send("save-prompt", {
    draft: { prompt: "custom only", useDefaultPrompt: false },
  });
  expect(custom.saved.useDefaultPrompt).toBe(false);
  expect(mocks.update).toHaveBeenCalledWith("prompt", "custom only", 1);
  expect(mocks.store).not.toHaveBeenCalled();
  const builtin = await send("save-prompt", {
    revision: custom.saved.revision,
    draft: { useDefaultPrompt: true },
  });
  expect(mocks.update).toHaveBeenLastCalledWith("prompt", undefined, 1);
  expect(builtin.saved.useDefaultPrompt).toBe(true);
  expect(builtin.saved.prompt).toBe(builtin.saved.defaultPrompt);
  expect(
    (
      await send("save-prompt", {
        revision: builtin.saved.revision,
        draft: { prompt: " ", useDefaultPrompt: false },
      })
    ).error,
  ).toContain("不能为空");
  instance.dispose();
});
it("saves and clears a global work-item supplement without gateway credentials", async () => {
  const instance = await panel();
  mocks.secrets.clear();
  const saved = await send("save-prompt", {
    draft: { useDefaultPrompt: true, workItemPrompt: "Explain actual changes" },
  });
  expect(mocks.update).toHaveBeenCalledWith("workItemPrompt", "Explain actual changes", 1);
  expect(saved.saved.workItemPrompt).toBe("Explain actual changes");
  const invalid = await send("save-prompt", {
    revision: saved.saved.revision,
    draft: { useDefaultPrompt: true, workItemPrompt: "x".repeat(32769) },
  });
  expect(invalid.error).toContain("32 KB");
  const cleared = await send("save-prompt", {
    revision: saved.saved.revision,
    draft: { useDefaultPrompt: true, workItemPrompt: "" },
  });
  expect(cleared.saved.workItemPrompt).toBe("");
  expect(mocks.update).toHaveBeenLastCalledWith("workItemPrompt", undefined, 1);
  instance.dispose();
});

it("persists the model field and sends the selected route name unchanged for verification", async () => {
  const instance = await panel();
  const route = { ...draft, modelField: "route_name", model: "route-demo-model" };
  await send("models", { draft: route });
  expect(mocks.models.mock.calls[0]?.[0].modelField).toBe("route_name");
  await send("verify", { draft: route });
  expect(mocks.verify.mock.calls[0]?.[0].model).toBe(route.model);
  const response = await send("save", { draft: route });
  expect(response.saved.modelField).toBe("route_name");
  expect(response.saved.model).toBe(route.model);
  expect((await send("models", { draft: { ...route, modelField: 12 } })).error).toContain(
    "取值字段无效",
  );
  instance.dispose();
});

it("saves the input limit, keeps it when a draft omits it, and rejects an invalid one", async () => {
  const instance = await panel();
  const response = await send("save", { draft: { ...draft, maxInputKB: 1024 } });
  expect(response.saved.maxInputKB).toBe(1024);
  const kept = await send("save", { draft, revision: response.saved.revision });
  expect(kept.saved.maxInputKB).toBe(1024);
  // An unchanged limit is not written, so the save works even before the setting is registered.
  mocks.update.mockClear();
  await send("save", { draft: { ...draft, maxInputKB: 1024 }, revision: kept.saved.revision });
  expect(mocks.update).toHaveBeenCalledWith("protocol", "responses", 1);
  expect(mocks.update.mock.calls.some(([name]) => name === "maxInputKB")).toBe(false);
  for (const maxInputKB of [8, "1024", 1.5])
    expect((await send("verify", { draft: { ...draft, maxInputKB } })).error).toContain(
      "最大输入需要是",
    );
  instance.dispose();
});

it("persists supplement modes explicitly even when custom text matches the builtin", async () => {
  const instance = await panel();
  const initial = await send("commit-settings/ready");
  expect(initial.data.useDefaultWorkItemPrompt).toBe(true);
  const custom = await send("save-prompt", {
    draft: {
      useDefaultPrompt: true,
      useDefaultWorkItemPrompt: false,
      workItemPrompt: initial.data.defaultWorkItemPrompt,
    },
  });
  expect(custom.saved.useDefaultWorkItemPrompt).toBe(false);
  expect(mocks.update).toHaveBeenCalledWith(
    "workItemPrompt",
    initial.data.defaultWorkItemPrompt,
    1,
  );
  const invalid = await send("save-prompt", {
    revision: custom.saved.revision,
    draft: { useDefaultPrompt: true, useDefaultWorkItemPrompt: false, workItemPrompt: " " },
  });
  expect(invalid.error).toContain("不能为空");
  const builtin = await send("save-prompt", {
    revision: custom.saved.revision,
    draft: { useDefaultPrompt: true, useDefaultWorkItemPrompt: true },
  });
  expect(builtin.saved.useDefaultWorkItemPrompt).toBe(true);
  expect(mocks.update).toHaveBeenLastCalledWith("workItemPrompt", undefined, 1);
  instance.dispose();
});

it("reports a partial prompt save, returns actual state and accepts a retry", async () => {
  const instance = await panel();
  const initial = await send("commit-settings/ready");
  mocks.update.mockImplementation(async (name, value) => {
    if (name === "workItemPrompt") throw new Error("not writable");
    mocks.values.set(name, value);
    mocks.change?.({ affectsConfiguration: () => true });
  });
  const partial = await send("save-prompt", {
    revision: initial.data.revision,
    draft: {
      useDefaultPrompt: false,
      prompt: "New common rules",
      useDefaultWorkItemPrompt: false,
      workItemPrompt: "New supplement",
    },
  });
  expect(partial.error).toContain("通用规则已保存");
  expect(partial.saved.prompt).toBe("New common rules");
  expect(partial.saved.workItemPrompt).toBe("");
  mocks.update.mockImplementation(async (name, value) => {
    mocks.values.set(name, value);
  });
  const retry = await send("save-prompt", {
    revision: partial.saved.revision,
    draft: {
      useDefaultPrompt: false,
      prompt: "New common rules",
      useDefaultWorkItemPrompt: false,
      workItemPrompt: "New supplement",
    },
  });
  expect(retry.error).toBeUndefined();
  expect(retry.saved.workItemPrompt).toBe("New supplement");
  instance.dispose();
});
