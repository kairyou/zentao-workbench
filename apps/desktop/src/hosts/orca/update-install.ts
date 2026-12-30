import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { orcaInstallFailure, writeUpdateStatus } from "./update-state";

const execute = promisify(execFile);
// Orca's install RPC has a ten-minute deadline. Leave time for recovery before the UI gives up.
const INSTALL_TIMEOUT_MS = 11 * 60_000;
const WORKER_READY_TIMEOUT_MS = 50_000;
const manifestVersion = z.object({ version: z.string().min(1) });
const pluginList = z.object({
  ok: z.literal(true),
  result: z.object({
    plugins: z.array(
      z.object({
        pluginKey: z.string(),
        version: z.string(),
        status: z.string(),
        isDev: z.boolean(),
      }),
    ),
  }),
});

async function waitForWorker(cli: string, version: string, env: NodeJS.ProcessEnv): Promise<void> {
  const deadline = performance.now() + WORKER_READY_TIMEOUT_MS;
  while (performance.now() < deadline) {
    const response = await execute(cli, ["plugin", "list", "--environment", "local", "--json"], {
      env,
      timeout: 3_000,
      windowsHide: true,
    })
      .then(
        ({ stdout }) => pluginList.parse(JSON.parse(stdout)),
        () => undefined,
      )
      .catch(() => undefined);
    const plugin = response?.result.plugins.find(
      (item) =>
        item.pluginKey === "local.zentao-workbench" && item.version === version && !item.isDev,
    );
    if (plugin?.status === "running") return;
    if (plugin?.status === "errored") break;
    await delay(500);
  }
  throw new Error("Orca worker did not start");
}

export async function installOrcaUpdate(
  directory: string,
  staging: string,
  cli: string,
  build: number,
  approval?: string,
): Promise<void> {
  const source = join(directory, "source");
  const previous = join(staging, "previous");
  const extracted = join(staging, "plugin");
  let backedUp = false;
  let replaced = false;
  let reason = "extract_failed";
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const install = (code?: string, timeout = INSTALL_TIMEOUT_MS) =>
    execute(
      cli,
      [
        "plugin",
        "install",
        source,
        "--environment",
        "local",
        "--json",
        ...(code ? ["--approve", code] : []),
      ],
      { env, windowsHide: true, timeout },
    );
  try {
    await mkdir(extracted);
    // Relative arguments also work with Git for Windows' GNU tar.
    await execute("tar", ["-xzf", "update.tar.gz", "-C", "plugin"], {
      cwd: staging,
      timeout: 20_000,
      windowsHide: true,
    });
    for (const file of ["orca-plugin.json", "worker.mjs", "panel/index.html"]) {
      if (!(await lstat(join(extracted, file))).isFile()) throw new Error("Invalid plugin package");
    }
    const { version } = manifestVersion.parse(
      JSON.parse(await readFile(join(extracted, "orca-plugin.json"), "utf8")),
    );
    reason = "source_replace_failed";
    try {
      await rename(source, previous);
      backedUp = true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    await rename(extracted, source);
    replaced = true;
    reason = "install_failed";
    await install(approval);
    reason = "worker_start_failed";
    await waitForWorker(cli, version, env);
  } catch (error) {
    if (
      reason === "install_failed" &&
      error instanceof Error &&
      "killed" in error &&
      error.killed === true &&
      "signal" in error &&
      error.signal === "SIGTERM" &&
      "code" in error &&
      error.code === null
    ) {
      reason = "install_timeout";
    }
    const output = error instanceof Error && "stdout" in error ? error.stdout : undefined;
    const result =
      reason === "install_failed" && typeof output === "string"
        ? orcaInstallFailure(build, output)
        : { build, at: Date.now(), state: "failed" as const, reason };
    try {
      if (replaced) await rm(source, { recursive: true, force: true });
      if (backedUp) await rename(previous, source);
    } catch {
      await writeUpdateStatus(directory, {
        build,
        at: Date.now(),
        state: "failed",
        reason: "source_restore_failed",
      });
      return; // Keep the backup for recovery.
    }
    if (reason === "worker_start_failed" && backedUp) {
      try {
        const { version } = manifestVersion.parse(
          JSON.parse(await readFile(join(source, "orca-plugin.json"), "utf8")),
        );
        await install(undefined, 20_000);
        await waitForWorker(cli, version, env);
        await writeUpdateStatus(directory, {
          build,
          at: Date.now(),
          state: "failed",
          reason: "worker_start_rolled_back",
        });
      } catch {
        await writeUpdateStatus(directory, {
          build,
          at: Date.now(),
          state: "failed",
          reason: "worker_rollback_failed",
        });
      }
      await rm(staging, { recursive: true, force: true });
      return;
    }
    await rm(staging, { recursive: true, force: true });
    await writeUpdateStatus(directory, result);
    return;
  }
  await writeUpdateStatus(directory, { build, at: Date.now(), state: "installed" });
  await rm(staging, { recursive: true, force: true });
}
