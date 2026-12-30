import { z } from "zod";
import { runAgentCommand } from "../process";
import type { CommitModel } from "../types";
import { type CommitCliAdapter, jsonRecord } from "./types";

const isolated = [
  "--disable",
  "shell_tool",
  "--disable",
  "plugins",
  "--disable",
  "hooks",
  "--disable",
  "apps",
  "-c",
  "notify=[]",
];
const pageSchema = z.object({
  data: z
    .array(
      z.object({
        model: z.string().min(1).max(256),
        displayName: z.string().max(256),
        hidden: z.boolean().optional(),
        description: z.string().max(4096).optional(),
      }),
    )
    .max(1000),
  nextCursor: z.string().nullable().optional(),
});

export const codexAdapter: CommitCliAdapter = {
  id: "codex",
  label: "Codex",
  command: "codex",
  parse(stdout) {
    let text: string | undefined;
    let failed = false,
      completed = false;
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      const event = jsonRecord(line);
      if (event.type === "turn.failed" || event.type === "error") failed = true;
      if (event.type === "turn.completed") completed = true;
      const item = event.item;
      if (
        event.type === "item.completed" &&
        item &&
        typeof item === "object" &&
        "type" in item &&
        item.type === "agent_message" &&
        "text" in item &&
        typeof item.text === "string"
      )
        text = item.text;
    }
    if (failed || !completed || !text)
      throw new Error("Codex 未成功生成提交信息, 请检查 CLI 登录和模型");
    return text.trim();
  },
  async generate(model, prompt, directory, signal) {
    let servers: unknown;
    try {
      servers = JSON.parse(
        await runAgentCommand(
          this.command,
          ["mcp", "list", "--json"],
          "",
          directory,
          signal,
          10_000,
        ),
      );
    } catch {
      signal.throwIfAborted();
      throw new Error("Codex MCP 配置无法读取, 请检查 CLI 版本");
    }
    const names = z
      .array(z.object({ name: z.string() }))
      .parse(servers)
      .map((row) => row.name);
    const args = [
      "exec",
      "--sandbox",
      "read-only",
      "--ephemeral",
      "--json",
      "--color",
      "never",
      ...isolated,
      ...(model ? ["--model", model] : []),
      "-c",
      `mcp_servers={${names.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(",")}}`,
      "-",
    ];
    return this.parse(await runAgentCommand(this.command, args, prompt, directory, signal));
  },
  async models(directory, signal) {
    const models = new Map<string, CommitModel>();
    const cursors = new Set<string>();
    await runAgentCommand(
      this.command,
      ["app-server", ...isolated],
      {
        start(send) {
          send({
            id: 1,
            method: "initialize",
            params: {
              clientInfo: { name: "zentao_workbench", title: "ZenTao Workbench", version: "0.1.0" },
            },
          });
        },
        receive(message, send) {
          const event = z.record(z.string(), z.unknown()).parse(message);
          if (event.error) throw new Error("Model catalog failed");
          if (event.id === 1) {
            send({ method: "initialized" });
            send({ id: 2, method: "model/list", params: { limit: 100, includeHidden: false } });
          }
          if (event.id !== 2) return false;
          const page = pageSchema.parse(event.result);
          for (const row of page.data)
            if (!row.hidden)
              models.set(row.model, {
                id: row.model,
                label: row.displayName,
                description: row.description,
              });
          if (!page.nextCursor) return true;
          if (cursors.size >= 19 || cursors.has(page.nextCursor))
            throw new Error("Incomplete model catalog");
          cursors.add(page.nextCursor);
          send({
            id: 2,
            method: "model/list",
            params: { cursor: page.nextCursor, limit: 100, includeHidden: false },
          });
          return false;
        },
      },
      directory,
      signal,
      15_000,
    );
    return [...models.values()];
  },
};
