import { execFile } from "node:child_process";

async function stagedSummary(gitPath: string, cwd: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      gitPath,
      ["diff", "--cached", "--numstat", "--no-ext-diff", "--no-textconv", "--"],
      {
        cwd,
        windowsHide: true,
        encoding: "utf8",
        maxBuffer: 64 * 1024,
        timeout: 5_000,
      },
      (_error, stdout) => {
        const files = stdout.trim() ? stdout.trim().split(/\r?\n/).length : 0;
        const bytes = Buffer.byteLength(stdout, "utf8");
        resolve(files ? ` 当前约 ${files} 个文件, 统计 ${Math.round(bytes / 1024)} KB.` : "");
      },
    );
  });
}
export async function readStagedDiff(
  gitPath: string,
  cwd: string,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      gitPath,
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=3",
        "--",
      ],
      {
        cwd,
        signal,
        windowsHide: true,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        timeout: 15_000,
      },
      (error, stdout) => {
        if (error) {
          if (signal.aborted) return reject(new Error("已取消生成提交信息"));
          void stagedSummary(gitPath, cwd).then((summary) => {
            reject(
              new Error(
                error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
                  ? `暂存改动超过 8 MB,${summary} 请减少单次暂存范围后重试`
                  : `无法读取暂存改动, 请检查 Git 状态.${summary}`,
              ),
            );
          });
          return;
        }
        if (!stdout.trim())
          return reject(new Error("没有已暂存的改动, 请先暂存 (git add) 要提交的文件"));
        resolve(stdout);
      },
    );
  });
}
