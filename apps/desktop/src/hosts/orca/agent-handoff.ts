import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { AgentHandoffContent } from "@zentao-workbench/workbench/view-model";
import { z } from "zod";
import { bundledOrcaCli } from "./orca-cli";

const execute = promisify(execFile);
const contextSchema = z.object({ workspaceId: z.string().optional() }).nullable();
const workspacesSchema = z.object({
  workspaces: z.array(
    z.object({
      id: z.string(),
      kind: z.string().optional(),
      path: z.string().optional(),
      hostId: z.string().nullable(),
    }),
  ),
});

interface LocalWorkspace {
  id: string;
  kind?: string;
  path?: string;
}

function normalizeWorktreePart(value: string): string {
  const slashes = value
    .replace(/\\/g, "/")
    .replace(/\/+$/, (_match, offset: number) =>
      offset === 0 || (offset === 2 && value[1] === ":") ? "/" : "",
    );
  return process.platform === "win32" ? slashes.toLowerCase() : slashes;
}

function worktreeSelector(workspace: LocalWorkspace): string {
  if (/^(identity:|folder:|id:)/.test(workspace.id)) return workspace.id;
  if (workspace.kind === "folder") return `folder:${workspace.id}`;
  return `id:${workspace.id}`;
}

function sameWorkspace(a: LocalWorkspace, b: LocalWorkspace): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    normalizeWorktreePart(a.path ?? "") === normalizeWorktreePart(b.path ?? "")
  );
}

function matchesWorkspace(rowWorktreeId: string, workspace: LocalWorkspace): boolean {
  if (!rowWorktreeId) return false;
  if (workspace.id.startsWith("identity:")) {
    if (rowWorktreeId === workspace.id) return true;
    const separator = rowWorktreeId.indexOf("::");
    return (
      separator > 0 &&
      !!workspace.path &&
      normalizeWorktreePart(rowWorktreeId.slice(separator + 2)) ===
        normalizeWorktreePart(workspace.path)
    );
  }
  const expected =
    workspace.kind === "folder" && !workspace.id.startsWith("folder:")
      ? `folder:${workspace.id}`
      : workspace.id.replace(/^id:/, "");
  return normalizeWorktreePart(rowWorktreeId) === normalizeWorktreePart(expected);
}
const agentsSchema = z.object({
  ok: z.literal(true),
  result: z.object({
    agents: z.array(
      z.object({
        orcaSessionId: z.string().nullable(),
        kind: z.string(),
        worktreeId: z.string(),
        hostId: z.string().nullable(),
        title: z.string(),
        agent: z.string(),
        state: z.string(),
      }),
    ),
  }),
});

export const TARGET_TTL_MS = 10 * 60_000;

function cliJson(output: unknown): unknown {
  if (typeof output !== "string") return;
  try {
    return JSON.parse(output);
  } catch {
    return undefined;
  }
}

// CLI output may contain paths, prompts and chat replies. Only expose machine codes.
const cliFailure = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/) }),
});

function listErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "cli_failed";
  for (const output of ["stdout" in error && error.stdout, "stderr" in error && error.stderr]) {
    const reply = cliFailure.safeParse(cliJson(output));
    if (reply.success) return reply.data.error.code;
  }
  const code = "code" in error ? error.code : undefined;
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return code;
  if ("killed" in error && error.killed) return "timeout";
  if (typeof code === "number") return `exit_${code}`;
  return typeof code === "string" && /^[A-Z_]{2,48}$/.test(code) ? code : "cli_failed";
}

const listErrors = new Map([
  ["selector_not_found", "Orca 找不到当前工作区, 请重新打开该工作区后重试"],
  ["selector_ambiguous", "多个工作区匹配, 请确认当前工作区或使用复制给 Agent"],
  ["runtime_unavailable", "暂时无法连接 Orca, 请稍后重试"],
  ["runtime_access_denied", "Orca 拒绝了会话查询, 请检查本机访问权限"],
  ["timeout", "读取 Orca 会话超时, 请稍后重试"],
  ["ENOENT", "未找到 Orca 命令行工具, 请检查 Orca 安装"],
  ["ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "Orca 会话列表过大, 请使用复制给 Agent"],
  ["invalid_response", "无法识别 Orca 返回的会话列表, 请检查 Orca 版本"],
  ["workspace_mismatch", "无法核对会话所属的工作区, 请重新打开当前工作区后重试"],
]);

function listError(code: string, fallback: boolean): Error {
  const reason = listErrors.get(code) ?? "无法读取 Orca 会话, 请重试或使用复制给 Agent";
  const lookup = !fallback
    ? "ID"
    : code === "selector_not_found"
      ? "ID 和路径"
      : "ID: selector_not_found, 路径";
  return new Error(`${reason}\nagent list (${lookup}: ${code})`);
}

export function orcaAgentHandoff(
  host: { call(method: string, input: object): Promise<unknown> },
  consume: (token: string) => AgentHandoffContent,
) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Do not inherit a chat caller's identity or a paired-host override in the worker.
  delete env.ORCA_SESSION_ID;
  delete env.ORCA_TERMINAL_HANDLE;
  delete env.ORCA_ENVIRONMENT;
  delete env.ORCA_PAIRING_CODE;
  const cli = (args: string[]) =>
    execute(bundledOrcaCli(), args, {
      env,
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  let available: Promise<boolean> | undefined;
  const targets = new Map<
    string,
    { session: string; workspace: LocalWorkspace; worktreeId: string; expires: number }
  >();
  const workspace = async (): Promise<LocalWorkspace> => {
    const context = contextSchema.parse(await host.call("workspace.readContext", {}));
    if (!context?.workspaceId) throw new Error("请先打开一个 Orca 工作区");
    const { workspaces } = workspacesSchema.parse(await host.call("workspace.list", {}));
    const item = workspaces.find((entry) => entry.id === context.workspaceId);
    if (!item) throw new Error("当前 Orca 工作区已不可用, 请重新打开工作区后重试");
    if (item.hostId && item.hostId !== "local")
      throw new Error("当前工作区不在本机, 请使用复制或导出给远程 Agent");
    return { id: item.id, kind: item.kind, path: item.path };
  };
  const readAgents = async (selector: string) => {
    let reply: unknown;
    try {
      const { stdout } = await cli([
        "agent",
        "list",
        "--worktree",
        selector,
        "--environment",
        "local",
        "--json",
      ]);
      reply = cliJson(stdout);
    } catch (error) {
      return listErrorCode(error);
    }
    const result = agentsSchema.safeParse(reply);
    if (result.success) return result.data.result.agents;
    return cliFailure.safeParse(reply).data?.error.code ?? "invalid_response";
  };
  const agents = async (captured: LocalWorkspace) => {
    let rows = await readAgents(worktreeSelector(captured));
    let fallback = false;
    if (rows === "selector_not_found" && captured.path && isAbsolute(captured.path)) {
      // Never fall back to the active workspace or to an unscoped list.
      if (!sameWorkspace(await workspace(), captured)) throw new Error("工作区已变化, 请重新选择");
      fallback = true;
      rows = await readAgents(`path:${captured.path}`);
    }
    if (typeof rows === "string") throw listError(rows, fallback);
    const local = rows.filter(
      (row) =>
        (!row.hostId || row.hostId === "local") && matchesWorkspace(row.worktreeId, captured),
    );
    if (rows.length && !local.length) throw listError("workspace_mismatch", fallback);
    if (new Set(local.map((row) => normalizeWorktreePart(row.worktreeId))).size > 1)
      throw listError("selector_ambiguous", fallback);
    return local;
  };
  const checkCurrent = async (
    id: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const target = targets.get(id);
    if (!target) return { ok: false, reason: "目标会话列表已失效, 请重新读取会话" };
    if (target.expires <= Date.now())
      return { ok: false, reason: "目标会话列表已过期, 请重新读取会话" };
    let active: LocalWorkspace;
    try {
      active = await workspace();
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : "无法读取当前工作区, 请重新读取会话",
      };
    }
    if (!sameWorkspace(active, target.workspace))
      return { ok: false, reason: "当前 Orca 工作区已切换, 请重新选择会话" };
    target.expires = Date.now() + TARGET_TTL_MS;
    return { ok: true };
  };
  const current = async (id: string) => (await checkCurrent(id)).ok;
  return {
    available() {
      available ??= cli(["agent", "send", "--help"]).then(
        ({ stdout }) => /Usage:.*agent send/.test(stdout),
        () => false,
      );
      return available;
    },
    current,
    checkCurrent,
    async list() {
      const currentWorkspace = await workspace();
      const localRows = await agents(currentWorkspace);
      if (!sameWorkspace(await workspace(), currentWorkspace))
        throw new Error("工作区已变化, 请重新选择");
      for (const [key, value] of targets) if (value.expires <= Date.now()) targets.delete(key);
      for (const key of [...targets.keys()].slice(0, Math.max(0, targets.size - 200)))
        targets.delete(key);
      const chatRows = localRows.filter(
        (row) =>
          row.kind === "chat" &&
          row.orcaSessionId &&
          /^[A-Za-z0-9][\w.-]*$/.test(row.orcaSessionId),
      );
      if (!chatRows.length) {
        if (localRows.some((row) => row.kind === "chat"))
          throw new Error(
            "当前工作区的 Chat 会话尚未就绪, 请先在会话中发送一条消息或使用复制给 Agent",
          );
        if (localRows.some((row) => row.kind === "terminal"))
          throw new Error(
            "当前工作区仅检测到终端 CLI 会话, Orca 暂只支持直发 Chat 会话. 请打开 Chat 会话, 或使用复制给 Agent",
          );
        return [];
      }
      return chatRows.flatMap((row) => {
        if (!row.orcaSessionId) return [];
        const token = randomUUID();
        targets.set(token, {
          session: row.orcaSessionId,
          workspace: currentWorkspace,
          worktreeId: row.worktreeId,
          expires: Date.now() + TARGET_TTL_MS,
        });
        const status =
          row.state === "working"
            ? "进行中, 将排队"
            : row.state === "blocked" || row.state === "waiting"
              ? "等待输入"
              : "空闲";
        return [{ id: token, label: `${row.title || "未命名会话"} (${row.agent}, ${status})` }];
      });
    },
    async send(id: string, contentToken: string) {
      const checked = await checkCurrent(id);
      if (!checked.ok) throw new Error(checked.reason);
      const target = targets.get(id);
      if (!target) throw new Error("目标会话已失效, 请重新选择");
      const row = (await agents(target.workspace)).find(
        (entry) =>
          entry.orcaSessionId === target.session &&
          normalizeWorktreePart(entry.worktreeId) === normalizeWorktreePart(target.worktreeId) &&
          entry.kind === "chat",
      );
      if (!row) throw new Error("目标会话已关闭或不可用, 未发送");
      const rechecked = await checkCurrent(id);
      if (!rechecked.ok) throw new Error(rechecked.reason);
      targets.delete(id);
      const content = consume(contentToken);
      if (content.missingImages) throw new Error("图片未准备完整, 未发送. 请使用复制或导出详情");
      if (process.platform === "win32" && JSON.stringify(content.text).length > 24_000)
        throw new Error("详情超出 Orca CLI 的 Windows 参数长度, 未发送. 请使用复制或导出详情");
      try {
        const reply = JSON.parse(
          (
            await cli([
              "agent",
              "send",
              `orca_session_id:${target.session}`,
              "--text",
              content.text,
              "--environment",
              "local",
              "--json",
            ])
          ).stdout,
        );
        if (reply?.ok !== true) throw new Error("Not accepted");
      } catch {
        // Never replay an ambiguous send as a new message.
        throw new Error("发送结果未能确认. 请先检查目标会话, 不要重复发送");
      }
    },
  };
}
