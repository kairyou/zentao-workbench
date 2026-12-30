import { afterEach, expect, it, vi } from "vitest";
import { PANEL_REPLY_BYTES as chunk } from "./panel-reply";
import { PendingReplies } from "./pending-replies";

afterEach(() => {
  vi.useRealTimers();
});
const panel = { signal: new AbortController().signal, panel: { id: "one" } };
function start(cache: PendingReplies) {
  const result = cache.encode("x".repeat(chunk * 2), panel);
  if (typeof result === "string") throw new Error("expected transfer");
  return result.transferId;
}

it.each([
  [chunk * 3, 16],
  [chunk * 8, 1],
])("preserves an active transfer under pressure (%i bytes, %i slots)", (limit, count) => {
  vi.useFakeTimers();
  const cache = new PendingReplies(limit, count);
  expect(() => cache.encode("汉".repeat(Math.ceil(limit / 3)))).toThrow("过大");
  const id = start(cache);
  expect(() => start(cache)).toThrow("繁忙");
  expect(() => cache.read(id, chunk, "two")).toThrow();
  vi.advanceTimersByTime(50_000);
  expect(Buffer.from(cache.read(id, chunk, "one"), "base64").length).toBe(chunk);
  vi.advanceTimersByTime(50_000);
  expect(Buffer.from(cache.read(id, 2 * chunk, "one"), "base64").toString()).toBe('x"');
  expect(vi.getTimerCount()).toBe(0);
  const stale = start(cache);
  vi.advanceTimersByTime(60_000);
  expect(() => cache.read(stale, chunk, "one")).toThrow();
  const pending = start(cache);
  cache.dispose();
  expect(() => cache.read(pending, chunk, "one")).toThrow();
  expect(() => start(cache)).toThrow();
  expect(vi.getTimerCount()).toBe(0);
});
