import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: true,
  info: vi.fn(),
  update: vi.fn(async () => undefined),
}));
vi.mock("vscode", () => ({
  ConfigurationTarget: { Global: 1 },
  extensions: { getExtension: () => undefined },
  window: {
    showInformationMessage: mocks.info,
    showErrorMessage: vi.fn(),
  },
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, fallback: unknown) => (mocks.enabled ? fallback : false),
      update: mocks.update,
    }),
  },
}));

import { bugsFromCommitTitle, ResolveAfterCommit } from "./ResolveAfterCommit";

describe("bugsFromCommitTitle", () => {
  it.each([
    ["fix: bug#34216 修复登录超时", [34216]],
    ["fix(web): BUG#7 空指针\n\n关联 task#9", [7]],
    ["feat: task#12 支持导出", []],
    ["fix: bug#34768 bug#34769 BUG#34768 task#3 一起修", [34768, 34769]],
    ["fix: debug#3 日志", []],
    ["chore: 整理\n\nbug#5 只在正文里", []],
  ])("%s", (message, id) => {
    expect(bugsFromCommitTitle(message)).toEqual(id);
  });
});

describe("ResolveAfterCommit", () => {
  const source = {
    unresolvedBug: vi.fn(
      async (_id: number) => ({ title: "登录超时" }) as { title: string } | undefined,
    ),
    showBug: vi.fn(async () => undefined),
    openResolveForm: vi.fn(async () => undefined),
  };
  const repository = (message: string, branch = "special/T03-server-rewrite") => ({
    state: { HEAD: { name: branch } },
    getCommit: async () => ({ hash: "6cfa5423abcdef", message }),
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enabled = true;
  });

  it("asks again after a closed offer and never stacks a second one for the same Bug", async () => {
    const watcher = new ResolveAfterCommit(source);
    mocks.info.mockResolvedValueOnce(undefined);
    await watcher.committed(repository("fix: bug#34216 修复登录超时\n\n细节"));
    expect(mocks.info).toHaveBeenCalledWith(
      "提交已关联 bug#34216 登录超时, 要标记解决吗?",
      "标记解决",
      "查看详情",
      "不再提示",
    );
    expect(source.openResolveForm).not.toHaveBeenCalled();
    let choose: (choice: string) => void = () => undefined;
    mocks.info.mockReturnValueOnce(new Promise((resolve) => (choose = resolve)));
    const offer = watcher.committed(repository("fix: bug#34216 处理边界"));
    await vi.waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(2));
    await watcher.committed({
      state: { HEAD: { name: "fix/latest" } },
      getCommit: async () => ({ hash: "9abcdef0123", message: "fix: bug#34216 补充测试" }),
    });
    expect(mocks.info).toHaveBeenCalledTimes(2);
    choose("标记解决");
    await offer;
    // The form names the newest commit, the one the user just made.
    expect(source.openResolveForm).toHaveBeenCalledWith(34216, "提交 9abcdef, 分支 fix/latest.");
  });

  it("asks again once an unanswered toast has hidden into the notification center", async () => {
    const watcher = new ResolveAfterCommit(source);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    let answerHidden: (choice: string | undefined) => void = () => undefined;
    mocks.info.mockReturnValueOnce(new Promise((resolve) => (answerHidden = resolve)));
    const hidden = watcher.committed(repository("fix: bug#34277 按任务统计进度"));
    await vi.waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(1));
    now.mockReturnValue(1_016_000);
    let answerFresh: (choice: string | undefined) => void = () => undefined;
    mocks.info.mockReturnValueOnce(new Promise((resolve) => (answerFresh = resolve)));
    const fresh = watcher.committed({
      getCommit: async () => ({ hash: "9abcdef0123", message: "fix: bug#34277 补充测试" }),
    });
    await vi.waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(2));
    answerHidden(undefined);
    await hidden;
    answerFresh("标记解决");
    await fresh;
    expect(source.openResolveForm).toHaveBeenCalledWith(34277, "提交 9abcdef.");
    now.mockRestore();
  });

  it("stays quiet for a resolved or unassigned Bug, a task, or when turned off", async () => {
    const watcher = new ResolveAfterCommit(source);
    source.unresolvedBug.mockResolvedValueOnce(undefined);
    await watcher.committed(repository("fix: bug#1 已解决的"));
    await watcher.committed(repository("feat: task#2 任务"));
    mocks.enabled = false;
    await watcher.committed(repository("fix: bug#3 关闭了提示"));
    expect(mocks.info).not.toHaveBeenCalled();
    expect(source.unresolvedBug).toHaveBeenCalledTimes(1);
  });

  it("filters a multi-Bug title to the existing single-Bug offer", async () => {
    const watcher = new ResolveAfterCommit(source);
    source.unresolvedBug.mockResolvedValueOnce(undefined);
    mocks.info.mockResolvedValueOnce("查看详情");
    await watcher.committed(repository("fix: bug#34768 bug#34769 修复安装包"));
    expect(mocks.info).toHaveBeenCalledExactlyOnceWith(
      "提交已关联 bug#34769 登录超时, 要标记解决吗?",
      "标记解决",
      "查看详情",
      "不再提示",
    );
    expect(source.showBug).toHaveBeenCalledExactlyOnceWith(34769);
  });

  it.each([34768, 34769])("opens Bug %d directly from the notification", async (id) => {
    const watcher = new ResolveAfterCommit(source);
    const title = "fix: bug#34768 bug#34769 修复安装包";
    mocks.info.mockResolvedValueOnce(`bug#${id}`);
    await watcher.committed(repository(title));
    expect(mocks.info).toHaveBeenCalledExactlyOnceWith(
      "本次提交关联 2 个待解决 Bug",
      "bug#34768",
      "bug#34769",
      "不再提示",
    );
    expect(source.openResolveForm).toHaveBeenCalledExactlyOnceWith(
      id,
      "提交 6cfa542, 分支 special/T03-server-rewrite.",
    );
  });

  it("uses the checked-out branch at commit time when the user switches branches before answering", async () => {
    const watcher = new ResolveAfterCommit(source);
    const repo = repository("fix: bug#34277 更新统计");
    mocks.info.mockImplementationOnce(async () => {
      repo.state.HEAD.name = "main";
      return "标记解决";
    });
    await watcher.committed(repo);
    expect(source.openResolveForm).toHaveBeenCalledExactlyOnceWith(
      34277,
      "提交 6cfa542, 分支 special/T03-server-rewrite.",
    );
  });

  it("checks the Bug again when its notification button is clicked", async () => {
    const watcher = new ResolveAfterCommit(source);
    mocks.info.mockImplementationOnce(async () => {
      source.unresolvedBug.mockResolvedValueOnce(undefined);
      return "bug#34768";
    });
    await watcher.committed(repository("fix: bug#34768 bug#34769 修复安装包"));
    expect(source.openResolveForm).not.toHaveBeenCalled();
    expect(mocks.info).toHaveBeenLastCalledWith("bug#34768 已不在待处理范围内");
  });

  it.each([3, 10])(
    "passes all %d Bug actions to one native notification in title order",
    async (count) => {
      const watcher = new ResolveAfterCommit(source);
      const ids = Array.from({ length: count }, (_, index) => 34770 - index);
      const actions = ids.map((id) => `bug#${id}`);
      const title = `fix: ${actions.join(" ")} 修复安装包`;
      mocks.info.mockResolvedValueOnce(actions.at(-1));
      await watcher.committed(repository(title));
      expect(mocks.info).toHaveBeenCalledExactlyOnceWith(
        `本次提交关联 ${count} 个待解决 Bug`,
        ...actions,
        "不再提示",
      );
      expect(source.openResolveForm).toHaveBeenCalledExactlyOnceWith(
        ids.at(-1),
        "提交 6cfa542, 分支 special/T03-server-rewrite.",
      );
    },
  );

  it("dismissing writes nothing, and 不再提示 turns the setting off", async () => {
    const watcher = new ResolveAfterCommit(source);
    mocks.info.mockResolvedValueOnce(undefined);
    await watcher.committed(repository("fix: bug#4 忽略"));
    mocks.info.mockResolvedValueOnce("不再提示");
    await watcher.committed(repository("fix: bug#5 不再提示"));
    expect(source.openResolveForm).not.toHaveBeenCalled();
    expect(source.showBug).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith("offerResolveBug", false, 1);
  });
});
