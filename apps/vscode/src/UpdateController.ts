import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, gt } from "semver";
import * as vscode from "vscode";
import { updateStatus } from "./update-status";
import {
  downloadUpdate,
  newerCompatible,
  parseManifest,
  safeUpdateUrl,
  UpdateError,
  type UpdateManifest,
  updateFailureDetails,
  updateFailureReason,
  updateUrl,
  validateVsix,
} from "./updates";

declare const __DEV_TOOLKIT_UPDATE_MANIFEST_URL__: string;
export const UPDATE_FEED =
  typeof __DEV_TOOLKIT_UPDATE_MANIFEST_URL__ === "string"
    ? __DEV_TOOLKIT_UPDATE_MANIFEST_URL__
    : "";
const DAY = 24 * 60 * 60 * 1000;
/** Automatic checks run at most hourly; the manifest is tiny and the throttle is shared by all windows. */
const HOUR = 60 * 60 * 1000;

export class UpdateController implements vscode.Disposable {
  private disposed = false;
  private busy = false;
  private phase: "checking" | "installing" = "checking";
  private abort?: AbortController;
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly log: vscode.LogOutputChannel;
  private startup?: ReturnType<typeof setTimeout>;
  private interval?: ReturnType<typeof setInterval>;
  private installed?: string;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly feed = UPDATE_FEED,
  ) {
    this.log = vscode.window.createOutputChannel("ZenTao Workbench - Updates", { log: true });
    this.subscriptions.push(
      this.log,
      // The status bar hover passes { source: "hover" }: its answers then use a centered modal,
      // because a bottom-right notification would sit under the still-open hover.
      vscode.commands.registerCommand(
        "devToolkit.checkForUpdates",
        (options?: { source?: string }) => this.check(true, undefined, options?.source === "hover"),
      ),
    );
    // A newer version found by an earlier check shows in the hover right away after a restart.
    const remembered = feed
      ? this.context.globalState.get<{ available?: string }>(this.stateKey, {})
      : {};
    updateStatus.configure(
      Boolean(feed),
      remembered.available && this.isNewer(remembered.available) ? remembered.available : undefined,
    );
    if (feed) {
      updateUrl(feed);
      this.startup = setTimeout(() => void this.check(false), 30_000);
      this.interval = setInterval(() => void this.check(false), HOUR);
    }
  }

  private get current() {
    return this.context.extension.packageJSON.version as string;
  }
  private get stateKey() {
    return `updates:${this.feed}`;
  }
  private isNewer(version: string): boolean {
    try {
      return gt(version, this.current);
    } catch {
      return false;
    }
  }
  private async download(
    url: string,
    limit: number,
    signal: AbortSignal,
    stage: "manifest" | "package" | "retry-package",
  ) {
    const target = safeUpdateUrl(url);
    this.log.info(`[${stage}] GET ${target}`);
    try {
      const bytes = await downloadUpdate(url, limit, signal);
      this.log.info(`[${stage}] Received ${bytes.byteLength} bytes`);
      return bytes;
    } catch (error) {
      const reason =
        signal.aborted && signal.reason?.name === "AbortError"
          ? "更新请求已取消"
          : updateFailureReason(error);
      if (!this.disposed)
        this.log.warn(
          `[${stage}] GET ${target} failed: ${reason} (${updateFailureDetails(error)}, signalAborted=${signal.aborted})`,
        );
      throw error;
    }
  }
  private async manifest(signal: AbortSignal) {
    const data = await this.download(this.feed, 64 * 1024, signal, "manifest");
    this.log.info("[manifest] Parsing and validating latest.json");
    return parseManifest(
      JSON.parse(Buffer.from(data).toString("utf8")),
      this.feed,
      this.context.extension.id,
    );
  }

  /** A manual answer: a centered modal for the hover, else a notification. "稍后" is the modal's own cancel. */
  private ask(modal: boolean, message: string, ...items: string[]) {
    return modal
      ? vscode.window.showInformationMessage(
          message,
          { modal: true },
          ...items.filter((item) => item !== "稍后"),
        )
      : vscode.window.showInformationMessage(message, ...items);
  }

  async check(manual: boolean, acceptedVersion?: string, modal = false): Promise<void> {
    if (this.disposed) return;
    if (!this.feed) {
      if (manual) await this.ask(modal, "当前安装包未配置自定义更新源");
      return;
    }
    if (this.busy) {
      this.log.info(`[check] Skipped duplicate request: ${this.phase}`);
      if (manual) {
        const choice = await this.ask(
          modal,
          this.phase === "installing" ? "正在下载或安装升级, 请稍候" : "正在检查插件升级, 请稍候",
          "查看日志",
        );
        if (choice === "查看日志" && !this.disposed) this.log.show(true);
      }
      return;
    }
    const state = this.context.globalState.get<{
      checked?: number;
      attempted?: number;
      skipped?: string;
      notified?: string;
      notifiedAt?: number;
    }>(this.stateKey, {});
    if (!manual && state.checked && Date.now() - state.checked < HOUR) return;
    if (!manual && state.attempted && Date.now() - state.attempted < HOUR) return;
    this.busy = true;
    this.phase = "checking";
    const abort = new AbortController();
    this.abort = abort;
    this.log.info(`[check] ${manual ? "Manual" : "Automatic"} check started`);
    // Left side of the status bar, away from the ZenTao hover on the right.
    const checking = manual
      ? vscode.window.setStatusBarMessage("$(sync~spin) 正在检查插件升级...")
      : undefined;
    try {
      await this.context.globalState.update(this.stateKey, { ...state, attempted: Date.now() });
      const manifest = await this.manifest(
        AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
      ).finally(() => checking?.dispose());
      if (this.disposed) return;
      // Remember a newer compatible version that is not installed yet, for the hover.
      const available =
        this.installed !== manifest.version &&
        newerCompatible(manifest, this.current, vscode.version)
          ? manifest.version
          : undefined;
      updateStatus.set(available);
      await this.context.globalState.update(this.stateKey, {
        ...state,
        attempted: Date.now(),
        checked: Date.now(),
        available,
      });
      if (this.installed === manifest.version) {
        this.busy = false;
        if (manual) await this.offerReload(modal);
        return;
      }
      if (!newerCompatible(manifest, this.current, vscode.version)) {
        this.busy = false;
        if (manual)
          await this.ask(
            modal,
            gt(manifest.version, this.current)
              ? `当前版本 ${this.current}, 最新版本 ${manifest.version}. 暂不可更新`
              : `当前版本 ${this.current}, 最新版本 ${manifest.version}. ${eq(manifest.version, this.current) ? "已是最新版本" : "当前版本高于更新源版本, 无需更新"}`,
          );
        return;
      }
      if (
        !manual &&
        (state.skipped === manifest.version ||
          (state.notified === manifest.version && Date.now() - (state.notifiedAt ?? 0) < DAY))
      )
        return;
      await this.context.globalState.update(this.stateKey, {
        ...state,
        checked: Date.now(),
        available,
        notified: manifest.version,
        notifiedAt: Date.now(),
      });
      let choice: string | undefined;
      if (acceptedVersion === manifest.version) {
        choice = "升级";
      } else {
        // Notifications can remain pending after their toast is hidden. Only
        // network/install work holds the lock, not waiting for a user decision.
        this.busy = false;
        choice = await this.ask(
          modal,
          `当前版本 ${this.current}, 最新版本 ${manifest.version}. 发现新版本`,
          "升级",
          "稍后",
          "跳过此版本",
        );
      }
      if (this.disposed) return;
      if (this.abort !== abort) {
        if (choice === "升级") {
          this.log.info("[check] Rechecking an update selected from an earlier notification");
          await this.check(true, manifest.version);
        }
        return;
      }
      this.busy = true;
      if (choice === "跳过此版本") {
        const latest = this.context.globalState.get<object>(this.stateKey, {});
        await this.context.globalState.update(this.stateKey, {
          ...latest,
          skipped: manifest.version,
        });
      } else if (choice === "升级") {
        this.phase = "installing";
        await this.install(manifest, abort.signal);
      }
    } catch (error) {
      if (!this.disposed) {
        if (this.abort === abort) this.busy = false;
        // Raw fetch/IDE errors can contain internal URLs or query credentials.
        const reason = abort.signal.aborted ? "更新请求已取消" : updateFailureReason(error);
        this.log.warn(`Update check failed: ${reason} (${updateFailureDetails(error)})`);
        if (manual)
          await (modal
            ? vscode.window.showWarningMessage(`插件升级检查失败: ${reason}`, { modal: true })
            : vscode.window.showWarningMessage(`插件升级检查失败: ${reason}`));
      }
    } finally {
      checking?.dispose();
      // An older notification must not unlock a newer request.
      if (this.abort === abort) {
        this.busy = false;
        this.abort = undefined;
      }
    }
  }

  private async install(manifest: UpdateManifest, signal: AbortSignal) {
    let installed = false;
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "正在更新 ZenTao Workbench",
        cancellable: true,
      },
      async (_progress, token) => {
        const cancellation = new AbortController();
        const listener = token.onCancellationRequested(() => cancellation.abort());
        const combined = AbortSignal.any([
          signal,
          cancellation.signal,
          AbortSignal.timeout(120_000),
        ]);
        let directory: string | undefined;
        try {
          let bytes = await this.download(manifest.url, 50 * 1024 * 1024, combined, "package");
          try {
            this.log.info("[package] Validating SHA-256 and VSIX metadata");
            validateVsix(bytes, manifest, vscode.version);
          } catch {
            const refreshed = await this.manifest(combined);
            if (
              refreshed.version !== manifest.version ||
              !newerCompatible(refreshed, this.current, vscode.version)
            )
              throw new UpdateError("发布版本已变化, 请重新检查更新");
            bytes = await this.download(refreshed.url, 50 * 1024 * 1024, combined, "retry-package");
            this.log.info("[retry-package] Validating SHA-256 and VSIX metadata");
            validateVsix(bytes, refreshed, vscode.version);
          }
          combined.throwIfAborted();
          if (this.disposed) return;
          directory = await mkdtemp(join(tmpdir(), "dev-toolkit-update-"));
          const file = vscode.Uri.file(join(directory, "dev-toolkit.vsix"));
          await writeFile(file.fsPath, bytes);
          combined.throwIfAborted();
          if (this.disposed) return;
          try {
            this.log.info("[package] Installing verified VSIX");
            await vscode.commands.executeCommand("workbench.extensions.installExtension", file);
          } catch {
            if (this.disposed || combined.aborted) return;
            if (this.abort?.signal === signal) this.busy = false;
            const choice = await vscode.window.showWarningMessage(
              "IDE 未能自动安装, 可保存已校验的 VSIX 后使用 Install from VSIX 安装",
              "保存安装包",
            );
            if (choice === "保存安装包" && !this.disposed) {
              const destination = await vscode.window.showSaveDialog({
                filters: { VSIX: ["vsix"] },
                saveLabel: "保存安装包",
              });
              if (destination && !this.disposed)
                await vscode.workspace.fs.writeFile(destination, bytes);
            }
            return;
          }
          this.installed = manifest.version;
          this.log.info(`[package] Installed version ${manifest.version}`);
          installed = true;
        } catch (error) {
          if (!this.disposed && !cancellation.signal.aborted) {
            if (this.abort?.signal === signal) this.busy = false;
            const reason = updateFailureReason(error);
            this.log.warn(
              `Update download or validation failed: ${reason} (${updateFailureDetails(error)})`,
            );
            await vscode.window.showWarningMessage(`更新未完成: ${reason}`);
          }
        } finally {
          listener.dispose();
          if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
        }
      },
    );
    if (installed && !this.disposed) {
      this.busy = false;
      await this.offerReload();
    }
  }

  private async offerReload(modal = false) {
    const choice = await this.ask(modal, "升级已安装, 重载窗口后使用新版本", "重载窗口", "稍后");
    if (choice === "重载窗口" && !this.disposed)
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
  }

  dispose() {
    this.disposed = true;
    this.abort?.abort();
    clearTimeout(this.startup);
    clearInterval(this.interval);
    for (const item of this.subscriptions) item.dispose();
  }
}
