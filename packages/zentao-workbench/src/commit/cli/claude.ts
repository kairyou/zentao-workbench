import { z } from "zod";
import { runAgentCommand } from "../process";
import type { CommitModel } from "../types";
import { type CommitCliAdapter, jsonRecord } from "./types";

const isolated = [
  "--tools",
  "",
  "--strict-mcp-config",
  "--permission-mode",
  "dontAsk",
  "--settings",
  '{"disableAllHooks":true}',
  "--no-session-persistence",
];
const modelRows = z
  .array(
    z.object({
      value: z.string().min(1).max(256),
      displayName: z.string().max(256),
      description: z.string().max(4096).optional(),
    }),
  )
  .max(1000);

export const claudeAdapter: CommitCliAdapter = {
  id: "claude",
  label: "Claude Code",
  command: "claude",
  parse(stdout) {
    const result = jsonRecord(stdout);
    if (result.is_error || result.subtype !== "success" || typeof result.result !== "string")
      throw new Error("Claude Code 未成功生成提交信息, 请检查 CLI 登录和模型");
    return result.result.trim();
  },
  async generate(model, prompt, directory, signal) {
    const args = [
      "--print",
      "--output-format",
      "json",
      ...isolated,
      ...(model ? ["--model", model] : []),
    ];
    return this.parse(await runAgentCommand(this.command, args, prompt, directory, signal));
  },
  async models(directory, signal) {
    let models: CommitModel[] = [];
    await runAgentCommand(
      this.command,
      [
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        ...isolated,
      ],
      {
        start(send) {
          send({
            type: "control_request",
            request_id: "zentao-models",
            request: { subtype: "initialize" },
          });
        },
        receive(message) {
          const event = z.record(z.string(), z.unknown()).parse(message);
          if (event.type !== "control_response") return false;
          const result = z
            .object({
              subtype: z.literal("success"),
              request_id: z.literal("zentao-models"),
              response: z.object({ models: modelRows }),
            })
            .parse(event.response);
          models = result.response.models.map((row) => ({
            id: row.value,
            label: row.displayName,
            description: row.description,
          }));
          return true;
        },
      },
      directory,
      signal,
      15_000,
    );
    return models;
  },
};
