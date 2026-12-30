import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DEFAULT_CONNECTION_PROFILE, EMPTY_WORKBENCH_STATE } from "@zentao-workbench/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { ToolkitSettings } from "./ToolkitSettings";
import { vscodeApi } from "./vscode";

const mocks = vi.hoisted(() => ({ ai: vi.fn() }));
vi.mock("./CommitSettings", () => ({
  CommitSettings: () => {
    mocks.ai();
    return <div>AI configuration content</div>;
  },
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mocks.ai.mockClear();
});

it("exposes manual updates independently of ZenTao state only for configured builds", () => {
  const post = vi.spyOn(vscodeApi, "postMessage");
  render(<ToolkitSettings />);
  const version = (updatesEnabled: boolean) =>
    act(() =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "settings/version", version: "0.1.10", updatesEnabled },
        }),
      ),
    );
  version(false);
  expect(screen.getByText("版本 0.1.10")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
  version(true);
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  expect(post).toHaveBeenCalledWith({ type: "settings/check-updates" });
});

it("keeps all settings in one panel and loads AI configuration only when its section is opened", async () => {
  const post = vi.spyOn(vscodeApi, "postMessage");
  render(<ToolkitSettings />);
  expect(post).toHaveBeenCalledWith({ type: "settings/ready" });
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "state/update",
          state: {
            handoffSettings: {
              includeComments: true,
              agentTemplate: "Handle {{reference}}",
              defaultAgentTemplate: "Default {{reference}}",
            },
            connection: {
              status: "ready",
              profile: {
                ...DEFAULT_CONNECTION_PROFILE,
                baseUrl: "http://zentao.test/",
                account: "alice",
              },
              showSettings: false,
              hasSavedPassword: true,
            },
            workbench: { ...EMPTY_WORKBENCH_STATE, offlineCacheBytes: 1024, offlinePrefetch: true },
          },
        },
      }),
    ),
  );
  // The saved password never reaches the page: the field only says one is saved.
  expect(JSON.stringify(post.mock.calls)).not.toContain("settings/password-request");
  const password = screen.getByLabelText("禅道密码").querySelector("input") as HTMLInputElement;
  expect(password.value).toBe("");
  expect(password.placeholder).toBe("已保存, 留空则继续使用");
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "settings/password", id: "late", password: "test-password" },
      }),
    ),
  );
  expect(password.value).toBe("");
  expect(password.type).toBe("password");
  fireEvent.change(password, { target: { value: "edited-password" } });
  fireEvent.click(password.closest(".t-input")?.querySelector(".t-icon-browse-off") as Element);
  expect(password.type).toBe("text");
  expect(password.value).toBe("edited-password");
  fireEvent.click(screen.getByText("提醒与同步"));
  expect(
    (screen.getByLabelText("列表自动刷新").querySelector("input") as HTMLInputElement).value,
  ).toBe("5 分钟");
  fireEvent.click(screen.getByLabelText("列表自动刷新"));
  fireEvent.click(await screen.findByText("10 分钟"));
  expect(post).toHaveBeenLastCalledWith({ type: "settings/list-refresh", minutes: 10 });
  expect(mocks.ai).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("详情导出", { selector: "span" }));
  expect(screen.queryByText(/复制给 Agent/)).toBeNull();
  const comments = await screen.findByRole("switch", { name: "导出时包含评论与备注" });
  expect(comments.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(comments);
  const save = screen.getByRole("button", { name: "保存导出设置" });
  fireEvent.click(save);
  expect(post).toHaveBeenLastCalledWith({
    type: "settings/handoff",
    includeComments: false,
  });
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", { data: { type: "settings/handoff-result", target: "export" } }),
    ),
  );
  expect(screen.getByText("导出设置已保存")).toBeTruthy();
  fireEvent.click(screen.getByText("离线与存储"));
  fireEvent.click(await screen.findByRole("button", { name: "清理离线缓存" }));
  expect(post).toHaveBeenLastCalledWith({ type: "settings/clear-offline" });
  expect(mocks.ai).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("AI 配置"));
  await waitFor(() => expect(mocks.ai).toHaveBeenCalled());
  expect(screen.getByRole("heading", { name: "复制给 Agent 时的提示词" })).toBeTruthy();
  const template = screen.getByDisplayValue("Handle {{reference}}") as HTMLTextAreaElement;
  expect(template.readOnly).toBe(false);
  fireEvent.change(template, { target: { value: "Review {{title}}" } });
  fireEvent.click(screen.getByText("内置提示词"));
  expect(template.readOnly).toBe(true);
  expect(template.value).toBe("Default {{reference}}");
  expect(screen.queryByText(/可用变量:/)).toBeNull();
  fireEvent.click(screen.getByText("自定义提示词"));
  expect(screen.getByText(/可用变量:/).textContent).toContain("{{workspace}}");
  expect(template.value).toBe("Review {{title}}");
  const saveTemplate = screen.getByRole("button", { name: "保存提示词" });
  expect((saveTemplate as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(saveTemplate);
  expect(post).toHaveBeenLastCalledWith({
    type: "settings/handoff",
    agentTemplate: "Review {{title}}",
  });
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "settings/handoff-result", target: "template", error: "模板保存失败" },
      }),
    ),
  );
  expect(screen.getByText("模板保存失败")).toBeTruthy();
  expect(template.value).toBe("Review {{title}}");
  expect(screen.getByText("导出设置已保存")).toBeTruthy();
  fireEvent.click(screen.getByText("禅道连接"));
  expect(screen.getByText("AI configuration content").closest("[hidden]")).toBeTruthy();
  const account = await screen.findByDisplayValue("alice");
  fireEvent.change(account, { target: { value: "bob" } });
  expect(password.value).toBe("");
  // Another account cannot reuse the saved password.
  expect(password.placeholder).toBe("请输入禅道密码");
  fireEvent.click(screen.getByText("提醒与同步"));
  fireEvent.click(screen.getByRole("button", { name: "保存同步设置" }));
  expect(post).toHaveBeenLastCalledWith({
    type: "settings/sync",
    dueSoonDays: DEFAULT_CONNECTION_PROFILE.dueSoonDays,
  });
});
