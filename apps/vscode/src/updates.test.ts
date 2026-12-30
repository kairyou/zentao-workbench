import { createHash } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import { afterEach, expect, it, vi } from "vitest";
import {
  downloadUpdate,
  newerCompatible,
  parseManifest,
  safeUpdateUrl,
  updateFailureDetails,
  updateFailureReason,
  validateVsix,
} from "./updates";

vi.mock("./network", () => ({
  gatewayFetch: (...args: Parameters<typeof fetch>) => fetch(...args),
}));

const feed = "http://updates.test/latest.json";
const pkg = {
  publisher: "kairyou",
  name: "zentao-workbench",
  version: "0.1.10",
  engines: { vscode: "^1.100.0" },
};
const bytes = zipSync({ "extension/package.json": strToU8(JSON.stringify(pkg)) });
const manifest = {
  schemaVersion: 1,
  extensionId: "kairyou.zentao-workbench",
  version: pkg.version,
  engines: pkg.engines,
  url: "./zentao-workbench.vsix",
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
const parsed = () => parseManifest(manifest, feed, manifest.extensionId);
afterEach(() => vi.unstubAllGlobals());

it("orders versions numerically and checks IDE compatibility", () => {
  expect(newerCompatible(parsed(), "0.1.9", "1.134.0")).toBe(true);
  expect(newerCompatible({ ...parsed(), version: "0.0.999" }, "0.1.0", "1.134.0")).toBe(false);
  expect(newerCompatible(parsed(), "0.1.0", "1.90.0")).toBe(false);
});
it.each([
  { url: "https://elsewhere.test/file.vsix" },
  { url: "http://user:pass@updates.test/file" },
  { version: "bad" },
  { extensionId: "other.extension" },
  { sha256: "bad" },
  { engines: { vscode: "bad" } },
])("rejects unsafe or invalid manifests: %j", (change) => {
  expect(() => parseManifest({ ...manifest, ...change }, feed, manifest.extensionId)).toThrow();
});
it("validates archive metadata independently of a valid digest", () => {
  expect(() => validateVsix(bytes, parsed(), "1.134.0")).not.toThrow();
  for (const change of [
    { sha256: "0".repeat(64) },
    { version: "0.1.11" },
    { extensionId: "other.extension" },
    { engines: { vscode: "*" } },
  ]) {
    expect(() => validateVsix(bytes, { ...parsed(), ...change }, "1.134.0")).toThrow();
  }
  expect(() => validateVsix(bytes, parsed(), "1.90.0")).toThrow();
});
it("bypasses caches, rejects redirects and enforces streaming size limits", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response("12345"));
  vi.stubGlobal("fetch", fetcher);
  await expect(downloadUpdate(feed, 4, new AbortController().signal)).rejects.toThrow();
  expect(fetcher.mock.calls[0]?.[0].searchParams.has("_update")).toBe(true);
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
    redirect: "error",
    headers: { "Cache-Control": "no-cache, no-store" },
  });
  fetcher.mockResolvedValue(new Response("1234"));
  expect(await downloadUpdate(feed, 4, new AbortController().signal)).toEqual(Buffer.from("1234"));
});

it("reports HTTP failures and safe diagnostic categories without leaking internal addresses", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("missing", { status: 404 })));
  await expect(downloadUpdate(feed, 1024, new AbortController().signal)).rejects.toThrow(
    "HTTP 404",
  );
  const error = new TypeError("https://updates.example.test/?token=secret", {
    cause: { code: "ENOTFOUND" },
  });
  expect(updateFailureReason(error)).toContain("DNS");
  expect(updateFailureReason(error)).not.toContain("secret");
  expect(updateFailureReason(new SyntaxError("secret document"))).toContain("JSON");
  expect(updateFailureReason(new DOMException("secret URL", "TimeoutError"))).toContain("超时");
});

it("unwraps nested aggregate transport failures and logs URLs without credentials or queries", () => {
  const refused = Object.assign(new Error("http://updates.example.test/?token=secret"), {
    code: "ECONNREFUSED",
  });
  const error = new TypeError("fetch failed", { cause: new AggregateError([refused]) });
  expect(updateFailureReason(error)).toContain("无法连接");
  expect(updateFailureDetails(error)).toContain("ECONNREFUSED");
  expect(updateFailureDetails(error)).toContain("AggregateError");
  expect(updateFailureDetails(error)).not.toContain("secret");
  expect(
    safeUpdateUrl(
      "http://alice:secret@updates.example.test:8080/zentao-workbench/latest.json?token=secret#secret",
    ),
  ).toBe("http://updates.example.test:8080/zentao-workbench/latest.json");
  expect(safeUpdateUrl("invalid secret")).toBe("[invalid URL]");
});

it("distinguishes transport aborts from cancellation and preserves timeout reasons", async () => {
  const transport = Object.assign(new Error("network aborted"), {
    name: "AbortError",
    code: "UND_ERR_ABORTED",
  });
  expect(updateFailureReason(transport)).toContain("底层网络客户端中止");
  const controller = new AbortController();
  const timeout = new DOMException("deadline", "TimeoutError");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async () => {
      controller.abort(timeout);
      throw transport;
    }),
  );
  await expect(downloadUpdate(feed, 4096, controller.signal)).rejects.toBe(timeout);
});
