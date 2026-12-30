import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as vscode from "vscode";

const mocks = vi.hoisted(() => ({
  statusMessage: vi.fn((_text: string) => ({ dispose() {} })),
  save: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logShow: vi.fn(),
  write: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  execute: vi.fn(),
  download: vi.fn(),
  validate: vi.fn(),
}));
vi.mock("vscode", () => ({
  workspace: { fs: { writeFile: mocks.write } },
  version: "1.134.0",
  ProgressLocation: { Notification: 15 },
  Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: mocks.execute },
  window: {
    showSaveDialog: mocks.save,
    createOutputChannel: () => ({
      info: mocks.logInfo,
      warn: mocks.logWarn,
      show: mocks.logShow,
      dispose() {},
    }),
    showInformationMessage: mocks.info,
    showWarningMessage: mocks.warn,
    setStatusBarMessage: mocks.statusMessage,
    withProgress: (_options: unknown, run: (progress: unknown, token: unknown) => unknown) =>
      run({}, { onCancellationRequested: () => ({ dispose() {} }) }),
  },
}));
vi.mock("./updates", async (original) => ({
  ...(await original<object>()),
  downloadUpdate: mocks.download,
  validateVsix: mocks.validate,
}));

import { UpdateController } from "./UpdateController";
import { updateStatus } from "./update-status";

const feed = "http://updates.test/latest.json";
const manifest = {
  schemaVersion: 1,
  extensionId: "kairyou.zentao-workbench",
  version: "0.1.10",
  engines: { vscode: "^1.100.0" },
  url: "./zentao-workbench.vsix",
  sha256: "a".repeat(64),
};
let controller: UpdateController;
const state = new Map<string, unknown>();
function create(url = feed) {
  controller = new UpdateController(
    {
      extension: { id: manifest.extensionId, packageJSON: { version: "0.1.0" } },
      globalState: {
        get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
        update: async (key: string, value: unknown) => {
          state.set(key, value);
        },
      },
    } as unknown as vscode.ExtensionContext,
    url,
  );
  return controller;
}
beforeEach(() => {
  vi.resetAllMocks();
  state.clear();
  mocks.download.mockImplementation(async (url: string) =>
    url === feed ? Buffer.from(JSON.stringify(manifest)) : Buffer.from("vsix"),
  );
});
afterEach(() => {
  controller?.dispose();
});
it("does not contact a server without an injected feed", async () => {
  await create("").check(false);
  expect(mocks.download).not.toHaveBeenCalled();
});
it("allows another manual check while a no-update notification awaits dismissal", async () => {
  let dismiss: (choice: string | undefined) => void = () => {};
  mocks.info.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        dismiss = resolve;
      }),
  );
  mocks.download.mockResolvedValue(Buffer.from(JSON.stringify({ ...manifest, version: "0.1.0" })));
  const first = create().check(true);
  await vi.waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(1));
  await controller.check(true);
  expect(mocks.download).toHaveBeenCalledTimes(2);
  dismiss(undefined);
  await first;
});

it("keeps a newer active request locked when an older notification is dismissed", async () => {
  let dismiss: (choice: string | undefined) => void = () => {};
  mocks.info.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        dismiss = resolve;
      }),
  );
  mocks.download.mockResolvedValueOnce(
    Buffer.from(JSON.stringify({ ...manifest, version: "0.1.0" })),
  );
  const first = create().check(true);
  await vi.waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(1));
  let complete: (bytes: Buffer) => void = () => {};
  mocks.download.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const second = controller.check(true);
  await vi.waitFor(() => expect(mocks.download).toHaveBeenCalledTimes(2));
  dismiss(undefined);
  await first;
  mocks.info.mockResolvedValueOnce("查看日志");
  await controller.check(true);
  expect(mocks.download).toHaveBeenCalledTimes(2);
  expect(mocks.logInfo).toHaveBeenCalledWith("[check] Skipped duplicate request: checking");
  expect(mocks.logShow).toHaveBeenCalledWith(true);
  complete(Buffer.from(JSON.stringify({ ...manifest, version: "0.1.0" })));
  await second;
});

it("rechecks and installs an accepted version from an older notification without asking twice", async () => {
  let decide: (choice: string) => void = () => {};
  mocks.info.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        decide = resolve;
      }),
  );
  const first = create().check(true);
  await vi.waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(1));
  await controller.check(true);
  expect(mocks.download).toHaveBeenCalledTimes(2);
  decide("升级");
  await first;
  expect(mocks.download).toHaveBeenCalledTimes(4);
  expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
    "workbench.extensions.installExtension",
    expect.objectContaining({ scheme: "file" }),
  );
  expect(mocks.info.mock.calls.filter(([text]) => text.includes("发现新版本"))).toHaveLength(2);
});

it("asks about the new version if the release changed after an older update offer was accepted", async () => {
  let decide: (choice: string) => void = () => {};
  mocks.info.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        decide = resolve;
      }),
  );
  let checks = 0;
  mocks.download.mockImplementation(async (url: string) => {
    if (url !== feed) return Buffer.from("vsix");
    return Buffer.from(
      JSON.stringify({ ...manifest, version: ++checks === 1 ? "0.1.10" : "0.1.11" }),
    );
  });
  const first = create().check(true);
  await vi.waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(1));
  await controller.check(true);
  decide("升级");
  await first;
  expect(mocks.execute).not.toHaveBeenCalled();
  expect(mocks.info).toHaveBeenLastCalledWith(
    "当前版本 0.1.0, 最新版本 0.1.11. 发现新版本",
    "升级",
    "稍后",
    "跳过此版本",
  );
});
it.each(["0.1.0", "0.0.9"])("reports no newer release for feed version %s", async (version) => {
  mocks.download.mockResolvedValueOnce(Buffer.from(JSON.stringify({ ...manifest, version })));
  await create().check(true);
  expect(mocks.info).toHaveBeenCalledExactlyOnceWith(
    `当前版本 0.1.0, 最新版本 ${version}. ${version === "0.1.0" ? "已是最新版本" : "当前版本高于更新源版本, 无需更新"}`,
  );
  expect(mocks.execute).not.toHaveBeenCalled();
});
it("keeps unavailable-update results concise without offering an incompatible install", async () => {
  mocks.download.mockResolvedValueOnce(
    Buffer.from(JSON.stringify({ ...manifest, engines: { vscode: "^1.135.0" } })),
  );
  await create().check(true);
  expect(mocks.info).toHaveBeenCalledExactlyOnceWith("当前版本 0.1.0, 最新版本 0.1.10. 暂不可更新");
  expect(mocks.execute).not.toHaveBeenCalled();
});
it("persists hourly throttling and lets manual checks bypass a skipped version", async () => {
  vi.useFakeTimers();
  try {
    mocks.info.mockResolvedValueOnce("跳过此版本");
    await create().check(false);
    await controller.check(false);
    expect(mocks.download).toHaveBeenCalledTimes(1);
    // A found newer version is remembered for the status bar hover, also across restarts.
    expect(updateStatus.available).toBe("0.1.10");
    expect(state.get(`updates:${feed}`)).toMatchObject({ available: "0.1.10" });
    updateStatus.configure(false);
    // The throttle survives a restart.
    controller.dispose();
    create();
    expect(updateStatus).toMatchObject({ hasFeed: true, available: "0.1.10" });
    await controller.check(false);
    expect(mocks.download).toHaveBeenCalledTimes(1);
    // An hour later the feed is read again, but a skipped version stays quiet.
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await controller.check(false);
    expect(mocks.download).toHaveBeenCalledTimes(2);
    expect(mocks.info).toHaveBeenCalledTimes(1);
    await controller.check(true);
    expect(mocks.info).toHaveBeenCalledTimes(2);
    expect(mocks.execute).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
it("answers a check started from the status bar hover in a centered modal, showing progress meanwhile", async () => {
  await create().check(true, undefined, true);
  // The modal's own cancel stands for "later", so it is not repeated as a button.
  expect(mocks.info).toHaveBeenCalledExactlyOnceWith(
    "当前版本 0.1.0, 最新版本 0.1.10. 发现新版本",
    { modal: true },
    "升级",
    "跳过此版本",
  );
  expect(mocks.statusMessage).toHaveBeenCalledWith("$(sync~spin) 正在检查插件升级...");
});
it("installs only after consent and validation, passing a local URI without forcing reload", async () => {
  mocks.info.mockResolvedValueOnce("升级");
  await create().check(true);
  expect(mocks.validate).toHaveBeenCalledTimes(1);
  expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
    "workbench.extensions.installExtension",
    expect.objectContaining({ scheme: "file" }),
  );
  const { existsSync } = await import("node:fs");
  expect(existsSync(mocks.execute.mock.calls[0]?.[1].fsPath)).toBe(false);
});
it("never installs corrupt bytes, including after the bounded retry", async () => {
  mocks.info.mockResolvedValueOnce("升级");
  mocks.validate.mockImplementation(() => {
    throw Error("bad digest");
  });
  await create().check(true);
  expect(mocks.validate).toHaveBeenCalledTimes(2);
  expect(mocks.execute).not.toHaveBeenCalled();
  expect(mocks.warn).toHaveBeenCalledTimes(1);
});
it("keeps automatic offline failures silent but explains manual failures", async () => {
  mocks.download.mockRejectedValue(Error("offline"));
  await create().check(false);
  expect(mocks.warn).not.toHaveBeenCalled();
  await controller.check(true);
  expect(mocks.warn).toHaveBeenCalledTimes(1);
});
it("does not install a different release discovered during download", async () => {
  mocks.info.mockResolvedValueOnce("升级");
  mocks.validate.mockImplementation(() => {
    throw Error("release changed");
  });
  mocks.download
    .mockResolvedValueOnce(Buffer.from(JSON.stringify(manifest)))
    .mockResolvedValueOnce(Buffer.from("changed"))
    .mockResolvedValueOnce(Buffer.from(JSON.stringify({ ...manifest, version: "0.1.11" })));
  await create().check(true);
  expect(mocks.download).toHaveBeenCalledTimes(3);
  expect(mocks.execute).not.toHaveBeenCalled();
});
it("offers to save only the verified package if IDE installation fails", async () => {
  mocks.info.mockResolvedValueOnce("升级");
  mocks.execute.mockRejectedValueOnce(Error("unsupported"));
  mocks.warn.mockResolvedValueOnce("保存安装包");
  const destination = { fsPath: "chosen.vsix" };
  mocks.save.mockResolvedValueOnce(destination);
  await create().check(true);
  expect(mocks.validate).toHaveBeenCalledTimes(1);
  expect(mocks.write).toHaveBeenCalledExactlyOnceWith(destination, Buffer.from("vsix"));
});
it("aborts a pending check on disposal without showing a notification", async () => {
  let signal: AbortSignal | undefined;
  mocks.download.mockImplementationOnce((_url, _limit, currentSignal: AbortSignal) => {
    signal = currentSignal;
    return new Promise((_resolve, reject) =>
      currentSignal.addEventListener("abort", () => reject(Error("aborted"))),
    );
  });
  const pending = create().check(false);
  await Promise.resolve();
  controller.dispose();
  await pending;
  expect(signal?.aborted).toBe(true);
  expect(mocks.info).not.toHaveBeenCalled();
  expect(mocks.warn).not.toHaveBeenCalled();
});

it("logs the manifest request and nested transport codes without leaking query credentials", async () => {
  const source = `${feed}?token=secret`;
  const refused = Object.assign(new Error("secret response"), { code: "ECONNREFUSED" });
  mocks.download.mockRejectedValue(
    new TypeError("fetch failed", { cause: new AggregateError([refused]) }),
  );
  await create(source).check(true);
  expect(mocks.logInfo).toHaveBeenCalledWith(`[manifest] GET ${feed}`);
  expect(mocks.logWarn).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED"));
  expect(
    JSON.stringify([
      ...mocks.logInfo.mock.calls,
      ...mocks.logWarn.mock.calls,
      ...mocks.warn.mock.calls,
    ]),
  ).not.toContain("secret");
  expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining("无法连接"));
});

it("retries failed automatic checks after one hour rather than one day", async () => {
  vi.useFakeTimers();
  try {
    mocks.download.mockRejectedValueOnce(new Error("offline"));
    await create().check(false);
    expect(state.get(`updates:${feed}`)).not.toHaveProperty("checked");
    await controller.check(false);
    expect(mocks.download).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await controller.check(false);
    expect(mocks.download).toHaveBeenCalledTimes(2);
    expect(state.get(`updates:${feed}`)).toHaveProperty("checked");
    await controller.check(false);
    expect(mocks.download).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
