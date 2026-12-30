import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkItemDetailView } from "@zentao-workbench/protocol";
import { afterEach, expect, it, vi } from "vitest";

// Simulates Windows refusing a rename while a just-written file is held open.
const renameFailures = vi.hoisted(() => ({ remaining: 0, from: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (renameFailures.remaining > 0 && String(from).includes(renameFailures.from)) {
        renameFailures.remaining -= 1;
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), {
          code: "EPERM",
        });
      }
      return actual.rename(from, to);
    },
  };
});

import { writeDetailExport } from "./DetailFiles";
import { OfflineCache } from "./OfflineCache";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "zentao-offline-test-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  renameFailures.remaining = 0;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const profile = {
  baseUrl: "https://zentao.example/",
  account: "alice",
  pollIntervalMinutes: 60,
  dueSoonDays: 3,
};
const detail: WorkItemDetailView = {
  kind: "bug",
  id: 7,
  title: "A bug",
  status: "激活",
  statusKey: "active",
  assignee: "alice",
  dueState: "none",
  terminal: false,
  url: "https://zentao.example/bug-view-7.html",
  description: "Steps",
  images: [],
  comments: [{ id: "1", actor: "tester", content: "Observed", date: "2026-09-29" }],
  availableActions: ["resolve-bug"],
  snapshotAt: "2026-09-29T00:00:00Z",
};

it("isolates account and server snapshots across cache instances and strips write actions", async () => {
  const root = await fixture();
  const cache = new OfflineCache(root);
  await cache.saveList(profile, "bug", [detail]);
  await cache.saveDetail(profile, detail, []);
  const reopened = new OfflineCache(root);
  expect((await reopened.list(profile, "bug"))?.items).toMatchObject([{ id: 7 }]);
  expect(await reopened.detail(profile, "bug", 7)).toMatchObject({
    id: 7,
    offline: true,
    availableActions: [],
  });
  for (const other of [
    { ...profile, account: "bob" },
    { ...profile, baseUrl: "https://other.example/" },
  ]) {
    expect(await reopened.detail(other, "bug", 7)).toBeUndefined();
    expect(await reopened.list(other, "bug")).toBeUndefined();
  }
  expect(await reopened.detail(profile, "bug", -1)).toBeUndefined();
});

it("retries a refused rename, keeps the old snapshot when the swap fails and prunes leftovers", async () => {
  const root = await fixture();
  const cache = new OfflineCache(root);
  await cache.saveDetail(profile, { ...detail, title: "First" }, []);
  // A few refusals are absorbed by the retry.
  renameFailures.remaining = 3;
  renameFailures.from = "pending-";
  await cache.saveDetail(profile, { ...detail, title: "Second" }, []);
  expect(renameFailures.remaining).toBe(0);
  expect(await cache.detail(profile, "bug", 7)).toMatchObject({ title: "Second" });
  // A rename that keeps failing rejects, and the previous snapshot is put back.
  renameFailures.remaining = 100;
  await expect(cache.saveDetail(profile, { ...detail, title: "Third" }, [])).rejects.toMatchObject({
    code: "EPERM",
  });
  renameFailures.remaining = 0;
  expect(await cache.detail(profile, "bug", 7)).toMatchObject({ title: "Second" });
  // Work folders left by an interrupted save are removed by the next save.
  const [account] = await readdir(root);
  if (!account) throw new Error("Missing account folder");
  await mkdir(join(root, account, "pending-00000000-0000-4000-8000-000000000000"));
  await mkdir(join(root, account, "replaced-00000000-0000-4000-8000-000000000000"));
  await cache.saveDetail(profile, { ...detail, id: 8 }, []);
  expect((await readdir(join(root, account))).sort()).toEqual(["bug-7", "bug-8"]);
});

it("keeps image copies with snapshots and exports relocatable markdown without overwriting", async () => {
  const root = await fixture();
  const imagePath = join(root, "original.png");
  await writeFile(imagePath, new Uint8Array([1, 2, 3]));
  const image = { alt: "Evidence", localPath: imagePath };
  const item = {
    ...detail,
    images: [image],
    descriptionBlocks: [{ type: "image" as const, image }],
    comments: [
      {
        ...detail.comments[0],
        id: "1",
        actor: "tester",
        content: "Observed",
        blocks: [
          { type: "text" as const, content: "Observed" },
          { type: "image" as const, image },
        ],
      },
    ],
  };
  const cache = new OfflineCache(join(root, "cache"));
  await cache.saveDetail(profile, item, [root]);
  await rm(imagePath);
  const cached = await cache.detail(profile, "bug", 7);
  if (!cached) throw new Error("Missing snapshot");
  expect(cached.comments[0]?.blocks?.[1]?.image?.localPath).toContain("image-001.png");
  const destination = join(root, "export");
  await writeDetailExport(cached, destination, [cache.root]);
  const markdown = await readFile(join(destination, "README.md"), "utf8");
  expect(markdown).toContain("attachments/image-001.png");
  expect(markdown).toContain("Observed");
  expect(markdown).toMatch(/### tester.*Observed.*!\[Evidence\]\(attachments\/image-001.png\)/s);
  expect(markdown).toContain("离线缓存");
  expect(markdown).not.toContain(root);
  expect(markdown).not.toContain("at-zentao");
  expect(await readFile(join(destination, "attachments", "image-001.png"))).toEqual(
    Buffer.from([1, 2, 3]),
  );
  // An existing folder is never written into unless replacing or copying was chosen.
  await expect(writeDetailExport(cached, destination, [cache.root])).rejects.toThrow();
  expect(await writeDetailExport(cached, destination, [cache.root], { conflict: "copy" })).toEqual({
    directory: `${destination}-2`,
    missing: 0,
  });
  await writeFile(join(destination, "stale.txt"), "old");
  expect(
    await writeDetailExport(cached, destination, [cache.root], { conflict: "replace" }),
  ).toEqual({
    directory: destination,
    missing: 0,
  });
  expect((await readdir(destination)).sort()).toEqual(["README.md", "attachments"]);
  expect((await readdir(root)).filter((name) => name.startsWith("export"))).toEqual([
    "export",
    "export-2",
  ]);
});

it("does not export images outside authorized storage and reports missing assets", async () => {
  const root = await fixture();
  const other = await fixture();
  const file = join(other, "private.png");
  await writeFile(file, "private");
  const destination = join(root, "export");
  await writeDetailExport({ ...detail, images: [{ localPath: file }] }, destination, [root]);
  expect(await readdir(join(destination, "attachments"))).toEqual([]);
  expect(await readFile(join(destination, "README.md"), "utf8")).toContain("未包含的图片: 1");
});

it("can exclude comments and their exclusive images without dropping shared body images", async () => {
  const root = await fixture();
  const shared = { localPath: join(root, "shared.png"), alt: "Shared" };
  const commentOnly = { localPath: join(root, "comment.png"), alt: "Comment evidence" };
  await writeFile(shared.localPath, "shared");
  await writeFile(commentOnly.localPath, "comment");
  const item = {
    ...detail,
    images: [shared, commentOnly],
    descriptionBlocks: [{ type: "image" as const, image: shared }],
    comments: [
      {
        id: "1",
        actor: "tester",
        content: "Private remark",
        blocks: [
          { type: "text" as const, content: "Private remark" },
          { type: "image" as const, image: shared },
          { type: "image" as const, image: commentOnly },
        ],
      },
    ],
  };
  const directory = join(root, "without-comments");
  await writeDetailExport(item, directory, [root], {
    includeComments: false,
  });
  const markdown = await readFile(join(directory, "README.md"), "utf8");
  expect(markdown).not.toContain("Private remark");
  expect(markdown).not.toContain("Comment evidence");
  expect(markdown).toContain("Shared");
  expect(markdown).not.toContain("## Agent 交接");
  expect(markdown).toContain("# Bug #7: A bug");
  // Planning metadata is not exported; status and the ZenTao link are.
  expect(markdown).toContain("- 状态:");
  expect(markdown).not.toMatch(/- (指派|预计开始|截止|优先级):/);
  expect(await readdir(join(directory, "attachments"))).toEqual(["image-001.png"]);
  expect(item.comments).toHaveLength(1);
});

it("evicts old snapshots with their images and honors the total byte cap", async () => {
  const root = await fixture();
  const cache = new OfflineCache(root, 100_000, 1);
  await cache.saveDetail(profile, detail, []);
  await cache.saveDetail(profile, { ...detail, id: 8 }, []);
  expect(await cache.detail(profile, "bug", 7)).toBeUndefined();
  expect(await cache.detail(profile, "bug", 8)).toBeDefined();
  const tiny = new OfflineCache(root, 50);
  await tiny.saveDetail(profile, detail, []);
  expect(await tiny.bytes()).toBeLessThanOrEqual(50);
  await tiny.clear();
  expect(await tiny.bytes()).toBe(0);
});
