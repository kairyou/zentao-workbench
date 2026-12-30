import { execFile } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import spawn from "cross-spawn";

export interface AgentConversation {
  start(send: (message: object) => void): void;
  receive(message: unknown, send: (message: object) => void): boolean;
}

export async function runAgentCommand(
  command: string,
  args: string[],
  prompt: string | AgentConversation,
  cwd: string,
  signal: AbortSignal,
  timeout = 120_000,
): Promise<string> {
  signal.throwIfAborted();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CLAUDECODE;
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    const decoder = new StringDecoder("utf8");
    let lines = "";
    let complete = false;
    const send = (message: object) => child.stdin?.write(`${JSON.stringify(message)}\n`, "utf8");
    let size = 0;
    let failure: Error | undefined;
    let stopping = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (!child.pid || stopping) return;
      stopping = true;
      if (process.platform === "win32") {
        execFile(
          "taskkill",
          ["/pid", String(child.pid), "/t", "/f"],
          { windowsHide: true, timeout: 5000 },
          () => {
            child.kill();
          },
        );
      } else {
        const pid = child.pid;
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          child.kill();
        }
        killTimer = setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {}
        }, 1000);
      }
    };
    const cancel = () => {
      failure = new Error("已取消生成提交信息");
      stop();
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const timer = setTimeout(() => {
      failure = new Error("Agent CLI 生成超时, 请检查登录状态或减少暂存改动");
      stop();
    }, timeout);
    child.stdout?.on("data", (bytes: Buffer) => {
      size += bytes.length;
      if (size > 2 * 1024 * 1024) {
        failure = new Error("Agent CLI 输出过大");
        stop();
      } else if (typeof prompt === "string") chunks.push(bytes);
      if (typeof prompt !== "string" && !complete && !failure) {
        lines += decoder.write(bytes);
        let newline = lines.indexOf("\n");
        try {
          while (newline >= 0 && !complete) {
            const line = lines.slice(0, newline).trim();
            lines = lines.slice(newline + 1);
            if (line) complete = prompt.receive(JSON.parse(line), send);
            if (complete) {
              child.stdin?.end();
              closeTimer = setTimeout(stop, 750);
            }
            newline = lines.indexOf("\n");
          }
        } catch {
          failure = new Error("Agent CLI 模型列表协议无效, 请更新 CLI 后重试");
          stop();
        }
      }
    });
    child.stderr?.resume();
    child.stdin?.on("error", () => {});
    child.once("error", () => {
      failure ??= new Error(`无法启动 ${command}, 请确认 CLI 已安装并可从 PATH 运行`);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      signal.removeEventListener("abort", cancel);
      if (failure) reject(failure);
      else if (code !== 0 && !complete)
        reject(new Error(`${command} 退出码 ${code}, 请在终端检查 CLI 版本, 登录和模型配置`));
      else if (typeof prompt !== "string" && !complete)
        reject(new Error("Agent CLI 未返回完整模型列表"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    if (typeof prompt === "string") child.stdin?.end(prompt, "utf8");
    else prompt.start(send);
  });
  return stdout;
}
