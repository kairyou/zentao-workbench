// @vitest-environment jsdom

import {
  DEFAULT_CONNECTION_PROFILE,
  EMPTY_WORKBENCH_STATE,
  initialProjectFilters,
  type ProjectTaskView,
  type ProjectWorkbench,
  type WorkItemDetailView,
  type WorkItemKind,
} from "@zentao-workbench/protocol";
import type { CommitSettings } from "@zentao-workbench/workbench/commit-types";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ORCA_ARCHIVE_CHUNK_HANDLER } from "../hosts/orca/archive";
import { ORCA_ASSIGNMENTS_CHANGED } from "../hosts/orca/assignment-events";
import { orcaWorkbenchHost } from "../hosts/orca/panel-host";
import type { CommitReply, CommitRequest, PanelEvent, PanelRequest } from "../panel-protocol";
import { CommitDialog } from "./CommitDialog";
import { CommitSettings as AiSettings } from "./CommitSettings";
import { ShadowPanel } from "./ShadowPanel";
import { SharedPanel } from "./SharedPanel";

it("keeps commit generation within Orca's plugin request timeout limit", async () => {
  const call = vi.fn(async (_method: string, params: { timeoutMs?: number }) => {
    if ((params.timeoutMs ?? 0) > 120_000) throw new Error("Invalid plugin request timeout");
    return { output: [] };
  });
  const transport = orcaWorkbenchHost({
    plugin: { on: () => ({ dispose() {} }) },
    host: { call },
    shell: { openExternal: async () => ({ opened: true }) },
  });
  await expect(
    transport.request({
      type: "desktop/commit-generate",
      operationId: "fixture",
      input: { repository: "fixture", kind: "task", id: 1 },
    }),
  ).resolves.toEqual([]);
  expect(call).toHaveBeenCalledWith(
    "plugin.request",
    expect.objectContaining({ timeoutMs: 120_000 }),
  );
});

it.each(["current", "choose"] as const)(
  "uses the shared %s Agent action without copying or choosing implicitly",
  async (mode) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const copy = vi.fn(async () => true);
    const deliver = vi.fn(async () => {});
    let failListing = mode === "choose";
    const request = vi.fn(async (message: PanelRequest): Promise<PanelEvent[]> => {
      if (message.type === "desktop/prepare-agent")
        return [
          {
            type: "desktop/agent-content",
            kind: message.kind,
            id: message.id,
            token: "prepared",
            title: "Fixture",
            text: "Complete context",
            imageCount: 0,
            missingImages: 0,
          },
        ];
      return [
        {
          type: "state/update",
          state: {
            connection: {
              profile: DEFAULT_CONNECTION_PROFILE,
              status: "ready",
              hasSavedPassword: true,
              showSettings: false,
            },
            workbench: {
              ...EMPTY_WORKBENCH_STATE,
              selected: {
                kind: "task",
                id: 12,
                title: "Fixture",
                status: "Doing",
                statusKey: "doing",
                assignee: "Tester",
                terminal: false,
                dueState: "none",
                url: "https://zentao.example.test/task-view-12.html",
                description: "Details",
                comments: [],
                images: [],
                availableActions: [],
              },
            },
          },
        },
      ];
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <SharedPanel
            transport={{
              request,
              copyText: copy,
              openExternal: async () => {},
              agentHandoff: {
                mode,
                destinations: async () => {
                  if (failListing) {
                    failListing = false;
                    throw new Error("Fixture agent listing failed");
                  }
                  return [
                    {
                      id: "chat-a",
                      label: "Chat A (codex)",
                      localFiles: true,
                      current: () => true,
                      deliver,
                    },
                  ];
                },
              },
            }}
          />,
        ),
      );
      const label = mode === "current" ? "添加到当前对话" : "发送给 Agent";
      const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      if (!button) throw new Error(`Missing ${label}`);
      await act(async () => button.click());
      if (mode === "choose") {
        expect(container.querySelector(".agent-handoff-error")?.textContent).toBe(
          "Fixture agent listing failed",
        );
        const copyError = [...container.querySelectorAll("button")].find(
          (entry) => entry.textContent?.trim() === "复制错误信息",
        );
        await act(async () => copyError?.click());
        expect(copy).toHaveBeenLastCalledWith("Fixture agent listing failed");
        copy.mockClear();
        expect(container.querySelector(".agent-handoff-error")).not.toBeNull();
        const retry = [...container.querySelectorAll("button")].find(
          (entry) => entry.textContent?.trim() === "重新读取会话",
        );
        await act(async () => retry?.click());
        expect(container.querySelector(".agent-handoff-error")).toBeNull();
        expect(deliver).not.toHaveBeenCalled();
        expect(
          request.mock.calls.some(([message]) => message.type === "desktop/prepare-agent"),
        ).toBe(false);
        const choice = [...container.querySelectorAll("button")].find(
          (entry) => entry.textContent === "Chat A (codex)",
        );
        if (!choice) throw new Error("Missing destination picker");
        await act(async () => choice.click());
      }
      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "task", id: 12, text: "Complete context" }),
      );
      expect(copy).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it("keeps API model choices separate from CLI labels and prevents generation after configuration load failure", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const request = vi.fn(
    async (
      message: Parameters<import("../panel-protocol").RequestCommit>[0],
    ): Promise<CommitReply> =>
      message.type === "desktop/commit-prepare"
        ? {
            settings: { source: "cli", agent: "codex", model: "" },
            configured: true,
            catalog: { agents: [{ id: "codex", label: "Codex" }], models: [] },
          }
        : { catalog: { agents: [{ id: "codex", label: "Codex" }], models: [] } },
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const configure = vi.fn();
  try {
    await act(async () => root.render(<AiSettings request={request} requestTemplate={vi.fn()} />));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.querySelector<HTMLInputElement>('input[name="commitModel"]')?.value).toBe(
      "CLI 默认模型",
    );
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[name="commitSource"]')?.click(),
    );
    const option = [...document.querySelectorAll<HTMLElement>(".t-select-option")].find(
      (el) => el.textContent?.trim() === "模型 API",
    );
    if (!option) throw new Error("Missing API source option");
    await act(async () => option.click());
    const apiModel = container.querySelector<HTMLInputElement>('input[name="commitModel"]');
    expect(apiModel?.value).toBe("");
    await act(async () => apiModel?.click());
    expect(
      [...document.querySelectorAll(".t-select-option")].some((el) =>
        el.textContent?.includes("CLI 默认模型"),
      ),
    ).toBe(false);
    request.mockResolvedValue({ error: "Saved AI configuration is unreadable" });
    await act(async () =>
      root.render(
        <CommitDialog
          item={{ kind: "bug", id: 12 }}
          request={request}
          copy={async () => true}
          close={() => {}}
          configure={configure}
        />,
      ),
    );
    const dialog = document.querySelector(".desktop-commit-card");
    expect(dialog?.textContent).toContain("Saved AI configuration is unreadable");
    expect(dialog?.textContent).not.toContain("Codex /");
    expect(dialog?.textContent).not.toContain("CLI 默认模型");
    const generate = dialog?.querySelector<HTMLButtonElement>(
      ".t-dialog__footer button:last-child",
    );
    expect(generate?.disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("opens generation with saved API and detected repository without repeating configuration", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const settings = {
    source: "api",
    agent: "codex",
    model: "",
    api: {
      baseUrl: "https://api.example.test/v1",
      model: "saved-api-model",
      protocol: "responses",
    },
  } as const;
  const request = vi.fn(
    async (
      message: Parameters<import("../panel-protocol").RequestCommit>[0],
    ): Promise<CommitReply> =>
      message.type === "desktop/commit-prepare"
        ? {
            settings,
            repository: "D:/current-project",
            repositorySource: "host",
            configured: true,
            hasApiKey: true,
          }
        : { settings, message: "fix: bug#12 repair login" },
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const configure = vi.fn();
  try {
    await act(async () =>
      root.render(
        <CommitDialog
          item={{ kind: "bug", id: 12 }}
          request={request}
          copy={async () => true}
          close={() => {}}
          configure={configure}
        />,
      ),
    );
    const dialog = document.querySelector(".desktop-commit-card");
    expect(dialog?.textContent).toContain("模型 API / saved-api-model");
    expect(dialog?.textContent).toContain("当前仓库: D:/current-project");
    expect(dialog?.querySelector('input[aria-label="仓库目录"]')).toBeNull();
    expect(dialog?.querySelector('input[name="commitSource"]')).toBeNull();
    expect(dialog?.textContent).not.toContain("CLI 默认模型");
    expect(dialog?.querySelector('textarea[aria-label="生成的提交信息"]')?.textContent).toBe(
      "fix: bug#12 repair login",
    );
    expect(request).toHaveBeenCalledWith({
      type: "desktop/commit-generate",
      operationId: expect.any(String),
      input: {
        kind: "bug",
        id: 12,
        repository: "D:/current-project",
        useWorkspaceRepository: true,
      },
    });
    expect(
      request.mock.calls.filter(([message]) => message.type === "desktop/commit-generate"),
    ).toHaveLength(1);
    const config = [...(dialog?.querySelectorAll("button") ?? [])].find(
      (el) => el.textContent?.trim() === "AI 配置",
    );
    await act(async () => config?.click());
    expect(configure).toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("submits edited text once and retries only push after a committed result", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let finish: ((reply: CommitReply) => void) | undefined;
  const request = vi.fn(async (message: CommitRequest): Promise<CommitReply> => {
    if (message.type === "desktop/commit-prepare")
      return {
        settings: { agent: "codex", model: "" },
        configured: true,
        repository: "D:/fixture",
        repositorySource: "host",
      };
    if (message.type === "desktop/commit-generate")
      return {
        message: "fix: bug#12 generated",
        commitAction: {
          token: "fixture",
          branch: "main",
          author: "Fixture <fixture@example.test>",
          committer: "Fixture <fixture@example.test>",
          remote: "https://example.test/repo.git",
          destination: "origin/main",
        },
      };
    if (message.type === "desktop/commit-execute")
      return new Promise((resolve) => {
        finish = resolve;
      });
    return { committed: "1234567890abcdef", pushed: true };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (label: string) => {
    const result = [...document.querySelectorAll(".desktop-commit-card button")].find(
      (node) => node.textContent?.trim() === label,
    ) as HTMLButtonElement | undefined;
    if (!result) throw new Error(`Missing ${label}`);
    return result;
  };
  try {
    await act(async () =>
      root.render(
        <CommitDialog
          item={{ kind: "bug", id: 12 }}
          request={request}
          copy={async () => true}
          close={() => {}}
          configure={() => {}}
        />,
      ),
    );
    expect(request.mock.calls.some(([message]) => message.type === "desktop/commit-execute")).toBe(
      false,
    );
    const input = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="生成的提交信息"]',
    );
    if (!input) throw new Error("Missing message editor");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        input,
        "fix: bug#12 edited",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = button("提交并推送");
    await act(async () => {
      submit.click();
      submit.click();
    });
    expect(
      request.mock.calls.filter(([message]) => message.type === "desktop/commit-execute"),
    ).toHaveLength(1);
    expect(request).toHaveBeenCalledWith({
      type: "desktop/commit-execute",
      token: "fixture",
      message: "fix: bug#12 edited",
      push: true,
    });
    await act(async () =>
      finish?.({ committed: "1234567890abcdef", pushed: false, error: "Fixture push failed" }),
    );
    expect(document.querySelector(".desktop-commit-card")?.textContent).toContain(
      "已提交 12345678, 未推送",
    );
    expect(input.readOnly).toBe(true);
    expect(input.disabled).toBe(false);
    expect(
      [...document.querySelectorAll(".desktop-commit-card button")].some(
        (button) => button.textContent?.trim() === "重新生成",
      ),
    ).toBe(false);
    await act(async () => button("推送").click());
    expect(request).toHaveBeenLastCalledWith({ type: "desktop/commit-push", token: "fixture" });
    expect(document.querySelector(".desktop-commit-card")?.textContent).toContain("已推送");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("retains unsaved settings across navigation and after a failed save", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  let fail = true;
  const request = vi.fn(async (message: CommitRequest): Promise<CommitReply> => {
    if (message.type === "desktop/commit-save-settings")
      return fail ? { error: "Fixture save failed" } : { settings: message.settings };
    return {
      settings: { source: "cli", agent: "codex", model: "", maxInputKB: 180 },
      configured: true,
    };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const save = () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "保存模型配置",
    );
  try {
    await act(async () => root.render(<AiSettings request={request} requestTemplate={vi.fn()} />));
    expect(
      request.mock.calls.some(([message]) => message.type === "desktop/commit-save-settings"),
    ).toBe(false);
    const input = container.querySelector<HTMLInputElement>('input[name="commitMaxInputKB"]');
    if (!input) throw new Error("Missing input limit");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "512");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("有未保存修改");
    await act(async () => root.render(null));
    await act(async () => root.render(<AiSettings request={request} requestTemplate={vi.fn()} />));
    expect(container.querySelector<HTMLInputElement>('input[name="commitMaxInputKB"]')?.value).toBe(
      "512",
    );
    await act(async () => save()?.click());
    expect(container.textContent).toContain("保存失败, 修改已保留");
    expect(container.querySelector<HTMLInputElement>('input[name="commitMaxInputKB"]')?.value).toBe(
      "512",
    );
    fail = false;
    await act(async () => save()?.click());
    expect(request).toHaveBeenLastCalledWith({
      type: "desktop/commit-save-settings",
      settings: { source: "cli", agent: "codex", model: "", maxInputKB: 512 },
    });
    expect(container.textContent).not.toContain("有未保存修改");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("keeps API keys out of restored fields and requires a new key after changing the API address", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let saved: CommitSettings = {
    source: "api",
    agent: "codex",
    model: "cli-model",
    api: { baseUrl: "https://api.example.test/v1", model: "api-model", protocol: "responses" },
  };
  const request = vi.fn(async (message: PanelRequest): Promise<PanelEvent[]> => {
    if (message.type === "desktop/commit-prepare")
      return [
        {
          type: "desktop/commit-result",
          settings: saved,
          configured: true,
          hasApiKey: true,
          persistentApiKey: true,
          catalog: { agents: [{ id: "codex", label: "Codex" }], models: [] },
        },
      ];
    if (message.type === "desktop/commit-api-models")
      return [
        {
          type: "desktop/commit-result",
          catalog: {
            agents: [{ id: "codex", label: "Codex" }],
            models: [{ id: "api-model", label: "api-model" }],
          },
        },
      ];
    if (message.type === "desktop/commit-save-rules") {
      saved = { ...saved, ...message.rules };
      return [{ type: "desktop/commit-result", settings: saved }];
    }
    if (message.type === "desktop/commit-save-settings") {
      saved = { ...saved, ...message.settings };
      return [
        { type: "desktop/commit-result", settings: saved, hasApiKey: true, persistentApiKey: true },
      ];
    }
    return [
      {
        type: "state/update",
        state: {
          connection: {
            status: "ready",
            hasSavedPassword: true,
            showSettings: true,
            profile: DEFAULT_CONNECTION_PROFILE,
          },
          workbench: EMPTY_WORKBENCH_STATE,
        },
      },
    ];
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const fill = async (name: string, value: string) => {
    const input = container.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    if (!input) throw new Error(`Missing input ${name}`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () =>
      root.render(
        <SharedPanel
          transport={{ request, copyText: async () => true, openExternal: async () => {} }}
        />,
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(container.querySelector<HTMLInputElement>('input[name="commitMaxInputKB"]')?.value).toBe(
      "180",
    );
    await fill("commitMaxInputKB", "512");
    const key = container.querySelector<HTMLInputElement>('input[name="commitApiKey"]');
    expect(key?.value).toBe("");
    expect(key?.placeholder).toContain("已保存");
    const advanced = [...container.querySelectorAll<HTMLElement>(".t-collapse-panel__header")].find(
      (node) => node.textContent?.includes("高级设置"),
    );
    await act(async () => advanced?.click());
    const keyAction = (label: string) => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (node) => node.textContent?.trim() === label,
      );
      if (!button) throw new Error(`Missing ${label}`);
      expect(button.closest(".t-collapse-panel")?.textContent).toContain("高级设置");
      return button;
    };
    await act(async () => keyAction("清除已保存的 Key").click());
    expect(key?.placeholder).not.toContain("已保存");
    expect(
      request.mock.calls.some(([message]) => message.type === "desktop/commit-save-settings"),
    ).toBe(false);
    await act(async () => keyAction("撤销清除").click());
    expect(key?.placeholder).toContain("已保存");
    await act(async () => keyAction("清除已保存的 Key").click());
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "desktop/commit-api-models",
        config: expect.objectContaining({ baseUrl: "https://api.example.test/v1" }),
      }),
    );
    await fill("commitApiBase", "https://other.example.test/v1");
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(key?.placeholder).not.toContain("已保存");
    expect(
      request.mock.calls.filter(([message]) => message.type === "desktop/commit-api-models"),
    ).toHaveLength(1);
    await fill("commitApiKey", "fixture-new-key");
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "desktop/commit-api-models",
        apiKey: "fixture-new-key",
        config: expect.objectContaining({ baseUrl: "https://other.example.test/v1" }),
      }),
    );
    const panels = [...container.querySelectorAll<HTMLElement>(".prompt-toggle")];
    await act(async () =>
      panels.find((node) => node.textContent?.includes("提交信息生成规则"))?.click(),
    );
    const rule = container.querySelector<HTMLElement>('[aria-label="通用提交规则配置"]');
    await act(async () => rule?.querySelector<HTMLInputElement>('input[value="custom"]')?.click());
    const textarea = rule?.querySelector("textarea");
    if (!textarea) throw new Error("Missing rule textarea");
    const changeRule = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          textarea,
          value,
        );
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await changeRule("Stored rule");
    const saveRules = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "保存生成规则",
    );
    await act(async () => saveRules?.click());
    expect(request).toHaveBeenLastCalledWith({
      type: "desktop/commit-save-rules",
      rules: { prompt: "Stored rule" },
    });
    expect(key?.value).toBe("fixture-new-key");
    expect(saved.api?.baseUrl).toBe("https://api.example.test/v1");
    expect(saveRules?.disabled).toBe(true);
    await changeRule("Draft only");
    const save = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "保存模型配置",
    );
    await act(async () => save?.click());
    expect(key?.value).toBe("");
    expect(JSON.stringify(saved)).not.toContain("fixture-new-key");
    expect(saved.model).toBe("cli-model");
    expect(saved.prompt).toBe("Stored rule");
    expect(textarea.value).toBe("Draft only");
    expect(saveRules?.disabled).toBe(false);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "desktop/commit-save-settings",
        apiKey: "fixture-new-key",
      }),
    );
    expect(
      request.mock.calls.find(([message]) => message.type === "desktop/commit-save-settings")?.[0],
    ).not.toHaveProperty("removeApiKey");
    expect(saved.maxInputKB).toBe(512);
    await act(async () =>
      root.render(
        <SharedPanel
          key="input-limit-reopened"
          transport={{ request, copyText: async () => true, openExternal: async () => {} }}
        />,
      ),
    );
    expect(container.querySelector<HTMLInputElement>('input[name="commitMaxInputKB"]')?.value).toBe(
      "512",
    );
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("loads handoff settings on demand, preserves failed edits and saves only the selected template", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const settings = {
    agentTemplate: "Read {{title}}",
    defaultAgentTemplate: "Default",
    persistent: true,
  };
  const requestTemplate = vi.fn(async ({ template }: { template?: string }) => {
    const type = "desktop/agent-template-result";
    if (template === "{{bad}}") return [{ type, error: "不支持的模板变量" }];
    return [{ type, settings: { ...settings, agentTemplate: template ?? settings.agentTemplate } }];
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <AiSettings
          request={async () => ({ error: "Unavailable" })}
          requestTemplate={requestTemplate}
          agentAction="发送给 Agent"
        />,
      ),
    );
    expect(requestTemplate).not.toHaveBeenCalled();
    const header = [...container.querySelectorAll<HTMLElement>(".prompt-toggle")].find((node) =>
      node.textContent?.includes("发送给 Agent 时的提示词"),
    );
    await act(async () => header?.click());
    expect(requestTemplate).toHaveBeenCalledWith({ type: "desktop/agent-template" });
    const editor = container.querySelector(".agent-template-editor");
    const textarea = editor?.querySelector("textarea");
    const save = () => editor?.nextElementSibling?.querySelector("button");
    if (!textarea) throw new Error("Missing handoff template textarea");
    expect(textarea.value).toBe(settings.agentTemplate);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        "{{bad}}",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => save()?.click());
    expect(container.textContent).toContain("不支持的模板变量");
    expect(textarea.value).toBe("{{bad}}");
    await act(async () =>
      editor?.querySelector<HTMLInputElement>('input[value="builtin"]')?.click(),
    );
    expect(textarea.readOnly).toBe(true);
    await act(async () => save()?.click());
    expect(requestTemplate).toHaveBeenLastCalledWith({
      type: "desktop/agent-template",
      template: "",
    });
    expect(editor?.nextElementSibling?.querySelector('[role="status"]')?.textContent).toBe(
      "已保存",
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("explains temporary storage only for custom prompts and keeps edits across collapse", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const requestTemplate = vi.fn(async ({ template = "" }: { template?: string }) => [
    {
      type: "desktop/agent-template-result",
      settings: { agentTemplate: template, defaultAgentTemplate: "Default", persistent: false },
    },
  ]);
  try {
    await act(async () =>
      root.render(
        <AiSettings
          request={async () => ({ error: "Unavailable" })}
          requestTemplate={requestTemplate}
        />,
      ),
    );
    const header = [...container.querySelectorAll("button[aria-expanded]")].find((node) =>
      node.textContent?.includes("复制给 Agent"),
    ) as HTMLButtonElement;
    const toggle = () => act(async () => header.click());
    await toggle();
    const editor = () => container.querySelector(".agent-template-editor");
    const actions = () => editor()?.nextElementSibling;
    expect(actions()?.querySelector('[role="status"]')?.textContent).toBe("");
    await act(async () =>
      editor()?.querySelector<HTMLInputElement>('input[value="custom"]')?.click(),
    );
    const field = editor()?.querySelector("textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        field,
        "Draft {{title}}",
      );
      field?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await toggle();
    expect(header.getAttribute("aria-expanded")).toBe("false");
    await toggle();
    expect(editor()?.querySelector("textarea")?.value).toBe("Draft {{title}}");
    expect(actions()?.textContent).toContain("插件重启后恢复内置提示词");
    const apply = actions()?.querySelector("button");
    expect(apply?.textContent).toContain("临时应用");
    await act(async () => apply?.click());
    expect(requestTemplate).toHaveBeenLastCalledWith({
      type: "desktop/agent-template",
      template: "Draft {{title}}",
    });
    expect(actions()?.textContent).toContain("已应用");
    expect(actions()?.textContent).not.toContain("已保存");
    await act(async () =>
      editor()?.querySelector<HTMLInputElement>('input[value="builtin"]')?.click(),
    );
    await act(async () => actions()?.querySelector("button")?.click());
    expect(requestTemplate).toHaveBeenLastCalledWith({
      type: "desktop/agent-template",
      template: "",
    });
    expect(actions()?.textContent).not.toContain("插件重启");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps desktop model choices and custom prompt drafts when discovery fails and settings reopen", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let saved: CommitSettings = {
    agent: "claude",
    model: "team-model",
    prompt: "Team common rules",
    workItemPrompt: "Team item rules",
  };
  let fail = false;
  const request = vi.fn(async (message: PanelRequest): Promise<PanelEvent[]> => {
    if (message.type === "desktop/commit-prepare")
      return [{ type: "desktop/commit-result", settings: saved, configured: true }];
    if (message.type === "desktop/commit-save-settings") {
      saved = message.settings;
      return [{ type: "desktop/commit-result", settings: saved }];
    }
    if (message.type === "desktop/commit-catalog")
      return [
        {
          type: "desktop/commit-result",
          catalog: {
            agents: [{ id: "claude", label: "Claude Code", available: true }],
            models: fail ? [] : [{ id: "team-model", label: "Team Claude" }],
            ...(fail ? { warning: "Fixture unavailable" } : {}),
          },
        },
      ];
    return [
      {
        type: "state/update",
        state: {
          connection: {
            status: "ready",
            hasSavedPassword: true,
            showSettings: true,
            profile: DEFAULT_CONNECTION_PROFILE,
          },
          workbench: EMPTY_WORKBENCH_STATE,
        },
      },
    ];
  });
  const transport = { request, copyText: async () => true, openExternal: async () => {} };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find(
      (node) => node.getAttribute("aria-label") === label || node.textContent?.trim() === label,
    );
    if (!button) throw new Error(`Missing ${label}`);
    await act(async () => button.click());
  };
  const openRules = async () => {
    const header = [...container.querySelectorAll<HTMLElement>(".prompt-toggle")].find((node) =>
      node.textContent?.includes("提交信息生成规则"),
    );
    if (!header) throw new Error("Missing rule editor");
    await act(async () => header.click());
  };
  try {
    await act(async () => root.render(<SharedPanel transport={transport} />));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.querySelector<HTMLInputElement>('input[name="commitModel"]')?.value).toBe(
      "Team Claude",
    );
    await openRules();
    const rule = container.querySelector<HTMLElement>('[aria-label="通用提交规则配置"]');
    expect(rule?.querySelector("textarea")?.value).toBe("Team common rules");
    await act(async () => rule?.querySelector<HTMLInputElement>('input[value="builtin"]')?.click());
    expect(rule?.querySelector("textarea")?.readOnly).toBe(true);
    await act(async () => rule?.querySelector<HTMLInputElement>('input[value="custom"]')?.click());
    expect(rule?.querySelector("textarea")?.value).toBe("Team common rules");
    fail = true;
    await click("重新检测");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ type: "desktop/commit-catalog", force: true }),
    );
    expect(
      request.mock.calls.some(([message]) => message.type === "desktop/commit-save-settings"),
    ).toBe(false);
    expect(saved).toEqual({
      agent: "claude",
      model: "team-model",
      prompt: "Team common rules",
      workItemPrompt: "Team item rules",
    });
    await act(async () => root.render(<SharedPanel key="reopened" transport={transport} />));
    await openRules();
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="提示词内容"]')?.value).toBe(
      "Team common rules",
    );
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("opens commit generation from a detail, restores CLI settings, copies and cancels on close", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pending: ((reply: CommitReply) => void)[] = [];
  const selected: WorkItemDetailView = {
    kind: "bug",
    id: 12,
    title: "Test bug",
    status: "激活",
    statusKey: "active",
    assignee: "Tester",
    dueState: "none",
    terminal: false,
    url: "https://zentao.example.test/bug-view-12.html",
    description: "Fixture",
    images: [],
    comments: [],
    availableActions: [],
  };
  const request = vi.fn(async (message: PanelRequest): Promise<PanelEvent[]> => {
    if (message.type === "desktop/commit-prepare")
      return [
        {
          type: "desktop/commit-result",
          settings: { agent: "claude", model: "fixture-model" },
          catalog: { agents: [{ id: "claude", label: "Claude Code" }], models: [] },
          repository: "D:/fixture",
        },
      ];
    if (message.type === "desktop/commit-generate")
      return new Promise((resolve) =>
        pending.push((reply) => resolve([{ type: "desktop/commit-result", ...reply }])),
      );
    if (message.type === "desktop/commit-cancel") return [{ type: "desktop/commit-result" }];
    return [
      {
        type: "state/update",
        state: {
          connection: {
            status: "ready",
            hasSavedPassword: true,
            showSettings: false,
            profile: DEFAULT_CONNECTION_PROFILE,
          },
          workbench: { ...EMPTY_WORKBENCH_STATE, selected, commitMessageEnabled: true },
        },
      },
    ];
  });
  const copyText = vi.fn(async () => true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find(
      (node) => node.getAttribute("aria-label") === label || node.textContent?.trim() === label,
    );
    if (!button) throw new Error(`Missing ${label}`);
    await act(async () => button.click());
  };
  try {
    await act(async () =>
      root.render(<SharedPanel transport={{ request, copyText, openExternal: async () => {} }} />),
    );
    await click("生成提交");
    expect(container.textContent).toContain("Claude Code / fixture-model");
    expect(request.mock.calls.some(([message]) => message.type === "desktop/commit-generate")).toBe(
      false,
    );
    await click("生成");
    const first = request.mock.calls
      .map(([message]) => message)
      .find((message) => message.type === "desktop/commit-generate");
    expect(first).toMatchObject({
      input: {
        kind: "bug",
        id: 12,
        repository: "D:/fixture",
      },
    });
    await act(async () => pending.shift()?.({ message: "fix: bug#12 repair login" }));
    await click("复制");
    expect(copyText).toHaveBeenCalledWith("fix: bug#12 repair login");
    const edit = async (value: string) => {
      const input = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="生成的提交信息"]',
      );
      if (!input) throw new Error("Missing commit message editor");
      expect(input.readOnly).toBe(false);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await edit("");
    expect(container.querySelector('textarea[aria-label="生成的提交信息"]')).not.toBeNull();
    await edit("fix: bug#12 edited message");
    await click("复制");
    expect(copyText).toHaveBeenLastCalledWith("fix: bug#12 edited message");
    await click("重新生成");
    act(() => root.render(null));
    const runs = request.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === "desktop/commit-generate");
    expect(request).toHaveBeenCalledWith({
      type: "desktop/commit-cancel",
      operationId: runs.at(-1)?.operationId,
    });
    await act(async () => pending.shift()?.({ error: "已取消" }));
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("checks assignments when the panel becomes visible or focused and coalesces overlapping events", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({
    length: 1,
  } as DOMRectList);
  const replies: ((events: PanelEvent[]) => void)[] = [];
  const reopened = vi.fn();
  const releaseChanges = vi.fn();
  let hostChanged: (() => void) | undefined;
  const transport = {
    checkAssignmentsOnForeground: true,
    onDidChange(listener: () => void) {
      hostChanged = listener;
      return releaseChanges;
    },
    request: (message: PanelRequest) => {
      if (message.type === "webview/ready") reopened();
      return message.type === "desktop/panel-foreground"
        ? new Promise<PanelEvent[]>((resolve) => replies.push(resolve))
        : Promise.resolve([]);
    },
    copyText: async () => true,
    openExternal: async () => {},
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const focus = () => window.dispatchEvent(new Event("focus"));
  const visibilityChange = () => document.dispatchEvent(new Event("visibilitychange"));
  try {
    await act(async () => root.render(<SharedPanel transport={transport} />));
    focus();
    visibilityChange();
    expect(replies).toHaveLength(0);

    hidden.mockReturnValue(false);
    visibilityChange();
    focus();
    expect(replies).toHaveLength(1);
    await act(async () => replies[0]?.([]));

    rects.mockReturnValue({ length: 0 } as DOMRectList);
    focus();
    expect(replies).toHaveLength(1);
    rects.mockReturnValue({ length: 1 } as DOMRectList);
    focus();
    expect(replies).toHaveLength(2);
    await act(async () => replies[1]?.([]));

    // A host toast can navigate the existing backend without remounting this panel.
    expect(reopened).toHaveBeenCalledTimes(1);
    await act(async () => hostChanged?.());
    expect(reopened).toHaveBeenCalledTimes(2);

    act(() => root.render(null));
    expect(releaseChanges).toHaveBeenCalledOnce();
    focus();
    visibilityChange();
    expect(replies).toHaveLength(2);
  } finally {
    act(() => root.unmount());
    container.remove();
    hidden.mockRestore();
    rects.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("receives assignments on actual visibility and heartbeat, acknowledging only a visible rendered notice", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const rects = vi
    .spyOn(HTMLElement.prototype, "getClientRects")
    .mockReturnValue({ length: 1 } as DOMRectList);
  let intersect: ((entries: { isIntersecting: boolean }[]) => void) | undefined;
  const disconnect = vi.fn();
  const unsubscribePush = vi.fn();
  let pushed: (() => void) | undefined;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof intersect) {
        intersect = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  let pending: PanelEvent | undefined = {
    type: "notification",
    level: "info",
    message: "New Task while viewing Bugs",
    assignmentToken: "a".repeat(64),
  };
  let deferred = true;
  let finish: ((events: PanelEvent[]) => void) | undefined;
  const request = vi.fn(async (message: PanelRequest): Promise<PanelEvent[]> => {
    if (message.type === "desktop/ack-assignments") {
      pending = undefined;
      return [];
    }
    if (message.type === "desktop/panel-foreground" && deferred)
      return new Promise((resolve) => {
        finish = resolve;
      });
    return pending ? [pending] : [];
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const transport = orcaWorkbenchHost({
    plugin: {
      on(event, listener) {
        expect(event).toBe(ORCA_ASSIGNMENTS_CHANGED);
        pushed = () => listener({});
        return { dispose: unsubscribePush };
      },
    },
    host: {
      call: async (_method, { name, input }) => ({
        output: name === "zentao.agent.available" ? false : await request(input as PanelRequest),
      }),
    },
    shell: { openExternal: async () => ({ opened: true }) },
  });
  try {
    await act(async () => root.render(<SharedPanel transport={transport} />));
    expect(container.textContent).not.toContain("New Task while viewing Bugs");
    expect(request.mock.calls.some(([message]) => message.type === "desktop/ack-assignments")).toBe(
      false,
    );
    await act(async () => intersect?.([{ isIntersecting: true }]));
    await act(async () => {
      intersect?.([{ isIntersecting: false }]);
      pushed?.();
      finish?.(pending ? [pending] : []);
    });
    expect(container.textContent).not.toContain("New Task while viewing Bugs");
    expect(request.mock.calls.some(([message]) => message.type === "desktop/ack-assignments")).toBe(
      false,
    );
    deferred = false;
    await act(async () => intersect?.([{ isIntersecting: true }]));
    expect(container.textContent).toContain("New Task while viewing Bugs");
    expect(request).toHaveBeenCalledWith({
      type: "desktop/ack-assignments",
      token: "a".repeat(64),
    });
    pending = {
      type: "notification",
      level: "info",
      message: "New Bug without a focus event",
      assignmentToken: "b".repeat(64),
    };
    await act(async () => pushed?.());
    expect(container.textContent).toContain("New Bug without a focus event");
    expect(request).toHaveBeenCalledWith({
      type: "desktop/ack-assignments",
      token: "b".repeat(64),
    });
    // An arrival during a pending foreground read must be read again, not lost until the timer.
    deferred = true;
    await act(async () => pushed?.());
    pending = {
      type: "notification",
      level: "info",
      message: "Latest assignment",
      assignmentToken: "c".repeat(64),
    };
    await act(async () => {
      pushed?.();
      pushed?.();
      deferred = false;
      finish?.([]);
    });
    expect(container.textContent).toContain("Latest assignment");
    expect(request).toHaveBeenCalledWith({
      type: "desktop/ack-assignments",
      token: "c".repeat(64),
    });
    pending = {
      type: "notification",
      level: "info",
      message: "Heartbeat fallback",
      assignmentToken: "d".repeat(64),
    };
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(container.textContent).toContain("Heartbeat fallback");
  } finally {
    act(() => root.unmount());
    expect(disconnect).toHaveBeenCalled();
    expect(unsubscribePush).toHaveBeenCalled();
    container.remove();
    hidden.mockRestore();
    rects.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("switches the visible view before IPC settles and handles late or failed replies", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state = (viewMode: "personal" | "project"): PanelEvent[] => [
    {
      type: "state/update",
      state: {
        connection: {
          status: "ready",
          hasSavedPassword: true,
          showSettings: false,
          profile: DEFAULT_CONNECTION_PROFILE,
        },
        workbench: { ...EMPTY_WORKBENCH_STATE, viewMode },
      },
    },
  ];
  const replies: { resolve(events: PanelEvent[]): void; reject(error: Error): void }[] = [];
  const transport = {
    request: (message: PanelRequest) =>
      message.type === "workbench/select-view"
        ? new Promise<PanelEvent[]>((resolve, reject) => replies.push({ resolve, reject }))
        : Promise.resolve(state("personal")),
    copyText: async () => true,
    openExternal: async () => {},
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (mode: "personal" | "project") => {
    const radio = container.querySelector<HTMLInputElement>(`input[type="radio"][value="${mode}"]`);
    if (!radio) throw new Error(`Missing view ${mode}`);
    act(() => radio.click());
  };
  const projectVisible = () => Boolean(container.querySelector(".project-shell"));
  try {
    await act(async () => root.render(<SharedPanel transport={transport} />));
    click("project");
    expect(replies).toHaveLength(1);
    expect(projectVisible()).toBe(true);

    click("personal");
    expect(replies).toHaveLength(2);
    expect(projectVisible()).toBe(false);
    await act(async () => replies[1]?.resolve(state("personal")));
    await act(async () => replies[0]?.resolve(state("project")));
    expect(projectVisible()).toBe(false);

    click("project");
    expect(projectVisible()).toBe(true);
    await act(async () => replies[2]?.reject(new Error("Fixture bridge error")));
    expect(projectVisible()).toBe(false);
    expect(container.querySelector(".toast-error")?.textContent).toContain("禅道工作台请求失败");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows loading immediately on personal tabs that need data and reuses a fresh tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const updatedAt = new Date().toISOString();
  const entry = { items: [], loading: false, loaded: true, updatedAt };
  const state = (kind: WorkItemKind, browse = {}): PanelEvent[] => [
    {
      type: "state/update",
      state: {
        connection: {
          status: "ready",
          hasSavedPassword: true,
          showSettings: false,
          profile: DEFAULT_CONNECTION_PROFILE,
        },
        workbench: { ...EMPTY_WORKBENCH_STATE, activeKind: kind, browse },
      },
    },
  ];
  const replies: ((events: PanelEvent[]) => void)[] = [];
  const transport = {
    request: (message: PanelRequest) =>
      message.type === "workbench/select-kind"
        ? new Promise<PanelEvent[]>((resolve) => replies.push(resolve))
        : Promise.resolve(state("task")),
    copyText: async () => true,
    openExternal: async () => {},
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  function tab(label: string) {
    const buttons = container.querySelectorAll<HTMLButtonElement>(
      'nav[aria-label="工作项类型"] button',
    );
    const button = [...buttons].find((candidate) => candidate.textContent?.startsWith(label));
    if (!button) throw new Error(`Missing personal tab: ${label}`);
    return button;
  }
  try {
    await act(async () => root.render(<SharedPanel transport={transport} />));
    const browse: Partial<Record<WorkItemKind, typeof entry>> = {};
    const tabs = [
      ["Bug", "bug"],
      ["需求", "story"],
      ["任务", "task"],
    ] as const;
    for (const [index, [label, kind]] of tabs.entries()) {
      act(() => tab(label).click());
      expect(tab(label).classList.contains("active")).toBe(true);
      expect(tab(label).getAttribute("aria-busy")).toBe("true");
      expect(container.querySelector(".item-list")?.getAttribute("aria-busy")).toBe("true");
      browse[kind] = entry;
      await act(async () => replies[index]?.(state(kind, { ...browse })));
      expect(tab(label).getAttribute("aria-busy")).toBe("false");
      expect(tab(label).textContent).toBe(`${label}0`);
    }
    act(() => tab("Bug").click());
    expect(tab("Bug").classList.contains("active")).toBe(true);
    expect(tab("Bug").getAttribute("aria-busy")).toBe("false");
    await act(async () => replies[3]?.(state("bug", browse)));
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows loading on a project tab that needs data and immediately reuses a fresh tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const task: ProjectTaskView = {
    kind: "task",
    id: 12,
    title: "Cached project task",
    status: "未开始",
    statusKey: "wait",
    assignee: "Tester",
    dueState: "none",
    terminal: false,
    url: "https://zentao.example.test/task-view-12.html",
    projectId: 6,
    projectName: "Project",
  };
  const project: ProjectWorkbench = {
    programs: [{ id: 5, name: "Program" }],
    programsLoaded: true,
    programIds: [5],
    projects: [{ id: 6, name: "Project", status: "doing", multiple: false }],
    projectsLoaded: true,
    projectIds: [6],
    executions: [],
    executionsLoaded: true,
    executionStatuses: [],
    tasks: [task],
    tasksLoaded: true,
    filters: initialProjectFilters("task"),
    kind: "task",
    loading: false,
    listUpdatedAt: { task: new Date().toISOString() },
  };
  const state = (projectBrowse: ProjectWorkbench): PanelEvent[] => [
    {
      type: "state/update",
      state: {
        connection: {
          status: "ready",
          hasSavedPassword: true,
          showSettings: false,
          profile: DEFAULT_CONNECTION_PROFILE,
        },
        workbench: { ...EMPTY_WORKBENCH_STATE, viewMode: "project", projectBrowse },
      },
    },
  ];
  const replies: ((events: PanelEvent[]) => void)[] = [];
  const transport = {
    request: vi.fn((message: PanelRequest) =>
      message.type === "workbench/project-kind" || message.type === "workbench/refresh"
        ? new Promise<PanelEvent[]>((resolve) => replies.push(resolve))
        : Promise.resolve(state(project)),
    ),
    copyText: async () => true,
    openExternal: async () => {},
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const tab = (label: string) => {
    const buttons = container.querySelectorAll<HTMLButtonElement>(
      'nav[aria-label="团队工作项类型"] button',
    );
    const button = [...buttons].find((candidate) => candidate.textContent?.startsWith(label));
    if (!button) throw new Error(`Missing project tab: ${label}`);
    return button;
  };
  try {
    await act(async () => root.render(<SharedPanel transport={transport} />));
    act(() => tab("Bug").click());
    expect(tab("Bug").classList.contains("active")).toBe(true);
    expect(tab("Bug").getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).not.toContain(task.title);
    expect(replies).toHaveLength(1);

    const bugs = [
      { ...task, kind: "bug" as const, title: "Loaded project bug", statusKey: "active" },
    ];
    const loaded = { ...project, kind: "bug" as const, bugs, bugsLoaded: true };
    await act(async () => replies[0]?.(state(loaded)));
    expect(tab("Bug").textContent).toBe("Bug1");
    expect(tab("Bug").getAttribute("aria-busy")).toBe("false");
    expect(container.textContent).toContain("Loaded project bug");

    act(() => tab("任务").click());
    expect(tab("任务").classList.contains("active")).toBe(true);
    expect(tab("任务").getAttribute("aria-busy")).toBe("false");
    expect(container.textContent).toContain(task.title);
    act(() => tab("任务").click());
    expect(replies).toHaveLength(2);
    await act(async () => replies[1]?.(state({ ...loaded, kind: "task" })));

    const refresh = container.querySelector<HTMLButtonElement>('button[aria-label="刷新"]');
    if (!refresh) throw new Error("Missing project refresh");
    act(() => refresh.click());
    expect(tab("任务").getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).toContain(task.title);
    await act(async () => replies[2]?.(state({ ...loaded, kind: "task", bugsLoaded: false })));
    expect(tab("任务").getAttribute("aria-busy")).toBe("false");
    expect(tab("Bug").textContent).toBe("Bug");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("copies the detail reference inside the double-click gesture before requesting the worker", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const detail: WorkItemDetailView = {
    kind: "task",
    id: 37928,
    title: "Test task",
    status: "未开始",
    statusKey: "wait",
    assignee: "Tester",
    dueState: "none",
    terminal: false,
    url: "https://zentao.example.test/task-view-37928.html",
    description: "",
    images: [],
    comments: [],
    availableActions: [],
  };
  const call = vi.fn(async () => ({
    output: [
      {
        type: "state/update",
        state: {
          connection: {
            status: "ready",
            hasSavedPassword: true,
            showSettings: false,
            profile: DEFAULT_CONNECTION_PROFILE,
          },
          workbench: { ...EMPTY_WORKBENCH_STATE, selected: detail },
        },
      },
    ],
  }));
  const transport = orcaWorkbenchHost({
    plugin: { on: () => ({ dispose() {} }) },
    host: { call },
    files: { saveAs: async () => ({ status: "saved" }) },
    shell: { openExternal: async () => ({ opened: true }) },
  });
  const copy = vi.fn((command: string) => {
    expect(command).toBe("copy");
    const field = document.querySelector<HTMLTextAreaElement>("textarea[readonly]");
    expect(field?.value.slice(field.selectionStart, field.selectionEnd)).toBe("task#37928");
    return true;
  });
  Object.defineProperty(document, "execCommand", { configurable: true, value: copy });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SharedPanel transport={transport} />));
    const reference = container.querySelector<HTMLButtonElement>(".detail-reference");
    if (!reference) throw new Error("Missing work item reference");
    call.mockClear();
    reference.focus();
    await act(async () => {
      reference.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      expect(copy).toHaveBeenCalledOnce();
      expect(call).not.toHaveBeenCalled();
    });
    expect(container.querySelector(".toast-success")?.textContent).toBe("已复制");
    expect(document.activeElement).toBe(reference);
    expect(document.querySelector("textarea[readonly]")).toBeNull();

    copy.mockReturnValueOnce(false);
    await act(async () => {
      reference.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".toast-error")?.textContent).toContain("复制工作项标识失败");
    expect(document.querySelector("textarea[readonly]")).toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    Reflect.deleteProperty(document, "execCommand");
    vi.unstubAllGlobals();
  }
});

it.each(["worker", "desktop", "remote", "archive"])(
  "handles prepared export actions for the %s host",
  async (opener) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const markdown = "# Task #12\n\nFull detail from ZenTao";
    const directory = "C:/Users/test/Downloads/ZenTao/task-12";
    const archive = {
      type: "desktop/export-archive",
      id: "fixture-archive",
      name: "task-12.zip",
      bytes: 4,
      missing: 1,
    } as const;
    const saveAs = vi
      .fn<NonNullable<Parameters<typeof orcaWorkbenchHost>[0]["files"]>["saveAs"]>()
      .mockResolvedValueOnce({ status: "cancelled" })
      .mockResolvedValue({ status: "saved" });
    const openFolder = vi
      .fn((name: string): { output: PanelEvent[] } => ({
        output: [{ type: "desktop/export-directory-opened", name }],
      }))
      .mockReturnValueOnce({
        output: [{ type: "notification", level: "error", message: "无法打开导出目录" }],
      });
    const call = vi.fn(
      async (_method: string, { name, input }: { name: string; input?: unknown }) => {
        if (name === "zentao.agent.available") return { output: false };
        if (name === ORCA_ARCHIVE_CHUNK_HANDLER) return { output: "UEsDBA==" };
        const request = input as PanelRequest;
        if (request.type === "workbench/copy-agent")
          return { output: [{ type: "desktop/copy", text: markdown }] };
        if (request.type === "workbench/export-item")
          return {
            output: [
              opener === "archive"
                ? archive
                : {
                    type: "desktop/export",
                    directory,
                    name: "task-12",
                    missing: 1,
                    ...(opener === "worker"
                      ? { canOpenDirectory: true, archiveTooLarge: true }
                      : {}),
                  },
            ],
          };
        if (request.type === "desktop/release-export") return { output: [] };
        if (request.type === "desktop/open-export-directory") return openFolder(request.name);
        return {
          output: [
            {
              type: "state/update",
              capabilities: {
                canExport: true,
                persistentCredentials: false,
                backgroundListRefresh: false,
              },
              state: {
                connection: {
                  status: "ready",
                  hasSavedPassword: true,
                  showSettings: false,
                  profile: DEFAULT_CONNECTION_PROFILE,
                },
                workbench: {
                  ...EMPTY_WORKBENCH_STATE,
                  tasks: [
                    {
                      kind: "task",
                      id: 12,
                      title: "Test task",
                      status: "未开始",
                      statusKey: "wait",
                      assignee: "Tester",
                      dueState: "none",
                      terminal: false,
                      url: "https://zentao.example.test/task-view-12.html",
                    },
                  ],
                },
              },
            },
          ],
        };
      },
    );
    const copyText = vi.fn(async () => true).mockResolvedValueOnce(false);
    const transport = {
      ...orcaWorkbenchHost({
        plugin: { on: () => ({ dispose() {} }) },
        host: { call },
        files: { saveAs },
        shell: { openExternal: async () => ({ opened: true }) },
      }),
      copyText,
      localExportAvailable: opener !== "remote",
      openDirectory:
        opener === "desktop"
          ? async (path: string) => {
              if (openFolder(path).output[0]?.type === "notification")
                throw new Error("Fixture folder open failed");
            }
          : undefined,
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const click = async (scope: ShadowRoot, label: string) => {
      const button = [...scope.querySelectorAll("button")].find(
        (element) => element.getAttribute("aria-label") === label || element.textContent === label,
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      await act(async () => button.click());
    };
    try {
      await act(async () => root.render(<ShadowPanel transport={transport} hostStyles="" />));
      const scope = container.firstElementChild?.shadowRoot;
      if (!scope) throw new Error("Missing shadow panel");
      expect(call.mock.calls.filter(([, input]) => input.name === "zentao.panel")).toHaveLength(1);
      await click(scope, "复制给 Agent");
      expect(scope.querySelector(".desktop-prepared-action")).toBeTruthy();
      expect(document.querySelector("textarea[readonly]")).toBeNull();
      const requests = call.mock.calls.length;
      await click(scope, "复制");
      expect(copyText).toHaveBeenNthCalledWith(2, markdown);
      expect(call).toHaveBeenCalledTimes(requests);
      expect(scope.querySelector(".toast-success")?.textContent).toBe("已复制");

      if (opener === "remote") {
        expect(scope.querySelector('[aria-label="导出详情"]')).toBeNull();
        return;
      }
      await click(scope, "导出详情");
      if (opener === "archive") {
        expect(scope.querySelector(".desktop-prepared-action")?.textContent).toContain(
          "已准备 task-12.zip, 1 张图片未能下载",
        );
        expect(saveAs).not.toHaveBeenCalled();
        expect(call).toHaveBeenLastCalledWith(
          "plugin.request",
          expect.objectContaining({
            input: { type: "desktop/release-export", id: archive.id },
          }),
        );
        await click(scope, "另存为 ZIP");
        expect(scope.querySelector(".desktop-prepared-action")).toBeTruthy();
        await click(scope, "另存为 ZIP");
        expect(saveAs).toHaveBeenCalledTimes(2);
        expect(saveAs).toHaveBeenLastCalledWith({
          suggestedName: archive.name,
          mimeType: "application/zip",
          data: new Uint8Array([0x50, 0x4b, 3, 4]).buffer,
        });
        expect(scope.querySelector(".desktop-prepared-action")).toBeNull();
        expect(
          [...scope.querySelectorAll(".toast-success")].map((toast) => toast.textContent),
        ).toContain("ZIP 已保存, 1 张图片未能下载");
        return;
      }
      expect(scope.querySelector(".desktop-prepared-action")?.textContent).toContain(
        `${opener === "worker" ? "ZIP 超出另存为上限, " : ""}已导出 task-12, 1 张图片未能下载`,
      );
      copyText.mockResolvedValueOnce(false);
      await click(scope, "复制目录路径");
      expect(scope.querySelector(".desktop-prepared-action")).toBeTruthy();
      await click(scope, "复制目录路径");
      expect(copyText).toHaveBeenLastCalledWith(directory);
      expect(call).toHaveBeenCalledTimes(requests + 1);
      expect(scope.querySelector(".desktop-prepared-action")).toBeNull();

      await click(scope, "导出详情");
      await click(scope, "打开目录");
      expect(openFolder).toHaveBeenCalledExactlyOnceWith(
        opener === "worker" ? "task-12" : directory,
      );
      expect(scope.querySelector(".desktop-prepared-action")).toBeTruthy();
      expect(
        [...scope.querySelectorAll(".toast-error")].map((toast) => toast.textContent),
      ).toContain(opener === "worker" ? "无法打开导出目录" : "打开目录失败, 请重试或复制目录路径");
      await click(scope, "打开目录");
      expect(scope.querySelector(".desktop-prepared-action")).toBeNull();

      await click(scope, "导出详情");
      await click(scope, "关闭");
      expect(scope.querySelector(".desktop-prepared-action")).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it("renders fast snapshot items immediately while webview/ready is still loading, then replaces with live state", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resolveReady: ((events: PanelEvent[]) => void) | undefined;
  const cachedItem = {
    kind: "task" as const,
    id: 101,
    title: "Cached instant task",
    status: "进行中",
    statusKey: "doing",
    assignee: "Tester",
    dueState: "none" as const,
    terminal: false,
    url: "https://zentao.example.test/task-view-101.html",
  };
  const liveItem = { ...cachedItem, id: 102, title: "Live refreshed task" };
  const request = vi.fn(
    (message: PanelRequest) =>
      new Promise<PanelEvent[]>((resolve) => {
        if (message.type === "webview/ready") resolveReady = resolve;
        else resolve([]);
      }),
  );
  const snapshot = vi.fn(
    async (): Promise<PanelEvent[]> => [
      {
        type: "state/update",
        state: {
          connection: {
            profile: {
              ...DEFAULT_CONNECTION_PROFILE,
              baseUrl: "https://zentao.example.test/",
              account: "test",
            },
            status: "connecting",
            hasSavedPassword: true,
            showSettings: false,
          },
          workbench: {
            ...EMPTY_WORKBENCH_STATE,
            cached: true,
            refreshing: true,
            browse: {
              task: {
                items: [cachedItem],
                loaded: true,
                loading: false,
                cached: true,
                refreshing: true,
              },
            },
          },
        },
      },
    ],
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SharedPanel
          transport={{
            request,
            snapshot,
            copyText: async () => true,
            openExternal: async () => {},
          }}
        />,
      ),
    );
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({ type: "webview/ready", knownLists: {} }, undefined);
    expect(container.textContent).toContain("Cached instant task");

    await act(async () => {
      resolveReady?.([
        {
          type: "state/update",
          state: {
            connection: {
              profile: {
                ...DEFAULT_CONNECTION_PROFILE,
                baseUrl: "https://zentao.example.test/",
                account: "test",
              },
              status: "ready",
              hasSavedPassword: true,
              showSettings: false,
            },
            workbench: {
              ...EMPTY_WORKBENCH_STATE,
              browse: {
                task: {
                  items: [liveItem],
                  loaded: true,
                  loading: false,
                },
              },
            },
          },
        },
      ]);
    });
    expect(container.textContent).toContain("Live refreshed task");
    expect(container.textContent).not.toContain("Cached instant task");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("navigates the Agent picker with Arrow keys, sends on Enter even from a button, ignores IME Enter, and closes on Escape", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const deliverA = vi.fn(async () => {});
  const deliverB = vi.fn(async () => {});
  const request = vi.fn(async (message: PanelRequest): Promise<PanelEvent[]> => {
    if (message.type === "desktop/prepare-agent") {
      return [
        {
          type: "desktop/agent-content",
          kind: message.kind,
          id: message.id,
          token: "prepared",
          title: "Fixture",
          text: "Complete context",
          imageCount: 0,
          missingImages: 0,
        },
      ];
    }
    return [
      {
        type: "state/update",
        state: {
          connection: {
            profile: DEFAULT_CONNECTION_PROFILE,
            status: "ready",
            hasSavedPassword: true,
            showSettings: false,
          },
          workbench: {
            ...EMPTY_WORKBENCH_STATE,
            selected: {
              kind: "task",
              id: 21,
              title: "Keyboard nav fixture",
              status: "Doing",
              statusKey: "doing",
              assignee: "Tester",
              terminal: false,
              dueState: "none",
              url: "https://zentao.example.test/task-view-21.html",
              description: "Details",
              comments: [],
              images: [],
              availableActions: [],
            },
          },
        },
      },
    ];
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SharedPanel
          transport={{
            request,
            copyText: async () => true,
            openExternal: async () => {},
            agentHandoff: {
              mode: "choose",
              destinations: async () => [
                {
                  id: "chat-a",
                  label: "Chat A · codex · 空闲",
                  localFiles: true,
                  current: () => true,
                  deliver: deliverA,
                },
                {
                  id: "chat-b",
                  label: "Chat B · claude · 空闲",
                  localFiles: true,
                  current: () => true,
                  deliver: deliverB,
                },
              ],
            },
          }}
        />,
      ),
    );
    const findTrigger = () => {
      const btn = container.querySelector<HTMLButtonElement>('button[aria-label="发送给 Agent"]');
      if (!btn) throw new Error("Missing 发送给 Agent button");
      return btn;
    };

    // Open picker; simulate focus remaining on a live button (e.g. session button or trigger button).
    await act(async () => {
      findTrigger().click();
    });
    expect(container.querySelectorAll(".desktop-agent-list button")).toHaveLength(2);

    const firstChoice = container.querySelectorAll<HTMLButtonElement>(
      ".desktop-agent-list button",
    )[0];
    if (!firstChoice) throw new Error("Missing first session choice");
    firstChoice.focus();

    // Move highlight to the second item while DOM focus is still on the first <button>;
    // IME Enter must not submit, and real Enter must send the highlighted second item (not the focused first).
    await act(async () => {
      firstChoice.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(
      container.querySelectorAll(".desktop-agent-list button")[1]?.classList.contains("is-active"),
    ).toBe(true);
    await act(async () => {
      firstChoice.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
    });
    expect(deliverB).not.toHaveBeenCalled();

    await act(async () => {
      firstChoice.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(deliverA).not.toHaveBeenCalled();
    expect(deliverB).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "task", id: 21, text: "Complete context" }),
    );

    // Re-open picker: Enter from the search input and NumpadEnter also send the highlighted session.
    await act(async () => {
      findTrigger().click();
    });
    const searchInput = container.querySelector<HTMLInputElement>('input[placeholder="搜索会话"]');
    if (!searchInput) throw new Error("Missing search input");
    await act(async () => {
      searchInput.focus();
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "NumpadEnter", bubbles: true, cancelable: true }),
      );
    });
    expect(deliverA).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "task", id: 21, text: "Complete context" }),
    );

    // Re-open picker: Enter on the dialog close button must not send, and Escape closes from anywhere.
    await act(async () => {
      findTrigger().click();
    });
    expect(container.querySelectorAll(".desktop-agent-list button")).toHaveLength(2);
    const closeBtn = container.querySelector<HTMLElement>(".t-dialog__close");
    if (closeBtn) {
      await act(async () => {
        closeBtn.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });
      expect(deliverA).toHaveBeenCalledTimes(1);
      expect(deliverB).toHaveBeenCalledTimes(1);
    }
    await act(async () => {
      findTrigger().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelectorAll(".desktop-agent-list button")).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("renders personal work items incrementally in batches of 50 with a show-more button", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const bugs = Array.from({ length: 65 }, (_, index) => ({
    kind: "bug" as const,
    id: 1000 + index,
    title: `Bug item ${index + 1}`,
    status: "激活",
    statusKey: "active",
    assignee: "Tester",
    dueState: "none" as const,
    terminal: false,
    url: `https://zentao.example.test/bug-view-${1000 + index}.html`,
  }));
  const request = vi.fn(
    async (): Promise<PanelEvent[]> => [
      {
        type: "state/update",
        state: {
          connection: {
            profile: {
              ...DEFAULT_CONNECTION_PROFILE,
              baseUrl: "https://zentao.example.test/",
              account: "test",
            },
            status: "ready",
            hasSavedPassword: true,
            showSettings: false,
          },
          workbench: {
            ...EMPTY_WORKBENCH_STATE,
            activeKind: "bug",
            bugs,
            browse: {
              bug: {
                items: bugs,
                loaded: true,
                loading: false,
              },
            },
          },
        },
      },
    ],
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SharedPanel
          transport={{
            request,
            copyText: async () => true,
            openExternal: async () => {},
          }}
        />,
      ),
    );
    expect(container.querySelectorAll(".item-card")).toHaveLength(50);
    const more = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("显示更多 (15)"),
    );
    expect(more).toBeTruthy();
    await act(async () => more?.click());
    expect(container.querySelectorAll(".item-card")).toHaveLength(65);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
