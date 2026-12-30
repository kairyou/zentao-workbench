// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { UpdateBanner, type UpdateController } from "./UpdateBanner";
import type { UpdateStatus } from "./update-state";

it("forces a manual check and reports failure separately from an up-to-date result", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let available: number | null = 259;
  let failed = false;
  const call = vi.fn(async (_method: string, { name }: { name: string }) => ({
    output:
      name === "zentao.update.check"
        ? { build: available, dismissedBuild: 259, failed, retryAfterMs: 30 * 60_000 }
        : null,
  }));
  vi.stubGlobal("orca", { host: { call } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const updates = createRef<UpdateController>();
  const notify = vi.fn();
  try {
    await act(async () => root.render(<UpdateBanner ref={updates} notify={notify} />));
    expect(container.textContent).toBe("");
    await act(async () => updates.current?.check());
    expect(call).toHaveBeenCalledWith(
      "plugin.request",
      expect.objectContaining({ name: "zentao.update.check", input: { force: true } }),
    );
    expect(container.textContent).toContain("发现新版本");
    available = null;
    failed = true;
    await act(async () => updates.current?.check());
    expect(notify).toHaveBeenLastCalledWith("error", "检查更新失败, 请稍后重试");
    expect(container.textContent).toBe("");
    failed = false;
    await act(async () => updates.current?.check());
    expect(notify).toHaveBeenLastCalledWith("success", "禅道工作台已是最新版本");
    expect(container.textContent).toBe("");
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(container.textContent).toBe("");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("clears the upgrade banner on success and allows a later release to be offered", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let available = 259;
  let status: UpdateStatus | null = null;
  const call = vi.fn(async (_method: string, { name }: { name: string }) => {
    if (name === "zentao.update.check") return { output: { build: available, dismissedBuild: 0 } };
    if (name === "zentao.update.install") {
      status = { state: "installing", build: available, at: Date.now() };
    }
    return { output: status };
  });
  vi.stubGlobal("orca", { host: { call } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<UpdateBanner />));
    expect(container.textContent).toContain("发现新版本");
    expect(container.textContent).not.toContain("259");
    const upgrade = container.querySelector("button");
    expect(upgrade?.textContent).toBe("立即升级");
    await act(async () => upgrade?.click());
    expect(call).toHaveBeenCalledWith(
      "plugin.request",
      expect.objectContaining({
        name: "zentao.update.install",
        input: { build: 259, approve: false },
      }),
    );
    expect(container.textContent).toContain("正在升级");

    status = { state: "installed", build: 259, at: Date.now() };
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toBe("禅道工作台已升级");
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(container.textContent).toBe("");

    await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
    expect(container.textContent).toBe("");
    available = 260;
    await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
    expect(container.querySelector("button")?.textContent).toBe("立即升级");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("keeps a dismissed release hidden after reopening and checks for a newer release on mount", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let available = 259;
  let dismissedBuild = 0;
  const call = vi.fn(async (_method: string, { name, input }: { name: string; input?: number }) => {
    if (name === "zentao.update.check") return { output: { build: available, dismissedBuild } };
    if (name === "zentao.update.dismiss" && input) dismissedBuild = input;
    return { output: null };
  });
  vi.stubGlobal("orca", { host: { call } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<UpdateBanner key="first" />));
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="关闭升级提示"]');
    expect(close).not.toBeNull();
    await act(async () => close?.click());
    expect(dismissedBuild).toBe(259);
    expect(container.textContent).toBe("");

    await act(async () => root.render(<UpdateBanner key="reopened" />));
    expect(container.textContent).toBe("");
    available = 260;
    await act(async () => root.render(<UpdateBanner key="reopened-after-release" />));
    expect(container.textContent).toContain("发现新版本");
    expect(
      call.mock.calls.filter(([, request]) => request.name === "zentao.update.check"),
    ).toHaveLength(3);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("schedules checks from the worker's cache expiry after remounting and a changed release", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const interval = 30 * 60_000;
  const check = vi
    .fn(async () => ({
      output: { build: 261 as number | null, dismissedBuild: 0, retryAfterMs: interval },
    }))
    .mockResolvedValueOnce({ output: { build: null, dismissedBuild: 0, retryAfterMs: 10_000 } })
    .mockResolvedValueOnce({ output: { build: 260, dismissedBuild: 0, retryAfterMs: interval } })
    .mockResolvedValueOnce({ output: { build: null, dismissedBuild: 0, retryAfterMs: 60_000 } });
  vi.stubGlobal("orca", {
    host: {
      call: async (_method: string, { name }: { name: string }) => {
        if (name === "zentao.update.check") return check();
        if (name === "zentao.update.install") {
          return {
            output: { state: "failed", build: 260, at: Date.now(), reason: "release_changed" },
          };
        }
        return { output: null };
      },
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<UpdateBanner />));
    await act(async () => vi.advanceTimersByTimeAsync(9_999));
    expect(check).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("");
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(check).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("发现新版本");
    await act(async () => container.querySelector("button")?.click());
    expect(check).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(59_999));
    expect(check).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(check).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain("发现新版本");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
