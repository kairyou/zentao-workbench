import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  secrets: new Map<string, string>(),
  commands: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  provider: undefined as unknown,
  configChange: undefined as
    | ((event: { affectsConfiguration: (section: string) => boolean }) => void)
    | undefined,
  secretChange: undefined as ((event: { key: string }) => void) | undefined,
  documents: [] as Array<{ uri: { toString(): string }; isDirty: boolean }>,
  trusted: true,
  remoteName: undefined as string | undefined,
  update: vi.fn(),
  input: vi.fn(),
  pick: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  read: vi.fn(),
  generate: vi.fn(),
  cliGenerate: vi.fn(),
  activate: vi.fn(),
  execute: vi.fn(async () => undefined),
  progressTitles: [] as unknown[],
  pickers: [] as Array<FakePicker>,
  onPicker: undefined as ((picker: FakePicker) => void) | undefined,
  completion: undefined as
    | {
        provideCompletionItems(
          document: unknown,
          position: { line: number; character: number },
        ): Promise<unknown>;
      }
    | undefined,
}));

interface FakeEntry {
  label: string;
  kind?: number;
  description?: string;
  item?: { kind: string; id: number };
  action?: string;
}
interface FakePicker {
  items: FakeEntry[];
  activeItems: FakeEntry[];
  selectedItems: FakeEntry[];
  title?: string;
  change?: (value: string) => void;
  accept?: () => void;
  hidden?: () => void;
}
vi.mock("vscode", () => {
  class Uri {
    constructor(private value: string) {}
    static parse(value: string) {
      return new Uri(value);
    }
    toString() {
      return this.value;
    }
    get fsPath() {
      return this.value.replace(/^file:\/\//, "");
    }
  }
  class Disposable {
    constructor(private callback: () => void = () => undefined) {}
    dispose() {
      this.callback();
    }
  }
  return {
    Uri,
    Disposable,
    EventEmitter: class {
      event = () => new Disposable();
      fire() {}
      dispose() {}
    },
    ConfigurationTarget: { Global: 1 },
    QuickPickItemKind: { Separator: -1 },
    CompletionItemKind: { Reference: 17 },
    Range: class {
      constructor(
        readonly startLine: number,
        readonly startCharacter: number,
        readonly endLine: number,
        readonly endCharacter: number,
      ) {}
    },
    CompletionItem: class {
      range?: unknown;
      insertText?: string;
      filterText?: string;
      sortText?: string;
      command?: unknown;
      constructor(
        readonly label: { label: string; detail?: string; description?: string },
        readonly kind: number,
      ) {}
    },
    CompletionList: class {
      constructor(
        readonly items: unknown[],
        readonly isIncomplete: boolean,
      ) {}
    },
    languages: {
      registerCompletionItemProvider: (
        _selector: unknown,
        provider: NonNullable<typeof mocks.completion>,
      ) => {
        mocks.completion = provider;
        return new Disposable();
      },
    },
    FileType: { File: 1 },
    FileChangeType: { Changed: 1 },
    FileSystemError: {
      NoPermissions: () => new Error("denied"),
      Unavailable: (value: string) => new Error(value),
    },
    ProgressLocation: { Notification: 15 },
    ExtensionKind: { UI: 1, Workspace: 2 },
    env: {
      get remoteName() {
        return mocks.remoteName;
      },
    },
    workspace: {
      get isTrusted() {
        return mocks.trusted;
      },
      get textDocuments() {
        return mocks.documents;
      },
      getConfiguration: () => ({
        get: (key: string, fallback: unknown) => mocks.values.get(key) ?? fallback,
        update: mocks.update,
      }),
      registerFileSystemProvider: (_scheme: string, provider: unknown) => {
        mocks.provider = provider;
        return new Disposable();
      },
      onDidChangeConfiguration: (listener: typeof mocks.configChange) => {
        mocks.configChange = listener;
        return new Disposable();
      },
      openTextDocument: vi.fn(async (uri) => ({ uri })),
    },
    commands: {
      executeCommand: mocks.execute,
      registerCommand: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => {
        mocks.commands.set(name, handler);
        return new Disposable();
      },
    },
    extensions: { getExtension: () => ({ activate: mocks.activate }) },
    window: {
      showInputBox: mocks.input,
      showQuickPick: mocks.pick,
      showWarningMessage: mocks.warning,
      showInformationMessage: mocks.info,
      showErrorMessage: mocks.error,
      showTextDocument: vi.fn(),
      createQuickPick: () => {
        const picker: FakePicker & Record<string, unknown> = {
          items: [],
          activeItems: [],
          selectedItems: [],
          onDidChangeValue: (listener: (value: string) => void) => {
            picker.change = listener;
          },
          onDidAccept: (listener: () => void) => {
            picker.accept = listener;
          },
          onDidHide: (listener: () => void) => {
            picker.hidden = listener;
          },
          show: () => {
            mocks.pickers.push(picker);
            queueMicrotask(() => mocks.onPicker?.(picker));
          },
          hide: () => picker.hidden?.(),
          dispose: () => undefined,
        };
        return picker;
      },
      withProgress: async (
        options: { title?: unknown },
        run: (progress: unknown, token: unknown) => Promise<void>,
      ) => {
        mocks.progressTitles.push(options.title);
        return run(
          { report: vi.fn() },
          { isCancellationRequested: false, onCancellationRequested: () => new Disposable() },
        );
      },
    },
  };
});
vi.mock("./gateway", async (original) => ({
  ...(await original<typeof import("./gateway")>()),
  generateMessage: mocks.generate,
}));
vi.mock("@zentao-workbench/workbench/commit-cli-registry", async (original) => {
  const shared = await original<typeof import("@zentao-workbench/workbench/commit-cli-registry")>();
  return {
    ...shared,
    commitCliAdapter: (id: string) => ({
      ...shared.commitCliAdapter(id),
      generate: mocks.cliGenerate,
    }),
  };
});
vi.mock("./git", async (original) => ({
  ...(await original<typeof import("./git")>()),
  readStagedDiff: mocks.read,
}));

import { DEFAULT_COMMIT_PROMPT } from "@zentao-workbench/workbench/commit-prompt";
import {
  arrangeCandidates,
  type CommitWorkItemCandidate,
  type CommitWorkItemSource,
  isOnlyReference,
  referenceBeforeCursor,
  typedReference,
  workItemFromBranch,
  workItemFromInput,
} from "@zentao-workbench/workbench/commit-work-items";
import * as vscode from "vscode";
import { CommitMessageController, secretName } from "./CommitMessageController";
import {
  CommitMessageReasoningOnlyError,
  CommitMessageTooLongError,
  RetryableCommitMessageError,
} from "./gateway";

const panelOpen = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./SettingsPanel", () => ({
  SettingsPanel: class {
    open = panelOpen;
    dispose() {}
  },
}));

let controller: CommitMessageController;
let context: vscode.ExtensionContext;
const repo = {
  rootUri: vscode.Uri.parse("file:///repo"),
  inputBox: { value: "" },
  state: undefined as { HEAD?: { name?: string } } | undefined,
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.values.clear();
  mocks.secrets.clear();
  mocks.commands.clear();
  mocks.documents = [];
  mocks.trusted = true;
  mocks.remoteName = undefined;
  repo.inputBox.value = "";
  repo.state = undefined;
  mocks.progressTitles = [];
  mocks.pickers = [];
  // By default the user accepts whatever the picker preselected.
  mocks.onPicker = (picker) => {
    picker.selectedItems = picker.activeItems;
    picker.accept?.();
  };
  mocks.values.set("baseUrl", "https://gateway.example/v1");
  mocks.values.set("model", "internal-model");
  mocks.secrets.set(secretName("https://gateway.example/v1"), "fake-key");
  mocks.update.mockImplementation(async (key: string, value: unknown) => {
    if (value === undefined) mocks.values.delete(key);
    else mocks.values.set(key, value);
    mocks.configChange?.({ affectsConfiguration: () => true });
  });
  mocks.input.mockResolvedValue(undefined);
  mocks.pick.mockResolvedValue(undefined);
  mocks.warning.mockResolvedValue(undefined);
  mocks.error.mockResolvedValue(undefined);
  mocks.read.mockResolvedValue("staged diff");
  mocks.generate.mockResolvedValue("feat: 支持生成");
  mocks.cliGenerate.mockResolvedValue("feat: 支持生成");
  mocks.activate.mockResolvedValue({
    enabled: true,
    getAPI: () => ({ git: { path: "git" }, repositories: [repo] }),
  });
  const global = new Map<string, unknown>();
  context = {
    globalState: {
      get: (key: string, fallback?: unknown) => global.get(key) ?? fallback,
      update: async (key: string, value: unknown) => void global.set(key, value),
    },
    secrets: {
      get: async (key: string) => mocks.secrets.get(key),
      store: async (key: string, value: string) => {
        mocks.secrets.set(key, value);
        mocks.secretChange?.({ key });
      },
      delete: async (key: string) => {
        mocks.secrets.delete(key);
        mocks.secretChange?.({ key });
      },
      onDidChange: (listener: typeof mocks.secretChange) => {
        mocks.secretChange = listener;
        return new vscode.Disposable(() => undefined);
      },
    },
  } as unknown as vscode.ExtensionContext;
  controller = new CommitMessageController(context);
});
afterEach(() => controller.dispose());

it("reuses a pre-source-setting API credential without migration or CLI discovery", async () => {
  mocks.values.set("baseUrl", "https://gateway.example/v1/");
  mocks.values.set("protocol", "responses");
  mocks.secrets.clear();
  // Synthetic SecretStorage entry in the namespace used by already installed versions.
  mocks.secrets.set(
    "devToolkit.commitMessage.key.bdd462c5528f2d526905b7d1525bcc030f8f03593acbaf3ebe2c7879bb98a848",
    "fixture-legacy-key",
  );
  await controller.generate();
  expect(mocks.generate).toHaveBeenCalledWith(
    expect.objectContaining({
      baseUrl: "https://gateway.example/v1",
      protocol: "responses",
      model: "internal-model",
    }),
    "fixture-legacy-key",
    expect.any(String),
    expect.any(String),
    expect.any(AbortSignal),
    expect.any(Function),
  );
  expect(mocks.values.has("source")).toBe(false);
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.cliGenerate).not.toHaveBeenCalled();
  expect(repo.inputBox.value).toBe("feat: 支持生成");
});

it.each(["codex", "claude", "pi"])(
  "uses the shared %s runner without API configuration and retains SCM work-item linking",
  async (agent) => {
    mocks.values.set("source", "cli");
    mocks.values.set("agent", agent);
    mocks.values.set("agentModel", "team/model");
    mocks.values.delete("baseUrl");
    mocks.values.delete("model");
    mocks.secrets.clear();
    repo.state = { HEAD: { name: "fix/bug-12" } };
    await controller.generate();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.cliGenerate).toHaveBeenCalledWith(
      "team/model",
      expect.stringContaining("ID 12"),
      "/repo",
      expect.any(AbortSignal),
    );
    expect(mocks.cliGenerate.mock.calls[0]?.[1]).toContain('"stagedDiff":"staged diff"');
    expect(repo.inputBox.value).toBe("feat: 支持生成");
  },
);

it("applies custom rules, output bounds and SCM concurrency protection to CLI generation", async () => {
  mocks.values.set("source", "cli");
  mocks.values.set("agent", "pi");
  mocks.values.set("prompt", "Team custom format");
  mocks.cliGenerate.mockResolvedValueOnce("Subject\n\nBody");
  await controller.generate();
  expect(repo.inputBox.value).toBe("Subject\n\nBody");
  expect(mocks.cliGenerate.mock.calls[0]?.[1]).toContain("Team custom format");
  repo.inputBox.value = "";
  mocks.cliGenerate.mockResolvedValueOnce("x".repeat(4097));
  await expect(controller.generate()).rejects.toThrow("4096");
  expect(repo.inputBox.value).toBe("");
  mocks.cliGenerate.mockResolvedValueOnce("Subject\u0000");
  await expect(controller.generate()).rejects.toThrow("控制字符");
  mocks.cliGenerate.mockImplementationOnce(async () => {
    repo.inputBox.value = "User draft";
    return "Generated subject";
  });
  await expect(controller.generate()).rejects.toThrow("提交输入框已被修改");
  expect(repo.inputBox.value).toBe("User draft");
  repo.inputBox.value = "";
  mocks.read.mockResolvedValueOnce("first diff").mockResolvedValueOnce("changed diff");
  await expect(controller.generate()).rejects.toThrow("暂存内容在生成期间发生变化");
  expect(repo.inputBox.value).toBe("");
});

it("cancels CLI generation when its source changes and blocks untrusted workspaces", async () => {
  mocks.values.set("source", "cli");
  mocks.cliGenerate.mockImplementationOnce(async (_model, _prompt, _directory, signal) => {
    mocks.values.set("source", "api");
    mocks.configChange?.({ affectsConfiguration: () => true });
    expect(signal.aborted).toBe(true);
    return "feat: stale result";
  });
  await controller.generate();
  expect(repo.inputBox.value).toBe("");
  mocks.trusted = false;
  mocks.values.set("source", "cli");
  await expect(controller.generate()).rejects.toThrow("信任");
  expect(mocks.cliGenerate).toHaveBeenCalledTimes(1);
});

it.each([
  [{ kind: "task", id: 123 }, "refactor(core)!: 整理接口", "refactor(core)!: 整理接口"],
  [{ kind: "bug", id: 456 }, "fix: bug#456 修复刷新", "fix: bug#456 修复刷新"],
  [{ kind: "bug", id: 456 }, "test: bug#456 补充回归测试", "test: bug#456 补充回归测试"],
])(
  "preserves model output without inserting or duplicating a reference: %j",
  async (item, output, expected) => {
    mocks.generate.mockResolvedValueOnce(output);
    await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.(item);
    expect(repo.inputBox.value).toBe(expected);
    expect(mocks.execute).toHaveBeenCalledWith("workbench.view.scm");
    repo.inputBox.value = "";
    await controller.generate();
    expect(repo.inputBox.value).toBe("feat: 支持生成");
  },
);

it("applies global rules to both entries and work-item rules only to detail generation", async () => {
  mocks.values.set("prompt", "Global custom rules");
  mocks.values.set("workItemPrompt", "Work item custom rules");
  await controller.generate();
  expect(mocks.generate.mock.calls[0]?.[2]).toBe("Global custom rules");
  repo.inputBox.value = "";
  await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.({
    kind: "bug",
    id: 456,
  });
  const prompt = mocks.generate.mock.calls[1]?.[2];
  expect(prompt).toContain("Global custom rules");
  expect(prompt).toContain("Work item custom rules");
  expect(prompt).toContain("类型 bug, ID 456");
  expect(repo.inputBox.value).toBe("feat: 支持生成");
});

it.each([
  ["fix/bug-123-login", { kind: "bug", id: 123 }],
  ["bug-123", { kind: "bug", id: 123 }],
  ["task/456", { kind: "task", id: 456 }],
  ["task#456", { kind: "task", id: 456 }],
  ["feature/TASK_456_export", { kind: "task", id: 456 }],
  ["debug-12", undefined],
  ["release-2024", undefined],
  ["main", undefined],
  ["bug-1-and-task-2", undefined],
])("reads a work item only from an unambiguous branch name: %s", (branch, expected) => {
  expect(workItemFromBranch(branch)).toEqual(expected);
});

it("reads one typed reference from the input and treats a bare reference as replaceable", () => {
  expect(workItemFromInput("修复登录 bug#12")).toEqual({ kind: "bug", id: 12 });
  expect(workItemFromInput("BUG#12 and bug#12")).toEqual({ kind: "bug", id: 12 });
  expect(workItemFromInput("bug#12 task#3")).toBeUndefined();
  expect(workItemFromInput("debug#12 #bug#3")).toBeUndefined();
  expect(isOnlyReference(" task#3 ")).toBe(true);
  expect(isOnlyReference("task#3 修复")).toBe(false);
});

const candidate = (
  kind: "task" | "bug",
  id: number,
  statusKey: string,
  terminal = false,
): CommitWorkItemCandidate => ({
  kind,
  id,
  title: `${kind} ${id}`,
  status: statusKey,
  statusKey,
  terminal,
});

it("groups candidates and preselects only the remembered item or the one in progress", () => {
  const items = [
    candidate("task", 1, "doing"),
    candidate("task", 2, "wait"),
    candidate("task", 3, "done", true),
    candidate("bug", 4, "resolved"),
    candidate("bug", 5, "closed", true),
  ];
  const arranged = arrangeCandidates(items);
  expect(arranged.groups.map(({ group, items }) => [group, items.map((item) => item.id)])).toEqual([
    ["active", [1]],
    ["pending", [2]],
    ["done", [5, 4, 3]],
  ]);
  // One item in progress is the likely one; two are a real choice, so nothing is preselected.
  expect(arranged.preselect?.id).toBe(1);
  expect(arrangeCandidates([...items, candidate("bug", 6, "active")]).preselect).toBeUndefined();
  // The remembered item comes first even when finished, or when it is not in the lists.
  expect(arrangeCandidates(items, { kind: "task", id: 3 }).groups[0]).toMatchObject({
    group: "recent",
    items: [{ id: 3 }],
  });
  expect(arrangeCandidates(items, { kind: "bug", id: 99 }).preselect).toMatchObject({ id: 99 });
  // Recent items come first in order of use; without a fresh current item none is preselected.
  const recent = arrangeCandidates(items, undefined, [
    { kind: "task", id: 2 },
    { kind: "bug", id: 88 },
    { kind: "task", id: 1 },
  ]);
  expect(recent.groups[0]).toMatchObject({
    group: "recent",
    items: [{ id: 2 }, { id: 88, title: "" }, { id: 1 }],
  });
  expect(recent.groups.map((entry) => entry.group)).not.toContain("active");
  expect(recent.preselect).toBeUndefined();
  expect(
    arrangeCandidates(items, { kind: "task", id: 1 }, [
      { kind: "task", id: 1 },
      { kind: "task", id: 2 },
    ]).groups[0]?.items.map((item) => item.id),
  ).toEqual([1, 2]);
});

it("reads references typed in the picker filter and before the cursor", () => {
  expect(typedReference(" BUG#99 ")).toEqual({ kind: "bug", id: 99 });
  expect(typedReference("bug#99 登录")).toBeUndefined();
  expect(referenceBeforeCursor("fix #")).toEqual({ start: 4, kind: undefined });
  expect(referenceBeforeCursor("bug#12")).toEqual({ start: 0, kind: "bug" });
  expect(referenceBeforeCursor("(task#登")).toEqual({ start: 1, kind: "task" });
  expect(referenceBeforeCursor("debug#1")).toBeUndefined();
  expect(referenceBeforeCursor("issue#1")).toBeUndefined();
});

describe("work item linking from Source Control", () => {
  const remember = vi.fn(async () => undefined);
  let found: Awaited<ReturnType<CommitWorkItemSource["candidates"]>>;
  const lastPrompt = () => String(mocks.generate.mock.calls.at(-1)?.[2]);
  const choose = (match: (entry: FakeEntry) => boolean) => {
    mocks.onPicker = (picker) => {
      picker.selectedItems = picker.items.filter(match).slice(0, 1);
      picker.accept?.();
    };
  };
  beforeEach(() => {
    remember.mockClear();
    found = {
      items: [
        candidate("task", 7, "doing"),
        candidate("bug", 8, "active"),
        candidate("task", 3, "done", true),
      ],
      current: { kind: "bug", id: 8 },
      incomplete: false,
    };
    controller.dispose();
    controller = new CommitMessageController(context, undefined, {
      candidates: async () => found,
      remember,
    });
  });

  it("generates at once when the input or branch names the item", async () => {
    repo.state = { HEAD: { name: "fix/bug-123-login" } };
    await controller.generate();
    expect(lastPrompt()).toContain("类型 bug, ID 123");
    expect(mocks.progressTitles.at(-1)).toBe("生成提交: bug#123 (来自分支名)");
    // A bare typed reference wins over the branch and is replaced without asking.
    repo.inputBox.value = "task#9";
    await controller.generate();
    expect(lastPrompt()).toContain("类型 task, ID 9");
    expect(mocks.progressTitles.at(-1)).toBe("生成提交: task#9 (来自输入框)");
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(mocks.pickers).toHaveLength(0);
  });

  it("asks otherwise, preselecting the remembered item, and remembers the choice", async () => {
    await controller.generate();
    const [picker] = mocks.pickers;
    expect(picker?.activeItems[0]?.item).toMatchObject({ kind: "bug", id: 8 });
    expect(picker?.items[0]?.action).toBe("none");
    // Status sits before the title, so a long title cannot push it out of view.
    expect(picker?.items.find((entry) => entry.item?.id === 7)).toMatchObject({
      label: "$(tasklist) task#7 [doing]",
      description: "task 7",
    });
    expect(picker?.items.filter((entry) => entry.kind === -1).map((entry) => entry.label)).toEqual([
      "最近",
      "进行中 / 激活",
      "已完成 / 已解决 / 已关闭",
      "",
    ]);
    expect(lastPrompt()).toContain("类型 bug, ID 8");
    expect(mocks.progressTitles.at(-1)).toBe("生成提交: bug#8 (已选择)");
    expect(remember).toHaveBeenCalledWith({ kind: "bug", id: 8 });
    // Without a remembered item and with two in progress, the safe default is not linking.
    found = {
      items: [...(found?.items ?? []), candidate("task", 2, "doing")],
      incomplete: false,
    };
    repo.inputBox.value = "";
    await controller.generate();
    expect(mocks.pickers.at(-1)?.activeItems[0]?.action).toBe("none");
    expect(lastPrompt()).not.toContain("本次任务或 Bug 的上下文");
    expect(mocks.progressTitles.at(-1)).toBe("Generate Commit Message");
  });

  it("links a finished item or a typed ID, and cancels when the picker is dismissed", async () => {
    choose((entry) => entry.item?.id === 3);
    await controller.generate();
    expect(lastPrompt()).toContain("类型 task, ID 3");
    // An ID missing from the lists can be typed into the filter.
    mocks.onPicker = (picker) => {
      picker.change?.("bug#4321");
      picker.selectedItems = picker.items.slice(0, 1);
      picker.accept?.();
    };
    repo.inputBox.value = "";
    await controller.generate();
    expect(lastPrompt()).toContain("类型 bug, ID 4321");
    // Esc generates nothing.
    const calls = mocks.generate.mock.calls.length;
    mocks.onPicker = (picker) => picker.hidden?.();
    repo.inputBox.value = "";
    await controller.generate();
    expect(mocks.generate.mock.calls.length).toBe(calls);
    expect(repo.inputBox.value).toBe("");
  });

  it("stops asking for one repository until restored, and when there is nothing to offer", async () => {
    choose((entry) => entry.action === "never");
    await controller.generate();
    expect(lastPrompt()).not.toContain("本次任务或 Bug 的上下文");
    repo.inputBox.value = "";
    await controller.generate();
    expect(mocks.pickers).toHaveLength(1);
    await mocks.commands.get("devToolkit.commitMessage.resetWorkItemPicker")?.();
    repo.inputBox.value = "";
    await controller.generate();
    expect(mocks.pickers).toHaveLength(2);
    // ZenTao off, or asking turned off: generate without asking.
    found = undefined;
    repo.inputBox.value = "";
    await controller.generate();
    mocks.values.set("askWorkItem", false);
    found = { items: [candidate("task", 7, "doing")], incomplete: false };
    repo.inputBox.value = "";
    await controller.generate();
    expect(mocks.pickers).toHaveLength(2);
    expect(repo.inputBox.value).toBe("feat: 支持生成");
  });

  it("keeps the choice when retrying invalid output", async () => {
    mocks.generate.mockResolvedValueOnce("not a conventional title");
    mocks.warning.mockResolvedValueOnce("重新生成");
    await controller.generate();
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(2));
    expect(lastPrompt()).toContain("类型 bug, ID 8");
    expect(mocks.pickers).toHaveLength(1);
  });

  it("completes # in the commit input with the same items, narrowed by a typed kind", async () => {
    type Completion = {
      label: { label: string };
      insertText: string;
      filterText: string;
      command: { arguments: unknown[] };
    };
    const complete = async (text: string) =>
      (await mocks.completion?.provideCompletionItems(
        { lineAt: () => ({ text }) },
        { line: 0, character: text.length },
      )) as { items: Completion[]; isIncomplete: boolean } | undefined;
    const all = await complete("修复 #");
    expect(all?.items.map((item) => item.label.label)).toEqual(["bug#8", "task#7", "task#3"]);
    expect(all?.items[0]).toMatchObject({
      label: { label: "bug#8", detail: " [active]", description: "bug 8" },
      insertText: "bug#8 ",
      filterText: "#8 bug 8",
    });
    expect(all?.items[0]?.command.arguments).toEqual([{ kind: "bug", id: 8 }]);
    expect((await complete("task#"))?.items.map((item) => item.label.label)).toEqual([
      "task#7",
      "task#3",
    ]);
    expect(await complete("debug#")).toBeUndefined();
    found = { items: [], incomplete: true };
    expect((await complete("#"))?.isIncomplete).toBe(true);
  });
});

it.each([{ kind: "story", id: 1 }, { kind: "bug", id: -1 }, { kind: "task", id: "12" }, undefined])(
  "rejects invalid association before accessing Git: %j",
  async (item) => {
    await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.(item);
    expect(mocks.error).toHaveBeenCalled();
    expect(mocks.activate).not.toHaveBeenCalled();
  },
);

it("preserves the selected repository and association when retrying invalid output", async () => {
  const other = { rootUri: vscode.Uri.parse("file:///other"), inputBox: { value: "" } };
  mocks.activate.mockResolvedValue({
    enabled: true,
    getAPI: () => ({ git: { path: "git" }, repositories: [repo, other] }),
  });
  mocks.pick.mockResolvedValueOnce({ repository: other });
  mocks.generate
    .mockResolvedValueOnce("not a conventional title")
    .mockResolvedValueOnce("fix: bug#456 修复刷新");
  mocks.warning.mockResolvedValueOnce("重新生成");
  await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.({
    kind: "bug",
    id: 456,
  });
  await vi.waitFor(() => expect(other.inputBox.value).toBe("fix: bug#456 修复刷新"));
  expect(repo.inputBox.value).toBe("");
  expect(mocks.pick).toHaveBeenCalledTimes(1);
});

it.each(["not a conventional title", `feat: ${"x".repeat(69)}`, "feat: title\nbody"])(
  "rejects invalid titles when both linked prompts use built-in rules: %s",
  async (output) => {
    mocks.generate.mockResolvedValueOnce(output);
    await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.({
      kind: "task",
      id: 123,
    });
    expect(repo.inputBox.value).toBe("");
    expect(mocks.warning).toHaveBeenCalledWith(
      expect.stringContaining("内置格式"),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  },
);

it.each(["prompt", "workItemPrompt"])(
  "lets custom %s control linked output format",
  async (setting) => {
    mocks.values.set(setting, "Use the requested format; omit task# and bug# references.");
    for (const output of ["支持生成", "fix: [TASK-123] 支持生成", "自定义标题\n\n自定义正文"]) {
      repo.inputBox.value = "";
      mocks.generate.mockResolvedValueOnce(output);
      await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.({
        kind: "task",
        id: 123,
      });
      expect(repo.inputBox.value).toBe(output);
      expect(mocks.generate.mock.calls.at(-1)?.[2]).toContain("类型 task, ID 123");
    }
    expect(mocks.warning).not.toHaveBeenCalled();
  },
);

it("leaves input unchanged when linked generation overwrite is declined", async () => {
  repo.inputBox.value = "manual message";
  await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.({
    kind: "task",
    id: 123,
  });
  expect(repo.inputBox.value).toBe("manual message");
  expect(mocks.generate).not.toHaveBeenCalled();
});

it("does not generate a linked message when the feature is disabled", async () => {
  mocks.values.set("commitMessage", false);
  await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.({
    kind: "task",
    id: 123,
  });
  expect(mocks.activate).not.toHaveBeenCalled();
});

it("persists an editable prompt to user configuration and restores the default only on confirmation", async () => {
  const file = mocks.provider as vscode.FileSystemProvider;
  const uri = vscode.Uri.parse("dev-toolkit-commit-prompt:/Generate-Commit-Message.md");
  expect(Buffer.from(await file.readFile(uri)).toString()).toBe(DEFAULT_COMMIT_PROMPT);
  await file.writeFile(uri, Buffer.from("Custom English prompt"), {
    create: false,
    overwrite: true,
  });
  expect(mocks.update).toHaveBeenCalledWith(
    "prompt",
    "Custom English prompt",
    vscode.ConfigurationTarget.Global,
  );
  await expect(
    file.writeFile(uri, Buffer.from(""), { create: false, overwrite: true }),
  ).rejects.toThrow("不能为空");
  await controller.resetPrompt();
  expect(mocks.values.get("prompt")).toBe("Custom English prompt");
  mocks.warning.mockResolvedValue("恢复默认");
  mocks.documents = [{ uri, isDirty: true }];
  await controller.resetPrompt();
  expect(mocks.values.get("prompt")).toBe("Custom English prompt");
  mocks.documents = [];
  await controller.resetPrompt();
  expect(Buffer.from(await file.readFile(uri)).toString()).toBe(DEFAULT_COMMIT_PROMPT);
});
it("stores gateway keys only in SecretStorage and isolates them by normalized base URL", async () => {
  mocks.input.mockResolvedValue("new-fake-key");
  await controller.setApiKey();
  expect(mocks.secrets.get(secretName("https://gateway.example/v1/"))).toBe("new-fake-key");
  expect(mocks.secrets.get(secretName("https://another.example/v1"))).toBeUndefined();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.input.mock.calls[0]?.[0].password).toBe(true);
  await controller.clearApiKey();
  expect(mocks.secrets.get(secretName("https://gateway.example/v1"))).toBe("new-fake-key");
  mocks.warning.mockResolvedValue("删除");
  await controller.clearApiKey();
  expect(mocks.secrets.size).toBe(0);
});
it("uses the custom prompt, staged snapshot and matching key without committing", async () => {
  mocks.values.set("prompt", "custom rules");
  await controller.generate({ rootUri: repo.rootUri });
  expect(mocks.generate.mock.calls[0]?.slice(1, 4)).toEqual([
    "fake-key",
    "custom rules",
    expect.stringContaining('"stagedDiff":"staged diff"'),
  ]);
  expect(repo.inputBox.value).toBe("feat: 支持生成");
  expect(mocks.read).toHaveBeenCalledTimes(2);
});
it("reads a fresh staged snapshot on each generation without carrying the previous result", async () => {
  mocks.read.mockResolvedValue("first diff including removed file");
  await controller.generate(repo);
  mocks.warning.mockResolvedValue("生成并替换");
  mocks.read.mockResolvedValue("second smaller diff");
  mocks.generate.mockResolvedValue("fix: second result");
  await controller.generate(repo);
  expect(mocks.generate).toHaveBeenCalledTimes(2);
  const input = String(mocks.generate.mock.calls[1]?.[3]);
  expect(input).toContain("second smaller diff");
  expect(input).not.toContain("removed file");
  expect(input).not.toContain("feat: 支持生成");
  expect(repo.inputBox.value).toBe("fix: second result");
});
it("does not read repositories or send requests in untrusted workspaces", async () => {
  mocks.trusted = false;
  await expect(controller.generate()).rejects.toThrow("信任");
  expect(mocks.activate).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
});

it("generates in a remote window once installed on the remote side, and explains when it runs locally", async () => {
  mocks.remoteName = "ssh-remote";
  const extension = { extensionKind: 1 };
  Object.assign(context, { extension });
  // Running on this machine (UI host): the remote repository is out of reach.
  await expect(controller.generate(repo)).rejects.toThrow("插件在本机运行, 读不到远程仓库");
  expect(mocks.activate).not.toHaveBeenCalled();
  // Installed on the remote side (workspace host): the repository is local to it.
  extension.extensionKind = 2;
  await controller.generate(repo);
  expect(repo.inputBox.value).toBe("feat: 支持生成");
});

it.each([
  new CommitMessageTooLongError(5000),
  new CommitMessageReasoningOnlyError(),
  new RetryableCommitMessageError("最终正文为空"),
])(
  "offers a native retry for invalid model output without retrying after dismissal: %s",
  async (error) => {
    repo.inputBox.value = "existing message";
    mocks.warning.mockResolvedValue("生成并替换");
    mocks.generate.mockRejectedValueOnce(error);
    await controller.generate(repo);
    expect(mocks.warning).toHaveBeenCalledWith(
      error.message,
      "重新生成",
      "模型配置",
      "查看 API 日志",
    );
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(repo.inputBox.value).toBe("existing message");
    expect(mocks.execute).toHaveBeenLastCalledWith(
      "setContext",
      "devToolkit.commitMessage.runningRepositories",
      [],
    );
  },
);

it("retries the same repository with the latest staged content after releasing its running state", async () => {
  const other = { rootUri: vscode.Uri.parse("file:///other"), inputBox: { value: "" } };
  mocks.activate.mockResolvedValue({
    enabled: true,
    getAPI: () => ({ git: { path: "git" }, repositories: [repo, other] }),
  });
  mocks.generate.mockRejectedValueOnce(new CommitMessageTooLongError(5000));
  mocks.warning.mockImplementationOnce(async () => {
    expect(repo.inputBox.value).toBe("");
    expect(mocks.execute).toHaveBeenLastCalledWith(
      "setContext",
      "devToolkit.commitMessage.runningRepositories",
      [],
    );
    mocks.read.mockResolvedValue("latest staged diff");
    return "重新生成";
  });
  await controller.generate(repo);
  await vi.waitFor(() => expect(repo.inputBox.value).toBe("feat: 支持生成"));
  expect(mocks.generate).toHaveBeenCalledTimes(2);
  expect(mocks.generate.mock.calls[1]?.[3]).toContain("latest staged diff");
  expect(other.inputBox.value).toBe("");
  expect(mocks.pick).not.toHaveBeenCalled();
});

it.each(["模型配置", "查看 API 日志"])(
  "opens %s after an invalid response without another model call",
  async (action) => {
    mocks.generate.mockRejectedValueOnce(new RetryableCommitMessageError("最终正文为空"));
    mocks.warning.mockResolvedValueOnce(action);
    await controller.generate(repo);
    await vi.waitFor(() => {
      if (action === "模型配置") expect(panelOpen).toHaveBeenCalled();
      else expect(mocks.execute).toHaveBeenLastCalledWith("devToolkit.showModelApiLog");
    });
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(repo.inputBox.value).toBe("");
  },
);

it("does not revive generation after disposal while a retry notification is open", async () => {
  mocks.generate.mockRejectedValueOnce(new CommitMessageTooLongError(5000));
  mocks.warning.mockImplementationOnce(async () => {
    controller.dispose();
    return "重新生成";
  });
  await controller.generate(repo);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mocks.generate).toHaveBeenCalledTimes(1);
});

// VSCode notifications resolve only when closed; the detail button stays loading until the
// command returns, so the command must not wait for them.
it("returns while the no-staged-changes or retry notification is still open", async () => {
  const open = () => new Promise<undefined>(() => undefined);
  mocks.error.mockImplementation(open);
  mocks.warning.mockImplementation(open);
  mocks.read.mockRejectedValueOnce(new Error("没有已暂存的改动, 请先暂存 (git add) 要提交的文件"));
  const item = { kind: "bug", id: 456 };
  await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.(item);
  expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining("没有已暂存的改动"));
  expect(mocks.generate).not.toHaveBeenCalled();
  mocks.generate.mockResolvedValueOnce("not a conventional title");
  await mocks.commands.get("devToolkit.commitMessage.generateForWorkItem")?.(item);
  expect(mocks.warning).toHaveBeenCalledWith(
    expect.stringContaining("内置格式"),
    "重新生成",
    "模型配置",
    "查看 API 日志",
  );
  expect(repo.inputBox.value).toBe("");
});

it("accepts fresh Git API wrappers for the same repository URI", async () => {
  mocks.activate.mockResolvedValue({
    enabled: true,
    getAPI: () => ({
      git: { path: "git" },
      get repositories() {
        return [{ rootUri: vscode.Uri.parse(repo.rootUri.toString()), inputBox: repo.inputBox }];
      },
    }),
  });
  await controller.generate(repo);
  expect(repo.inputBox.value).toBe("feat: 支持生成");
});

it("rejects multi-candidate built-in output while preserving custom prompt compatibility", async () => {
  const multiple = "feat: first candidate\nfix: second candidate";
  mocks.generate.mockResolvedValue(multiple);
  await controller.generate(repo);
  expect(repo.inputBox.value).toBe("");
  expect(mocks.warning).toHaveBeenCalledWith(
    expect.stringContaining("单条提交标题"),
    "重新生成",
    "模型配置",
    "查看 API 日志",
  );
  mocks.values.set("prompt", "Return a title and body");
  await controller.generate(repo);
  expect(repo.inputBox.value).toBe(multiple);
});

it("still detects staged changes in summarized lockfile contents before filling the input", async () => {
  const source = "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-a\n+b\n";
  const diff =
    source +
    "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -0,0 +1,3000 @@\n" +
    "+dependency version\n".repeat(3000);
  mocks.read.mockResolvedValueOnce(diff).mockResolvedValueOnce(`${diff}+changed\n`);
  await expect(controller.generate(repo)).rejects.toThrow("暂存内容在生成期间发生变化");
  expect(repo.inputBox.value).toBe("");
  expect(mocks.generate.mock.calls[0]?.[3]).toContain("Lockfile details omitted");
  expect(mocks.generate.mock.calls[0]?.[3]).not.toContain("dependency version");
});

it("preserves the input if the repository is removed during generation", async () => {
  const repositories = [repo];
  mocks.activate.mockResolvedValue({
    enabled: true,
    getAPI: () => ({ git: { path: "git" }, repositories }),
  });
  mocks.generate.mockImplementation(async () => {
    repositories.splice(0);
    return "feat: stale result";
  });
  await expect(controller.generate(repo)).rejects.toThrow("仓库状态已变化");
  expect(repo.inputBox.value).toBe("");
});

it("switches the running repository action and stops only that repository without writing late results", async () => {
  const other = { rootUri: vscode.Uri.parse("file:///other"), inputBox: { value: "" } };
  mocks.activate.mockResolvedValue({
    enabled: true,
    getAPI: () => ({ git: { path: "git" }, repositories: [repo, other] }),
  });
  const finishes: Array<(value: string) => void> = [];
  mocks.generate.mockImplementation(() => new Promise<string>((resolve) => finishes.push(resolve)));
  const first = controller.generate(repo);
  await vi.waitFor(() => expect(finishes).toHaveLength(1));
  const second = controller.generate(other);
  await vi.waitFor(() => expect(finishes).toHaveLength(2));
  expect(mocks.execute).toHaveBeenLastCalledWith(
    "setContext",
    "devToolkit.commitMessage.runningRepositories",
    ["file:///repo", "file:///other"],
  );
  await mocks.commands.get("devToolkit.commitMessage.stop")?.(repo);
  expect((mocks.generate.mock.calls[0]?.[4] as AbortSignal | undefined)?.aborted).toBe(true);
  expect((mocks.generate.mock.calls[1]?.[4] as AbortSignal | undefined)?.aborted).toBe(false);
  finishes[0]?.("late result");
  await first;
  expect(repo.inputBox.value).toBe("");
  expect(mocks.execute).toHaveBeenLastCalledWith(
    "setContext",
    "devToolkit.commitMessage.runningRepositories",
    ["file:///other"],
  );
  finishes[1]?.("feat: other");
  await second;
  expect(other.inputBox.value).toBe("feat: other");
  expect(mocks.execute).toHaveBeenLastCalledWith(
    "setContext",
    "devToolkit.commitMessage.runningRepositories",
    [],
  );
});

it("restores the generate action after a gateway failure", async () => {
  mocks.generate.mockRejectedValueOnce(new Error("gateway failed"));
  await expect(controller.generate(repo)).rejects.toThrow("gateway failed");
  expect(mocks.execute).toHaveBeenLastCalledWith(
    "setContext",
    "devToolkit.commitMessage.runningRepositories",
    [],
  );
});
it("rejects an unknown SCM context even with a single repository", async () => {
  await expect(controller.generate({ unexpected: true })).rejects.toThrow("找不到");
  expect(mocks.read).not.toHaveBeenCalled();
});
it("deduplicates generation and cancels stale results after configuration changes", async () => {
  let finish: ((message: string) => void) | undefined;
  mocks.generate.mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const pending = controller.generate();
  await vi.waitFor(() => expect(finish).toBeDefined());
  await controller.generate();
  expect(mocks.generate).toHaveBeenCalledTimes(1);
  mocks.configChange?.({ affectsConfiguration: () => true });
  finish?.("obsolete");
  await pending;
  expect(repo.inputBox.value).toBe("");
});
it("preserves text changed while gateway setup or replacement confirmation is open", async () => {
  repo.inputBox.value = "original";
  mocks.warning.mockImplementation(async () => {
    repo.inputBox.value = "new user text";
    return "生成并替换";
  });
  await expect(controller.generate()).rejects.toThrow("输入框已被修改");
  expect(mocks.generate).not.toHaveBeenCalled();
});
it("opens settings for an unconfigured gateway without a network request", async () => {
  repo.inputBox.value = "Existing manual message";
  mocks.values.delete("baseUrl");
  await controller.generate();
  expect(panelOpen).toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.warning).not.toHaveBeenCalled();
});

it("hides no state by deleting it and blocks generation when the feature is disabled", async () => {
  mocks.values.set("commitMessage", false);
  await mocks.commands.get("devToolkit.commitMessage.generate")?.();
  await controller.generate();
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.secrets.get(secretName("https://gateway.example/v1"))).toBe("fake-key");
  mocks.values.set("commitMessage", true);
  await controller.generate();
  expect(repo.inputBox.value).toBe("feat: 支持生成");
});

it("cancels a pending generation when Commit Message is switched off", async () => {
  let finish: ((message: string) => void) | undefined;
  mocks.generate.mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const pending = controller.generate();
  await vi.waitFor(() => expect(finish).toBeDefined());
  mocks.values.set("commitMessage", false);
  mocks.configChange?.({
    affectsConfiguration: (key) => key === "devToolkit.features.commitMessage",
  });
  finish?.("stale");
  await pending;
  expect(repo.inputBox.value).toBe("");
});

it("opens settings instead of generating when a gateway key is missing", async () => {
  mocks.secrets.clear();
  mocks.input.mockImplementation(async () => {
    mocks.values.set("baseUrl", "https://changed.example/v1");
    return "fake-key-for-old-gateway";
  });
  await controller.generate();
  expect(panelOpen).toHaveBeenCalled();
  expect(mocks.input).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(repo.inputBox.value).toBe("");
});
