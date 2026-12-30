import type { WorkItemAction, WorkItemKind } from "@zentao-workbench/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { isActionCompleted } from "../../view-model/action-forms";
import { type ActionDraft, ActionDrafts } from "./action-drafts";

afterEach(() => vi.useRealTimers());

it.each<[WorkItemKind, WorkItemAction, string, boolean]>([
  ["bug", "resolve-bug", "resolved", true],
  ["bug", "resolve-bug", "closed", true],
  ["bug", "resolve-bug", "active", false],
  ["bug", "close-bug", "resolved", false],
  ["bug", "close-bug", "closed", true],
  ["bug", "comment", "resolved", false],
  ["bug", "assign-bug", "closed", false],
  ["task", "start-task", "doing", true],
  ["task", "start-task", "pause", true],
  ["task", "start-task", "done", true],
  ["task", "start-task", "wait", false],
  ["task", "finish-task", "done", true],
  ["task", "finish-task", "closed", true],
  ["task", "finish-task", "cancel", false],
  ["task", "comment", "done", false],
])("checks the completed draft outcome for %s %s at %s", (kind, action, statusKey, completed) => {
  expect(isActionCompleted({ kind, statusKey }, action)).toBe(completed);
});

function draft(): ActionDraft {
  return {
    action: "comment",
    values: { comment: "Unsubmitted note", resolution: "fixed" },
    images: [{ dataUrl: "data:image/png;base64,iVBORw0KGgo=" }],
    content: [
      { type: "text", text: "Unsubmitted note" },
      { type: "image", imageIndex: 0 },
    ],
  };
}

it("expires an abandoned draft and its screenshots without needing the item in any list", () => {
  vi.useFakeTimers();
  const drafts = new ActionDrafts();
  drafts.activate("task:123");
  drafts.set("task:123", draft());
  drafts.activate(undefined);
  vi.advanceTimersByTime(24 * 60 * 60_000);
  drafts.prune();
  expect(drafts.get("task:123")).toBeUndefined();
});

it("protects an open draft for days and starts its idle lifetime when leaving", () => {
  vi.useFakeTimers();
  const drafts = new ActionDrafts();
  const note = draft();
  drafts.activate("bug:123");
  drafts.set("bug:123", note);
  vi.advanceTimersByTime(3 * 24 * 60 * 60_000);
  drafts.prune();
  expect(drafts.get("bug:123")).toBe(note);
  drafts.activate(undefined);
  vi.advanceTimersByTime(23 * 60 * 60_000);
  drafts.prune();
  drafts.activate("bug:123");
  expect(drafts.get("bug:123")).toBe(note);
  drafts.activate(undefined);
  vi.advanceTimersByTime(24 * 60 * 60_000);
  // Reopening an already expired draft must not revive it.
  drafts.activate("bug:123");
  expect(drafts.get("bug:123")).toBeUndefined();
});

it("evicts the oldest unused draft at capacity while retaining recently visited and open notes", () => {
  const drafts = new ActionDrafts();
  const open = draft();
  drafts.activate("task:123");
  drafts.set("task:123", open);
  for (let id = 1; id <= 19; id++) drafts.set(`bug:${id}`, draft());
  const revisited = drafts.get("bug:1");
  drafts.set("bug:20", draft());
  expect(drafts.get("bug:2")).toBeUndefined();
  expect(drafts.get("bug:1")).toBe(revisited);
  expect(drafts.get("task:123")).toBe(open);
  expect(drafts.get("bug:20")).toBeDefined();
});
