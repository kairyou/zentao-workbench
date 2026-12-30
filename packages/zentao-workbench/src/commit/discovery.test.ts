import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it, vi } from "vitest";
import { commitCliAdapters } from "./cli/registry";
import { discoverCommitCatalog } from "./discovery";

it("discovers provider models from each runner without sending a model turn or exposing account data", async () => {
  const root = await mkdtemp(join(tmpdir(), "zentao-model-catalog-"));
  try {
    const bin = join(root, "bin");
    const script = join(root, "fixture.cjs");
    const observed = join(root, "observed.json");
    await mkdir(bin);
    await writeFile(
      script,
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('1.5.2'); process.exit(0); }
      const readline = require('node:readline');
      const requests = [];
      readline.createInterface({input:process.stdin}).on('line', line => {
        const message = JSON.parse(line);
        requests.push(message);
        require('node:fs').writeFileSync(${JSON.stringify(observed)}, JSON.stringify({args,requests}));
        if (message.method === 'initialize') console.log(JSON.stringify({id:1,result:{}}));
        else if (message.method === 'initialized') {}
        else if (message.method === 'model/list') console.log(JSON.stringify({id:2,result:{
          data:process.env.ZENTAO_MODEL_FIXTURE === 'invalid' ? [{id:'wrong'}] : [{model:'team-model',displayName:'Team model'},{model:'hidden',displayName:'Hidden',hidden:true}],
          nextCursor:message.params.cursor ? null : 'next'
        }}));
        else if (message.type === 'control_request' && message.request.subtype === 'initialize') console.log(JSON.stringify({type:'control_response',response:{
          subtype:'success',request_id:message.request_id,response:{models:[{value:'team-claude',displayName:'Team Claude'}],account:{secret:'fixture-private'}}
        }}));
        else if (message.type === 'get_available_models') console.log(JSON.stringify({type:'response',id:message.id,command:'get_available_models',success:true,data:{
          models:process.env.ZENTAO_MODEL_FIXTURE === 'invalid' ? [{id:'wrong'}] : [{provider:'team',id:'team-pi',name:'Team Pi',headers:{authorization:'fixture-private'}}]
        }}));
        else process.exit(2);
      });
    `,
      "utf8",
    );
    for (const { command: agent } of commitCliAdapters) {
      await writeFile(
        join(bin, process.platform === "win32" ? `${agent}.cmd` : agent),
        process.platform === "win32"
          ? `@"${process.execPath}" "${script}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
        { encoding: "utf8", mode: 0o700 },
      );
    }
    vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
    const codex = await discoverCommitCatalog("codex", root, new AbortController().signal);
    expect(codex.models).toEqual([
      { id: "team-model", label: "Team model", description: undefined },
    ]);
    expect(codex.agents.every((agent) => agent.available)).toBe(true);
    const record = JSON.parse(await readFile(observed, "utf8"));
    expect(record.requests.map((request: { method: string }) => request.method)).toEqual([
      "initialize",
      "initialized",
      "model/list",
      "model/list",
    ]);
    expect(record.args).toContain("notify=[]");
    const claude = await discoverCommitCatalog("claude", root, new AbortController().signal);
    expect(claude.models).toEqual([
      { id: "team-claude", label: "Team Claude", description: undefined },
    ]);
    expect(JSON.stringify(claude)).not.toContain("fixture-private");
    const claudeRecord = JSON.parse(await readFile(observed, "utf8"));
    expect(claudeRecord.requests).toEqual([
      { type: "control_request", request_id: "zentao-models", request: { subtype: "initialize" } },
    ]);
    expect(claudeRecord.args).toContain("--strict-mcp-config");
    expect(claudeRecord.args).toContain('{"disableAllHooks":true}');
    const pi = await discoverCommitCatalog("pi", root, new AbortController().signal);
    expect(pi.models).toEqual([{ id: "team/team-pi", label: "Team Pi (team)" }]);
    expect(JSON.stringify(pi)).not.toContain("fixture-private");
    const piRecord = JSON.parse(await readFile(observed, "utf8"));
    expect(piRecord.requests).toEqual([{ id: "zentao-models", type: "get_available_models" }]);
    expect(piRecord.args).toEqual(
      expect.arrayContaining([
        "--no-session",
        "--no-tools",
        "--no-mcp",
        "--no-extensions",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-approve",
        "--system-prompt",
        "--append-system-prompt",
        "--offline",
      ]),
    );
    vi.stubEnv("ZENTAO_MODEL_FIXTURE", "invalid");
    expect(await discoverCommitCatalog("codex", root, new AbortController().signal)).toMatchObject({
      models: [],
      warning: expect.any(String),
    });
    expect(await discoverCommitCatalog("pi", root, new AbortController().signal)).toMatchObject({
      models: [],
      warning: expect.any(String),
    });
    await expect(
      discoverCommitCatalog("codex", "relative", new AbortController().signal),
    ).rejects.toThrow("绝对目录");
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
