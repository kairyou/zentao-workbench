import { resolve } from "node:path";
import type { AgentHandoffContent } from "@zentao-workbench/workbench/view-model";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { orcaAgentHandoff, TARGET_TTL_MS } from "./agent-handoff";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  execFile: Object.assign(() => {}, { [Symbol.for("nodejs.util.promisify.custom")]: execute }),
}));
vi.mock("./orca-cli", () => ({ bundledOrcaCli: () => "orca-test" }));

const content: AgentHandoffContent = {
  kind: "bug",
  id: 42,
  token: "content",
  title: "Login",
  text: "Full detail with ![image](/cache/original.png)",
  imageCount: 1,
  missingImages: 0,
};
const row = {
  orcaSessionId: "chat-a",
  kind: "chat",
  worktreeId: "workspace-a",
  hostId: "local",
  title: "Fix Login",
  agent: "codex",
  state: "working",
};
let workspace: string;
let workspacePath: string | undefined;
let workspaceKind: string | undefined;
let rows: (typeof row)[];
let remote: boolean;
beforeEach(() => {
  workspace = "workspace-a";
  workspacePath = undefined;
  workspaceKind = undefined;
  rows = [
    row,
    { ...row, kind: "terminal", orcaSessionId: "terminal-a" },
    { ...row, worktreeId: "workspace-b", orcaSessionId: "chat-b" },
  ];
  remote = false;
  execute.mockReset().mockImplementation(async (_command, args) => ({
    stdout: args.includes("--help")
      ? "Usage: orca agent send <id> <text>"
      : JSON.stringify({
          ok: true,
          result: args[1] === "list" ? { agents: rows } : { accepted: true },
        }),
  }));
});
afterEach(() => vi.restoreAllMocks());
function setup() {
  const consume = vi.fn(() => content);
  const host = orcaAgentHandoff(
    {
      call: async (method) =>
        method === "workspace.readContext"
          ? { workspaceId: workspace }
          : {
              workspaces: [
                {
                  id: workspace,
                  kind: workspaceKind,
                  path: workspacePath,
                  hostId: remote ? "ssh" : "local",
                },
              ],
            },
    },
    consume,
  );
  return { host, consume };
}

it("lists only chats in the captured local workspace and sends a one-use prepared payload", async () => {
  const { host, consume } = setup();
  expect(await host.available()).toBe(true);
  const [target, other] = await host.list();
  expect(other).toBeUndefined();
  if (!target) throw new Error("Missing target");
  expect(target.label).toContain("Fix Login");
  expect(consume).not.toHaveBeenCalled();
  await host.send(target.id, "backend-content-token");
  expect(consume).toHaveBeenCalledExactlyOnceWith("backend-content-token");
  expect(execute).toHaveBeenLastCalledWith(
    "orca-test",
    [
      "agent",
      "send",
      "orca_session_id:chat-a",
      "--text",
      content.text,
      "--environment",
      "local",
      "--json",
    ],
    expect.objectContaining({ windowsHide: true, timeout: 15_000 }),
  );
  await expect(host.send(target.id, "backend-content-token")).rejects.toThrow("已失效");
  expect(
    execute.mock.calls.filter(([, args]) => args[1] === "send" && !args.includes("--help")),
  ).toHaveLength(1);
});

it.each([
  {
    selector: "identity:wt2:local:fixture",
    path: "D:\\dev\\repo",
    canonicalWorktreeId: "repo-1::D:/dev/repo",
    expectedArg: "identity:wt2:local:fixture",
  },
  {
    selector: "folder:fixture",
    path: undefined,
    canonicalWorktreeId: "folder:fixture",
    expectedArg: "folder:fixture",
  },
  {
    selector: "id:repo-1::D:\\dev\\repo",
    path: undefined,
    canonicalWorktreeId: "repo-1::D:/dev/repo",
    expectedArg: "id:repo-1::D:\\dev\\repo",
  },
  {
    selector: "repo-1::D:\\dev\\repo",
    path: undefined,
    canonicalWorktreeId: "repo-1::D:/dev/repo",
    expectedArg: "id:repo-1::D:\\dev\\repo",
  },
])(
  "matches canonical worktreeId and sends for selector $selector",
  async ({ selector, path, canonicalWorktreeId, expectedArg }) => {
    workspace = selector;
    workspacePath = path;
    rows = [
      { ...row, worktreeId: canonicalWorktreeId },
      { ...row, worktreeId: "repo-2::D:/dev/other", orcaSessionId: "chat-other" },
    ];
    const { host } = setup();
    const listed = await host.list();
    expect(listed).toHaveLength(1);
    expect(execute).toHaveBeenCalledWith(
      "orca-test",
      ["agent", "list", "--worktree", expectedArg, "--environment", "local", "--json"],
      expect.any(Object),
    );
    await host.send(listed[0]?.id ?? "", "content");
    expect(execute).toHaveBeenLastCalledWith(
      "orca-test",
      [
        "agent",
        "send",
        "orca_session_id:chat-a",
        "--text",
        content.text,
        "--environment",
        "local",
        "--json",
      ],
      expect.any(Object),
    );
  },
);

function listFailure(code: string) {
  return Object.assign(new Error("Command failed: private-path"), {
    code: 1,
    stdout: JSON.stringify({ ok: false, error: { code, message: "private-data" } }),
    stderr: "",
  });
}

it("recovers a missing identity by exact local path and revalidates the chat before sending", async () => {
  workspace = "identity:wt2:local:fixture";
  workspacePath = resolve("repo with spaces");
  const worktreeId = `repo-1::${workspacePath.replaceAll("\\", "/")}`;
  rows = [
    { ...row, worktreeId },
    { ...row, worktreeId, hostId: "ssh", orcaSessionId: "remote" },
    { ...row, worktreeId: `${worktreeId}-other`, orcaSessionId: "other" },
    { ...row, worktreeId: "unverified", orcaSessionId: "unknown" },
  ];
  const { host, consume } = setup();
  execute.mockRejectedValueOnce(listFailure("selector_not_found"));
  const listed = await host.list();
  expect(listed).toHaveLength(1);
  expect(listed[0]?.label).toContain("进行中, 将排队");
  expect(consume).not.toHaveBeenCalled();
  execute.mockRejectedValueOnce(listFailure("selector_not_found"));
  await host.send(listed[0]?.id ?? "", "prepared");
  const selectors = execute.mock.calls
    .filter(([, args]) => args[1] === "list")
    .map(([, args]) => args[3]);
  expect(selectors).toEqual([
    workspace,
    `path:${workspacePath}`,
    workspace,
    `path:${workspacePath}`,
  ]);
  expect(consume).toHaveBeenCalledExactlyOnceWith("prepared");
  expect(execute.mock.calls.at(-1)?.[1][2]).toBe("orca_session_id:chat-a");
});

it.each(["mismatch", "ambiguous", "moved", "replaced"])(
  "refuses to send after a workspace or recipient change: %s",
  async (change) => {
    workspace = "identity:wt2:local:fixture";
    workspacePath = resolve("repo");
    rows = [{ ...row, worktreeId: `repo-1::${workspacePath}` }];
    const { host, consume } = setup();
    const [target] = await host.list();
    if (change === "mismatch") rows = [{ ...row, worktreeId: "unverified" }];
    if (change === "ambiguous") rows.push({ ...row, worktreeId: `repo-2::${workspacePath}` });
    if (change === "moved") workspacePath = resolve("elsewhere");
    if (change === "replaced") rows = [{ ...row, worktreeId: `repo-2::${workspacePath}` }];
    execute.mockRejectedValueOnce(listFailure("selector_not_found"));
    await expect(host.send(target?.id ?? "", "prepared")).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
    expect(execute.mock.calls.every(([, args]) => args[1] === "list")).toBe(true);
  },
);

it("reports both selector failures without exposing the command or raw diagnostics", async () => {
  workspacePath = resolve("repo");
  execute.mockRejectedValueOnce(listFailure("selector_not_found"));
  execute.mockResolvedValueOnce({ stdout: listFailure("runtime_unavailable").stdout });
  const failure = setup().host.list();
  await expect(failure).rejects.toThrow(
    /无法连接 Orca.*\n.*selector_not_found.*runtime_unavailable/,
  );
  await expect(failure).rejects.not.toThrow(/private|Command failed/);
  expect(execute).toHaveBeenCalledTimes(2);
});

it.each([
  [listFailure("runtime_access_denied"), resolve("repo"), "runtime_access_denied"],
  [listFailure("selector_not_found"), "relative", "selector_not_found"],
  [Object.assign(new Error("private"), { killed: true }), resolve("repo"), "timeout"],
] as const)("does not broaden the query on an unsafe retry (%s)", async (error, path, code) => {
  workspacePath = path;
  execute.mockRejectedValueOnce(error);
  await expect(setup().host.list()).rejects.toThrow(code);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("reports when only terminal sessions exist in the workspace", async () => {
  rows = [{ ...row, kind: "terminal", orcaSessionId: "terminal-a" }];
  const { host } = setup();
  await expect(host.list()).rejects.toThrow("仅检测到终端 CLI 会话");
});

it("reports when a chat session is not initialized yet", async () => {
  rows = [{ ...row, orcaSessionId: null as unknown as string }];
  const { host } = setup();
  await expect(host.list()).rejects.toThrow("Chat 会话尚未就绪");
});

it.each(["workspace", "closed", "remote", "expired"])(
  "does not send to a %s destination",
  async (change) => {
    const { host, consume } = setup();
    const [target] = await host.list();
    if (!target) throw new Error("Missing target");
    if (change === "workspace") workspace = "workspace-b";
    if (change === "closed") rows = [];
    if (change === "remote") remote = true;
    if (change === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.now() + TARGET_TTL_MS + 1);
    await expect(host.send(target.id, "content")).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
    expect(execute.mock.calls.some(([, args]) => args[1] === "send")).toBe(false);
  },
);

it("reports specific reasons in checkCurrent and refreshes TTL while valid", async () => {
  const { host } = setup();
  const baseNow = Date.now();
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
  const [target] = await host.list();
  if (!target) throw new Error("Missing target");

  // Checking before expiry refreshes TTL so slow image preparation does not time out.
  nowSpy.mockReturnValue(baseNow + TARGET_TTL_MS - 1_000);
  expect(await host.checkCurrent(target.id)).toEqual({ ok: true });
  nowSpy.mockReturnValue(baseNow + TARGET_TTL_MS + 5_000);
  expect(await host.checkCurrent(target.id)).toEqual({ ok: true });

  // After switching workspace, report workspace change explicitly.
  workspace = "workspace-b";
  expect(await host.checkCurrent(target.id)).toEqual({
    ok: false,
    reason: "当前 Orca 工作区已切换, 请重新选择会话",
  });

  // After expiry, report expiration explicitly.
  workspace = "workspace-a";
  nowSpy.mockReturnValue(baseNow + TARGET_TTL_MS * 3);
  expect(await host.checkCurrent(target.id)).toEqual({
    ok: false,
    reason: "目标会话列表已过期, 请重新读取会话",
  });
});

it("reports an ambiguous send once without retrying or using terminal input", async () => {
  const { host } = setup();
  const [target] = await host.list();
  if (!target) throw new Error("Missing target");
  // The first request revalidates the recipient; only the send is made ambiguous.
  execute.mockReset().mockImplementation(async (_command, args) => {
    if (args[1] === "send") throw new Error("CLI lost response");
    return { stdout: JSON.stringify({ ok: true, result: { agents: rows } }) };
  });
  await expect(host.send(target.id, "content")).rejects.toThrow("结果未能确认");
  expect(execute.mock.calls.filter(([, args]) => args[1] === "send")).toHaveLength(1);
  expect(execute.mock.calls.some(([, args]) => args[0] === "terminal")).toBe(false);
});

it("does not advertise a missing CLI capability", async () => {
  execute.mockRejectedValue(new Error("Unknown subcommand"));
  const { host } = setup();
  expect(await host.available()).toBe(false);
});
