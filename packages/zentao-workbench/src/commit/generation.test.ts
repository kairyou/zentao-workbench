import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { commitCliAdapters } from "./cli/registry";
import {
  commitAgentConfigPath,
  generateCommit,
  parseAgentResult,
  parseCommitSettings,
  readCommitSettings,
  saveCommitSettings,
} from "./generation";

vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, homedir: vi.fn(os.homedir) };
});

it("persists rules before model setup without enabling generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "zentao-commit-settings-"));
  vi.mocked(homedir).mockReturnValue(root);
  try {
    expect(commitAgentConfigPath()).toBe(join(root, ".zentao-workbench", "commit-generation.json"));
    await saveCommitSettings({ configured: false, prompt: "  Team rules  " });
    expect(await readCommitSettings()).toMatchObject({
      configured: false,
      prompt: "Team rules",
      source: "api",
    });
    await expect(saveCommitSettings({ configured: false, prompt: " " })).rejects.toThrow();
    expect((await readCommitSettings()).prompt).toBe("Team rules");
    await saveCommitSettings({ configured: false });
    expect((await readCommitSettings()).prompt).toBeUndefined();
  } finally {
    vi.mocked(homedir).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it("isolates a CLI run, filters secrets and links the explicit work item without modifying Git", async () => {
  const root = await mkdtemp(join(tmpdir(), "zentao-commit-cli-"));
  const run = promisify(execFile);
  const git = (...args: string[]) => run("git", args, { cwd: root, windowsHide: true });
  const observed = join(root, "observed.json");
  const script = join(root, "agent.cjs");
  const bin = join(root, "bin");
  await mkdir(bin);
  try {
    await git("init", "--quiet");
    await writeFile(join(root, "file.ts"), "export const answer = 42;\n", "utf8");
    await writeFile(join(root, ".env"), "TOKEN=fixture-private\n", "utf8");
    await git("add", "--", "file.ts", ".env");
    const before = (await git("diff", "--cached")).stdout;
    await writeFile(
      script,
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log(process.env.ZENTAO_PI_VERSION || '1.5.2'); process.exit(0); }
      if (args[0] === 'mcp') {
        process.stdout.write(JSON.stringify([{name:'fixture.with.dot',enabled:true}]));
      } else {
        let input = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', part => input += part);
        process.stdin.on('end', () => {
          fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({input,args}));
          if (process.env.ZENTAO_COMMIT_FIXTURE === 'wait') {
            setInterval(() => {}, 1000);
            return;
          }
          if (process.env.ZENTAO_COMMIT_FIXTURE === 'mutate') {
            fs.writeFileSync('file.ts', 'export const answer = 43;');
            require('node:child_process').execFileSync('git', ['add', '--', 'file.ts']);
          }
          if (args.includes('--mode')) {
            console.log(JSON.stringify({type:'agent_start'}));
            console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'thinking',thinking:'fixture-private reasoning'},{type:'text',text:'fix: bug#12 repair login'}]}}));
            console.log(JSON.stringify({type:'agent_end',willRetry:false,messages:[]}));
            console.log(JSON.stringify({type:'agent_settled',aborted:false}));
          } else if (args.includes('--print')) {
            console.log(JSON.stringify({subtype:'success',is_error:false,result:process.env.ZENTAO_COMMIT_FIXTURE === 'custom' ? 'Custom subject\\n\\nCustom body' : 'fix: bug#12 repair login'}));
          } else {
            console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'fix: bug#12 repair login'}}));
            console.log(JSON.stringify({type:'turn.completed'}));
          }
        });
      }
    `,
      "utf8",
    );
    for (const { command } of commitCliAdapters)
      await writeFile(
        join(bin, process.platform === "win32" ? `${command}.cmd` : command),
        process.platform === "win32"
          ? `@"${process.execPath}" "${script}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
        { mode: 0o700, encoding: "utf8" },
      );
    vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
    const result = await generateCommit(
      { agent: "codex", model: "fixture-model" },
      root,
      new AbortController().signal,
      { kind: "bug", id: 12, title: "Login failure", description: "The submit button fails." },
    );
    expect(result.message).toBe("fix: bug#12 repair login");
    const record = JSON.parse(await readFile(observed, "utf8"));
    expect(record.input).toContain("Login failure");
    expect(record.input).toContain("export const answer = 42");
    expect(record.input).not.toContain("fixture-private");
    expect(record.args).toContain('mcp_servers={"fixture.with.dot"={enabled=false}}');
    expect(record.args).toContain("read-only");
    expect((await git("diff", "--cached")).stdout).toBe(before);
    vi.stubEnv("ZENTAO_PI_VERSION", "0.73.1");
    await expect(
      generateCommit({ agent: "pi", model: "" }, root, new AbortController().signal),
    ).rejects.toThrow("Pi CLI 1.5.2");
    vi.stubEnv("ZENTAO_PI_VERSION", "1.5.2");
    await expect(
      generateCommit({ agent: "codex", model: "" }, root, new AbortController().signal, {
        kind: "bug",
        id: 13,
      }),
    ).rejects.toThrow("缺少本次工作项标识");

    expect(
      (
        await generateCommit(
          { agent: "claude", model: "fixture-model" },
          root,
          new AbortController().signal,
          { kind: "bug", id: 12 },
        )
      ).message,
    ).toBe(result.message);
    const claudeArgs = JSON.parse(await readFile(observed, "utf8")).args;
    expect(
      claudeArgs.slice(claudeArgs.indexOf("--tools"), claudeArgs.indexOf("--tools") + 2),
    ).toEqual(["--tools", ""]);
    expect(claudeArgs).toContain("--strict-mcp-config");
    expect(claudeArgs).toContain('{"disableAllHooks":true}');
    expect(
      (
        await generateCommit(
          { agent: "pi", model: "team/model" },
          root,
          new AbortController().signal,
          { kind: "bug", id: 12, title: "Pi login fix" },
        )
      ).message,
    ).toBe(result.message);
    const piRun = JSON.parse(await readFile(observed, "utf8"));
    expect(piRun.args).toContain("team/model");
    expect(piRun.args).toContain("--no-session");
    expect(piRun.args).toContain("--no-tools");
    expect(piRun.input).toContain("Pi login fix");
    expect(piRun.input).toContain("export const answer = 42");
    expect(piRun.input).not.toContain("fixture-private");
    expect((await git("diff", "--cached")).stdout).toBe(before);
    vi.stubEnv("ZENTAO_COMMIT_FIXTURE", "custom");
    expect(
      (
        await generateCommit(
          {
            agent: "claude",
            model: "",
            prompt: "Team common rules",
            workItemPrompt: "Team item rules, custom body allowed",
          },
          root,
          new AbortController().signal,
          { kind: "bug", id: 12 },
        )
      ).message,
    ).toBe("Custom subject\n\nCustom body");
    const custom = JSON.parse(await readFile(observed, "utf8")).input;
    expect(custom).toContain("Team common rules");
    expect(custom).toContain("Team item rules");
    expect(custom).not.toContain("仅输出一行标题");
    expect(custom).not.toContain("fixture-private");

    await rm(observed);
    vi.stubEnv("ZENTAO_COMMIT_FIXTURE", "wait");
    const during = new AbortController();
    const pending = generateCommit({ agent: "pi", model: "" }, root, during.signal);
    const canceled = expect(pending).rejects.toThrow("已取消");
    await vi.waitFor(async () => expect(await readFile(observed, "utf8")).toContain("--print"));
    during.abort();
    await canceled;

    vi.stubEnv("ZENTAO_COMMIT_FIXTURE", "mutate");
    await expect(
      generateCommit({ agent: "claude", model: "" }, root, new AbortController().signal),
    ).rejects.toThrow("暂存内容在生成期间发生变化");
    const abort = new AbortController();
    abort.abort();
    await expect(
      generateCommit({ agent: "codex", model: "" }, root, abort.signal),
    ).rejects.toThrow();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("accepts only Pi's settled final text and rejects partial, failed or tool results", () => {
  const message = {
    role: "assistant",
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "fixture-private reasoning" },
      { type: "text", text: "Custom subject\n\nCustom body" },
    ],
  };
  const stream = (value: unknown, events: object[] = []) =>
    [
      { type: "agent_start" },
      { type: "message_end", message: value },
      { type: "agent_end", willRetry: false },
      { type: "agent_settled", aborted: false },
      ...events,
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
  expect(parseAgentResult("pi", stream(message))).toBe("Custom subject\n\nCustom body");
  for (const stopReason of ["length", "error", "aborted", "toolUse", "pending"])
    expect(() => parseAgentResult("pi", stream({ ...message, stopReason }))).toThrow();
  expect(() =>
    parseAgentResult("pi", stream({ ...message, content: [{ type: "thinking" }] })),
  ).toThrow("未返回提交正文");
  expect(() =>
    parseAgentResult("pi", stream({ ...message, content: [{ type: "toolCall", name: "bash" }] })),
  ).toThrow();
  expect(() =>
    parseAgentResult("pi", stream(message, [{ type: "agent_settled", aborted: true }])),
  ).toThrow();
  expect(() => parseAgentResult("pi", stream(message, [{ type: "agent_start" }]))).toThrow();
  expect(() =>
    parseAgentResult("pi", stream(message, [{ type: "agent_end", willRetry: true }])),
  ).toThrow();
  expect(() =>
    parseAgentResult(
      "pi",
      JSON.stringify({ type: "message_end", message }) +
        "\n" +
        JSON.stringify({ type: "agent_end", willRetry: false }),
    ),
  ).toThrow();
});

it("rejects failed or incomplete CLI results and returns only the final message", () => {
  expect(
    parseCommitSettings({
      agent: "codex",
      model: "",
      api: { baseUrl: "https://api.example.test/v1", model: "api-model", protocol: "responses" },
    }),
  ).toMatchObject({ source: "api", api: { model: "api-model" } });
  expect(parseCommitSettings({ agent: "codex", model: "legacy-model" })).toEqual({
    agent: "codex",
    model: "legacy-model",
  });
  expect(() => parseCommitSettings({ agent: "unregistered", model: "" })).toThrow("未接入");
  for (const maxInputKB of [16, 180, 8192])
    expect(parseCommitSettings({ agent: "codex", model: "", maxInputKB }).maxInputKB).toBe(
      maxInputKB,
    );
  for (const maxInputKB of [0, 15, 8193, 16.5, "256", null, Number.NaN])
    expect(() => parseCommitSettings({ agent: "codex", model: "", maxInputKB })).toThrow(
      "最大输入",
    );
  expect(
    JSON.stringify(
      parseCommitSettings({
        source: "api",
        agent: "codex",
        model: "",
        api: {
          protocol: "responses",
          model: "fixture-model",
          baseUrl: "https://api.example.test/v1",
          apiKey: "fixture-private-key",
        },
        apiKey: "fixture-private-key",
      }),
    ),
  ).not.toContain("fixture-private-key");
  expect(() => parseCommitSettings({ agent: "codex", model: "", prompt: " " })).toThrow();
  expect(() =>
    parseCommitSettings({ agent: "codex", model: "", workItemPrompt: "x".repeat(32769) }),
  ).toThrow();
  expect(
    parseAgentResult(
      "claude",
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "fix: repair login",
      }),
    ),
  ).toBe("fix: repair login");
  expect(() =>
    parseAgentResult(
      "claude",
      JSON.stringify({
        subtype: "error_during_execution",
        is_error: true,
        result: "partial",
      }),
    ),
  ).toThrow();
  expect(() =>
    parseAgentResult(
      "codex",
      JSON.stringify({
        type: "item.completed",
        item: { type: "reasoning", text: "planning" },
      }),
    ),
  ).toThrow();
  expect(() => parseAgentResult("codex", "fixture-private raw CLI output")).toThrow("返回格式无效");
});

it.each(["chat-completions", "responses", "anthropic"] as const)(
  "uses the shared API pipeline for %s with filtered staged input",
  async (protocol) => {
    const root = await mkdtemp(join(tmpdir(), "zentao-commit-api-"));
    const run = promisify(execFile);
    const git = (...args: string[]) => run("git", args, { cwd: root, windowsHide: true });
    try {
      await git("init", "--quiet");
      await writeFile(
        join(root, "fix.ts"),
        `export const fixed = true;\n// ${"fixture".repeat(3000)}\n`,
        "utf8",
      );
      await writeFile(join(root, ".env"), "TOKEN=fixture-private\n", "utf8");
      await git("add", "--", "fix.ts", ".env");
      const message = "fix: bug#12 repair login";
      const body =
        protocol === "chat-completions"
          ? { choices: [{ finish_reason: "stop", message: { content: message } }] }
          : protocol === "responses"
            ? {
                status: "completed",
                output: [{ type: "message", content: [{ type: "output_text", text: message }] }],
              }
            : { stop_reason: "end_turn", content: [{ type: "text", text: message }] };
      const request = vi.fn(async () => Response.json(body));
      const settings = {
        source: "api" as const,
        agent: "codex",
        model: "",
        maxInputKB: 64,
        api: { protocol, model: "fixture-model", baseUrl: "https://api.example.test/v1" },
      };
      await expect(
        generateCommit(
          { ...settings, maxInputKB: 16, prompt: "Fixture custom rules" },
          root,
          new AbortController().signal,
          undefined,
          { apiKey: "fixture-api-key", request },
        ),
      ).rejects.toThrow("16 KB");
      expect(request).not.toHaveBeenCalled();
      const result = await generateCommit(
        settings,
        root,
        new AbortController().signal,
        { kind: "bug", id: 12, title: "Login failure" },
        { apiKey: "fixture-api-key", request },
      );
      expect(result.message).toBe(message);
      const [_url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
      const sent = JSON.stringify(JSON.parse(init.body as string));
      expect(sent).toContain("export const fixed");
      expect(sent).toContain("Login failure");
      expect(sent).not.toContain("fixture-private");
      const headers = init.headers as Record<string, string>;
      expect(protocol === "anthropic" ? headers["x-api-key"] : headers.Authorization).toContain(
        "fixture-api-key",
      );
      expect(init.redirect).toBe("error");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
