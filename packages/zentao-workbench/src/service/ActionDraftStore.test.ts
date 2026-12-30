import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DraftOperation, DraftScope, WorkItemDraft } from "@zentao-workbench/protocol";
import { expect, it } from "vitest";
import { ActionDraftStore } from "./ActionDraftStore";

const scope: DraftScope = {
  baseUrl: "https://zentao.example.test/",
  account: "writer",
  kind: "bug",
  id: 42,
};
const draft: WorkItemDraft = {
  draftId: "1".repeat(32),
  action: "comment",
  values: { comment: "before after", resolution: "fixed" },
  images: [{ dataUrl: "data:image/png;base64,AA==" }],
  content: [
    { type: "text", text: "before " },
    { type: "image", imageIndex: 0 },
    { type: "text", text: " after" },
  ],
};

it("restores the draft from disk and saves text without replacing its screenshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "zentao-draft-store-"));
  const call = (
    store: ActionDraftStore,
    operation: DraftOperation,
    identity = scope,
    profile = scope,
  ) =>
    store.handle(
      { type: "workbench/draft", requestId: "abc", scope: identity, ...operation },
      profile,
    );
  try {
    const store = new ActionDraftStore(root);
    expect(await call(store, { operation: "save", draft })).not.toHaveProperty("error");
    const directory = join(root, (await readdir(root))[0] ?? "");
    const media = (await readdir(directory)).find((name) => name.endsWith(".images"));
    expect(media).toBeDefined();
    const before = (await stat(join(directory, media ?? ""))).mtimeMs;

    const reopened = new ActionDraftStore(root);
    const restored = await call(reopened, { operation: "read" });
    expect(restored).toMatchObject({ draft });
    const changed = {
      ...draft,
      values: { ...draft.values, comment: "edited" },
      images: undefined,
      imageRevision: restored.imageRevision,
    };
    expect(await call(reopened, { operation: "save", draft: changed })).not.toHaveProperty("error");
    expect((await stat(join(directory, media ?? ""))).mtimeMs).toBe(before);
    expect(await call(reopened, { operation: "read" })).toMatchObject({
      draft: { values: changed.values, images: draft.images },
    });
    const other = { ...scope, account: "other" };
    expect(await call(reopened, { operation: "read" }, scope, other)).toMatchObject({
      error: true,
    });
    expect(await call(reopened, { operation: "read" }, other, other)).not.toHaveProperty("draft");
    expect(
      await call(reopened, { operation: "read" }, { ...scope, kind: "task" }),
    ).not.toHaveProperty("draft");

    const differentDraft = { ...draft, draftId: "2".repeat(32) };
    await call(reopened, { operation: "save", draft: differentDraft });
    expect(await call(store, { operation: "save", draft: changed })).toMatchObject({
      needsImages: true,
    });
    await store.clear(scope, draft.draftId);
    expect(await call(store, { operation: "read" })).toMatchObject({ draft: differentDraft });
    await reopened.clear(scope, differentDraft.draftId);
    expect(await call(store, { operation: "read" })).not.toHaveProperty("draft");
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("ignores hidden start fields in legacy finish drafts but restores explicit start edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "zentao-finish-draft-"));
  const task = { ...scope, kind: "task" as const };
  const store = new ActionDraftStore(root);
  const call = (operation: DraftOperation) =>
    store.handle({ type: "workbench/draft", requestId: "finish", scope: task, ...operation }, task);
  const finish: WorkItemDraft = {
    ...draft,
    action: "finish-task",
    values: {
      ...draft.values,
      startDate: "2026-01-01",
      startTime: "10:00:00",
      finishDate: "2026-01-02",
      finishTime: "11:00:00",
    },
  };
  try {
    await call({ operation: "save", draft: finish });
    expect(await call({ operation: "read" })).toMatchObject({ draft: finish });
    const path = join(root, (await readdir(root))[0] ?? "", "draft.json");
    const legacy = JSON.parse(await readFile(path, "utf8"));
    legacy.version = 1;
    legacy.values.currentConsumed = 2;
    await writeFile(path, JSON.stringify(legacy), "utf8");
    const restored = (await call({ operation: "read" })).draft;
    expect(restored?.values).toEqual({
      ...draft.values,
      currentConsumed: 2,
      finishDate: "2026-01-02",
      finishTime: "11:00:00",
    });
    expect(restored?.images).toEqual(draft.images);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
