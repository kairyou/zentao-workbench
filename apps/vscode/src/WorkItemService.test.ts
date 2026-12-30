import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("vscode", () => ({
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
}));

import { NodeZenTaoTransport, ZenTaoClient } from "@zentao-workbench/client";
import { WorkItemService } from "./WorkItemService";

afterEach(() => vi.restoreAllMocks());

it("shows names learned by a later concurrent list in personal and project lists and details", async () => {
  const storage = await mkdtemp(join(tmpdir(), "dev-toolkit-assignee-"));
  onTestFinished(() => rm(storage, { recursive: true, force: true }));
  let taskFinished!: () => void;
  const taskRead = new Promise<void>((resolve) => {
    taskFinished = resolve;
  });
  const paths: string[] = [];
  const list = ZenTaoClient.prototype.listWorkItems;
  vi.spyOn(ZenTaoClient.prototype, "listWorkItems").mockImplementation(async function (
    this: ZenTaoClient,
    kind,
    member,
    relation,
  ) {
    const result = await list.call(this, kind, member, relation);
    if (kind === "task") taskFinished();
    return result;
  });
  vi.spyOn(NodeZenTaoTransport.prototype, "request").mockImplementation(async ({ url }) => {
    const path = url.pathname;
    paths.push(path);
    const reply = (body: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(body) });
    if (path.endsWith("/users/login")) return reply({ token: "fixture-token" });
    if (path.endsWith("/api.php/v1/user")) return reply({ id: 7, account: "reader" });
    if (path.endsWith("/user-task-7.json")) return reply({ tasks: [], type: "assignedTo" });
    const task = { id: 1, name: "Work", status: "doing", assignedTo: "alice" };
    const pager = { recTotal: 1, recPerPage: 100, pageID: 1, pageTotal: 1 };
    if (path.includes("/user-task-7-")) return reply({ tasks: [task], pager });
    if (path.includes("/user-bug-7-")) {
      await taskRead;
      return reply({
        bugs: [{ ...task, status: "active" }],
        users: { alice: "<b>张开发</b>" },
        pager,
      });
    }
    if (path.endsWith("/executions/11/tasks"))
      return reply({ tasks: [task], page: 1, total: 1, limit: 50 });
    if (path.endsWith("/bugs/1"))
      return reply({
        ...task,
        status: "active",
        assignedTo: { account: "alice", realname: "张开发" },
      });
    throw new Error(`Unexpected request: ${path}`);
  });
  const service = new WorkItemService({
    globalStorageUri: { fsPath: storage },
    globalState: { get: () => undefined, update: async () => undefined },
  } as never);
  vi.spyOn(service, "prefetch").mockResolvedValue(undefined);
  await service.connect(
    { baseUrl: "http://zentao.test/", account: "reader", pollIntervalMinutes: 60, dueSoonDays: 3 },
    "fixture-only",
  );
  const result = await service.refresh(true);
  expect(result.tasks).toMatchObject([{ assignee: "张开发", assigneeAccount: "alice" }]);
  expect(result.bugs).toMatchObject([{ assignee: "张开发", assigneeAccount: "alice" }]);
  expect(paths.some((path) => path.endsWith("/users") || path.includes("/tasks/"))).toBe(false);
  expect(await service.projectTasks(11)).toMatchObject([
    { assignee: "张开发", assigneeAccount: "alice" },
  ]);
  expect(await service.detail("bug", 1)).toMatchObject({
    assignee: "张开发",
    assigneeAccount: "alice",
  });
});

it("rejects legacy or other-account pending snapshots on the same server", () => {
  const profile = {
    baseUrl: "http://zentao.test/",
    account: "alice",
    pollIntervalMinutes: 60,
    dueSoonDays: 3,
  };
  let cache: unknown = {
    version: 1,
    baseUrl: profile.baseUrl,
    tasks: [],
    bugs: [],
    updatedAt: "2026-09-29",
  };
  const service = new WorkItemService({ globalState: { get: () => cache } } as never);
  expect(service.cached(profile)).toBeUndefined();
  cache = { ...(cache as object), account: "bob" };
  expect(service.cached(profile)).toBeUndefined();
  cache = { ...(cache as object), account: "alice" };
  expect(service.cached(profile)).toBeDefined();
});

it("persists only details found in the login's own lists, not arbitrary opened IDs", async () => {
  const storage = await mkdtemp(join(tmpdir(), "dev-toolkit-offline-detail-"));
  onTestFinished(() => rm(storage, { recursive: true, force: true }));
  const profile = {
    baseUrl: "http://zentao.test/",
    account: "alice",
    pollIntervalMinutes: 60,
    dueSoonDays: 3,
  };
  const service = new WorkItemService({
    globalStorageUri: { fsPath: storage },
    globalState: { get: () => undefined },
  } as never);
  const detail = {
    kind: "task" as const,
    id: 12,
    title: "Own task",
    status: "进行中",
    statusKey: "doing",
    assignee: "alice",
    dueState: "none" as const,
    terminal: false,
    url: "http://zentao.test/task-view-12.html",
    description: "Saved description",
    availableActions: [],
    images: [],
    comments: [],
    offline: false,
  } satisfies import("@zentao-workbench/protocol").WorkItemDetailView;
  vi.spyOn(service, "cachedBrowse").mockImplementation(async (_profile, kind) =>
    kind === "task" ? { items: [detail], updatedAt: "2026-09-29" } : undefined,
  );
  await service.savePersonalDetail(profile, { ...detail, id: 99 });
  expect(await service.cachedDetail(profile, "task", 99)).toBeUndefined();
  await service.savePersonalDetail(profile, detail);
  expect(await service.cachedDetail(profile, "task", detail.id)).toMatchObject({
    description: detail.description,
  });
  await service.savePersonalDetail(profile, {
    ...detail,
    description: "Offline detail",
    offline: true,
  });
  expect(await service.cachedDetail(profile, "task", detail.id)).toMatchObject({
    description: detail.description,
  });
});

it("keeps related browsing complete and separate from the personal pending cache", async () => {
  vi.spyOn(ZenTaoClient.prototype, "connect").mockResolvedValue({
    user: { id: 7, account: "developer", displayName: "Developer" },
    capabilities: { apiVersion: "v2", routes: {} },
  });
  vi.spyOn(ZenTaoClient.prototype, "serializeCapabilityCache").mockReturnValue({
    version: 1,
    baseUrl: "http://zentao.test/",
    apiVersion: "v2",
    routes: {},
  });
  const query = vi
    .spyOn(ZenTaoClient.prototype, "listWorkItems")
    .mockImplementation(async (kind, userId) =>
      [false, true].map((isTerminal, index) => ({
        id: (userId === 42 ? 420 : 70) + index,
        kind,
        title: "<b>Work</b>",
        status: isTerminal ? "closed" : "doing",
        statusLabel: isTerminal ? "Closed" : "Doing",
        isTerminal,
        canonicalUrl: `http://zentao.test/${kind}-view-${index}.html`,
      })),
    );
  vi.spyOn(ZenTaoClient.prototype, "recentWorkItems").mockImplementation(async function (
    this: ZenTaoClient,
    kind,
    member,
    scope,
  ) {
    return { items: await this.listWorkItems(kind, member, scope), complete: true };
  });
  const update = vi.fn(async () => undefined);
  const service = new WorkItemService({ globalState: { get: () => undefined, update } } as never);
  await service.connect(
    {
      baseUrl: "http://zentao.test/",
      account: "developer",
      pollIntervalMinutes: 60,
      dueSoonDays: 3,
    },
    "fixture-only",
  );
  update.mockClear();
  const personal = await service.refresh(true);
  expect(personal.live).toBe(true);
  expect(personal.tasks).toMatchObject([{ id: 70, title: "Work" }]);
  expect(personal.bugs).toMatchObject([{ id: 70 }]);
  expect(query).toHaveBeenCalledWith("task", undefined, "assignedTo");
  expect(query).toHaveBeenCalledWith("bug", undefined, "assignedTo");
  // The union is newest first, like the client's own related list.
  expect(await service.browseItems("task", 7)).toMatchObject([
    { id: 71, terminal: true },
    { id: 70 },
  ]);
  expect(await service.browseItems("task", 42)).toMatchObject([{ id: 421 }, { id: 420 }]);
  expect(query).toHaveBeenLastCalledWith("task", 42, "canceledBy");
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith(
    "zentao.workItems.v1",
    expect.objectContaining({ tasks: personal.tasks, bugs: personal.bugs }),
  );
  vi.spyOn(service, "cached").mockReturnValue({
    version: 1,
    baseUrl: "http://zentao.test/",
    account: "developer",
    tasks: personal.tasks,
    bugs: personal.bugs,
    updatedAt: personal.updatedAt,
  });
  const reads = query.mock.calls.length;
  expect((await service.refresh()).live).toBe(false);
  expect(query).toHaveBeenCalledTimes(reads);
});

it("uploads screenshots before lifecycle writes and stops after upload or connection failure", async () => {
  vi.spyOn(ZenTaoClient.prototype, "serializeCapabilityCache").mockReturnValue({
    version: 1,
    baseUrl: "http://zentao.test/",
    apiVersion: "v2",
    routes: {},
  });
  vi.spyOn(ZenTaoClient.prototype, "connect").mockResolvedValue({
    user: { account: "developer", displayName: "Developer" },
    capabilities: { apiVersion: "v2", routes: {} },
  });
  const service = new WorkItemService({
    globalState: { get: () => undefined, update: async () => undefined },
  } as never);
  await service.connect(
    {
      baseUrl: "http://zentao.test/",
      account: "developer",
      pollIntervalMinutes: 60,
      dueSoonDays: 3,
    },
    "fixture-only",
  );
  const upload = vi
    .spyOn(ZenTaoClient.prototype, "uploadCommentImage")
    .mockResolvedValue("file-read-123.png");
  const finish = vi.spyOn(ZenTaoClient.prototype, "transitionTask").mockResolvedValue({ ok: true });
  const payload = {
    kind: "task" as const,
    id: 12,
    action: "finish-task" as const,
    comment: "Verified <script>&\nDone",
    images: [{ dataUrl: "data:image/png;base64,iVBORw0KGgo=" }],
  };
  await service.submitAction(payload);
  expect(finish).toHaveBeenCalledWith(
    12,
    expect.objectContaining({
      uid: upload.mock.calls[0]?.[2],
      comment:
        'Verified &lt;script&gt;&amp;<br />Done\n<p><img src="file-read-123.png" alt="screenshot" /></p>',
    }),
    expect.any(Function),
  );
  expect(upload.mock.invocationCallOrder[0]).toBeLessThan(finish.mock.invocationCallOrder[0] ?? 0);
  finish.mockClear();
  upload.mockClear();
  await service.submitAction({
    ...payload,
    images: Array.from({ length: 4 }, () => ({ dataUrl: "data:image/png;base64,iVBORw0KGgo=" })),
    commentContent: [
      { type: "text", text: "Before <script>\n" },
      { type: "image", imageIndex: 0 },
      { type: "text", text: "Middle & after" },
      { type: "image", imageIndex: 1 },
      { type: "image", imageIndex: 2 },
      { type: "image", imageIndex: 3 },
      { type: "text", text: "End" },
    ],
  });
  expect(upload).toHaveBeenCalledTimes(4);
  const tag = '<img src="file-read-123.png" alt="screenshot" />';
  expect(finish).toHaveBeenCalledWith(
    12,
    expect.objectContaining({
      comment: `Before &lt;script&gt;<br />${tag}Middle &amp; after${tag}${tag}${tag}End`,
    }),
    expect.any(Function),
  );
  upload.mockClear();
  finish.mockClear();
  for (const commentContent of [
    [{ type: "image", imageIndex: 2 }],
    [{ type: "image", imageIndex: -1 }],
    [{ type: "image", imageIndex: 0.5 }],
    [{ type: "html", text: "<script>" }],
    [{ type: "text", text: "Unused image" }],
  ]) {
    await expect(service.submitAction({ ...payload, commentContent } as never)).rejects.toThrow();
  }
  expect(upload).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
  await service.submitAction({
    ...payload,
    images: [],
    commentContent: [{ type: "text", text: "<img src=x onerror=alert(1)>" }],
  });
  expect(finish).toHaveBeenCalledWith(
    12,
    expect.objectContaining({ comment: "&lt;img src=x onerror=alert(1)&gt;" }),
    expect.any(Function),
  );
  finish.mockClear();
  upload.mockRejectedValueOnce(new Error("Upload failed"));
  await expect(service.submitAction(payload)).rejects.toThrow("Upload failed");
  expect(finish).not.toHaveBeenCalled();
  let online = true;
  upload.mockImplementationOnce(async () => {
    online = false;
    return "file-read-123.png";
  });
  await expect(service.submitAction(payload, () => online)).rejects.toThrow("连接或工作项已变化");
  expect(finish).not.toHaveBeenCalled();
  upload.mockClear();
  await expect(
    service.submitAction({ ...payload, images: [{ dataUrl: "data:image/svg+xml;base64,AAAA" }] }),
  ).rejects.toThrow("截图格式无效");
  expect(upload).not.toHaveBeenCalled();
  upload.mockImplementationOnce(async () => {
    service.clear();
    return "file-read-123.png";
  });
  await expect(service.submitAction(payload)).rejects.toThrow("连接或工作项已变化");
  expect(finish).not.toHaveBeenCalled();
});

describe("shared session across IDE windows", () => {
  it("signs in once for every window and follows the Token another window signed in with", async () => {
    let logins = 0;
    const live = new Set<string>();
    const used: string[] = [];
    const server = createServer((request, response) => {
      const path = request.url ?? "";
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (path.endsWith("/api.php/v2/users/login")) {
        logins += 1;
        live.add(`token-${logins}`);
        return send(200, { token: `token-${logins}` });
      }
      const token = String(request.headers.token);
      used.push(token);
      if (!live.has(token)) return send(401, {});
      if (path.endsWith("/api.php/v1/user")) return send(200, { id: 7, account: "developer" });
      response.writeHead(200, { "Content-Type": "image/png" });
      response.end(Buffer.from([1]));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const storage = await mkdtemp(join(tmpdir(), "dev-toolkit-session-"));
    try {
      const { port } = server.address() as AddressInfo;
      const profile = {
        baseUrl: `http://127.0.0.1:${port}/`,
        account: "developer",
        pollIntervalMinutes: 60,
        dueSoonDays: 3,
      };
      // Every window sees the same global state and SecretStorage.
      const state = new Map<string, unknown>();
      const secrets = new Map<string, string>();
      const window = () =>
        new WorkItemService({
          globalStorageUri: { fsPath: storage },
          globalState: {
            get: (key: string) => state.get(key),
            update: async (key: string, value: unknown) => void state.set(key, value),
          },
          secrets: {
            get: async (key: string) => secrets.get(key),
            store: async (key: string, value: string) => void secrets.set(key, value),
            delete: async (key: string) => void secrets.delete(key),
          },
        } as never);
      const first = window();
      const second = window();
      await first.connect(profile, "fixture-only");
      await second.connect(profile, "fixture-only");
      expect(logins).toBe(1);
      // Another account's Token is never used, and a typed password always signs in.
      await window().connect({ ...profile, account: "other" }, "fixture-only");
      expect(logins).toBe(2);
      await window().connect(profile, "fixture-only", { reuseSession: false });
      expect(logins).toBe(3);
      // The first window's session ends; it signs in again and shares the new Token.
      live.clear();
      await first.restoreImage("data/upload/a.png");
      expect(logins).toBe(4);
      expect(JSON.parse(secrets.get("zentao.session") ?? "{}")).toMatchObject({
        account: "developer",
        token: "token-4",
      });
      // The second window switches to it instead of signing in on its own.
      await second.adoptSharedSession();
      await second.restoreImage("data/upload/b.png");
      expect(used.at(-1)).toBe("token-4");
      expect(logins).toBe(4);
      await first.forgetSession();
      expect(secrets.has("zentao.session")).toBe(false);
    } finally {
      server.close();
      await rm(storage, { recursive: true, force: true });
    }
  });
});

describe("related list refresh cost", () => {
  it("rereads only assignment in the background and shares it with personal reminders", async () => {
    vi.spyOn(ZenTaoClient.prototype, "connect").mockResolvedValue({
      user: { id: 7, account: "developer", displayName: "Developer" },
      capabilities: { apiVersion: "v2", routes: {} },
    });
    vi.spyOn(ZenTaoClient.prototype, "serializeCapabilityCache").mockReturnValue({
      version: 1,
      baseUrl: "http://zentao.test/",
      apiVersion: "v2",
      routes: {},
    });
    const query = vi
      .spyOn(ZenTaoClient.prototype, "listWorkItems")
      .mockImplementation(async (kind, _member, scope) => [
        {
          id: scope === "assignedTo" ? 1 : 2,
          kind,
          title: String(scope),
          status: "doing",
          statusLabel: "Doing",
          isTerminal: false,
          canonicalUrl: `http://zentao.test/${kind}-view-1.html`,
        },
      ]);
    // History relations read their newest page; "openedBy" has more than that.
    const recent = vi
      .spyOn(ZenTaoClient.prototype, "recentWorkItems")
      .mockImplementation(async function (this: ZenTaoClient, kind, member, scope) {
        return {
          items: await this.listWorkItems(kind, member, scope),
          complete: scope !== "openedBy",
        };
      });
    const service = new WorkItemService({
      globalState: { get: () => undefined, update: async () => undefined },
    } as never);
    await service.connect(
      {
        baseUrl: "http://zentao.test/",
        account: "developer",
        pollIntervalMinutes: 60,
        dueSoonDays: 3,
      },
      "fixture-only",
    );
    const scopes = () => query.mock.calls.map(([kind, , scope]) => `${kind}:${scope}`);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    // A full load reads every relation.
    await service.browseItems("task", undefined, { full: true });
    expect(scopes()).toEqual([
      "task:assignedTo",
      "task:openedBy",
      "task:finishedBy",
      "task:closedBy",
      "task:canceledBy",
    ]);
    // Reminders right after reuse that assignment read; Bugs were not read yet.
    query.mockClear();
    await service.refresh();
    expect(scopes()).toEqual(["bug:assignedTo"]);
    // A manual refresh joins the current list's read but refreshes the other kind.
    query.mockClear();
    const manualRefreshStartedAt = ++now;
    await service.browseItems("task", undefined, { full: true });
    query.mockClear();
    expect(await service.refresh(true, manualRefreshStartedAt)).toMatchObject({ live: true });
    expect(scopes()).toEqual(["bug:assignedTo"]);
    // A background refresh rereads assignment only and keeps the history relations.
    query.mockClear();
    now += 5 * 60_000;
    const items = await service.browseItems("task", undefined, { full: false });
    expect(scopes()).toEqual(["task:assignedTo"]);
    expect(items.map((item) => item.relations)).toEqual([
      ["openedBy", "finishedBy", "closedBy", "canceledBy"],
      ["assignedTo"],
    ]);
    // History is reread once it is 30 minutes old.
    query.mockClear();
    now += 30 * 60_000;
    await service.browseItems("task", undefined, { full: false });
    expect(scopes()).toHaveLength(5);
    // A write invalidates both, so the next reads go to the server.
    query.mockClear();
    await service.invalidateCache();
    await service.refresh();
    expect(scopes()).toEqual(["task:assignedTo", "bug:assignedTo"]);
    // History beyond the newest page was left out, so the list offers loading all.
    expect(service.historyLimited("task")).toBe(false);
    await service.browseItems("task", undefined, { full: true });
    expect(service.historyLimited("task")).toBe(true);
    expect(recent).toHaveBeenCalledWith("task", undefined, "openedBy");
    // Loading all reads every history relation completely, and it holds for the session,
    // even across a write.
    recent.mockClear();
    await service.browseItems("task", undefined, { full: true, allHistory: true });
    expect(recent).not.toHaveBeenCalled();
    expect(service.historyLimited("task")).toBe(false);
    await service.invalidateCache();
    await service.browseItems("task", undefined, { full: true });
    expect(recent).not.toHaveBeenCalled();
    expect(service.historyLimited("task")).toBe(false);
    // Other lists still read only the newest page.
    await service.browseItems("bug", undefined, { full: true });
    expect(recent).toHaveBeenCalledWith("bug", undefined, "openedBy");
    expect(service.historyLimited("bug")).toBe(true);
  });

  it("marks only the final own commented action editable and validates existing-image refs on edit", async () => {
    const service = new WorkItemService({
      globalStorageUri: undefined,
      globalState: { get: () => undefined, update: async () => undefined },
      secrets: {
        get: async () => undefined,
        store: async () => undefined,
        delete: async () => undefined,
      },
    } as never);
    const editComment = vi.fn(async () => ({ ok: true as const }));
    const client = {
      connect: async () => ({
        user: { id: 7, account: "developer", displayName: "开发者" },
        capabilities: { apiVersion: "v1" as const, routes: {} },
      }),
      serializeCapabilityCache: () => ({
        version: 1 as const,
        baseUrl: "http://zentao.local/",
        apiVersion: "v1" as const,
        routes: {},
      }),
      assigneeDisplayName: () => "开发者",
      getTask: async () => ({
        id: 12,
        kind: "task" as const,
        title: "修复接口",
        status: "doing",
        statusLabel: "进行中",
        isTerminal: false,
        canonicalUrl: "http://zentao.local/task-view-12.html",
        description: "",
        images: [{ url: "/zentao/file-read-9.png", alt: "旧图" }],
        comments: [
          {
            id: "10",
            author: "开发者",
            actorAccount: "developer",
            content: "第一条",
            hasComment: true,
            commentHtml: "第一条",
          },
          {
            id: "11",
            author: "开发者",
            content: '<p>原备注</p><img src="/zentao/file-read-9.png" alt="旧图" />',
            hasComment: true,
            commentHtml: '<p>原备注</p><img src="/zentao/file-read-9.png" alt="旧图" />',
          },
        ],
        availableActions: ["comment" as const],
      }),
      listTaskEfforts: async () => [],
      editComment,
    };
    const origConnect = ZenTaoClient.prototype.connect;
    vi.spyOn(ZenTaoClient.prototype, "connect").mockImplementation(client.connect);
    vi.spyOn(ZenTaoClient.prototype, "serializeCapabilityCache").mockImplementation(
      client.serializeCapabilityCache,
    );
    vi.spyOn(ZenTaoClient.prototype, "getTask").mockImplementation(client.getTask);
    vi.spyOn(ZenTaoClient.prototype, "listTaskEfforts").mockImplementation(client.listTaskEfforts);
    vi.spyOn(ZenTaoClient.prototype, "editComment").mockImplementation(editComment);
    try {
      await service.connect(
        {
          baseUrl: "http://zentao.local/",
          account: "developer",
          pollIntervalMinutes: 60,
          dueSoonDays: 3,
        },
        "fixture-only",
      );
      const detail = await service.detail("task", 12);
      expect(detail.comments[0]?.editable).toBeUndefined();
      expect(detail.comments[1]?.editable).toBe(true);
      const existingRef = detail.comments[1]?.blocks?.find((b) => b.type === "image")?.image
        ?.imageId;
      expect(existingRef).toBeTruthy();

      await expect(
        service.submitAction({
          kind: "task",
          id: 12,
          action: "edit-comment",
          actionId: 11,
          comment: "改后",
          commentContent: [
            { type: "text", text: "改后" },
            { type: "existing-image", ref: "forged-ref" },
          ],
        }),
      ).rejects.toThrow("图片引用无效");
      expect(editComment).not.toHaveBeenCalled();

      await service.submitAction({
        kind: "task",
        id: 12,
        action: "edit-comment",
        actionId: 11,
        comment: "改后",
        commentContent: [
          { type: "text", text: "改后" },
          { type: "existing-image", ref: existingRef as string, alt: "旧图" },
        ],
      });
      expect(editComment).toHaveBeenCalledWith(
        "task",
        12,
        11,
        '改后<img src="/zentao/file-read-9.png" alt="旧图" />',
        undefined,
        expect.any(Function),
      );
    } finally {
      ZenTaoClient.prototype.connect = origConnect;
      vi.restoreAllMocks();
    }
  });
});
