import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: true,
  create: vi.fn(),
  commit: vi.fn(),
  error: vi.fn(),
  commands: new Map<string, (arg?: unknown) => unknown>(),
  change: undefined as
    | ((event: { affectsConfiguration: (key: string) => boolean }) => void)
    | undefined,
}));
vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({ get: () => mocks.enabled }),
    onDidChangeConfiguration: (listener: typeof mocks.change) => {
      mocks.change = listener;
      return { dispose() {} };
    },
  },
  window: {
    createOutputChannel: () => ({ info: vi.fn(), error: vi.fn(), show: vi.fn(), dispose() {} }),
    showInformationMessage: vi.fn(),
    showErrorMessage: mocks.error,
    onDidChangeWindowState: () => ({ dispose() {} }),
    registerWebviewViewProvider: () => ({ dispose() {} }),
  },
  commands: {
    registerCommand: (name: string, run: (arg?: unknown) => unknown) => {
      mocks.commands.set(name, run);
      return { dispose() {} };
    },
    executeCommand: vi.fn(),
  },
}));
vi.mock("./ZenTaoViewProvider", () => ({
  ZenTaoViewProvider: { create: mocks.create, viewType: "zentao.workbench" },
}));
vi.mock("./commit/CommitMessageController", () => ({
  CommitMessageController: class {
    constructor() {
      mocks.commit();
    }
    dispose() {}
  },
}));

import { activate } from "./extension";
import { ToolkitModules } from "./ToolkitModules";

const disposables: Array<{ dispose(): void }> = [];
function provider() {
  return {
    dispose: vi.fn(),
    startReminders: vi.fn(),
    refresh: vi.fn(),
    openById: vi.fn(),
    updateFeatureState: vi.fn(),
    resolveWebviewView: vi.fn(async () => undefined),
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.commands.clear();
  mocks.enabled = true;
});
afterEach(() => {
  for (const disposable of disposables.splice(0)) disposable.dispose();
});
function modules() {
  const module = new ToolkitModules({} as never);
  disposables.push(module);
  return module;
}
function toggle(enabled: boolean) {
  mocks.enabled = enabled;
  mocks.change?.({ affectsConfiguration: (key) => key === "devToolkit.features.zentao" });
}

it("does not initialize a disabled ZenTao module or execute its old commands", async () => {
  mocks.enabled = false;
  const module = modules();
  module.start();
  await mocks.commands.get("zentao.refresh")?.();
  await mocks.commands.get("zentao.openById")?.();
  expect(mocks.create).not.toHaveBeenCalled();
});
it("opens by ID from the command palette with an initialized provider", async () => {
  const active = provider();
  mocks.create.mockResolvedValueOnce(active);
  modules();
  await mocks.commands.get("zentao.openById")?.();
  expect(active.openById).toHaveBeenCalledTimes(1);
});
it("keeps commit generation initialized while ZenTao initialization is pending or fails", async () => {
  mocks.create.mockRejectedValue(new Error("secret source failure"));
  const context = { subscriptions: disposables };
  const api = activate(context as never);
  expect(mocks.commit).toHaveBeenCalledTimes(1);
  expect(api.webviewHtml()).toBeUndefined();
  await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledTimes(1));
  expect(mocks.error.mock.calls.flat().join(" ")).not.toContain("secret source failure");
});
it("disposes on disable and creates only one fresh instance on re-enable", async () => {
  const first = provider(),
    second = provider();
  mocks.create.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const module = modules();
  module.start();
  module.start();
  await vi.waitFor(() => expect(first.startReminders).toHaveBeenCalledTimes(1));
  toggle(false);
  expect(first.dispose).toHaveBeenCalledTimes(1);
  toggle(true);
  module.start();
  await vi.waitFor(() => expect(second.startReminders).toHaveBeenCalledTimes(1));
  expect(mocks.create).toHaveBeenCalledTimes(2);
});
it("discards a late initialization after disable without replacing the new instance", async () => {
  let finish: ((value: ReturnType<typeof provider>) => void) | undefined;
  const old = provider(),
    fresh = provider();
  mocks.create
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(fresh);
  const module = modules();
  module.start();
  toggle(false);
  toggle(true);
  await vi.waitFor(() => expect(fresh.startReminders).toHaveBeenCalledTimes(1));
  finish?.(old);
  await vi.waitFor(() => expect(old.dispose).toHaveBeenCalledTimes(1));
  expect(old.startReminders).not.toHaveBeenCalled();
  await mocks.commands.get("zentao.refresh")?.();
  expect(fresh.refresh).toHaveBeenCalledTimes(1);
});
