import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ResponseSizeLimitError, readLimitedBody } from "@zentao-workbench/net-kit/limited-body";
import { logWorkbench } from "../../logging";
import { bundledOrcaCli } from "./orca-cli";
import {
  readUpdateStatus,
  type UpdateStatus,
  updateInstallInput,
  writeUpdateStatus,
} from "./update-state";
import { parseUpdate, verifyUpdateArchive } from "./update-verification";

declare const __ORCA_UPDATE__: { base: string; build: number } | null;

const UPDATE_CHECK_INTERVAL_MS = 30 * 60_000;
const UPDATE_CHECK_RETRY_MS = 60_000;

async function download(url: URL, limit: number): Promise<Buffer> {
  const signal = AbortSignal.timeout(20_000);
  const response = await fetch(url, { redirect: "error", signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  try {
    return await readLimitedBody(response.body, limit, {
      contentLength: response.headers.get("content-length"),
      signal,
    });
  } catch (error) {
    if (error instanceof ResponseSizeLimitError) throw new Error("Update download exceeds limit");
    throw error;
  }
}

const safeDownloadErrors = /^(HTTP \d{3}|Update download exceeds limit|fetch failed)$/;

function updateFailure(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  if (error.name === "TimeoutError") return "download_timeout";
  if (safeDownloadErrors.test(error.message)) {
    const cause = error.cause;
    const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
    return typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
      ? `${error.message} (${code})`
      : error.message;
  }
  return fallback;
}

export interface OrcaUpdateConfig {
  base: string;
  build: number;
}

export function resolveOrcaUpdateConfig(
  moduleUrl: string | URL = import.meta.url,
): OrcaUpdateConfig | null {
  try {
    const raw = readFileSync(new URL("./distribution.json", moduleUrl), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rawBase = typeof parsed.updateBase === "string" ? parsed.updateBase.trim() : "";
      const build = typeof parsed.build === "number" ? parsed.build : Number.NaN;
      if (rawBase && Number.isSafeInteger(build) && build > 0) {
        const base = new URL(rawBase);
        if (
          /^https?:$/.test(base.protocol) &&
          !base.username &&
          !base.password &&
          !base.search &&
          !base.hash &&
          base.pathname.endsWith("/")
        ) {
          return { base: base.href, build };
        }
      }
    }
  } catch {
    // No distribution.json bundled; fall back to build-time __ORCA_UPDATE__.
  }
  return typeof __ORCA_UPDATE__ === "undefined" ? null : __ORCA_UPDATE__;
}

export function createOrcaUpdater(config: OrcaUpdateConfig | null = resolveOrcaUpdateConfig()) {
  if (!config) return undefined;
  const directory = join(homedir(), ".zentao-workbench", "updates");
  let busy = false;
  let lastLogged = 0;
  const readManifest = async () => {
    let stage = "manifest_download";
    try {
      const bytes = await download(new URL("latest.json", config.base), 8192);
      stage = "manifest_json";
      const json: unknown = JSON.parse(bytes.toString("utf8"));
      stage = "manifest_verification";
      return {
        release: parseUpdate(json, config.build),
        expiresAt: performance.now() + UPDATE_CHECK_INTERVAL_MS,
      };
    } catch (error) {
      const reason = updateFailure(error, stage);
      logWorkbench("error", `[orca update #${config.build}] check failed: ${reason}`);
      return {
        release: undefined,
        failed: true as const,
        expiresAt: performance.now() + UPDATE_CHECK_RETRY_MS,
      };
    }
  };
  type ManifestCheck = Awaited<ReturnType<typeof readManifest>>;
  let cached: ManifestCheck | undefined;
  let pending: Promise<ManifestCheck> | undefined;

  function check(force = false): Promise<ManifestCheck> {
    if (pending) return pending;
    if (!force && cached && cached.expiresAt > performance.now()) return Promise.resolve(cached);
    pending = readManifest()
      .then((result) => {
        cached = result;
        return result;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }

  return {
    async check(force = false) {
      const result = await check(force);
      const { release, expiresAt } = result;
      return {
        build: release?.build ?? null,
        retryAfterMs: Math.ceil(expiresAt - performance.now()),
        ...("failed" in result ? { failed: true as const } : {}),
      };
    },
    async status(): Promise<UpdateStatus | null> {
      const status = await readUpdateStatus(directory);
      if (!status || status.build < config.build) return null;
      if (status.state !== "installing" && status.at !== lastLogged) {
        lastLogged = status.at;
        logWorkbench(
          status.state === "failed" ? "error" : "info",
          `[orca update #${status.build}] ${status.state === "failed" ? status.reason : status.state}`,
        );
      }
      if (status.state === "installed" && Date.now() - status.at > 60_000) return null;
      if (status.state === "approval") {
        const { code: _code, ...publicStatus } = status;
        return publicStatus;
      }
      return status;
    },
    async install(input: unknown): Promise<UpdateStatus> {
      const { build, approve } = updateInstallInput.parse(input);
      if (busy) throw new Error("An update is already being prepared");
      busy = true;
      let stage = "release_changed";
      let staging: string | undefined;
      try {
        const status = await readUpdateStatus(directory);
        if (status?.state === "installing") return status;
        const approval =
          approve && status?.state === "approval" && status.build === build
            ? status.code
            : undefined;
        if (approve && !approval) throw new Error("Update approval expired");
        const { release } = await check(true);
        if (!release || release.build !== build) throw new Error("Update changed; check again");
        stage = "package_download";
        const bytes = await download(new URL(release.archive, config.base), 32 * 1024 * 1024);
        stage = "package_checksum";
        verifyUpdateArchive(bytes, release.sha256);
        stage = "installer_start";
        await mkdir(directory, { recursive: true });
        staging = await mkdtemp(join(directory, "stage-"));
        await writeFile(join(staging, "update.tar.gz"), bytes);
        const started = { state: "installing" as const, build, at: Date.now() };
        await writeUpdateStatus(directory, started);
        // Orca can unload this worker before the CLI reports its result.
        const child = spawn(
          process.execPath,
          [
            fileURLToPath(new URL("./self-update.mjs", import.meta.url)),
            directory,
            staging,
            bundledOrcaCli(),
            String(build),
            ...(approval ? [approval] : []),
          ],
          {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            detached: true,
            windowsHide: true,
            stdio: "ignore",
          },
        );
        await new Promise<void>((resolve, reject) => {
          child.once("spawn", resolve);
          child.once("error", reject);
        });
        child.unref();
        return started;
      } catch (error) {
        if (staging) await rm(staging, { recursive: true, force: true });
        const reason = updateFailure(error, stage);
        logWorkbench(
          "error",
          `[orca update #${config.build} -> #${build}] install failed: ${reason}`,
        );
        const failed = { state: "failed" as const, build, at: Date.now(), reason };
        if (staging) await writeUpdateStatus(directory, failed);
        return failed;
      } finally {
        busy = false;
      }
    },
  };
}
