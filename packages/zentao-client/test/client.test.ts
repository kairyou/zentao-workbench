import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NodeZenTaoTransport,
  normalizeBaseUrl,
  resolveEndpoint,
  ZenTaoClient,
  ZenTaoError,
  type ZenTaoRequest,
  type ZenTaoTransport,
} from "../src/index.js";
import { normalizeDetail, normalizeSummary } from "../src/normalize.js";
import { bufferResponse } from "../src/transport.js";
import { workItemStatusOptions } from "../src/work-item-status.js";

const execFileAsync = promisify(execFile);
const servers: Array<http.Server | https.Server> = [];

describe("project workbench browser", () => {
  function fixture(reply: (url: URL) => { status?: number; body: unknown }) {
    const requests: URL[] = [];
    const client = new ZenTaoClient({
      baseUrl: "https://zt.example/zentao/",
      account: "reader",
      password: "fixture-password",
      transport: {
        request: async ({ url, headers }) => {
          if (url.pathname.endsWith("/users/login"))
            return { status: 200, headers: {}, body: JSON.stringify({ token: "fixture-token" }) };
          expect(headers?.Cookie).toBeUndefined();
          requests.push(url);
          const response = reply(url);
          return {
            status: response.status ?? 200,
            headers: {},
            body: JSON.stringify(response.body),
          };
        },
      },
    });
    return { client, requests };
  }

  it("reads all projects of the selected program and executions in server-sized pages", async () => {
    const f = fixture((url) => {
      expect(url.searchParams.get("status")).toBe("all");
      expect(url.searchParams.get("order")).toBe("id_asc");
      const page = Number(url.searchParams.get("page"));
      if (url.pathname.endsWith("/projects")) {
        expect(url.searchParams.get("involved")).toBe("0");
        expect(url.searchParams.get("program")).toBe("101");
        return {
          body: {
            projects: [
              {
                id: page,
                name: `Project ${page}`,
                status: "doing",
                multiple: page === 1 ? "1" : "0",
                begin: "0000-00-00",
                end: "2026-10-23",
              },
            ],
            page,
            total: 2,
            limit: 1,
          },
        };
      }
      expect(url.pathname).toBe("/zentao/api.php/v1/projects/1/executions");
      expect(url.searchParams.get("mergeChildren")).toBe("0");
      return {
        body: {
          executions: [
            {
              id: 10 + page,
              project: 1,
              name: `Execution ${page}`,
              status: page === 1 ? "wait" : "closed",
            },
          ],
          page,
          total: 2,
          limit: 1,
        },
      };
    });
    expect(await f.client.browseProjects(101)).toMatchObject([
      { id: 1, multiple: true, startDate: undefined, endDate: "2026-10-23" },
      { id: 2, multiple: false },
    ]);
    expect(await f.client.projectExecutions(1)).toMatchObject([
      { id: 11, projectId: 1, status: "wait" },
      { id: 12, status: "closed" },
    ]);
    expect(f.requests).toHaveLength(4);
  });

  it("reads the native program tree in one lightweight request without the default list page cap", async () => {
    const f = fixture((url) => {
      expect(url.pathname).toBe("/zentao/api.php/v1/programs");
      expect(url.searchParams.get("fields")).toBe("dropmenu");
      expect(url.searchParams.get("showClosed")).toBe("1");
      return {
        body: Array.from({ length: 101 }, (_, index) => ({
          id: index + 1,
          name: `Program ${index + 1}`,
          parent: 0,
          ...(index === 0 ? { children: [{ id: 201, name: "Subprogram", parent: "1" }] } : {}),
        })),
      };
    });
    const programs = await f.client.browsePrograms();
    expect(programs).toHaveLength(102);
    expect(programs[1]).toEqual({ id: 201, name: "Subprogram", parent: 1 });
    expect(f.requests).toHaveLength(1);
  });

  it.each(
    [
      { programs: [] },
      [{ id: 1, name: "Program", parent: 0, children: [{ id: 1, name: "Duplicate", parent: 1 }] }],
      [
        {
          id: 1,
          name: "Program",
          parent: 0,
          children: [{ id: 2, name: "Wrong parent", parent: 9 }],
        },
      ],
      [{ id: 1, name: "Program", parent: 0, children: "invalid" }],
      [{ id: 1, name: "", parent: 0 }],
    ].map((body) => ({ body })),
  )(
    "rejects malformed program directories instead of broadening project scope: %j",
    async ({ body }) => {
      const f = fixture(() => ({ body }));
      await expect(f.client.browsePrograms()).rejects.toMatchObject({ code: "response_error" });
      expect(f.requests).toHaveLength(1);
    },
  );

  it("preserves an empty program directory and permission failures, and rejects an invalid scope", async () => {
    const empty = fixture(() => ({ body: [] }));
    expect(await empty.client.browsePrograms()).toEqual([]);
    await expect(empty.client.browseProjects(0)).rejects.toMatchObject({
      code: "validation_error",
    });
    expect(empty.requests).toHaveLength(1);
    const denied = fixture(() => ({ status: 403, body: { error: "Access not allowed" } }));
    await expect(denied.client.browsePrograms()).rejects.toBeInstanceOf(ZenTaoError);
  });

  it("flattens older nested child tasks before checking pagination, retaining completed tasks", async () => {
    const f = fixture((url) => {
      expect(url.pathname).toBe("/zentao/api.php/v1/executions/11/tasks");
      expect(url.searchParams.get("status")).toBe("all");
      expect(url.searchParams.get("limit")).toBe("50");
      const page = Number(url.searchParams.get("page"));
      const tasks =
        page === 1
          ? [
              {
                id: 1,
                name: "Parent",
                status: "done",
                assignedTo: { account: "alice", realname: "Alice" },
                children: {
                  2: {
                    id: 2,
                    name: "Child",
                    status: "wait",
                    assignedTo: "bob",
                    assignedToRealName: "李测试",
                  },
                },
              },
            ]
          : [{ id: 3, name: "Closed", status: "closed", children: [] }];
      return { body: { tasks, page, limit: 2, total: 3 } };
    });
    expect(await f.client.browseExecutionTasks(11)).toMatchObject([
      { id: 1, status: "done", isTerminal: true, assignedAccount: "alice" },
      { id: 2, status: "wait", assignedTo: "李测试", assignedAccount: "bob" },
      { id: 3, status: "closed", isTerminal: true },
    ]);
    expect(f.requests).toHaveLength(2);
  });

  it("reads scope Bugs and requirements, recovering the stored Bug status from display states", async () => {
    const f = fixture((url) => {
      if (url.pathname.endsWith("/bugs"))
        return {
          body: {
            page: 1,
            limit: 100,
            total: 5,
            bugs: [
              { id: 1, title: "Confirmed", status: "confirmed", statusName: "已确认" },
              { id: 2, title: "Late", status: "delay", deadline: "2026-01-01" },
              {
                id: 3,
                title: "Postponed",
                status: "postponed",
                resolution: "postponed",
                resolvedBy: { account: "alice" },
                resolvedDate: "2026-02-01 10:00:00",
              },
              {
                id: 4,
                title: "Story changed",
                status: "storyChanged",
                closedBy: "bob",
                closedDate: "2026-02-02 10:00:00",
              },
              { id: 5, title: "Resolved", status: "resolved", statusName: "已解决" },
            ],
          },
        };
      return {
        body: {
          page: 1,
          limit: 100,
          total: 1,
          stories: [{ id: 9, title: "Story", status: "active", stage: "developing" }],
        },
      };
    });
    const bugs = await f.client.browseScopeBugs({ projectId: 1, executionId: 11 });
    expect(bugs.map((bug) => [bug.id, bug.status, bug.statusLabel])).toEqual([
      [1, "active", "激活"],
      [2, "active", "激活"],
      [3, "resolved", "已解决"],
      [4, "closed", "已关闭"],
      [5, "resolved", "已解决"],
    ]);
    expect(await f.client.browseScopeStories({ projectId: 2 })).toMatchObject([
      { id: 9, kind: "story", status: "active", stage: "developing" },
    ]);
    expect(
      f.requests.map((url) => [
        url.pathname.replace(/^.*api\.php\/v1/, ""),
        url.searchParams.get("status"),
      ]),
    ).toEqual([
      ["/executions/11/bugs", "all"],
      ["/projects/2/stories", "all"],
    ]);
  });

  it.each(["missing-page", "repeated-id", "short-page", "changed-total"])(
    "rejects %s rather than displaying an incomplete team list",
    async (mode) => {
      const f = fixture((url) => {
        const page = Number(url.searchParams.get("page"));
        return {
          body: {
            tasks:
              mode === "short-page"
                ? []
                : [{ id: mode === "repeated-id" ? 1 : page, status: "doing", name: "Task" }],
            page: mode === "missing-page" ? undefined : page,
            total: mode === "changed-total" && page === 2 ? 3 : 2,
            limit: 1,
          },
        };
      });
      await expect(f.client.browseExecutionTasks(11)).rejects.toMatchObject({
        code: "response_error",
      });
    },
  );

  it("preserves permission failures and rejects execution scope mismatches", async () => {
    const denied = fixture(() => ({ status: 403, body: { error: "Access not allowed" } }));
    await expect(denied.client.browseProjects(101)).rejects.toBeInstanceOf(ZenTaoError);
    const wrongProject = fixture(() => ({
      body: {
        page: 1,
        limit: 100,
        total: 1,
        executions: [{ id: 11, project: 2, name: "Other", status: "doing" }],
      },
    }));
    await expect(wrongProject.client.projectExecutions(1)).rejects.toThrow("归属");
  });
});

describe("multi-assignee reminder task search", () => {
  const row = (id: number, account = "alice") => ({
    id,
    name: `Task ${id}`,
    assignedTo: { account, realname: "Display name" },
    status: "wait",
    project: 11,
    execution: 22,
    deadline: "2026-10-15",
  });
  function fixture(reply: (url: URL) => { status?: number; body: unknown }) {
    const requests: URL[] = [];
    const client = new ZenTaoClient({
      baseUrl: "https://zt.example/zentao/",
      account: "reader",
      password: "fixture-password",
      transport: {
        request: async ({ url }) => {
          if (url.pathname.endsWith("/users/login"))
            return { status: 200, headers: {}, body: JSON.stringify({ token: "fixture-token" }) };
          requests.push(url);
          const result = reply(url);
          return { status: result.status ?? 200, headers: {}, body: JSON.stringify(result.body) };
        },
      },
    });
    return { client, requests };
  }
  const empty = { tasks: [], total: 0, limit: 1000, page: 1 };

  it("filters several accounts in one query, exhausts pages and caches the search check", async () => {
    const f = fixture((url) => {
      expect(url.pathname).toBe("/zentao/api.php/v1/tasks");
      expect(url.searchParams.get("assignedTo")).toBe("alice,bob");
      expect(url.searchParams.get("status")).toBe("wait,doing,pause");
      expect(url.searchParams.get("order")).toBe("id_asc");
      if (url.searchParams.get("id") === "-1") return { body: empty };
      const page = Number(url.searchParams.get("page"));
      return {
        body: { tasks: [row(page, page === 1 ? "alice" : "bob")], page, total: 2, limit: 1 },
      };
    });
    expect(await f.client.searchAssignedTasks(["bob", "alice", "alice"])).toMatchObject([
      { id: 1, assignedAccount: "alice", projectId: 11, executionId: 22, deadline: "2026-10-15" },
      { id: 2, assignedAccount: "bob" },
    ]);
    expect(f.requests).toHaveLength(3); // Two data pages and one read-only compatibility check.
    await f.client.searchAssignedTasks(["alice", "bob"]);
    expect(f.requests).toHaveLength(5);
    expect(f.requests.filter((url) => url.searchParams.has("id"))).toHaveLength(1);
  });

  it("bounds account chunks without querying one account at a time or expanding an empty scope", async () => {
    const accounts = Array.from({ length: 61 }, (_, i) => `member${String(i).padStart(3, "0")}`);
    const f = fixture((url) => {
      if (url.searchParams.has("id")) return { body: empty };
      const chunk = url.searchParams.get("assignedTo")?.split(",") ?? [];
      expect(chunk.length).toBeLessThanOrEqual(50);
      expect(encodeURIComponent(chunk.join(",")).length).toBeLessThanOrEqual(1500);
      return {
        body: {
          tasks: chunk.map((account) => row(accounts.indexOf(account) + 1, account)),
          total: chunk.length,
          limit: 1000,
          page: 1,
        },
      };
    });
    expect(await f.client.searchAssignedTasks([])).toEqual([]);
    expect(f.requests).toHaveLength(0);
    expect(await f.client.searchAssignedTasks(["unsafe,account"])).toBeUndefined();
    expect(f.requests).toHaveLength(0);
    expect(await f.client.searchAssignedTasks(accounts)).toHaveLength(61);
    expect(f.requests).toHaveLength(3); // Two chunks plus one compatibility check.
  });

  it.each(["missing", "ignored", "empty", "wrong-assignee"])(
    "uses the compatibility path for %s search and remembers the choice",
    async (mode) => {
      const f = fixture(() =>
        mode === "missing"
          ? { status: 404, body: { message: "Route not found" } }
          : {
              body:
                mode === "empty"
                  ? empty
                  : {
                      tasks: [row(1, mode === "wrong-assignee" ? "other" : "alice")],
                      page: 1,
                      total: 1,
                      limit: 1000,
                    },
            },
      );
      expect(await f.client.searchAssignedTasks(["alice"])).toBeUndefined();
      const count = f.requests.length;
      expect(count).toBe(mode === "ignored" ? 2 : 1);
      expect(await f.client.searchAssignedTasks(["alice", "bob"])).toBeUndefined();
      expect(f.requests).toHaveLength(count);
    },
  );

  it.each([403, 429, 500])("does not turn HTTP %s into a compatibility retry", async (status) => {
    const f = fixture(() => ({ status, body: { message: "Query failed" } }));
    await expect(f.client.searchAssignedTasks(["alice"])).rejects.toBeInstanceOf(ZenTaoError);
    expect(f.requests).toHaveLength(1);
  });

  it("keeps an unconfirmed search on the classic path for ten minutes, then checks again", async () => {
    vi.useFakeTimers();
    try {
      let supportsControl = false;
      const f = fixture((url) =>
        url.searchParams.has("id")
          ? supportsControl
            ? { body: empty }
            : { status: 400, body: { message: "ID must be positive" } }
          : { body: { tasks: [row(1)], page: 1, total: 1, limit: 1000 } },
      );
      expect(await f.client.searchAssignedTasks(["alice"])).toBeUndefined();
      supportsControl = true;
      expect(await f.client.searchAssignedTasks(["alice"])).toBeUndefined();
      expect(f.requests).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(600_001);
      expect(await f.client.searchAssignedTasks(["alice"])).toHaveLength(1);
      expect(f.requests).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips tasks no reminder scope can hold, matches accounts regardless of case and pages by 200", async () => {
    const f = fixture((url) => {
      if (url.searchParams.has("id")) return { body: empty };
      expect(url.searchParams.get("limit")).toBe("200");
      return {
        body: {
          // Legacy data elsewhere in the instance must not fail everyone's reminders.
          tasks: [row(1, "Alice"), { ...row(2), project: 0 }, { ...row(3), execution: undefined }],
          page: 1,
          total: 3,
          limit: 200,
        },
      };
    });
    expect(await f.client.searchAssignedTasks(["alice"])).toMatchObject([
      { id: 1, assignedAccount: "alice" },
    ]);
  });

  it.each(["repeat", "total-change", "missing-row", "wrong-filter", "bad-pager"])(
    "rejects %s rather than returning partial results",
    async (mode) => {
      const f = fixture((url) => {
        if (url.searchParams.has("id")) return { body: empty };
        const page = Number(url.searchParams.get("page"));
        const task = row(mode === "repeat" ? 1 : page);
        return {
          body: {
            tasks:
              mode === "missing-row" && page === 2
                ? []
                : [
                    {
                      ...task,
                      ...(mode === "wrong-filter" && page === 2
                        ? { assignedTo: { account: "other" } }
                        : {}),
                    },
                  ],
            total: mode === "total-change" && page === 2 ? 3 : 2,
            limit: mode === "bad-pager" ? undefined : 1,
            page,
          },
        };
      });
      await expect(f.client.searchAssignedTasks(["alice"])).rejects.toMatchObject({
        code: "response_error",
      });
      expect(f.requests.every((url) => url.pathname.endsWith("/api.php/v1/tasks"))).toBe(true);
    },
  );
});

it.each(["task", "bug", "story"] as const)(
  "unions only supported %s relations with complete pages and provenance",
  async (kind) => {
    const scopes: Record<string, string[]> = {
      task: ["assignedTo", "openedBy", "finishedBy", "closedBy", "canceledBy"],
      bug: ["assignedTo", "openedBy", "resolvedBy", "closedBy"],
      story: ["assignedTo", "openedBy", "reviewedBy", "closedBy"],
    };
    const requested: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (orderedUserListProbe(path, response)) return;
      const match = path.match(
        /user-(task|bug|story)-42-(?:story-)?(\w+)-id_desc-0-100-(\d+)\.json$/,
      );
      if (!match) return json(response, 404, { message: "Unexpected route" });
      const scope = match[2] ?? "";
      const page = Number(match[3]);
      requested.push(`${scope}:${page}`);
      const total = scope === "openedBy" ? 2 : 1;
      return json(response, 200, {
        [kind === "task" ? "tasks" : kind === "bug" ? "bugs" : "stories"]: [
          {
            id: page,
            name: "Related",
            title: "Related",
            type: "story",
            status: page === 2 ? "closed" : "active",
          },
        ],
        pager: { recTotal: total, recPerPage: 1, pageID: page, pageTotal: total },
      });
    });
    const items = await createClient(baseUrl).listWorkItems(kind, 42, "related");
    expect(items.map((item) => item.id)).toEqual([2, 1]);
    expect(items[0]).toMatchObject({ isTerminal: true, relations: ["openedBy"] });
    expect(items[1]?.relations).toEqual(scopes[kind]);
    expect(requested).toEqual(
      scopes[kind]?.flatMap((scope) =>
        scope === "openedBy" ? ["openedBy:1", "openedBy:2"] : [`${scope}:1`],
      ),
    );
  },
);

it("reuses permitted response names for old task rows and resets names on reconnect", async () => {
  const baseUrl = await startHttp((request, response) => {
    const path = requestPath(request);
    if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
    if (path.endsWith("/api.php/v1/user"))
      return json(response, 200, {
        data: { user: { id: 7, account: "reader", realname: "阅读者" } },
      });
    if (orderedUserListProbe(path, response)) return;
    const bug = path.includes("/user-bug-");
    return json(response, 200, {
      [bug ? "bugs" : "tasks"]: [{ id: 1, name: "Work", status: "doing", assignedTo: "alice" }],
      ...(bug
        ? { users: { alice: "张开发", blank: " " } }
        : { user: { id: 42, account: "viewed", realname: "当前成员" } }),
      pager: { recTotal: 1, recPerPage: 100, pageID: 1, pageTotal: 1 },
    });
  });
  const client = createClient(baseUrl);
  await client.connect();
  expect(client.assigneeDisplayName({ assignedTo: "reader", assignedAccount: "reader" })).toBe(
    "阅读者",
  );
  const [task] = await client.listWorkItems("task", 42);
  if (!task) throw new Error("Missing fixture");
  expect(task.assignedTo).toBe("alice");
  expect(client.assigneeDisplayName({ assignedAccount: "viewed", assignedTo: "viewed" })).toBe(
    "当前成员",
  );
  await client.listWorkItems("bug", 42);
  expect(client.assigneeDisplayName(task)).toBe("张开发");
  expect(client.assigneeDisplayName({ assignedAccount: "alice", assignedTo: "详情姓名" })).toBe(
    "详情姓名",
  );
  expect(client.assigneeDisplayName({ assignedAccount: "blank", assignedTo: "blank" })).toBe(
    "blank",
  );
  expect(createClient(baseUrl).assigneeDisplayName(task)).toBe("alice");
  await client.connect();
  expect(client.assigneeDisplayName(task)).toBe("alice");
});

it("rejects partial relation unions and unsafe unscoped relations", async () => {
  const requested: string[] = [];
  const baseUrl = await startHttp((request, response) => {
    const path = requestPath(request);
    requested.push(path);
    if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
    if (path.includes("openedBy")) return json(response, 403, { message: "Permission denied" });
    return json(response, 200, {
      bugs: [{ id: 12, title: "Assigned", status: "active" }],
      pager: { recTotal: 1, recPerPage: 50, pageID: 1, pageTotal: 1 },
    });
  });
  const client = createClient(baseUrl);
  await expect(client.listWorkItems("bug", 42, "related")).rejects.toThrow();
  const before = requested.length;
  for (const scope of ["all", "unknown", "finishedBy"])
    await expect(client.listWorkItems("story", 42, scope as never)).rejects.toMatchObject({
      code: "validation_error",
    });
  expect(requested).toHaveLength(before);
});

it.each([
  [0, undefined, undefined],
  [0, 0, undefined],
  [4, undefined, undefined],
  [4, 0, undefined],
  [4, 2, undefined],
  [4, 1.5, 1],
  [4, -1, undefined],
  [4, Number.NaN, undefined],
] as const)(
  "finishes with %s prior hours, %s added hours and %s member hours",
  async (consumed, hours, myConsumed) => {
    let postedBody: string | undefined;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/task-finish-7.json")) {
        if (request.method === "POST") {
          let body = "";
          request.on("data", (chunk) => {
            body += String(chunk);
          });
          request.on("end", () => {
            postedBody = body;
            json(response, 200, { result: "success" });
          });
          return;
        }
        return json(response, 200, {
          task: { consumed, myConsumed, left: 2, assignedTo: "developer", nextBy: "owner" },
        });
      }
      return json(response, 404, { message: "missing" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    if (hours !== undefined && (!Number.isFinite(hours) || hours < 0)) {
      await expect(
        client.transitionTask(7, { action: "finish", currentConsumed: hours }),
      ).rejects.toThrow();
      expect(postedBody).toBeUndefined();
    } else {
      await client.transitionTask(7, { action: "finish", currentConsumed: hours });
      const form = new URLSearchParams(postedBody);
      expect(form.get("currentConsumed")).toBe(String(hours ?? 0));
      expect(form.get("consumed")).toBe(String((myConsumed ?? consumed) + (hours ?? 0)));
      expect(form.get("status")).toBe("done");
      expect(form.get("assignedTo")).toBe("owner");
      // The finish time defaults to now; a chosen one is sent as given, an invalid one never.
      expect(form.get("finishedDate")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      const finishedDate = "2020-11-15 18:30:00";
      await client.transitionTask(7, { action: "finish", finishedDate });
      const backdated = new URLSearchParams(postedBody);
      expect(backdated.get("finishedDate")).toBe(finishedDate);
      expect(backdated.get("realStarted")).toBe(finishedDate);
      const realStarted = "2020-11-14 10:00:00";
      await client.transitionTask(7, { action: "finish", realStarted, finishedDate });
      const actual = new URLSearchParams(postedBody);
      expect(actual.get("realStarted")).toBe(realStarted);
      expect(actual.get("finishedDate")).toBe(finishedDate);
      expect(actual.get("consumed")).toBe(String(myConsumed ?? consumed));
      expect(actual.get("currentConsumed")).toBe("0");
      postedBody = undefined;
      await expect(
        client.transitionTask(7, {
          action: "finish",
          realStarted: finishedDate,
          finishedDate: realStarted,
        }),
      ).rejects.toThrow("实际完成时间不能早于实际开始时间");
      expect(postedBody).toBeUndefined();
      await expect(
        client.transitionTask(7, { action: "finish", finishedDate: "2026-02-30 18:30:00" }),
      ).rejects.toThrow("实际完成时间");
    }
  },
);

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

function json(response: http.ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function startHttp(
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture failed to bind");
  return `http://127.0.0.1:${address.port}/zentao/`;
}

function requestPath(request: http.IncomingMessage): string {
  return new URL(request.url ?? "/", "http://fixture").pathname;
}

/** Source-shaped default-argument responses from the 18.13/22.6 controllers. */
function orderedUserListProbe(path: string, response: http.ServerResponse): boolean {
  const match = path.match(/\/user-(task|story)-\d+\.json$/);
  if (!match) return false;
  json(response, 200, {
    [match[1] === "task" ? "tasks" : "stories"]: [],
    type: "assignedTo",
    orderBy: "id_desc",
    ...(match[1] === "story" ? { storyType: "story" } : {}),
    pager: { recTotal: 0, recPerPage: 20, pageID: 1, pageTotal: 0 },
  });
  return true;
}

function createClient(
  baseUrl: string,
  options: { password?: string; timeoutMs?: number; tlsMode?: "auto" | "strict" } = {},
) {
  return new ZenTaoClient({
    baseUrl,
    account: "developer",
    password: options.password ?? "test-password",
    timeoutMs: options.timeoutMs,
    tlsMode: options.tlsMode,
  });
}

describe("comment image upload", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/+sAAAAASUVORK5CYII=",
    "base64",
  );
  const uid = "a".repeat(32);
  it("lets the server decide upload size rather than imposing a 4 MB cap", async () => {
    const large = Buffer.alloc(4 * 1024 * 1024 + 1);
    png.copy(large);
    let uploaded = false;
    const client = new ZenTaoClient({
      baseUrl: "http://zentao.test/",
      account: "tester",
      password: "fixture",
      transport: {
        request: async (request) => {
          const isUpload = request.url.pathname.includes("ajaxUpload");
          if (isUpload) uploaded = true;
          return {
            status: 200,
            headers: {},
            body: JSON.stringify(
              isUpload
                ? { error: 1, message: "Server upload size limit" }
                : { token: "fixture-token" },
            ),
          };
        },
      },
    });
    await expect(client.uploadCommentImage(large, "image/png", uid)).rejects.toThrow();
    expect(uploaded).toBe(true);
  });
  it.each(["editor", "root-relative", "16", "18", "21"])(
    "uploads binary screenshots and binds the same session/uid (%s response)",
    async (version) => {
      const received: Array<{ path: string; body: Buffer; token: unknown; contentType: unknown }> =
        [];
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/users/login")) return json(response, 200, { token: "fixture-token" });
        const chunks: Buffer[] = [];
        request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        request.on("end", () => {
          received.push({
            path,
            body: Buffer.concat(chunks),
            token: request.headers.token,
            contentType: request.headers["content-type"],
          });
          if (path.includes("file-ajaxUpload")) {
            const url = "file-read-123.png";
            return json(
              response,
              200,
              version === "root-relative"
                ? { error: 0, url: "/zentao/file-read-123.png" }
                : version === "editor"
                  ? { error: 0, url }
                  : version === "16"
                    ? { status: "success", id: 123, data: new URL(url, baseUrl).toString() }
                    : version === "18"
                      ? { status: "success", id: 123, url }
                      : { result: "success", status: "success", id: 123, data: { id: 123, url } },
            );
          }
          json(response, 200, { result: "success" });
        });
      });
      const client = createClient(baseUrl);
      const url = await client.uploadCommentImage(png, "image/png", uid);
      expect(url).toBe(
        ["16", "root-relative"].includes(version)
          ? "/zentao/file-read-123.png"
          : "file-read-123.png",
      );
      await client.addComment("bug", 7, `<p><img src="${url}" alt="screenshot" /></p>`, uid);
      expect(received[0]?.path).toContain(`file-ajaxUpload-${uid}.json`);
      expect(received[0]?.body.includes(png)).toBe(true);
      expect(received[0]?.body.toString()).toContain('name="imgFile"; filename="screenshot.png"');
      expect(received[0]?.contentType).toMatch(/^multipart\/form-data; boundary=/);
      expect(received.map((request) => request.token)).toEqual(["fixture-token", "fixture-token"]);
      expect(new URLSearchParams(received[1]?.body.toString()).get("uid")).toBe(uid);
    },
  );

  it.each([
    { error: 1, url: "file-read-123.png" },
    { status: "error", message: "Denied" },
    { result: "fail", url: "file-read-123.png" },
    { url: "file-read-123.png" },
    { error: 0, url: "https://outside.example/123.png" },
    { error: 0, url: "../123.png" },
    { error: 0, url: "javascript:alert(1)" },
    { error: 0, url: "file-read-123.svg" },
  ])("rejects failed or unsafe upload responses without a retry: %j", async (response) => {
    const requests: ZenTaoRequest[] = [];
    const client = new ZenTaoClient({
      baseUrl: "http://zentao.test/app/",
      account: "tester",
      password: "fixture",
      transport: {
        request: async (request) => {
          requests.push(request);
          return {
            status: 200,
            headers: {},
            body: JSON.stringify(
              request.url.pathname.endsWith("/login") ? { token: "fixture" } : response,
            ),
          };
        },
      },
    });
    await expect(client.uploadCommentImage(png, "image/png", uid)).rejects.toBeInstanceOf(
      ZenTaoError,
    );
    expect(requests.filter((request) => request.url.pathname.includes("ajaxUpload"))).toHaveLength(
      1,
    );
    expect(requests.filter((request) => request.url.pathname.includes("comment"))).toHaveLength(0);
  });

  it("rejects invalid binary data and stops final writes if another read renews the session", async () => {
    let token = 0;
    let renewed = false;
    const writes: string[] = [];
    const client = new ZenTaoClient({
      baseUrl: "http://zentao.test/",
      account: "tester",
      password: "fixture",
      transport: {
        request: async (request) => {
          const path = request.url.pathname;
          if (request.method === "POST") writes.push(path);
          const result = (body: unknown, status = 200) => ({
            status,
            headers: {},
            body: JSON.stringify(body),
            bodyBytes: png,
          });
          if (path.endsWith("/login")) return result({ token: `fixture-${++token}` });
          if (path.includes("ajaxUpload")) return result({ error: 0, url: "file-read-123.png" });
          if (!renewed) {
            renewed = true;
            return result({}, 401);
          }
          return result({});
        },
      },
    });
    await expect(
      client.uploadCommentImage(Buffer.from("fake"), "image/png", uid),
    ).rejects.toThrow();
    expect(writes).toEqual([]);
    await client.uploadCommentImage(png, "image/png", uid);
    await client.downloadFile("file-read-123.png");
    await expect(client.addComment("task", 1, "Screenshot", uid)).rejects.toThrow("会话已变化");
    expect(writes.filter((path) => path.includes("comment"))).toEqual([]);
  });

  it("checks the caller's connection again after loading a task form and before posting", async () => {
    const methods: string[] = [];
    const client = new ZenTaoClient({
      baseUrl: "http://zentao.test/",
      account: "tester",
      password: "fixture",
      transport: {
        request: async (request) => {
          methods.push(request.method);
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ task: { consumed: 2, left: 3 } }),
          };
        },
      },
    });
    await expect(
      client.transitionTask(12, { action: "finish" }, () => {
        throw new Error("Connection changed");
      }),
    ).rejects.toThrow("Connection changed");
    expect(methods).toEqual(["GET"]);
  });

  it("collects comment images alongside descriptions for authenticated download", () => {
    const detail = normalizeDetail(
      {
        bug: { id: 7, title: "Bug", status: "active", steps: "Text" },
        actions: {
          1: {
            id: 1,
            actor: "tester",
            comment: '<p>Verified</p><img src="file-read-123.png" alt="Evidence" />',
            date: "2026-09-29",
          },
        },
      },
      "bug",
      new URL("http://zentao.test/"),
    );
    expect(detail.images).toEqual([{ url: "file-read-123.png", alt: "Evidence", id: undefined }]);
    expect(detail.comments[0]?.content).toContain("Verified");
    const queryDetail = normalizeDetail(
      {
        id: 7,
        status: "active",
        actions: [
          { comment: '<img src="index.php?m=file&amp;f=read&amp;fileID=123&amp;t=png" />' },
        ],
      },
      "bug",
      new URL("http://zentao.test/"),
    );
    expect(queryDetail.images[0]?.url).toBe("index.php?m=file&f=read&fileID=123&t=png");
  });
});

it("preserves assignee account independently from duplicate display names", () => {
  const task = normalizeDetail(
    { id: 1, status: "doing", assignedTo: { account: "alice", realname: "Same name" } },
    "task",
    new URL("http://zentao.test/"),
  );
  expect(task).toMatchObject({ assignedTo: "Same name", assignedAccount: "alice" });
  const legacy = normalizeDetail(
    { id: 1, status: "doing", assignedTo: "bob" },
    "task",
    new URL("http://zentao.test/"),
  );
  expect(legacy).toMatchObject({ assignedTo: "bob", assignedAccount: "bob" });
});

it.each([
  { assignedTo: "alice", assignedToRealName: " 张开发 ", expected: "张开发" },
  { assignedTo: "alice", assignedToRealName: " ", expected: "张开发" },
  {
    assignedTo: { account: "alice", realname: "张开发详情" },
    assignedToRealName: "旧姓名",
    expected: "张开发详情",
  },
  { assignedTo: { account: "alice", realname: " " }, expected: "张开发" },
  { assignedTo: "unknown", expected: "unknown" },
  { assignedTo: "blank", expected: "blank" },
  { assignedTo: " ", assignedToRealName: "旧姓名", expected: undefined },
])("uses available real names without changing assignee identity: %j", ({ expected, ...row }) => {
  const users = { alice: "张开发", blank: " " };
  const baseUrl = new URL("http://zentao.test/");
  const summary = normalizeSummary({ id: 1, status: "doing", ...row }, "task", baseUrl, users);
  const detail = normalizeDetail(
    { task: { id: 1, status: "doing", ...row }, users },
    "task",
    baseUrl,
  );
  expect(summary.assignedTo).toBe(expected);
  expect(detail.assignedTo).toBe(summary.assignedTo);
  expect(detail.assignedAccount).toBe(summary.assignedAccount);
  expect(summary.assignedAccount).toBe(
    typeof row.assignedTo === "string"
      ? row.assignedTo.trim() || undefined
      : row.assignedTo.account,
  );
});

it.each(["task", "bug", "story"] as const)(
  "resolves %s assignee names from each list page and keeps detail names consistent",
  async (kind) => {
    let pages = 0;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (orderedUserListProbe(path, response)) return;
      if (path.includes(`/user-${kind}-42-`)) {
        const page = path.endsWith("-2.json") ? 2 : 1;
        pages++;
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            [kind === "story" ? "stories" : `${kind}s`]: [
              { id: page, name: "Work", status: "doing", assignedTo: "alice" },
            ],
            users: { alice: "张开发" },
            pager: { recTotal: 2, recPerPage: 1, pageID: page, pageTotal: 2 },
          }),
        });
      }
      return json(response, 200, {
        [kind]: {
          id: 1,
          name: "Work",
          status: "doing",
          assignedTo: { account: "alice", realname: "张开发" },
        },
      });
    });
    const client = createClient(baseUrl);
    const list = await client.listWorkItems(kind, 42);
    expect(list).toMatchObject([
      { assignedTo: "张开发", assignedAccount: "alice" },
      { assignedTo: "张开发", assignedAccount: "alice" },
    ]);
    const detail =
      kind === "task"
        ? await client.getTask(1)
        : kind === "bug"
          ? await client.getBug(1)
          : await client.getStory(1);
    expect(detail).toMatchObject({ assignedTo: list[0]?.assignedTo, assignedAccount: "alice" });
    expect(pages).toBe(2);
  },
);
describe("URL safety", () => {
  it("normalizes base paths and rejects cross-origin endpoints", () => {
    const baseUrl = normalizeBaseUrl("http://127.0.0.1:8080/zentao");
    expect(baseUrl.toString()).toBe("http://127.0.0.1:8080/zentao/");
    expect(resolveEndpoint(baseUrl, "api.php/v1/user").pathname).toBe("/zentao/api.php/v1/user");
    expect(() => resolveEndpoint(baseUrl, "../../outside")).toThrowError(ZenTaoError);
  });
});

describe("personal contribution history", () => {
  it.each([
    ["task", "finishedBy", "finishedDate"],
    ["task", "closedBy", "closedDate"],
    ["task", "canceledBy", "canceledDate"],
    ["bug", "resolvedBy", "resolvedDate"],
    ["bug", "closedBy", "closedDate"],
  ] as const)("reads %s %s by activity rather than current assignee", async (kind, scope, date) => {
    const requested: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (orderedUserListProbe(path, response)) return;
      requested.push(path);
      expect(request.method).toBe("GET");
      const page = path.endsWith("-2.json") ? 2 : 1;
      return json(response, 200, {
        result: "success",
        data: JSON.stringify({
          [kind === "task" ? "tasks" : "bugs"]: {
            [page]: {
              id: page,
              name: "Previously completed work",
              status: "closed",
              assignedTo: "someone-else",
              [date]: "2026-09-25 10:00:00",
            },
          },
          pager: { recTotal: 2, recPerPage: 1, pageID: page, pageTotal: 2 },
        }),
      });
    });
    const client = createClient(baseUrl);
    await client.connect();
    const first = await client.listWorkHistory(kind, scope);
    expect(first).toMatchObject({ page: 1, total: 2, hasMore: true });
    expect(first.items[0]).toMatchObject({
      id: 1,
      assignedTo: "someone-else",
      historyAt: "2026-09-25 10:00:00",
    });
    expect(await client.listWorkHistory(kind, scope, 2)).toMatchObject({ page: 2, hasMore: false });
    expect(requested).toEqual(
      [1, 2].map((page) => `/zentao/user-${kind}-7-${scope}-${date}_desc-0-100-${page}.json`),
    );
  });

  it("retains completed team participation and child tasks without inventing completion dates", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (orderedUserListProbe(path, response)) return;
      return json(response, 200, {
        tasks: {
          7: {
            id: 7,
            name: "Team task",
            status: "doing",
            finishedDate: "0000-00-00 00:00:00",
            children: {
              8: {
                id: 8,
                name: "Completed child",
                status: "done",
                finishedDate: "2026-09-20 10:00:00",
              },
            },
          },
        },
        pager: { recTotal: 2, recPerPage: 50, pageID: 1, pageTotal: 1 },
      });
    });
    const client = createClient(baseUrl);
    const result = await client.listWorkHistory("task", "finishedBy");
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({ id: 7, status: "doing", historyAt: undefined });
    expect(result.items[1]).toMatchObject({ id: 8, historyAt: "2026-09-20 10:00:00" });
  });

  it.each([
    undefined,
    { recTotal: 1, recPerPage: 50, pageTotal: 1, pageID: 2 },
    { recTotal: 1, recPerPage: 0, pageTotal: 1, pageID: 1 },
    { recTotal: 51, recPerPage: 50, pageTotal: 1, pageID: 1 },
  ])("rejects invalid or clamped history pagination %j", async (pager) => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      return json(response, 200, { bugs: [{ id: 1, title: "Bug", status: "closed" }], pager });
    });
    await expect(createClient(baseUrl).listWorkHistory("bug", "resolvedBy")).rejects.toThrow(
      "工作项分页",
    );
  });

  it("rejects invalid history queries before network access", async () => {
    const client = createClient("http://127.0.0.1:1/zentao/");
    await expect(client.listWorkHistory("bug", "finishedBy")).rejects.toThrow("无效的历史查询");
    await expect(client.listWorkHistory("task", "finishedBy", 0)).rejects.toThrow("无效的历史查询");
  });
});

describe("member work items", () => {
  it("reads 350 members in server-sized pages and identifies records by ID rather than account", async () => {
    const pages: number[] = [];
    const baseUrl = await startHttp((request, response) => {
      if (requestPath(request).endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture" });
      const url = new URL(request.url ?? "/", "http://fixture");
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      const start = (page - 1) * 20;
      return json(response, 200, {
        page,
        total: 350,
        limit: 20,
        users: Array.from({ length: Math.min(20, 350 - start) }, (_, offset) => ({
          id: start + offset + 1,
          dept: 2,
          account: "repeated-account",
          realname: `Member ${start + offset + 1}`,
        })),
      });
    });
    const members = await createClient(baseUrl).listMembers();
    expect(members).toHaveLength(350);
    expect(members[349]).toEqual({
      id: 350,
      account: "repeated-account",
      displayName: "Member 350",
    });
    expect(pages).toEqual(Array.from({ length: 18 }, (_, index) => index + 1));
  });

  it.each(["duplicate-id", "missing-id"])(
    "reports the specific directory failure for %s without exposing member values",
    async (failure) => {
      const baseUrl = await startHttp((request, response) => {
        if (requestPath(request).endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "fixture" });
        const page = Number(new URL(request.url ?? "/", "http://fixture").searchParams.get("page"));
        return json(response, 200, {
          page,
          total: 2,
          limit: 1,
          users: [
            {
              id:
                page === 1
                  ? 1
                  : failure === "missing-id"
                    ? undefined
                    : failure === "duplicate-id"
                      ? 1
                      : 2,
              account: `private-account-${page}`,
              realname: "Private Name",
            },
          ],
        });
      });
      const error = await createClient(baseUrl)
        .listMembers()
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ZenTaoError);
      const message = (error as Error).message;
      expect(message).toContain("第 2 页第 1 条记录的 ID");
      expect(message).toContain(failure === "duplicate-id" ? "重复" : "无效");
      expect(message).not.toMatch(/private-account|Private Name/);
    },
  );

  it.each([undefined, "", "   ", null, 123])(
    "skips an unselectable account %s on row 262 without truncating subsequent pages",
    async (account) => {
      const pages: number[] = [];
      const baseUrl = await startHttp((request, response) => {
        if (requestPath(request).endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "fixture" });
        const page = Number(new URL(request.url ?? "/", "http://fixture").searchParams.get("page"));
        pages.push(page);
        const start = (page - 1) * 20;
        return json(response, 200, {
          page,
          total: 350,
          limit: 20,
          users: Array.from({ length: Math.min(20, 350 - start) }, (_, offset) => {
            const id = start + offset + 1;
            return { id, account: id === 262 ? account : `member-${id}`, realname: " " };
          }),
        });
      });
      const members = await createClient(baseUrl).listMembers();
      expect(members).toHaveLength(349);
      expect(members.some((member) => member.id === 262)).toBe(false);
      expect(members[348]).toEqual({ id: 350, account: "member-350", displayName: "member-350" });
      expect(pages).toEqual(Array.from({ length: 18 }, (_, index) => index + 1));
    },
  );

  it("keeps empty, denied, incomplete, and ID-less directory responses distinct", async () => {
    let status = 200;
    let payload: unknown = { page: 1, total: 0, limit: 100, users: [] };
    const baseUrl = await startHttp((request, response) => {
      if (requestPath(request).endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture" });
      return json(response, status, payload);
    });
    const client = createClient(baseUrl);
    await expect(client.listMembers()).resolves.toEqual([]);
    status = 400;
    payload = { error: "error: no company-browse priv." };
    await expect(client.listMembers()).rejects.toMatchObject({
      code: "permission_error",
      message: expect.stringContaining("company-browse"),
    });
    status = 200;
    payload = { page: 1, total: 1, limit: 100, users: [] };
    await expect(client.listMembers()).rejects.toMatchObject({ code: "response_error" });
    payload = { page: 1, total: 1, limit: 100, users: [{ account: "member", realname: "Member" }] };
    await expect(client.listMembers()).rejects.toMatchObject({
      code: "response_error",
      message: expect.stringContaining("ID"),
    });
    payload = { page: 1, total: 1, limit: 100, users: [{ id: 42, account: " " }] };
    await expect(client.listMembers()).rejects.toMatchObject({
      code: "response_error",
      message: expect.stringContaining("account"),
    });
    payload = {
      page: 1,
      total: 1,
      limit: 100,
      users: [
        {
          id: 42,
          account: "member",
          realname: "Member",
          email: "unused@example.test",
          pinyin: "member",
        },
      ],
    };
    await expect(client.listMembers()).resolves.toEqual([
      { id: 42, account: "member", displayName: "Member" },
    ]);
  });

  it("loads a complete member directory including stable numeric IDs and hyphenated accounts", async () => {
    const paths: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      const url = new URL(request.url ?? "/", "http://fixture");
      paths.push(`${url.pathname}${url.search}`);
      const page = Number(url.searchParams.get("page"));
      return json(response, 200, {
        users: { [page]: { id: page, account: `team-member-${page}`, realname: `Member ${page}` } },
        total: 2,
        limit: 1,
        page,
      });
    });
    const members = await createClient(baseUrl).listMembers();
    expect(members).toEqual(
      [1, 2].map((id) => ({ id, account: `team-member-${id}`, displayName: `Member ${id}` })),
    );
    expect(paths).toEqual(
      [1, 2].map(
        (page) =>
          `/zentao/api.php/v1/users?full=1&browse=inside&type=bydept&order=id_asc&limit=100&page=${page}`,
      ),
    );
  });

  it("loads 250 user tasks in three 100-record pages", async () => {
    const pages: number[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture-token" });
      if (orderedUserListProbe(path, response)) return;
      const match = path.match(/user-task-42-assignedTo-id_desc-0-100-(\d+)\.json$/);
      if (!match) return json(response, 404, {});
      const page = Number(match[1]);
      pages.push(page);
      const start = (page - 1) * 100;
      return json(response, 200, {
        tasks: Array.from({ length: Math.min(100, 250 - start) }, (_, index) => ({
          id: start + index + 1,
          name: "Fixture task",
          status: "doing",
        })),
        pager: { recTotal: 250, recPerPage: 100, pageTotal: 3, pageID: page },
      });
    });
    const items = await createClient(baseUrl).listWorkItems("task", 42);
    expect(items).toHaveLength(250);
    expect(new Set(items.map((item) => item.id)).size).toBe(250);
    expect(pages).toEqual([1, 2, 3]);
  });

  it.each(["task", "bug", "story"] as const)(
    "paginates another member's assigned %s without replacing the authenticated user",
    async (kind) => {
      const paths: string[] = [];
      let logins = 0;
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login")) {
          logins++;
          return json(response, 200, { token: "current-user-token" });
        }
        if (orderedUserListProbe(path, response)) return;
        paths.push(path);
        const page = path.endsWith("-2.json") ? 2 : 1;
        return json(response, 200, {
          [kind === "story" ? "stories" : `${kind}s`]: [
            {
              id: page,
              name: "Member work",
              status: page === 1 ? "closed" : "doing",
              assignedTo: "team-member",
            },
          ],
          pager: { recTotal: 2, recPerPage: 1, pageTotal: 2, pageID: page },
        });
      });
      const items = await createClient(baseUrl).listWorkItems(kind, 42);
      expect(items.map((item) => item.id)).toEqual([1, 2]);
      expect(logins).toBe(1);
      expect(paths).toEqual(
        [1, 2].map(
          (page) =>
            `/zentao/user-${kind}-42-${kind === "story" ? "story-" : ""}assignedTo-id_desc-0-100-${page}.json`,
        ),
      );
    },
  );

  it.each([
    ["task", "finishedBy", "finishedDate"],
    ["task", "closedBy", "closedDate"],
    ["task", "canceledBy", "canceledDate"],
    ["bug", "resolvedBy", "resolvedDate"],
    ["bug", "closedBy", "closedDate"],
  ] as const)(
    "queries member %s history by %s, not my contribution",
    async (kind, scope, dateField) => {
      let historyPath = "";
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "token" });
        if (orderedUserListProbe(path, response)) return;
        historyPath = path;
        return json(response, 200, {
          [`${kind}s`]: [
            { id: 1, name: "Member history", status: "closed", [dateField]: "2026-09-28" },
          ],
          pager: { recTotal: 1, recPerPage: 50, pageTotal: 1, pageID: 1 },
        });
      });
      expect(
        (await createClient(baseUrl).listWorkHistory(kind, scope, 1, 42)).items[0]?.historyAt,
      ).toBe("2026-09-28");
      expect(historyPath).toBe(`/zentao/user-${kind}-42-${scope}-${dateField}_desc-0-100-1.json`);
    },
  );

  it("surfaces permission denial without falling back to my work", async () => {
    const paths: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      paths.push(path);
      return json(response, 403, { message: "Denied" });
    });
    const client = createClient(baseUrl);
    await expect(client.listMembers()).rejects.toMatchObject({ code: "permission_error" });
    await expect(client.listWorkItems("task", 42)).rejects.toMatchObject({
      code: "permission_error",
    });
    expect(paths.some((path) => path.includes("my-work"))).toBe(false);
  });

  it("rejects incomplete later member pages instead of returning a partial list", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (orderedUserListProbe(path, response)) return;
      return json(response, 200, {
        tasks: [{ id: 1, name: "Repeated task", status: "doing" }],
        pager: {
          recTotal: 2,
          recPerPage: 1,
          pageTotal: 2,
          pageID: path.endsWith("-2.json") ? 2 : 1,
        },
      });
    });
    await expect(createClient(baseUrl).listWorkItems("task", 42)).rejects.toThrow("分页重复");
  });

  it("rejects skipped member records when page size changes during traversal", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (orderedUserListProbe(path, response)) return;
      const second = path.endsWith("-2.json");
      return json(response, 200, {
        tasks: [{ id: second ? 3 : 1, name: "Member task", status: "doing" }],
        pager: {
          recTotal: 3,
          recPerPage: second ? 2 : 1,
          pageTotal: second ? 2 : 3,
          pageID: second ? 2 : 1,
        },
      });
    });
    await expect(createClient(baseUrl).listWorkItems("task", 42)).rejects.toThrow("分页不完整");
  });
});

describe("unified user work queries", () => {
  it.each(["profile", "user", "flat", "data-profile", "classic-user"])(
    "reads authenticated identity from %s and opens personal requirements without a directory lookup",
    async (shape) => {
      const paths: string[] = [];
      const profile = { id: 19, account: "developer", realname: "Real Name" };
      const body =
        shape === "profile"
          ? { profile }
          : shape === "user"
            ? { user: profile }
            : shape === "data-profile"
              ? { data: { profile } }
              : shape === "classic-user"
                ? { status: "success", data: JSON.stringify({ user: profile }) }
                : profile;
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        paths.push(path);
        if (path.endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "fixture" });
        if (path.endsWith("/api.php/v1/user")) return json(response, 200, body);
        if (orderedUserListProbe(path, response)) return;
        if (path.endsWith("/user-story-19-story-assignedTo-id_desc-0-100-1.json"))
          return json(response, 200, {
            stories: [{ id: 8, title: "Requirement", type: "story", status: "active" }],
            pager: { recTotal: 1, recPerPage: 50, pageID: 1, pageTotal: 1 },
          });
        return json(response, 403, {});
      });
      const client = new ZenTaoClient({
        baseUrl,
        account: "developer",
        password: "fixture-only",
        capabilityCache: {
          version: 1,
          baseUrl,
          apiVersion: "v2",
          routes: { user: "api.php/v2/user" },
        },
      });
      expect((await client.connect()).user).toEqual({
        id: 19,
        account: "developer",
        displayName: "Real Name",
      });
      expect(await client.listStories()).toMatchObject([{ id: 8, kind: "story" }]);
      expect(
        paths.some(
          (path) =>
            path.includes("company-") ||
            path.endsWith("/api.php/v1/users") ||
            path.endsWith("/api.php/v2/user"),
        ),
      ).toBe(false);
    },
  );

  it("uses classic self-profile only when the REST identity route is unsupported", async () => {
    const paths: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      paths.push(path);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture" });
      if (path.endsWith("/api.php/v1/user")) return json(response, 404, {});
      if (path.endsWith("/my-profile.json"))
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({ user: { id: 9, account: "developer", realname: "Developer" } }),
        });
      if (path.endsWith("/user-bug-9-assignedTo-id_desc-0-100-1.json"))
        return json(response, 200, {
          bugs: [],
          pager: { recTotal: 0, recPerPage: 50, pageID: 1, pageTotal: 0 },
        });
      return json(response, 403, {});
    });
    const client = createClient(baseUrl);
    expect((await client.connect()).user.id).toBe(9);
    await expect(client.listBugs()).resolves.toEqual([]);
    expect(paths.filter((path) => path.includes("my-"))).toEqual(["/zentao/my-profile.json"]);
  });

  it("does not cache invalid identity and can recover on retry", async () => {
    let userReads = 0;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, {
          profile: { ...(userReads++ ? { id: 9 } : {}), account: "developer" },
        });
      if (path.endsWith("/user-bug-9-assignedTo-id_desc-0-100-1.json"))
        return json(response, 200, {
          bugs: [],
          pager: { recTotal: 0, recPerPage: 50, pageID: 1, pageTotal: 0 },
        });
      return json(response, 403, {});
    });
    const client = createClient(baseUrl);
    await expect(client.listBugs()).rejects.toMatchObject({ code: "response_error" });
    await expect(client.listBugs()).resolves.toEqual([]);
    expect(userReads).toBe(2);
  });

  it.each([false, true])(
    "reads the newest 100 history items (oversized: %s)",
    async (oversized) => {
      const paths: string[] = [];
      const rows = (page: number, size: number, total: number) =>
        Object.fromEntries(
          Array.from({ length: Math.min(size, total - (page - 1) * size) }, (_, index) => {
            const id = total - (page - 1) * size - index;
            return [id, { id, name: `Item ${id}`, title: `Item ${id}`, status: "closed" }];
          }),
        );
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "t" });
        if (path.endsWith("/api.php/v1/user"))
          return json(response, 200, { id: 7, account: "developer" });
        paths.push(path);
        // An old server: task lists take no order argument, so their first page is not the newest.
        if (path.endsWith("/user-task-7.json"))
          return json(response, 200, {
            tasks: [],
            type: "assignedTo",
            pager: { recTotal: 0, recPerPage: 20, pageID: 1, pageTotal: 0 },
          });
        const legacy = path.match(/\/user-task-7-finishedBy-0-100-(\d+)\.json$/);
        if (legacy) {
          const page = Number(legacy[1]);
          return json(response, 200, {
            tasks: rows(page, 100, 150),
            pager: { recTotal: 150, recPerPage: 100, pageID: page, pageTotal: 2 },
          });
        }
        // Bug lists are ordered newest first on every inspected release.
        const ordered = path.match(/\/user-bug-7-resolvedBy-id_desc-0-(\d+)-(\d+)\.json$/);
        if (ordered) {
          const size = Number(ordered[1]);
          const page = Number(ordered[2]);
          return json(response, 200, {
            bugs: rows(page, size, 250),
            pager: {
              recTotal: 250,
              recPerPage: size,
              pageID: page,
              pageTotal: Math.ceil(250 / size),
            },
            ...(oversized && size === 100 ? { padding: "x".repeat(4 * 1024 * 1024) } : {}),
          });
        }
        return json(response, 404, {});
      });
      const client = createClient(baseUrl);
      await client.connect();
      const recent = await client.recentWorkItems("bug", undefined, "resolvedBy");
      expect(recent.complete).toBe(false);
      expect(recent.items).toHaveLength(100);
      // The newest 100: IDs 151 to 250.
      expect(Math.min(...recent.items.map((item) => item.id))).toBe(151);
      expect(Math.max(...recent.items.map((item) => item.id))).toBe(250);
      expect(paths.filter((path) => path.includes("user-bug-7-resolvedBy"))).toEqual([
        "/zentao/user-bug-7-resolvedBy-id_desc-0-100-1.json",
      ]);
      const full = await client.recentWorkItems("task", undefined, "finishedBy");
      expect(full).toMatchObject({ complete: true });
      expect(full.items).toHaveLength(150);
      await expect(client.recentWorkItems("task", undefined, "resolvedBy")).rejects.toMatchObject({
        code: "validation_error",
      });
    },
  );

  it.each([
    ["12.5.3", "v1", "legacy"],
    ["18.13", "v1", "ordered"],
    ["22.6", "v2", "ordered"],
  ] as const)(
    "shares self/member pagination and history with %s list signatures",
    async (_release, api, signature) => {
      const paths: string[] = [];
      let userReads = 0;
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith(`/api.php/${api}/${api === "v1" ? "tokens" : "users/login"}`))
          return json(response, 200, { token: "fixture-token" });
        if (path.endsWith(`/api.php/v1/user`)) {
          userReads++;
          return json(
            response,
            200,
            api === "v1"
              ? { profile: { id: "7", account: "developer", realname: "Developer" } }
              : { user: { id: "7", account: "developer", realname: "Developer" } },
          );
        }
        if (path.includes("/api.php/")) return json(response, 404, {});
        paths.push(path);
        const probe = path.match(/\/user-(task|story)-(7|42)\.json$/);
        if (probe) {
          return json(response, 200, {
            [probe[1] === "task" ? "tasks" : "stories"]: [],
            ...(signature === "legacy"
              ? { type: "assignedTo" }
              : {
                  [api === "v2" ? "browseType" : "type"]: "assignedTo",
                  orderBy: "id_desc",
                  ...(probe[1] === "story" ? { storyType: "story" } : {}),
                }),
            pager: { recTotal: 0, recPerPage: 20, pageID: 1, pageTotal: 0 },
          });
        }
        for (const kind of ["task", "bug", "story"] as const) {
          for (const userId of [7, 42]) {
            for (const scope of ["assignedTo", kind === "task" ? "finishedBy" : "resolvedBy"]) {
              const dateField = scope === "assignedTo" ? "id" : scope.replace(/By$/, "Date");
              const type = kind === "story" && signature === "ordered" ? `story-${scope}` : scope;
              const order = kind === "bug" || signature === "ordered" ? `-${dateField}_desc` : "";
              for (const page of [1, 2]) {
                if (path !== `/zentao/user-${kind}-${userId}-${type}${order}-0-100-${page}.json`)
                  continue;
                return json(response, 200, {
                  [kind === "story" ? "stories" : `${kind}s`]: {
                    [page]: {
                      id: page,
                      name: "Source task",
                      status: "doing",
                      assignedTo: "team-owner",
                      finishedDate: "2026-09-20",
                      resolvedDate: "2026-09-21",
                    },
                  },
                  pager: { recTotal: 2, recPerPage: 1, pageID: page, pageTotal: 2 },
                });
              }
            }
          }
        }
        return json(response, 404, {});
      });
      const client = createClient(baseUrl);
      await client.connect();
      const personal = await Promise.all([
        client.listTasks(),
        client.listBugs(),
        client.listStories(),
      ]);
      for (const [index, kind] of (["task", "bug", "story"] as const).entries()) {
        expect(personal[index]?.map((item) => item.id)).toEqual([1, 2]);
        expect(await client.listWorkItems(kind, 7)).toEqual(personal[index]);
        expect(await client.listWorkItems(kind, 42)).toEqual(personal[index]);
      }
      for (const userId of [undefined, 42]) {
        expect(await client.listWorkHistory("task", "finishedBy", 2, userId)).toMatchObject({
          page: 2,
          hasMore: false,
          items: [{ id: 2, status: "doing", historyAt: "2026-09-20" }],
        });
        expect(await client.listWorkHistory("bug", "resolvedBy", 2, userId)).toMatchObject({
          page: 2,
          hasMore: false,
          items: [{ id: 2, historyAt: "2026-09-21" }],
        });
      }
      expect(userReads).toBe(1);
      expect(paths.filter((path) => /\/user-(task|story)-\d+\.json$/.test(path))).toHaveLength(2);
      expect(paths.every((path) => path.startsWith("/zentao/user-"))).toBe(true);
    },
  );

  it("shares concurrent personal identity reads and ignores obsolete server-wide list routes", async () => {
    let logins = 0;
    let userReads = 0;
    const paths: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      paths.push(path);
      if (path.endsWith("/api.php/v2/users/login")) {
        logins++;
        return json(response, 200, { token: "fixture-token" });
      }
      if (path.endsWith("/api.php/v1/user")) {
        userReads++;
        return json(response, 200, { id: 9, account: "developer" });
      }
      if (orderedUserListProbe(path, response)) return;
      if (
        path === "/zentao/user-task-9-assignedTo-id_desc-0-100-1.json" ||
        path === "/zentao/user-bug-9-assignedTo-id_desc-0-100-1.json"
      )
        return json(response, 200, {
          [path.includes("user-task") ? "tasks" : "bugs"]: [],
          pager: { recTotal: 0, recPerPage: 50, pageID: 1, pageTotal: 0 },
        });
      return json(response, 403, {});
    });
    const client = new ZenTaoClient({
      baseUrl,
      account: "developer",
      password: "fixture-only",
      capabilityCache: {
        version: 1,
        baseUrl,
        apiVersion: "v2",
        routes: { taskList: "my-work-task.json", bugList: "user-bug-123.json" },
      },
    });
    expect(await Promise.all([client.listTasks(), client.listBugs(), client.listTasks()])).toEqual([
      [],
      [],
      [],
    ]);
    expect(logins).toBe(1);
    expect(userReads).toBe(1);
    expect(paths.some((path) => /company-|my-work|123/.test(path))).toBe(false);
    expect(client.serializeCapabilityCache().routes).not.toHaveProperty("taskList");
    expect(client.serializeCapabilityCache().routes).not.toHaveProperty("bugList");
  });

  it.each([undefined, 0, -2, 1.5])(
    "rejects missing/invalid personal ID %s without a directory lookup or fallback",
    async (id) => {
      const paths: string[] = [];
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        paths.push(path);
        if (path.endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "fixture" });
        if (path.endsWith("/api.php/v1/user"))
          return json(response, 200, { id, account: "developer" });
        return json(response, 403, {});
      });
      const client = createClient(baseUrl);
      await client.connect();
      await expect(client.listTasks()).rejects.toMatchObject({ code: "response_error" });
      await expect(client.listWorkHistory("bug", "resolvedBy")).rejects.toMatchObject({
        code: "response_error",
      });
      expect(paths.every((path) => path.includes("/api.php/"))).toBe(true);
    },
  );

  it("keeps permission failures explicit for self and members and retries failed signature discovery", async () => {
    let denied = true;
    const paths: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      paths.push(path);
      if (denied) return json(response, 403, {});
      if (orderedUserListProbe(path, response)) return;
      return json(response, 200, {
        tasks: [],
        pager: { recTotal: 0, recPerPage: 50, pageID: 1, pageTotal: 0 },
      });
    });
    const client = createClient(baseUrl);
    await expect(client.listTasks()).rejects.toMatchObject({ code: "permission_error" });
    await expect(client.listWorkItems("task", 42)).rejects.toMatchObject({
      code: "permission_error",
    });
    denied = false;
    await expect(client.listTasks()).resolves.toEqual([]);
    expect(paths.every((path) => path.startsWith("/zentao/user-task-"))).toBe(true);
    expect(paths.filter((path) => path.endsWith("user-task-7.json"))).toHaveLength(2);
  });

  it("does not guess positional arguments for an unrecognized user-list response", async () => {
    const paths: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture" });
      paths.push(path);
      return json(response, 200, {
        tasks: [],
        pager: { recTotal: 0, recPerPage: 20, pageID: 1, pageTotal: 0 },
      });
    });
    await expect(createClient(baseUrl).listWorkItems("task", 42)).rejects.toMatchObject({
      code: "unsupported_version",
    });
    expect(paths).toEqual(["/zentao/user-task-42.json"]);
  });
});

describe("software stories", () => {
  it("shares status labels between API snapshots and filters while preserving custom and unknown values", () => {
    const base = new URL("http://zentao.test/");
    const raw = normalizeDetail({ id: 1, status: "active" }, "bug", base);
    const custom = normalizeDetail(
      { id: 2, status: "active", statusName: "等待验证" },
      "bug",
      base,
    );
    const unknown = normalizeDetail({ id: 3, status: "custom-review" }, "bug", base);
    const options = workItemStatusOptions("bug", [custom, raw, unknown]);
    expect(raw.statusLabel).toBe("激活");
    expect(custom.statusLabel).toBe("等待验证");
    expect(options.find((option) => option.value === custom.status)?.label).toBe(
      custom.statusLabel,
    );
    expect(options.find((option) => option.value === unknown.status)?.label).toBe("custom-review");
    expect(custom.status).toBe("active");
    expect(custom.isTerminal).toBe(false);
  });
  it("keeps delivery stages independent of closure and respects custom server labels", () => {
    const base = new URL("https://zentao.example.test/");
    const detail = (story: Record<string, unknown>) =>
      normalizeDetail({ story: { id: 8, ...story } }, "story", base);
    expect(detail({ status: "active", stage: "tested" })).toMatchObject({
      status: "active",
      statusLabel: "激活",
      stage: "tested",
      stageLabel: "测试完毕",
      isTerminal: false,
    });
    expect(detail({ status: "active", stage: "closed" }).isTerminal).toBe(false);
    expect(detail({ status: "closed", stage: "released" })).toMatchObject({
      statusLabel: "已关闭",
      stageLabel: "已发布",
      isTerminal: true,
    });
    expect(
      detail({
        status: { key: "active", name: "待交付" },
        stage: { key: "custom", name: "客户确认中" },
      }),
    ).toMatchObject({ statusLabel: "待交付", stage: "custom", stageLabel: "客户确认中" });
    expect(detail({ status: "custom-status", stage: "custom-stage" })).toMatchObject({
      statusLabel: "custom-status",
      stageLabel: "custom-stage",
    });
    expect(detail({ status: "active" }).stage).toBeUndefined();
  });
  it("normalizes linked stories, acceptance images and tasks grouped by execution", () => {
    const base = new URL("https://zentao.example.test/");
    expect(
      normalizeDetail({ task: { id: 12, story: { id: 8, title: "软件需求" } } }, "task", base)
        .story,
    ).toEqual({ id: 8, title: "软件需求" });
    expect(normalizeDetail({ task: { id: 12, story: 0 } }, "task", base).story).toBeUndefined();
    const story = normalizeDetail(
      {
        story: {
          id: 8,
          spec: "说明",
          verify: '<p>验收</p><img src="/verify.png">',
          status: "active",
          tasks: { 5: [{ id: 12, name: "关联任务", status: "doing" }] },
        },
        actions: { 2: { actor: "dev", comment: "意见" } },
      },
      "story",
      base,
    );
    expect(story.relatedTasks?.[0]).toMatchObject({ id: 12, kind: "task" });
    expect(story.images).toEqual([{ url: "/verify.png", id: undefined, alt: undefined }]);
    expect(story.comments[0]?.content).toBe("意见");
    expect(story.availableActions).toEqual(["comment"]);
  });

  it("offers start and finish for a waiting task and hides both after completion", () => {
    const base = new URL("https://zentao.example.test/");
    const actions = (status: string) =>
      normalizeDetail({ task: { id: 12, status, consumed: 3, left: 0 } }, "task", base)
        .availableActions;
    expect(actions("wait")).toEqual(["comment", "start", "finish", "assign"]);
    expect(actions("done")).toEqual(["comment"]);
  });

  it("offers Bug confirm only when known unconfirmed and assign until closed", () => {
    const base = new URL("https://zentao.example.test/");
    const actions = (bug: Record<string, unknown>) =>
      normalizeDetail({ bug: { id: 21, ...bug } }, "bug", base).availableActions;
    expect(actions({ status: "active", confirmed: "0" })).toEqual([
      "comment",
      "resolve",
      "confirm",
      "assign",
    ]);
    expect(actions({ status: "active", confirmed: 1 })).not.toContain("confirm");
    // Unknown confirmation state hides confirm rather than guessing.
    expect(actions({ status: "active" })).not.toContain("confirm");
    expect(actions({ status: "resolved", confirmed: 0 })).toEqual([
      "comment",
      "activate",
      "close",
      "assign",
    ]);
    expect(actions({ status: "closed", confirmed: 0 })).toEqual(["comment", "activate"]);
  });

  it.each(["bug", "task"] as const)("requires a titled story reference in %s details", (kind) => {
    const base = new URL("https://zentao.example.test/");
    for (const story of [0, 99999, 3357]) {
      const item = normalizeDetail(
        {
          [kind]: {
            id: 12,
            story,
            storyTitle: "",
            storyStatus: "",
            storyVersion: 0,
            toStory: 0,
            task: 33593,
            taskName: "关联任务",
          },
        },
        kind,
        base,
      );
      expect(item.story).toBeUndefined();
    }
    for (const fields of [
      { story: 3357 },
      { story: 3357, storyTitle: "  " },
      { story: 0, storyTitle: "旧标题" },
      { story: -1, storyTitle: "旧标题" },
      { story: 1.5, storyTitle: "旧标题" },
      { story: { id: 99999, title: "" } },
    ]) {
      expect(normalizeDetail({ [kind]: { id: 12, ...fields } }, kind, base).story).toBeUndefined();
    }
    for (const storyStatus of ["active", "closed", undefined]) {
      expect(
        normalizeDetail(
          {
            [kind]: {
              id: 12,
              story: 3357,
              storyTitle: "真实需求",
              storyStatus,
              task: 33593,
              taskName: "关联任务",
            },
          },
          kind,
          base,
        ).story,
      ).toEqual({ id: 3357, title: "真实需求" });
    }
    expect(
      normalizeDetail({ [kind]: { id: 12, story: 99999, storyTitle: "真实需求" } }, kind, base)
        .story,
    ).toEqual({ id: 99999, title: "真实需求" });
    expect(
      normalizeDetail({ [kind]: { id: 12, storyID: "3357", storyName: "真实需求" } }, kind, base)
        .story,
    ).toEqual({ id: 3357, title: "真实需求" });
  });

  it("normalizes bug task references independently of story references", () => {
    const base = new URL("https://zentao.example.test/");
    for (const story of [0, 99999]) {
      const item = normalizeDetail(
        { bug: { id: 12, story, storyTitle: "", task: 33593, taskName: "  真实任务  " } },
        "bug",
        base,
      );
      expect(item.story).toBeUndefined();
      expect(item.task).toEqual({ id: 33593, title: "真实任务" });
    }
    for (const fields of [
      { task: 33593, taskName: "" },
      { task: 33593, taskName: "  " },
      { task: 33593 },
      { task: 0, taskName: "旧任务" },
      { task: -1, taskName: "旧任务" },
      { task: 1.5, taskName: "旧任务" },
    ]) {
      const item = normalizeDetail(
        { bug: { id: 12, story: 3357, storyTitle: "真实需求", ...fields } },
        "bug",
        base,
      );
      expect(item.task).toBeUndefined();
      expect(item.story).toEqual({ id: 3357, title: "真实需求" });
    }
    expect(
      normalizeDetail(
        {
          bug: {
            id: 12,
            story: 3357,
            storyTitle: "真实需求",
            task: { id: 33593, name: "真实任务" },
          },
        },
        "bug",
        base,
      ),
    ).toMatchObject({
      story: { id: 3357, title: "真实需求" },
      task: { id: 33593, title: "真实任务" },
    });
  });

  it("reads all assigned-story pages and submits comments only on explicit request", async () => {
    const writes: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "test-token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (orderedUserListProbe(path, response)) return;
      if (path.includes("user-story-7-story-assignedTo-id_desc-0-100-")) {
        const page = path.endsWith("-1.json") ? 1 : 2;
        return json(response, 200, {
          stories: {
            [page]: { id: page, title: `需求${page}`, type: "story", status: "active", product: 3 },
          },
          pager: { recTotal: 2, recPerPage: 1, pageID: page, pageTotal: 2 },
        });
      }
      if (path.endsWith("story-view-1.json"))
        return json(response, 200, { story: { id: 1, title: "需求", spec: "内容" } });
      if (request.method === "POST" && path.endsWith("action-comment-story-1.json")) {
        writes.push(path);
        return json(response, 200, { result: "success" });
      }
      return json(response, 404, {});
    });
    const client = createClient(baseUrl);
    await client.connect();
    expect((await client.listStories()).map((item) => item.id)).toEqual([1, 2]);
    expect((await client.getStory(1)).kind).toBe("story");
    expect(writes).toEqual([]);
    await client.addComment("story", 1, "意见");
    expect(writes).toHaveLength(1);
    await expect(client.getStory(-1)).rejects.toMatchObject({ code: "validation_error" });
  });
});

describe("API discovery and normalization", () => {
  it("uses v2 when available and normalizes lists, details, comments, and URLs", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "v2-token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer", realname: "开发者" });
      if (orderedUserListProbe(path, response)) return;
      if (path.endsWith("/user-task-7-assignedTo-id_desc-0-100-1.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            pager: { recTotal: 1, recPerPage: 50, pageID: 1, pageTotal: 1 },
            tasks: [
              {
                id: 12,
                name: "完成接口",
                status: "done",
                estStarted: "2026-09-01",
                deadline: "2026-09-14",
              },
            ],
          }),
        });
      }
      if (path.endsWith("/api.php/v2/tasks/12")) {
        return json(response, 200, {
          task: {
            id: 12,
            name: "完成接口",
            status: "done",
            desc: "详情",
            actions: [
              { id: 3, actor: "developer", comment: "已处理", date: "2026-08-31 10:00:00" },
            ],
          },
        });
      }
      return json(response, 404, {});
    });

    const client = createClient(baseUrl);
    const connection = await client.connect();
    expect(connection.capabilities.apiVersion).toBe("v2");
    expect(connection.user.displayName).toBe("开发者");
    expect(client.serializeCapabilityCache().baseUrl).toBe(baseUrl);

    const tasks = await client.listTasks();
    expect(tasks[0]).toMatchObject({
      id: 12,
      isTerminal: true,
      startDate: "2026-09-01",
      deadline: "2026-09-14",
    });
    expect(tasks[0]?.canonicalUrl).toBe(`${baseUrl}task-view-12.html`);
    const detail = await client.getTask(12);
    expect(detail.comments[0]).toMatchObject({ author: "developer", content: "已处理" });
  });

  it("falls back from an unsupported v2 route to v1 without user version selection", async () => {
    const requested: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      requested.push(path);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 404, { message: "route not found" });
      if (path.endsWith("/api.php/v1/tokens")) return json(response, 200, { token: "v1-token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer", realname: "开发者" });
      return json(response, 404, {});
    });
    const connection = await createClient(baseUrl).connect();
    expect(connection.capabilities.apiVersion).toBe("v1");
    expect(requested.some((path) => path.endsWith("/api.php/v1/tokens"))).toBe(true);
  });

  it("does not fall back on invalid credentials", async () => {
    let v1Requested = false;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 401, { message: "账号或密码错误" });
      if (path.endsWith("/api.php/v1/tokens")) v1Requested = true;
      return json(response, 404, {});
    });
    await expect(createClient(baseUrl).connect()).rejects.toMatchObject({
      code: "authentication_error",
    });
    expect(v1Requested).toBe(false);
  });

  it.each([false, true])(
    "refreshes an expired Token once (oversized reply: %s)",
    async (oversized) => {
      let loginCount = 0;
      let listCount = 0;
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login")) {
          loginCount += 1;
          return json(response, 200, { token: `token-${loginCount}` });
        }
        if (path.endsWith("/api.php/v1/user"))
          return json(response, 200, { id: 7, account: "developer" });
        if (path.endsWith("/user-bug-7-assignedTo-id_desc-0-100-1.json")) {
          listCount += 1;
          if (listCount === 1) {
            if (!oversized) return json(response, 401, {});
            response.writeHead(401, { "Content-Type": "text/html" });
            return response.end(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
          }
          return json(response, 200, {
            bugs: [],
            pager: { recTotal: 0, recPerPage: 50, pageID: 1, pageTotal: 0 },
          });
        }
        return json(response, 404, {});
      });
      const client = createClient(baseUrl);
      await client.connect();
      await expect(client.listBugs()).resolves.toEqual([]);
      expect(loginCount).toBe(2);
      expect(listCount).toBe(2);
    },
  );

  it.each([
    { status: 200, oversizedPage: 1 },
    { status: 200, oversizedPage: 2 },
    { status: 503, oversizedPage: 1 },
  ])(
    "handles an oversized Bug list (HTTP $status, page $oversizedPage)",
    async ({ status, oversizedPage }) => {
      const calls: string[] = [];
      const total = 102;
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "fixture-token" });
        if (path.endsWith("/api.php/v1/user"))
          return json(response, 200, { id: 7, account: "developer" });
        const pagination = /\/user-bug-7-assignedTo-id_desc-0-(\d+)-(\d+)\.json$/.exec(path);
        if (!pagination) return json(response, 404, {});
        const size = Number(pagination[1]);
        const page = Number(pagination[2]);
        const offset = (page - 1) * size;
        calls.push(`${size}/${page}`);
        const bugs = Array.from({ length: Math.min(size, total - offset) }, (_, index) => ({
          id: total - offset - index,
          title: "Fixture Bug",
          status: "active",
          type: index === 0 ? { key: "pec", name: "Engine issue" } : "optimiz",
          typeName: index === 1 ? "体验改进" : undefined,
          steps:
            size === 100 && page === oversizedPage && index === 0
              ? "x".repeat(4 * 1024 * 1024)
              : "",
        }));
        return json(response, size === 100 && page === oversizedPage ? status : 200, {
          bugs,
          pager: {
            recTotal: total,
            recPerPage: size,
            pageID: page,
            pageTotal: Math.ceil(total / size),
          },
        });
      });
      const pending = createClient(baseUrl).listBugs();
      if (status === 503) {
        await expect(pending).rejects.toMatchObject({ code: "response_error", status: 503 });
        expect(calls).toEqual(["100/1"]);
        return;
      }
      const bugs = await pending;
      for (const start of [0, 100]) {
        expect(bugs[start]).toMatchObject({ type: "pec", typeLabel: "Engine issue" });
        expect(bugs[start + 1]).toMatchObject({ type: "optimiz", typeLabel: "体验改进" });
      }
      expect(bugs.map((bug) => bug.id)).toEqual(
        Array.from({ length: total }, (_, index) => total - index),
      );
      expect(calls).toEqual(["100/1", "100/2"]);
    },
  );

  it.each(["json", "html"] as const)(
    "distinguishes large legacy JSON from an HTML page labelled text/html (%s)",
    async (shape) => {
      const sizes: number[] = [];
      const large = "x".repeat(4 * 1024 * 1024);
      const legacyData = JSON.stringify({
        bugs: {
          42: {
            id: 42,
            title: 'A "quoted" Bug 😀',
            status: "active",
            assignedTo: "developer",
            steps: `${large.repeat(3)}\n<code>ignored</code>`,
          },
        },
        userList: large.repeat(2),
        users: { developer: "测试人员", other: large },
        pager: { recTotal: 1, recPerPage: 1, pageID: 1, pageTotal: 1 },
      });
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "fixture-token" });
        if (path.endsWith("/api.php/v1/user"))
          return json(response, 200, { id: 7, account: "developer" });
        const pagination = /\/user-bug-7-assignedTo-id_desc-0-(\d+)-1\.json$/.exec(path);
        if (!pagination) return json(response, 404, {});
        sizes.push(Number(pagination[1]));
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(
          shape === "json"
            ? JSON.stringify({ status: "success", data: legacyData })
            : `<!doctype html><title>Proxy error</title>${large}`,
        );
      });
      const client = createClient(baseUrl);
      if (shape === "html") {
        await expect(client.listBugs()).rejects.toMatchObject({
          status: 200,
          format: "html",
          bodyShape: "html",
          limitBytes: 4 * 1024 * 1024,
        });
        expect(sizes).toEqual([100]);
        return;
      }
      await expect(client.listBugs()).resolves.toMatchObject([
        { id: 42, title: 'A "quoted" Bug 😀', assignedTo: "测试人员" },
      ]);
      expect(sizes).toEqual([100]);
    },
  );

  it.each(["direct", "legacy"] as const)(
    "rejects an incomplete oversized %s list without returning the rows already read",
    async (envelope) => {
      const partial = '{"bugs":[{"id":42,"title":"Fixture Bug"}],"userList":"';
      const prefix =
        envelope === "direct" ? partial : `{"data":"${JSON.stringify(partial).slice(1, -1)}`;
      const stream = (async function* () {
        yield Buffer.from(prefix);
        yield Buffer.alloc(4 * 1024 * 1024, 120);
        if (envelope === "legacy") yield Buffer.from('"}');
      })();
      const close = vi.fn();
      await expect(
        bufferResponse({ status: 200, headers: {}, stream, close }, { streamWorkItemList: "bug" }),
      ).rejects.toMatchObject({ code: "response_error", status: 200 });
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it("keeps referenced names from an early users dictionary and reports the original byte count", async () => {
    const start = Buffer.from('{"users":{"archived":"');
    const padding = Buffer.alloc(4 * 1024 * 1024, 120);
    const end = Buffer.from(
      '","developer":"开发者","other":"Hidden"},"bugs":[{"id":42,"assignedTo":"developer","status":"active"}],"pager":{"recTotal":1,"recPerPage":1,"pageID":1,"pageTotal":1}}',
    );
    const character = end.indexOf(Buffer.from("开"));
    const stream = (async function* () {
      yield start;
      yield padding;
      yield end.subarray(0, character + 1);
      yield end.subarray(character + 1);
    })();
    const response = await bufferResponse(
      { status: 200, headers: {}, stream, close: vi.fn() },
      {
        streamWorkItemList: "bug",
      },
    );
    expect(response.receivedBytes).toBe(start.length + padding.length + end.length);
    expect(JSON.parse(response.body)).toEqual({
      bugs: [{ id: 42, assignedTo: "developer", status: "active" }],
      users: { developer: "开发者" },
      pager: { recTotal: 1, recPerPage: 1, pageID: 1, pageTotal: 1 },
    });
  });

  it("stops a streamed Bug list at the upstream byte limit", async () => {
    const stream = (async function* () {
      yield Buffer.from('{"userList":"');
      yield Buffer.alloc(4 * 1024 * 1024, 120);
      yield Buffer.alloc(60 * 1024 * 1024, 120);
    })();
    const close = vi.fn();
    await expect(
      bufferResponse({ status: 200, headers: {}, stream, close }, { streamWorkItemList: "bug" }),
    ).rejects.toMatchObject({ limitBytes: 64 * 1024 * 1024, bodyShape: "json" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("streams oversized project task, bug and story lists and shrinks paging for oversized directory lists", async () => {
    const huge = "x".repeat(4 * 1024 * 1024 + 1024);
    const executionLimits: number[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture-token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/api.php/v1/executions/11/tasks")) {
        return json(response, 200, {
          page: 1,
          total: 2,
          limit: 50,
          tasks: [
            {
              id: 101,
              name: "Parent Task",
              status: "doing",
              assignedTo: { account: "dev", realname: "开发者" },
              desc: huge,
              children: [
                {
                  id: 102,
                  name: "Child Task",
                  status: "wait",
                  assignedTo: { account: "dev", realname: "开发者" },
                  desc: huge,
                },
              ],
            },
          ],
        });
      }
      if (path.endsWith("/api.php/v1/executions/11/bugs")) {
        return json(response, 200, {
          page: 1,
          total: 2,
          limit: 100,
          bugs: [
            {
              id: 201,
              title: "Resolved Display Status Bug",
              status: "confirmed",
              resolvedBy: { account: "dev" },
              resolution: "fixed",
              steps: huge,
            },
            {
              id: 202,
              title: "Closed Display Status Bug",
              status: "delay",
              closedBy: "qa",
              closedDate: "2026-12-10 10:00:00",
              steps: huge,
            },
          ],
        });
      }
      if (path.endsWith("/api.php/v1/executions/11/stories")) {
        return json(response, 200, {
          page: 1,
          total: 1,
          limit: 100,
          stories: [
            {
              id: 301,
              title: "Large Spec Story",
              status: "active",
              stage: "developing",
              product: { id: 5, name: "核心产品" },
              spec: huge,
              verify: huge,
            },
          ],
        });
      }
      if (path.endsWith("/api.php/v1/projects/9/executions")) {
        const query = new URL(request.url ?? "", "http://zentao.local").searchParams;
        const limit = Number(query.get("limit"));
        const page = Number(query.get("page"));
        executionLimits.push(limit);
        if (limit === 100) {
          return json(response, 200, {
            page: 1,
            total: 1,
            limit: 100,
            executions: [{ id: 11, name: "Sprint 1", status: "doing", project: 9, desc: huge }],
          });
        }
        return json(response, 200, {
          page,
          total: 1,
          limit,
          executions: [{ id: 11, name: "Sprint 1", status: "doing", project: 9 }],
        });
      }
      return json(response, 404, {});
    });

    const client = createClient(baseUrl);
    await client.connect();

    await expect(client.browseExecutionTasks(11)).resolves.toMatchObject([
      { id: 101, title: "Parent Task", status: "doing", assignedTo: "开发者" },
      { id: 102, title: "Child Task", status: "wait", assignedTo: "开发者" },
    ]);
    await expect(client.browseScopeBugs({ projectId: 9, executionId: 11 })).resolves.toMatchObject([
      { id: 201, title: "Resolved Display Status Bug", status: "resolved" },
      { id: 202, title: "Closed Display Status Bug", status: "closed" },
    ]);
    await expect(
      client.browseScopeStories({ projectId: 9, executionId: 11 }),
    ).resolves.toMatchObject([
      {
        id: 301,
        title: "Large Spec Story",
        status: "active",
        stage: "developing",
        product: "核心产品",
      },
    ]);
    await expect(client.projectExecutions(9)).resolves.toMatchObject([
      { id: 11, name: "Sprint 1", status: "doing", projectId: 9 },
    ]);
    expect(executionLimits).toEqual([100, 50]);
  });

  it("shares Bug options across reads on one site and keeps other sites independent", async () => {
    const lookups: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      const site = path.startsWith("/other/") ? "other" : "zentao";
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: site });
      if (path.endsWith("/api.php/v2/bugs/42"))
        return json(response, 200, { id: 42, type: "optimiz" });
      if (path.endsWith("/api.php/v2/bugs/43"))
        return json(response, 200, { id: 43, type: "optimiz", typeName: "Explicit" });
      if (path.endsWith("/api.php/v1/options/bug") && request.headers.token === site) {
        lookups.push(site);
        const optimiz = site === "other" ? "Performance" : "优化需求";
        return json(response, 200, { options: { type: { optimiz, security: "安全缺陷" } } });
      }
      if (path.endsWith("/bug-browse-1.json"))
        return json(response, 200, { bugs: [{ id: 44, type: "security" }] });
      return json(response, 404, {});
    });
    const client = createClient(baseUrl);
    expect((await client.getBug(43)).typeLabel).toBe("Explicit");
    expect(lookups).toEqual([]);
    const [bug, list] = await Promise.all([client.getBug(42), client.productBugs(1)]);
    expect(bug).toMatchObject({ type: "optimiz", typeLabel: "优化需求" });
    expect(list).toMatchObject([{ type: "security", typeLabel: "安全缺陷" }]);
    const other = createClient(new URL("/other/", baseUrl).href);
    expect((await other.getBug(42)).typeLabel).toBe("Performance");
    expect((await client.getBug(42)).typeLabel).toBe("优化需求");
    expect(lookups).toEqual(["zentao", "other"]);
  });

  it("keeps Bugs readable without retries or a new login when options are denied", async () => {
    let logins = 0;
    let lookups = 0;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) {
        logins++;
        return json(response, 200, { token: "fixture" });
      }
      if (path.endsWith("/api.php/v1/options/bug")) {
        lookups++;
        return json(response, 401, {});
      }
      return json(response, 200, { id: 42, type: "optimiz" });
    });
    const client = createClient(baseUrl);
    expect((await client.getBug(42)).type).toBe("optimiz");
    expect((await client.getBug(42)).typeLabel).toBeUndefined();
    expect([logins, lookups]).toEqual([1, 1]);
  });

  it("loads a Bug with oversized steps on demand and retains the normal task detail limit", async () => {
    const details: string[] = [];
    const steps = `Start\n${"x".repeat(4 * 1024 * 1024)}\nEnd`;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fixture" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/api.php/v2/bugs/42")) {
        details.push(path);
        return json(response, 404, {});
      }
      if (path.endsWith("/api.php/v1/bugs/42")) {
        details.push(path);
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return response.end(
          JSON.stringify({ status: "success", data: JSON.stringify({ bug: { id: 42, steps } }) }),
        );
      }
      if (path.endsWith("/api.php/v2/tasks/42"))
        return json(response, 200, { id: 42, desc: steps });
      return json(response, 404, {});
    });
    const client = createClient(baseUrl);
    const detail = await client.getBug(42);
    expect(detail.id).toBe(42);
    expect(detail.description === steps).toBe(true);
    expect(details).toEqual(["/zentao/api.php/v2/bugs/42", "/zentao/api.php/v1/bugs/42"]);
    await expect(client.getTask(42)).rejects.toMatchObject({
      bodyShape: "json",
      limitBytes: 4 * 1024 * 1024,
    });
  });

  it.each([
    { prefix: '{"data":"', bodyShape: "json", limitMiB: 16 },
    { prefix: "<!doctype html>", bodyShape: "html", limitMiB: 4 },
  ])("closes oversized $bodyShape with the larger JSON limit enabled", async (fixture) => {
    const close = vi.fn();
    const chunk = Buffer.alloc(1024 * 1024, 32);
    const stream = (async function* () {
      yield Buffer.from(fixture.prefix);
      for (let index = 0; index < fixture.limitMiB; index++) yield chunk;
    })();
    await expect(
      bufferResponse({ status: 200, headers: {}, stream, close }, { allowLargeJson: true }),
    ).rejects.toMatchObject({
      bodyShape: fixture.bodyShape,
      limitBytes: fixture.limitMiB * 1024 * 1024,
    });
    expect(close).toHaveBeenCalledOnce();
  });

  // Legacy routes answer an ended session with HTTP 200 and js::locate to the login page.
  const loginLocate = {
    status: "success",
    data: JSON.stringify({ locate: "/zentao/user-login-L3plbnRhby8=.json" }),
    md5: "fixture",
  };

  it("signs in again and retries a read when a legacy route reports an ended session", async () => {
    let loginCount = 0;
    const tokens: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) {
        loginCount += 1;
        return json(response, 200, { token: `token-${loginCount}` });
      }
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/user-bug-7-assignedTo-id_desc-0-100-1.json")) {
        tokens.push(String(request.headers.token));
        return request.headers.token === "token-1"
          ? json(response, 200, loginLocate)
          : json(response, 200, {
              bugs: [],
              pager: { recTotal: 0, recPerPage: 100, pageID: 1, pageTotal: 0 },
            });
      }
      return json(response, 404, {});
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.listBugs()).resolves.toEqual([]);
    expect(loginCount).toBe(2);
    expect(tokens).toEqual(["token-1", "token-2"]);
  });

  it("reuses a shared Token, signs in only when it is rejected and adopts a newer one", async () => {
    let loginCount = 0;
    const live = new Set(["shared-token"]);
    const used: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) {
        loginCount += 1;
        live.add(`token-${loginCount}`);
        return json(response, 200, { token: `token-${loginCount}` });
      }
      const token = String(request.headers.token);
      used.push(token);
      if (!live.has(token)) return json(response, 401, {});
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/user-bug-7-assignedTo-id_desc-0-100-1.json"))
        return json(response, 200, {
          bugs: [],
          pager: { recTotal: 0, recPerPage: 100, pageID: 1, pageTotal: 0 },
        });
      return json(response, 404, {});
    });
    const capabilityCache = {
      version: 1 as const,
      baseUrl: normalizeBaseUrl(baseUrl).toString(),
      apiVersion: "v2" as const,
      routes: {},
    };
    const shared: string[] = [];
    const options = {
      baseUrl,
      account: "developer",
      password: "test-password",
      capabilityCache,
      onToken: (token: string) => shared.push(token),
    };
    // A live shared Token connects without signing in.
    const reused = new ZenTaoClient({ ...options, token: "shared-token" });
    await reused.connect();
    expect(loginCount).toBe(0);
    // Another client signed in meanwhile; this one switches to that Token.
    live.add("other-window");
    reused.adoptToken("other-window");
    await reused.listBugs();
    expect(used.at(-1)).toBe("other-window");
    expect(loginCount).toBe(0);
    // A rejected Token signs in once and shares the new one.
    live.clear();
    const stale = new ZenTaoClient({ ...options, token: "stale-token" });
    await expect(stale.connect()).resolves.toMatchObject({ user: { account: "developer" } });
    expect(loginCount).toBe(1);
    expect(shared).toEqual(["token-1"]);
    // Without a known API version a given Token is not trusted.
    await new ZenTaoClient({ ...options, capabilityCache: undefined, token: "token-1" }).connect();
    expect(loginCount).toBe(2);
  });

  it("checks the session before a write after a quiet period and signs in again silently", async () => {
    let loginCount = 0;
    const live = new Set<string>();
    const comments: string[] = [];
    let profileReads = 0;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) {
        loginCount += 1;
        live.add(`token-${loginCount}`);
        return json(response, 200, { token: `token-${loginCount}` });
      }
      const token = String(request.headers.token);
      if (path.endsWith("/api.php/v1/user")) {
        profileReads += 1;
        return live.has(token)
          ? json(response, 200, { id: 7, account: "developer" })
          : json(response, 401, {});
      }
      if (path.endsWith("/action-comment-task-12.json")) {
        comments.push(token);
        return json(response, 200, live.has(token) ? { result: "success" } : loginLocate);
      }
      return json(response, 404, {});
    });
    const client = createClient(baseUrl);
    await client.connect();
    const reads = profileReads;
    // A recent success needs no check.
    await client.addComment("task", 12, "first");
    expect(profileReads).toBe(reads);
    // The session ended while the IDE was idle.
    live.clear();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6 * 60_000);
    try {
      await expect(client.addComment("task", 12, "after lunch")).resolves.toMatchObject({
        ok: true,
      });
    } finally {
      clock.mockRestore();
    }
    expect(profileReads).toBe(reads + 2);
    expect(loginCount).toBe(2);
    expect(comments).toEqual(["token-1", "token-2"]);
  });

  it("never reports or resubmits a write the server refused for an ended session", async () => {
    let loginCount = 0;
    const comments: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) {
        loginCount += 1;
        return json(response, 200, { token: `token-${loginCount}` });
      }
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/action-comment-task-12.json")) {
        comments.push(String(request.headers.token));
        return request.headers.token === "token-1"
          ? json(response, 200, loginLocate)
          : json(response, 200, { result: "success" });
      }
      return json(response, 404, {});
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.addComment("task", 12, "done")).rejects.toMatchObject({
      code: "session_expired",
    });
    // Signed in again for the next submit, but the refused write was not sent twice.
    expect(loginCount).toBe(2);
    expect(comments).toEqual(["token-1"]);
    await expect(client.addComment("task", 12, "done")).resolves.toMatchObject({ ok: true });
    expect(comments).toEqual(["token-1", "token-2"]);
  });
});

describe("failure classification", () => {
  const legacy = (value: unknown) =>
    JSON.stringify({ status: "success", data: JSON.stringify(value) });

  it.each([
    ["json locate", legacy({ locate: "/zentao/user-deny-user-task-L3plbnRhby8=.json" })],
    [
      "page redirect",
      "<html><script>location.href='/zentao/index.php?m=user&f=deny&module=user&method=bug';</script></html>",
    ],
  ])("reports the missing privilege named by a deny redirect (%s)", async (_case, body) => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login") || path.endsWith("/api.php/v1/tokens"))
        return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (orderedUserListProbe(path, response)) return;
      response.writeHead(200, { "Content-Type": "text/html; Language=UTF-8;charset=UTF-8" });
      response.end(body);
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.listTasks()).rejects.toMatchObject({
      code: "permission_error",
      message: expect.stringMatching(/缺少权限 user-(task|bug), 请联系禅道管理员/),
    });
  });

  it.each(["task", "bug", "story"] as const)(
    "reports a missing %s from a legacy failure followed by a redirect without following it",
    async (kind) => {
      let details = 0;
      let body =
        legacy({ result: "fail", message: "访问的对象不存在" }) +
        legacy({ locate: "https://zt.example/product-all.json" });
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "token" });
        if (path.endsWith("/api.php/v1/user"))
          return json(response, 200, { id: 7, account: "developer" });
        details++;
        response.writeHead(200, { "Content-Type": "text/html; Language=UTF-8;charset=UTF-8" });
        response.end(body);
      });
      const client = createClient(baseUrl);
      await client.connect();
      const read = () =>
        kind === "task"
          ? client.getTask(999)
          : kind === "bug"
            ? client.getBug(999)
            : client.getStory(999);
      await expect(read()).rejects.toMatchObject({
        code: "validation_error",
        message: "访问的对象不存在",
        status: 200,
      });
      expect(details).toBe(1);
      body = legacy({ [kind]: { id: 999, title: "Available again", status: "active" } });
      await expect(read()).resolves.toMatchObject({ kind, id: 999, title: "Available again" });
    },
  );

  it.each([false, true])(
    "redacts a legacy business failure, concatenated=%s",
    async (concatenated) => {
      const message = '对象不存在: "}{" \\ fixture-password token';
      const baseUrl = await startHttp((request, response) => {
        if (requestPath(request).endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "token" });
        response.end(
          legacy({ result: "fail", message }) +
            (concatenated ? legacy({ locate: "/product-all.json" }) : ""),
        );
      });
      await expect(
        createClient(baseUrl, { password: "fixture-password" }).getStory(999),
      ).rejects.toMatchObject({
        code: "validation_error",
        message: '对象不存在: "}{" \\ *** ***',
      });
    },
  );

  it.each([
    legacy({ result: "success" }) + legacy({ locate: "/product-all.json" }),
    `${legacy({ result: "fail", message: "Missing" })}garbage`,
    `${legacy({ result: "fail", message: "Missing" })}${legacy({ locate: "/product-all.json" })}{}`,
    legacy({ result: "fail", message: "Missing" }) +
      legacy({ story: { id: 999, title: "Unrelated" } }),
  ])("rejects ambiguous or malformed concatenated payloads: %s", async (body) => {
    const baseUrl = await startHttp((request, response) => {
      if (requestPath(request).endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "token" });
      response.end(body);
    });
    await expect(createClient(baseUrl).getStory(999)).rejects.toMatchObject({
      code: "response_error",
    });
  });

  it.each(["fail", "success"])(
    "never accepts or retries a concatenated write response with result %s",
    async (result) => {
      let writes = 0;
      const baseUrl = await startHttp((request, response) => {
        if (requestPath(request).endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "token" });
        if (request.method === "POST") writes++;
        response.end(
          legacy({ result, message: "Missing" }) + legacy({ locate: "/product-all.json" }),
        );
      });
      await expect(createClient(baseUrl).addComment("story", 999, "Note")).rejects.toMatchObject({
        code: result === "fail" ? "validation_error" : "response_error",
      });
      expect(writes).toBe(1);
    },
  );

  it("classifies permission failures", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      return json(response, 403, { message: "forbidden" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.listTasks()).rejects.toMatchObject({ code: "permission_error" });
  });

  it("redacts passwords from remote errors", async () => {
    const password = "secret-value";
    const baseUrl = await startHttp((_request, response) =>
      json(response, 500, { message: `failed ${password}` }),
    );
    const error = await createClient(baseUrl, { password })
      .connect()
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZenTaoError);
    expect((error as Error).message).not.toContain(password);
    expect((error as Error).message).toContain("***");
  });

  it("rejects redirects instead of following them", async () => {
    const baseUrl = await startHttp((_request, response) => {
      response.writeHead(302, { Location: "http://example.invalid/login" });
      response.end();
    });
    await expect(createClient(baseUrl).connect()).rejects.toMatchObject({ code: "redirect_error" });
  });

  it("classifies timeouts", async () => {
    const baseUrl = await startHttp(() => undefined);
    await expect(createClient(baseUrl, { timeoutMs: 20 }).connect()).rejects.toMatchObject({
      code: "timeout",
    });
  });

  it("bounds the complete request even when the server keeps streaming bytes", async () => {
    const baseUrl = await startHttp((_, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write(" ");
      const timer = setInterval(() => response.write(" "), 5);
      response.on("close", () => clearInterval(timer));
      setTimeout(() => {
        clearInterval(timer);
        response.end("{}");
      }, 200).unref();
    });
    const transport = new NodeZenTaoTransport();
    await expect(
      transport.request({
        url: new URL(baseUrl),
        method: "GET",
        headers: {},
        timeoutMs: 40,
        tlsMode: "strict",
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("recognizes a GitLab server when the URL points elsewhere", async () => {
    const baseUrl = await startHttp((_request, response) => {
      response.writeHead(422, {
        "Content-Type": "text/html; charset=utf-8",
        "X-Gitlab-Meta": '{"correlation_id":"x","version":"1"}',
      });
      response.end(
        "<!DOCTYPE html><html><head><title>The change you requested was rejected (422)</title></head><body>422</body></html>",
      );
    });
    await expect(createClient(baseUrl).connect()).rejects.toMatchObject({
      code: "response_error",
      message: expect.stringContaining("GitLab"),
    });
  });

  it("includes status, content-type and a body excerpt when a response is unparseable", async () => {
    const baseUrl = await startHttp((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        "<!DOCTYPE html><html><head><title>Unknown Page</title></head><body>nothing here</body></html>",
      );
    });
    const error = await createClient(baseUrl)
      .connect()
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZenTaoError);
    const message = (error as Error).message;
    expect(message).toContain("HTTP 200");
    expect(message).toContain("text/html");
    expect(message).toContain("text/html");
    expect(message).toContain("nothing here");
  });

  it("names the route and the readable page text when ZenTao answers a JSON route with a page", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v1/tokens")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.includes("program-browse")) {
        response.writeHead(200, { "Content-Type": "text/html; Language=UTF-8;charset=UTF-8" });
        response.end(
          "<html><head><title>禅道</title><script>var sid='k2v9q4n7m1x8c3b6z5a0s2d4f6';</script></head>" +
            "<body><script>alert('\u62b1\u6b49, \u60a8\u65e0\u6743\u8bbf\u95ee');" +
            "location.href='/zentao/index.php?m=my&zentaosid=k2v9q4n7m1x8c3b6z5a0s2d4f6';</script>" +
            "<div class='alert'>&lt;项目集&gt; 无权访问</div></body></html>",
        );
        return;
      }
      json(response, 404, { error: "not found" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    const error = (await client.listPrograms().catch((caught: unknown) => caught)) as ZenTaoError;
    expect(error.body).toContain("zentaosid=k2v9q4n7m1x8c3b6z5a0s2d4f6");
    const message = error.message;
    const readable = message.slice(0, message.indexOf(", 前 300 字符:"));
    expect(readable).toContain("接口 program-browse.json");
    expect(readable).toContain("页面内容: 抱歉, 您无权访问 | 禅道 | <项目集> 无权访问");
    expect(readable).not.toContain("k2v9q4n7m1x8c3b6z5a0s2d4f6");
  });

  it("recognizes a GitLab redirect to the sign-in page", async () => {
    const baseUrl = await startHttp((_request, response) => {
      response.writeHead(302, { Location: "/users/sign_in" });
      response.end();
    });
    await expect(createClient(baseUrl).connect()).rejects.toMatchObject({
      code: "redirect_error",
      message: expect.stringContaining("GitLab"),
    });
  });

  it("classifies a 400 login rejection as an authentication error", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v1/tokens")) {
        return json(response, 400, { error: "登录失败,请检查您的用户名或密码是否填写正确." });
      }
      json(response, 404, { error: "not found" });
    });
    const error = await createClient(baseUrl, { password: "wrong" })
      .connect()
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZenTaoError);
    expect((error as ZenTaoError).code).toBe("authentication_error");
    expect((error as Error).message).toContain("登录失败");
  });

  it("parses JSON wrapped in an HTML preamble (ZenTao classic action pages)", async () => {
    const wrapped = (payload: unknown): string =>
      `<html><head><script>if(window.parent)window.parent.location.reload();</script></head></html>\n${JSON.stringify(payload)}`;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v1/tokens")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (orderedUserListProbe(path, response)) return;
      if (path.endsWith("/user-task-7-assignedTo-id_desc-0-100-1.json")) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(
          wrapped({
            status: "success",
            data: JSON.stringify({
              pager: { recTotal: 1, recPerPage: 50, pageID: 1, pageTotal: 1 },
              tasks: [
                {
                  id: 12,
                  name: "完成接口",
                  status: "done",
                  estStarted: "2026-09-01",
                  deadline: "2026-09-14",
                },
              ],
            }),
          }),
        );
        return;
      }
      json(response, 404, { error: "not found" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    const tasks = await client.listTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: 12, kind: "task", isTerminal: true });
  });

  it("falls back to v1 when the v2 login returns a broken page", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) {
        response.writeHead(200, { "Content-Type": "text/html; Language=UTF-8;charset=UTF-8" });
        response.end(
          "<br />\n<b>Fatal error</b>:  Uncaught Error: Class 'userEntry' not found in /www/zentaopms/framework/api/router.class.php:212",
        );
        return;
      }
      if (path.endsWith("/api.php/v1/tokens")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      json(response, 404, { error: "not found" });
    });
    const connection = await createClient(baseUrl).connect();
    expect(connection.user.account).toBe("developer");
  });
});

describe("file downloads", () => {
  it("resolves root-relative and absolute image URLs under a sub-path install", async () => {
    const requested: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      requested.push(path);
      if (path.endsWith("/api.php/v1/tokens")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path === "/zentao/data/upload/1/a.png") {
        response.writeHead(200, { "Content-Type": "image/png" });
        response.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      json(response, 404, { error: "not found" });
    });
    const client = createClient(baseUrl);
    await client.connect();

    const relative = await client.downloadFile("/zentao/data/upload/1/a.png");
    const absolute = await client.downloadFile(`${baseUrl}data/upload/1/a.png`);
    expect(relative.contentType).toBe("image/png");
    expect(Array.from(relative.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(Array.from(absolute.bytes)).toEqual(Array.from(relative.bytes));
    expect(requested.filter((path) => path.includes("/zentao/zentao/"))).toEqual([]);
    await expect(client.downloadFile("http://127.0.0.1:1/elsewhere.png")).rejects.toMatchObject({
      code: "unsafe_url",
    });
  });

  it.each([401, 200])(
    "refreshes expired image authorization signaled by HTTP %i",
    async (status) => {
      let signIns = 0;
      const tokens: unknown[] = [];
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: `token-${++signIns}` });
        if (path.endsWith("/api.php/v1/user"))
          return json(response, 200, { id: 7, account: "developer" });
        if (path.endsWith("/image.png")) {
          tokens.push(request.headers.token);
          if (request.headers.token === "token-1") {
            response.writeHead(status, { "Content-Type": "text/html" });
            return response.end(
              JSON.stringify({
                status: "success",
                data: JSON.stringify({ locate: "/zentao/user-login.html" }),
              }),
            );
          }
          response.writeHead(200, { "Content-Type": "image/png" });
          return response.end("image data");
        }
        return json(response, 404, {});
      });
      const client = createClient(baseUrl);
      await client.connect();
      const signal = new AbortController().signal;
      await expect(
        client.streamFile("http://127.0.0.1:1/elsewhere.png", ["image/png"], signal),
      ).rejects.toMatchObject({ code: "unsafe_url" });
      const { mime, stream } = await client.streamFile("image.png", ["image/png"], signal);
      expect(mime).toBe("image/png");
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe("image data");
      expect(tokens).toEqual(["token-1", "token-2"]);
    },
  );
});

describe("task efforts", () => {
  function captureBody(request: http.IncomingMessage, done: (body: string) => void): void {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => done(body));
  }

  it("lists and records efforts through recordWorkhour on modern ZenTao", async () => {
    let postedBody = "";
    let legacyCalls = 0;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/task-recordWorkhour-7.json") && request.method === "GET") {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            efforts: {
              11: {
                id: 11,
                date: "2026-08-17",
                consumed: 2,
                left: 14,
                work: "First.",
                account: "developer",
              },
              15: { id: "15", date: "2026-08-18", consumed: "1", left: "13", work: "" },
            },
          }),
        });
      }
      if (path.endsWith("/task-recordWorkhour-7.json") && request.method === "POST") {
        captureBody(request, (body) => {
          postedBody = body;
          json(response, 200, { status: "success", data: JSON.stringify({ result: "success" }) });
        });
        return;
      }
      if (path.includes("recordEstimate")) legacyCalls += 1;
      return json(response, 404, { message: "missing" });
    });
    const client = createClient(baseUrl);
    await client.connect();

    await expect(client.listTaskEfforts(7)).resolves.toEqual([
      { id: 11, date: "2026-08-17", consumed: 2, left: 14, work: "First.", account: "developer" },
      { id: 15, date: "2026-08-18", consumed: 1, left: 13, work: undefined, account: undefined },
    ]);
    await client.recordTaskEffort(7, {
      date: "2026-08-19",
      consumed: 2,
      left: 11,
      work: "第二部分",
    });
    const form = new URLSearchParams(postedBody);
    expect(form.get("date[1]")).toBe("2026-08-19");
    expect(form.get("consumed[1]")).toBe("2");
    expect(form.get("left[1]")).toBe("11");
    expect(form.get("work[1]")).toBe("第二部分");
    expect(form.get("id[1]")).toBeNull();
    expect(legacyCalls).toBe(0);
    expect(client.serializeCapabilityCache().routes.taskEffort).toBe(
      "task-recordWorkhour-{id}.json",
    );
  });

  it("falls back to recordEstimate with legacy field names before writing", async () => {
    let postedBody = "";
    let postCount = 0;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/task-recordWorkhour-7.json")) {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end("the module task has no recordworkhour method");
        return;
      }
      if (path.endsWith("/task-recordEstimate-7.json") && request.method === "GET") {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            estimates: [{ id: 9, date: "2026-08-18", consumed: 1, left: 3 }],
          }),
        });
      }
      if (path.endsWith("/task-recordEstimate-7.json") && request.method === "POST") {
        postCount += 1;
        captureBody(request, (body) => {
          postedBody = body;
          json(response, 200, { status: "success", data: JSON.stringify({ result: "success" }) });
        });
        return;
      }
      return json(response, 404, { message: "missing" });
    });
    const client = createClient(baseUrl);
    await client.connect();

    await expect(client.listTaskEfforts(7)).resolves.toMatchObject([
      { id: 9, consumed: 1, left: 3 },
    ]);
    await client.recordTaskEffort(7, { consumed: 2, left: 1 });
    const form = new URLSearchParams(postedBody);
    expect(postCount).toBe(1);
    expect(form.get("id[1]")).toBe("1");
    expect(form.get("dates[1]")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(form.get("date[1]")).toBeNull();
    expect(form.get("work[1]")).toBeNull();
  });

  it("stops without writing when neither work-hour route exists or the input would finish the task", async () => {
    let postCount = 0;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (request.method === "POST") postCount += 1;
      return json(response, 404, { message: "missing" });
    });
    const client = createClient(baseUrl);
    await client.connect();

    await expect(client.recordTaskEffort(7, { consumed: 2, left: 0 })).rejects.toMatchObject({
      code: "validation_error",
    });
    // Remaining 0 finishes the task in ZenTao, so it needs the confirmed flag.
    await expect(
      client.recordTaskEffort(7, { consumed: 2, left: 0, finishTask: true }),
    ).rejects.toMatchObject({ code: "unsupported_version" });
    await expect(client.recordTaskEffort(7, { consumed: 0, left: 3 })).rejects.toMatchObject({
      code: "validation_error",
    });
    await expect(client.recordTaskEffort(7, { consumed: 2, left: 14 })).rejects.toMatchObject({
      code: "unsupported_version",
    });
    await expect(client.listTaskEfforts(7)).rejects.toMatchObject({ code: "unsupported_version" });
    expect(postCount).toBe(0);
  });
});

describe("task effort edits", () => {
  function captureBody(request: http.IncomingMessage, done: (body: string) => void): void {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => done(body));
  }

  function effortServer(options: {
    modern?: Record<string, unknown> | "missing";
    legacy?: Record<string, unknown>;
    onPost: (route: string, body: URLSearchParams) => void;
  }) {
    return startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      const modern = path.endsWith("/task-editEffort-15.json");
      const legacy = path.endsWith("/task-editEstimate-15.json");
      if (!modern && !legacy) return json(response, 404, { message: "missing" });
      if (modern && (options.modern === undefined || options.modern === "missing")) {
        return json(response, 404, { message: "missing" });
      }
      if (legacy && !options.legacy) return json(response, 404, { message: "missing" });
      if (request.method === "GET") {
        const record = modern ? options.modern : options.legacy;
        return json(response, 200, {
          status: "success",
          data: JSON.stringify(modern ? { effort: record } : { estimate: record }),
        });
      }
      captureBody(request, (body) => {
        options.onPost(path, new URLSearchParams(body));
        json(response, 200, { status: "success", data: JSON.stringify({ result: "success" }) });
      });
    });
  }

  const existing = {
    id: 15,
    objectType: "task",
    objectID: 7,
    date: "2026-08-18",
    consumed: 1,
    left: 13,
    work: "Wrong commit.",
  };

  it("keeps omitted fields and posts flat fields on the modern route", async () => {
    const posts: Array<[string, URLSearchParams]> = [];
    const baseUrl = await effortServer({
      modern: existing,
      onPost: (route, body) => posts.push([route, body]),
    });
    const client = createClient(baseUrl);
    await client.connect();

    await client.updateTaskEffort(7, 15, { work: "Correct commit abc1234." });

    expect(posts).toHaveLength(1);
    const [route, form] = posts[0] as [string, URLSearchParams];
    expect(route).toContain("editEffort");
    expect([...form.entries()]).toEqual([
      ["date", "2026-08-18"],
      ["consumed", "1"],
      ["left", "13"],
      ["work", "Correct commit abc1234."],
    ]);
    expect(client.serializeCapabilityCache().routes.taskEffortEdit).toBe(
      "task-editEffort-{id}.json",
    );
  });

  it("falls back to the legacy edit route and can clear the work text", async () => {
    const posts: Array<[string, URLSearchParams]> = [];
    const baseUrl = await effortServer({
      modern: "missing",
      legacy: { ...existing, work: "Remove me." },
      onPost: (route, body) => posts.push([route, body]),
    });
    const client = createClient(baseUrl);
    await client.connect();

    await client.updateTaskEffort(7, 15, { work: "" });

    expect(posts).toHaveLength(1);
    const [route, form] = posts[0] as [string, URLSearchParams];
    expect(route).toContain("editEstimate");
    expect(form.get("work")).toBe("");
    expect(form.get("consumed")).toBe("1");
  });

  it("stops before writing on wrong ownership, invalid merges, or a missing route", async () => {
    let posts = 0;
    const foreign = await effortServer({
      modern: { ...existing, objectID: 8 },
      onPost: () => {
        posts += 1;
      },
    });
    const client = createClient(foreign);
    await client.connect();
    await expect(client.updateTaskEffort(7, 15, { work: "x" })).rejects.toMatchObject({
      code: "validation_error",
    });

    const own = await effortServer({
      modern: existing,
      onPost: () => {
        posts += 1;
      },
    });
    const ownClient = createClient(own);
    await ownClient.connect();
    for (const patch of [{ date: "2026-02-30" }, { consumed: 0 }, { left: -1 }, { left: 0 }]) {
      await expect(ownClient.updateTaskEffort(7, 15, patch)).rejects.toMatchObject({
        code: "validation_error",
      });
    }

    const none = await effortServer({
      onPost: () => {
        posts += 1;
      },
    });
    const noneClient = createClient(none);
    await noneClient.connect();
    await expect(noneClient.updateTaskEffort(7, 15, { work: "x" })).rejects.toMatchObject({
      code: "unsupported_version",
    });
    // A confirmed change to 0 passes validation and only stops at the missing route.
    await expect(
      noneClient.updateTaskEffort(7, 15, { left: 0, finishTask: true }),
    ).rejects.toMatchObject({ code: "unsupported_version" });
    expect(posts).toBe(0);
  });
});

describe("explicit writes", () => {
  it("posts comments as form data only when explicitly called", async () => {
    let postedBody = "";
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/action-comment-bug-21.json")) {
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          postedBody += chunk;
        });
        request.on("end", () => json(response, 200, { result: "success" }));
        return;
      }
      return json(response, 404, {});
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.addComment("bug", 21, "已处理")).resolves.toEqual({ ok: true });
    expect(new URLSearchParams(postedBody).get("comment")).toBe("已处理");
  });

  it.each([undefined, 0, 8])(
    "preserves consumed hours and accepts explicit start fields (%s)",
    async (left) => {
      const explicit = left !== undefined;
      let postedBody = "";
      const baseUrl = await startHttp((request, response) => {
        const path = requestPath(request);
        if (path.endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "token" });
        if (path.endsWith("/api.php/v1/user"))
          return json(response, 200, { id: 7, account: "developer" });
        if (path.endsWith("/task-start-12.json") && request.method === "GET") {
          return json(response, 200, {
            task: { consumed: 3.5, left: explicit ? 0 : 5, assignedTo: "developer" },
          });
        }
        if (path.endsWith("/task-start-12.json") && request.method === "POST") {
          request.setEncoding("utf8");
          request.on("data", (chunk: string) => {
            postedBody += chunk;
          });
          request.on("end", () => json(response, 200, { result: "success" }));
          return;
        }
        return json(response, 404, {});
      });
      const client = createClient(baseUrl);
      await client.connect();
      if (explicit) {
        for (const left of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(client.transitionTask(12, { action: "start", left })).rejects.toThrow(
            "不能小于 0",
          );
        }
        await expect(
          client.transitionTask(12, {
            action: "start",
            left: 8,
            realStarted: "2026-02-30 16:05:05",
          }),
        ).rejects.toThrow("实际开始时间");
        expect(postedBody).toBe("");
      }
      await client.transitionTask(12, {
        action: "start",
        comment: "开始处理",
        ...(explicit ? { left, realStarted: "2026-09-30 16:05:05" } : {}),
      });
      const form = new URLSearchParams(postedBody);
      expect(form.get("consumed")).toBe("3.5");
      expect(form.get("left")).toBe(explicit ? String(left) : "5");
      if (explicit) expect(form.get("realStarted")).toBe("2026-09-30 16:05:05");
      expect(form.get("comment")).toBe("开始处理");
    },
  );

  it("validates resolution-specific Bug fields before writing", async () => {
    let writeCount = 0;
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (request.method === "POST") writeCount += 1;
      return json(response, 200, { result: "success" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(
      client.transitionBug(21, { action: "resolve", resolution: "duplicate" }),
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      client.transitionBug(21, { action: "resolve", resolution: "fixed", resolvedBuild: " " }),
    ).rejects.toMatchObject({ code: "validation_error" });
    expect(writeCount).toBe(0);
  });

  it.each([
    { legacy: false, route: "bug-confirm-21.json" },
    { legacy: true, route: "bug-confirmBug-21.json" },
  ])("confirms a Bug by echoing its current fields (legacy=$legacy)", async ({ legacy, route }) => {
    const posts: Array<{ path: string; body: string }> = [];
    const bug = {
      id: "21",
      status: "active",
      confirmed: "0",
      type: "codeerror",
      pri: "2",
      assignedTo: "tester",
      mailto: "lead,pm",
      deadline: "2026-10-20",
    };
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (legacy && path.endsWith("/bug-confirm-21.json")) {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end("the module bug has no confirm method");
        return;
      }
      if (path.endsWith(`/${route}`) && request.method === "GET")
        return json(response, 200, { status: "success", data: JSON.stringify({ bug }) });
      if (path.endsWith(`/${route}`) && request.method === "POST") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          posts.push({ path, body });
          json(response, 200, { result: "success" });
        });
        return;
      }
      return json(response, 404, { message: "missing" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    await client.transitionBug(21, { action: "confirm", comment: "确认" });
    expect(posts).toHaveLength(1);
    const form = new URLSearchParams(posts[0]?.body);
    // A missing field would be reset by ZenTao 20+, so every current value goes back.
    expect(Object.fromEntries(form)).toMatchObject({
      assignedTo: "tester",
      type: "codeerror",
      pri: "2",
      mailto: "lead,pm",
      comment: "确认",
    });
    // The old confirmBug route keeps unposted columns, so status/deadline stay out of it.
    expect(form.get("status")).toBe(legacy ? null : "active");
    expect(form.get("deadline")).toBe(legacy ? null : "2026-10-20");
  });

  it("assigns a Bug with the chosen account and refuses unsafe confirm or assign", async () => {
    const posts: string[] = [];
    let bug: Record<string, unknown> = {
      id: 21,
      status: "active",
      confirmed: 1,
      type: "codeerror",
      pri: 3,
      assignedTo: "tester",
      mailto: ["lead", "pm"],
    };
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (/\/bug-(assignTo|confirm)-21\.json$/.test(path) && request.method === "GET")
        return json(response, 200, {
          bug,
          users: { "": "", closed: "Closed", lead: "组长", dev: "" },
        });
      if (request.method === "POST") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          posts.push(body);
          json(response, 200, { result: "success" });
        });
        return;
      }
      return json(response, 404, { message: "missing" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.bugAssignees(21)).resolves.toEqual([
      { account: "lead", displayName: "组长" },
      { account: "dev", displayName: "dev" },
    ]);
    // An empty assignee would unassign the Bug on the server.
    await expect(
      client.transitionBug(21, { action: "assign", assignedTo: " " }),
    ).rejects.toMatchObject({ code: "validation_error" });
    await client.transitionBug(21, { action: "assign", assignedTo: "lead", comment: "帮忙看下" });
    expect(Object.fromEntries(new URLSearchParams(posts[0]))).toEqual({
      assignedTo: "lead",
      mailto: "lead,pm",
      comment: "帮忙看下",
    });
    // Already confirmed, or closed: ZenTao would accept the write, so the client refuses it.
    await expect(client.transitionBug(21, { action: "confirm" })).rejects.toMatchObject({
      code: "validation_error",
    });
    bug = { ...bug, status: "closed" };
    await expect(
      client.transitionBug(21, { action: "assign", assignedTo: "lead" }),
    ).rejects.toMatchObject({ code: "validation_error" });
    bug = { ...bug, status: "active", confirmed: "0", type: "" };
    await expect(client.transitionBug(21, { action: "confirm" })).rejects.toMatchObject({
      code: "response_error",
    });
    expect(posts).toHaveLength(1);
  });

  it.each([undefined, "", " 12 "])(
    "preserves optional resolution build %s without inventing trunk",
    async (resolvedBuild) => {
      let postedBody = "";
      const baseUrl = await startHttp((request, response) => {
        if (requestPath(request).endsWith("/api.php/v2/users/login"))
          return json(response, 200, { token: "fixture" });
        if (request.method === "POST") {
          request.setEncoding("utf8");
          request.on("data", (chunk: string) => {
            postedBody += chunk;
          });
          request.on("end", () => json(response, 200, { result: "success" }));
          return;
        }
        return json(response, 200, {});
      });
      await createClient(baseUrl).transitionBug(21, {
        action: "resolve",
        resolution: "notrepro",
        resolvedBuild,
        comment: "Verified",
      });
      const form = new URLSearchParams(postedBody);
      expect(form.get("resolution")).toBe("notrepro");
      expect(form.get("resolvedBuild")).toBe(resolvedBuild?.trim() || null);
      expect(form.get("comment")).toBe("Verified");
    },
  );
});

describe("scoped TLS compatibility", () => {
  it("retries self-signed HTTPS only in auto mode and keeps strict mode strict", async () => {
    const certificateDirectory = await mkdtemp(join(tmpdir(), "zentao-client-cert-"));
    try {
      const keyPath = join(certificateDirectory, "key.pem");
      const certPath = join(certificateDirectory, "cert.pem");
      await execFileAsync("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
      ]);
      const server = https.createServer(
        { key: await readFile(keyPath), cert: await readFile(certPath) },
        (_request, response) => json(response, 200, { ok: true }),
      );
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture failed to bind");
      const url = new URL(`https://127.0.0.1:${address.port}/zentao/api.php/v1/user`);
      const transport = new NodeZenTaoTransport();
      const request: ZenTaoRequest = {
        url,
        method: "GET",
        headers: { Accept: "application/json" },
        timeoutMs: 2_000,
        tlsMode: "auto",
      };
      await expect(transport.request(request)).resolves.toMatchObject({ status: 200 });
      await expect(transport.request({ ...request, tlsMode: "strict" })).rejects.toMatchObject({
        code: "network_error",
      });
      expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
    } finally {
      await rm(certificateDirectory, { recursive: true, force: true });
    }
  });
});

describe("program-scope fetchers", () => {
  /** 经典 action 页的双重编码外壳: data 是 JSON 字符串. */
  function scopedServer(): Promise<string> {
    return startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer", realname: "开发者" });
      if (path.endsWith("/company-browse-inside-45.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            orderBy: "id_asc",
            pager: { recTotal: 3, recPerPage: 2, pageTotal: 2, pageID: 1 },
            users: [
              { account: "zhangsan", realname: "张三" },
              { account: "lisi", realname: "李四" },
            ],
          }),
        });
      }
      if (path.endsWith("/company-browse-inside-45-bydept-id_asc-3-2-2.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            users: [{ account: "wang", realname: "王五" }],
          }),
        });
      }
      if (path.endsWith("/program-project-463.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            users: { zhangsan: "张三", lisi: "李四", wang: "王五" },
            allProjectsNum: {
              "252": {
                id: "252",
                name: "Example",
                status: "closed",
                model: "scrum",
                teamMembers: ["wang"],
              },
              "405": {
                id: "405",
                name: "Example-601",
                status: "doing",
                model: "scrum",
                teamMembers: ["zhangsan", "lisi"],
              },
            },
          }),
        });
      }
      if (path.endsWith("/program-browse.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            title: "项目集列表",
            programs: {
              "240": { id: "240", name: "默认项目集", status: "doing", grade: "1", parent: "0" },
              "463": {
                id: "463",
                name: "智能座舱产品线",
                status: "doing",
                grade: "1",
                parent: "0",
              },
            },
          }),
        });
      }
      if (path.endsWith("/company-browse-inside-0.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            title: "组织视图首页-部门",
            deptTree:
              "<ul class='tree' data-ride='tree' data-name='tree-dept'>" +
              "<li><a href='/company-browse-inside-15.json' id='dept15' >办公室</a>\n" +
              "<ul><li><a href='/company-browse-inside-96.json' id='dept96' >质量管理部</a>\n" +
              "<ul><li><a href='/company-browse-inside-99.json' id='dept99' >产品开发部</a>\n\n</li>\n</ul>\n</li>\n</ul>\n</li>\n" +
              "<li><a href='/company-browse-inside-16.json' id='dept16' >项目管理部</a>\n</li>\n</ul>",
          }),
        });
      }
      if (path.endsWith("/program-product-463.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            products: {
              "1": { id: "1", name: "Example", type: "branch" },
              "247": { id: "247", name: "SkyTrust", type: "normal" },
            },
          }),
        });
      }
      if (path.endsWith("/project-execution-405.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            locate: `http://127.0.0.1/execution-task-181.json`,
          }),
        });
      }
      if (path.endsWith("/project-index-405.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            execution: { id: "181", project: "405", name: "Example-601", status: "doing" },
          }),
        });
      }
      if (path.endsWith("/execution-task-181.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            execution: { id: "181", project: "405", name: "Example-601", status: "doing" },
            executions: { "181": "Example-601", "1117": "T01" },
            tasks: {
              "33470": {
                id: "33470",
                name: "修复登录",
                project: "405",
                execution: "181",
                status: "doing",
                deadline: "2026-09-03",
                assignedTo: "zhangsan",
                pri: "1",
              },
            },
          }),
        });
      }
      if (path.endsWith("/bug-browse-247.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            bugs: {
              "32729": {
                id: "32729",
                name: "首页偶发 500",
                product: "247",
                status: "active",
                deadline: "2026-09-03",
                assignedTo: "lisi",
                pri: "2",
              },
            },
          }),
        });
      }
      json(response, 404, { error: "not found" });
    });
  }

  it("lists program team members with realnames", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    const team = await client.programTeam(463);
    expect(team.projects.find((project) => project.id === 405)?.teamMembers).toEqual([
      "zhangsan",
      "lisi",
    ]);
    expect(team.users).toMatchObject({ zhangsan: "张三", lisi: "李四" });
  });

  it("lists department members with pagination", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    await expect(client.listDeptMembers("inside", 45)).resolves.toEqual([
      { account: "zhangsan", realname: "张三" },
      { account: "lisi", realname: "李四" },
      { account: "wang", realname: "王五" },
    ]);
  });

  it("rejects incomplete scoped lists in strict mode instead of publishing partial digests", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login"))
        return json(response, 200, { token: "fake-token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/execution-task-181.json"))
        return json(response, 200, {
          tasks: [{ id: 1, name: "First page", status: "doing" }],
          pager: { recTotal: 2, recPerPage: 1, pageTotal: 2 },
        });
      if (path.endsWith("/bug-browse-247.json")) return json(response, 200, { unexpected: [] });
      if (path.endsWith("/company-browse-inside-45.json"))
        return json(response, 200, {
          users: [{ account: "alice", realname: "Alice" }],
          pager: { recTotal: 2, recPerPage: 1, pageTotal: 2 },
        });
      return json(response, 500, { error: "page unavailable" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.executionTasks(181, { strict: true })).rejects.toThrow();
    await expect(client.productBugs(247, { strict: true })).rejects.toThrow();
    await expect(client.listDeptMembers("inside", 45, { strict: true })).rejects.toThrow();
    await expect(client.executionTasks(181)).resolves.toHaveLength(1);
  });

  it("strictly traverses source-confirmed scoped routes and rejects repeated pages", async () => {
    let repeated = false;
    const paths: string[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      paths.push(path);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "fake" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      const match =
        /\/(execution-task-181-unclosed-0-id_asc-0-1000|bug-browse-247-all-unclosed-0-id_asc-0-1000|program-project-463-doing-order_desc-0-100|program-product-463-noclosed-order_asc-0-100|company-browse-inside-45-bydept-id_asc-0-100)-(\d+)\.json$/.exec(
          path,
        );
      if (!match) return json(response, 404, {});
      const page = Number(match[2]);
      const id = repeated ? 1 : page;
      const key = path.includes("execution-task")
        ? "tasks"
        : path.includes("bug-browse")
          ? "bugs"
          : path.includes("program-project")
            ? "projectStats"
            : path.includes("program-product")
              ? "products"
              : "users";
      return json(response, 200, {
        data: {
          [key]: [{ id, name: `Item ${id}`, status: "doing", account: `user${id}` }],
          pager: { pageID: page, pageTotal: 2, recPerPage: 1, recTotal: 2 },
        },
      });
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.executionTasks(181, { strict: true })).resolves.toHaveLength(2);
    await expect(client.productBugs(247, { strict: true })).resolves.toHaveLength(2);
    await expect(client.programProjects(463, { strict: true })).resolves.toHaveLength(2);
    await expect(client.programProducts(463, { strict: true })).resolves.toHaveLength(2);
    await expect(client.listDeptMembers("inside", 45, { strict: true })).resolves.toEqual([
      { account: "user1", realname: undefined },
      { account: "user2", realname: undefined },
    ]);
    expect(paths.some((path) => path.includes("bug-browse-247-all-unclosed"))).toBe(true);
    repeated = true;
    await expect(client.executionTasks(181, { strict: true })).rejects.toThrow();
    await expect(client.listDeptMembers("inside", 45, { strict: true })).rejects.toThrow();
  });

  it("keeps execution tasks when recTotal counts more than the filtered rows", async () => {
    let paged = false;
    const visited: number[] = [];
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login")) return json(response, 200, { token: "fake" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      const match = /execution-task-1122-unclosed-0-id_asc-0-1000-(\d+)\.json$/.exec(path);
      if (!match) return json(response, 404, {});
      const page = Number(match[1]);
      visited.push(page);
      return json(response, 200, {
        data: {
          tasks: Array.from({ length: paged ? (page === 1 ? 2 : 1) : 19 }, (_, i) => ({
            id: (page - 1) * 10 + i + 1,
            name: "Task",
            status: "doing",
            assignedTo: "alice",
            deadline: "2026-09-11",
          })),
          pager: {
            recTotal: 24,
            recPerPage: paged ? 20 : 1000,
            pageID: page,
            pageTotal: paged ? 2 : 1,
          },
        },
      });
    });
    const client = createClient(baseUrl);
    await client.connect();
    const tasks = await client.executionTasks(1122, { strict: true });
    expect(tasks).toHaveLength(19);
    expect(tasks.every((task) => task.assignedTo === "alice")).toBe(true);
    paged = true;
    visited.length = 0;
    await expect(client.executionTasks(1122, { strict: true })).resolves.toHaveLength(3);
    expect(visited).toEqual([1, 2]);
  });

  it("lists program projects and products with status fields", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    await expect(client.programProjects(463)).resolves.toEqual([
      { id: 252, name: "Example", status: "closed", model: "scrum" },
      { id: 405, name: "Example-601", status: "doing", model: "scrum" },
    ]);
    await expect(client.programProducts(463)).resolves.toEqual([
      { id: 1, name: "Example", type: "branch" },
      { id: 247, name: "SkyTrust", type: "normal" },
    ]);
  });

  it("locates a project execution seed from project-index", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    await expect(client.projectIndexExecution(405)).resolves.toBe(181);
    await expect(client.projectExecutionId(405)).resolves.toBe(181);
  });

  it("reads execution metadata (project/status) used for index filtering", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    await expect(client.executionMeta(181)).resolves.toEqual({
      id: 181,
      projectId: 405,
      status: "doing",
      name: "Example-601",
    });
  });

  it("reads the execution dropdown candidate ids from any execution page", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    await expect(client.executionCandidateIds(181)).resolves.toEqual([181, 1117]);
  });

  it("normalizes execution tasks carrying project/execution ids", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    const tasks = await client.executionTasks(181);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 33470,
      kind: "task",
      title: "修复登录",
      deadline: "2026-09-03",
      assignedTo: "zhangsan",
      projectId: 405,
      executionId: 181,
    });
    expect(tasks[0]?.canonicalUrl).toContain("task-view-33470.html");
  });

  it("normalizes product bug lists", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    const bugs = await client.productBugs(247);
    expect(bugs[0]).toMatchObject({
      id: 32729,
      kind: "bug",
      title: "首页偶发 500",
      assignedTo: "lisi",
      deadline: "2026-09-03",
      isTerminal: false,
    });
  });

  it("streams oversized execution pages for metadata/candidates and shrinks strict product bug / assigned task pages", async () => {
    const hugeRichText = `<p>${"x".repeat(4_600_000)}</p>`;
    const hugeTitle = "T".repeat(2_300_000);
    const bugPageSizes: number[] = [];
    const searchLimits: number[] = [];
    const baseUrl = await startHttp((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      if (path.endsWith("/api.php/v1/tokens")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/execution-task-181.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            execution: { id: "181", project: "405", status: "doing", name: "迭代一" },
            executions: { "181": "迭代一", "182": "迭代二" },
            tasks: {
              "33470": {
                id: "33470",
                name: "带大图任务",
                status: "doing",
                assignedTo: "zhangsan",
                desc: hugeRichText,
              },
            },
          }),
        });
      }
      const bugMatch = /\/bug-browse-1-all-unclosed-0-id_asc-0-(\d+)-(\d+)\.json$/.exec(path);
      if (bugMatch) {
        const pageSize = Number(bugMatch[1]);
        const page = Number(bugMatch[2]);
        bugPageSizes.push(pageSize);
        if (pageSize >= 1000) {
          return json(response, 200, {
            status: "success",
            data: JSON.stringify({
              pager: { recTotal: 2, recPerPage: pageSize, pageID: page, pageTotal: 1 },
              bugs: {
                "101": { id: "101", title: hugeTitle, status: "active", assignedTo: "lisi" },
                "102": { id: "102", title: hugeTitle, status: "active", assignedTo: "lisi" },
              },
            }),
          });
        }
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            pager: { recTotal: 2, recPerPage: pageSize, pageID: page, pageTotal: 1 },
            bugs: {
              "101": {
                id: "101",
                title: "产品 Bug 101",
                status: "active",
                assignedTo: "lisi",
                steps: hugeRichText,
              },
              "102": {
                id: "102",
                title: "产品 Bug 102",
                status: "resolved",
                assignedTo: "lisi",
              },
            },
          }),
        });
      }
      if (path.endsWith("/api.php/v1/tasks") && url.searchParams.get("search") === "1") {
        const limit = Number(url.searchParams.get("limit"));
        const page = Number(url.searchParams.get("page"));
        if (url.searchParams.get("id") === "-1") {
          return json(response, 200, { page: 1, total: 0, limit, tasks: [] });
        }
        searchLimits.push(limit);
        if (limit >= 200) {
          return json(response, 200, {
            page,
            total: 2,
            limit,
            tasks: [
              {
                id: 501,
                name: hugeTitle,
                status: "doing",
                assignedTo: { account: "zhangsan", realname: "张三" },
                project: 405,
                execution: 181,
              },
              {
                id: 502,
                name: hugeTitle,
                status: "wait",
                assignedTo: { account: "zhangsan", realname: "张三" },
                project: 405,
                execution: 181,
              },
            ],
          });
        }
        return json(response, 200, {
          page,
          total: 1,
          limit,
          tasks: [
            {
              id: 501,
              name: "批量任务",
              status: "doing",
              assignedTo: { account: "zhangsan", realname: "张三" },
              project: 405,
              execution: 181,
              desc: hugeRichText,
            },
          ],
        });
      }
      if (path.endsWith("/program-product-463-noclosed-order_asc-0-100-1.json")) {
        return json(response, 200, {
          status: "success",
          data: JSON.stringify({
            pager: { recTotal: 1, recPerPage: 100, pageID: 1, pageTotal: 1 },
            products: [{ id: 1, name: "大简介产品", status: "normal", desc: hugeRichText }],
          }),
        });
      }
      json(response, 404, { error: "not found" });
    });

    const client = createClient(baseUrl);
    await client.connect();

    await expect(client.executionMeta(181)).resolves.toEqual({
      id: 181,
      projectId: 405,
      status: "doing",
      name: "迭代一",
    });
    await expect(client.executionCandidateIds(181, { strict: true })).resolves.toEqual([181, 182]);

    const bugs = await client.productBugs(1, { strict: true });
    expect(bugs.map((item) => item.id)).toEqual([101, 102]);
    expect(bugPageSizes).toEqual([1000, 200]);

    const assigned = await client.searchAssignedTasks(["zhangsan"]);
    expect(assigned?.map((item) => item.id)).toEqual([501]);
    expect(searchLimits).toEqual([200, 100]);

    await expect(client.programProducts(463, { strict: true })).resolves.toEqual([
      { id: 1, name: "大简介产品", type: undefined, status: "normal" },
    ]);
  });

  it("lists all programs with names", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    const programs = await client.listPrograms();
    expect(programs).toEqual([
      { id: 240, name: "默认项目集", status: "doing", grade: 1, parent: 0 },
      { id: 463, name: "智能座舱产品线", status: "doing", grade: 1, parent: 0 },
    ]);
  });

  it("parses the dept tree HTML into a flat department list", async () => {
    const client = createClient(await scopedServer());
    await client.connect();
    const depts = await client.listDepartments();
    expect(depts).toEqual([
      { id: 15, name: "办公室", parentId: 0 },
      { id: 96, name: "质量管理部", parentId: 15 },
      { id: 99, name: "产品开发部", parentId: 96 },
      { id: 16, name: "项目管理部", parentId: 0 },
    ]);
  });

  it("reads other department tree formats and reports an unreadable one with the raw reply", async () => {
    let page: unknown = {};
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v1/tokens")) return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (path.endsWith("/company-browse-inside-0.json"))
        return json(response, 200, { status: "success", data: JSON.stringify(page) });
      json(response, 404, { error: "not found" });
    });
    const client = createClient(baseUrl);
    await client.connect();

    page = {
      deptTree:
        "<ul class='tree'><li><a href='/company-browse-inside-15.html'><i class='icon'></i> 办公室</a>" +
        "<ul><li><a href='/company-browse-inside-96.html'>质量部</a></li></ul></li></ul>",
    };
    expect(await client.listDepartments()).toEqual([
      { id: 15, name: "办公室", parentId: 0 },
      { id: 96, name: "质量部", parentId: 15 },
    ]);

    page = {
      deptTree: [{ id: "15", name: "办公室", parent: "0", items: [{ id: 96, text: "质量部" }] }],
    };
    expect(await client.listDepartments()).toEqual([
      { id: 15, name: "办公室", parentId: 0 },
      { id: 96, name: "质量部", parentId: 15 },
    ]);

    page = { deptTree: "<ul class='tree' data-name='tree-dept'></ul>" };
    expect(await client.listDepartments()).toEqual([]);

    page = { title: "组织", users: [] };
    const error = (await client
      .listDepartments()
      .catch((caught: unknown) => caught)) as ZenTaoError;
    expect(error.code).toBe("response_error");
    expect(error.message).toContain("没有部门树 (deptTree), 返回的字段: title, users");
    expect(error.body).toContain('"users":[]');

    page = { deptTree: "<ul><li><span data-id='dept15'>办公室</span></li></ul>" };
    await expect(client.listDepartments()).rejects.toMatchObject({
      message: expect.stringContaining("格式无法识别"),
    });
  });
});

describe("write failures", () => {
  it("shows the field errors ZenTao returns for a rejected form", async () => {
    const baseUrl = await startHttp((request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login") || path.endsWith("/api.php/v1/tokens"))
        return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer" });
      if (request.method === "POST")
        return json(response, 200, {
          result: "fail",
          message: { "work[1]": ["工作内容不能为空"], "left[1]": ["剩余不能为负"] },
        });
      json(response, 404, { error: "not found" });
    });
    const client = createClient(baseUrl);
    await client.connect();
    await expect(client.addComment("task", 7, "x")).rejects.toMatchObject({
      code: "validation_error",
      message: "工作内容不能为空; 剩余不能为负",
    });
  });

  it("verifies ownership and last-action status before posting editComment", async () => {
    const posts: Array<{ path: string; body: string }> = [];
    let actions: Array<Record<string, unknown>> = [
      { id: "10", actor: "developer", comment: "旧备注" },
      { id: "11", actor: "developer", comment: "最后一条备注" },
    ];
    const baseUrl = await startHttp(async (request, response) => {
      const path = requestPath(request);
      if (path.endsWith("/api.php/v2/users/login") || path.endsWith("/api.php/v1/tokens"))
        return json(response, 200, { token: "token" });
      if (path.endsWith("/api.php/v1/user"))
        return json(response, 200, { id: 7, account: "developer", realname: "开发者" });
      if (path.endsWith("/task-view-12.json"))
        return json(response, 200, { status: "success", data: JSON.stringify({ actions }) });
      if (request.method === "POST" && path.includes("/file-ajaxUpload-")) {
        for await (const _chunk of request) {
          /* drain multipart upload */
        }
        return json(response, 200, { error: 0, url: "/zentao/file-read-9.png" });
      }
      if (request.method === "POST" && path.endsWith("/action-editComment-11.json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        posts.push({ path, body: Buffer.concat(chunks).toString("utf8") });
        return json(response, 200, { status: "success" });
      }
      json(response, 404, { error: "not found" });
    });
    const client = createClient(baseUrl);
    await client.connect();

    // Non-last action is refused before any POST.
    await expect(client.editComment("task", 12, 10, "改旧条")).rejects.toMatchObject({
      code: "validation_error",
    });
    // Empty text without <img> is refused before any POST.
    await expect(client.editComment("task", 12, 11, "<p>   </p>")).rejects.toMatchObject({
      code: "validation_error",
    });
    expect(posts).toHaveLength(0);

    // Valid edit of the last own commented action posts lastComment + bound uid.
    const uid = "a".repeat(32);
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const uploaded = await client.uploadCommentImage(png, "image/png", uid);
    await expect(
      client.editComment("task", 12, 11, `修正后<img src="${uploaded}" alt="screenshot" />`, uid),
    ).resolves.toEqual({ ok: true });
    expect(posts).toHaveLength(1);
    const params = new URLSearchParams(posts[0]?.body);
    expect(params.get("lastComment")).toBe(
      '修正后<img src="/zentao/file-read-9.png" alt="screenshot" />',
    );
    expect(params.get("uid")).toBe("a".repeat(32));

    // Image-only comment is accepted.
    await expect(
      client.editComment("task", 12, 11, '<img src="/zentao/file-read-9.png" alt="screenshot" />'),
    ).resolves.toEqual({ ok: true });
    expect(posts).toHaveLength(2);

    // Another user's last comment or empty-comment action is refused without posting.
    actions = [{ id: "11", actor: "teammate", comment: "别人写的" }];
    await expect(client.editComment("task", 12, 11, "篡改")).rejects.toMatchObject({
      code: "validation_error",
      message: expect.stringContaining("本人"),
    });
    actions = [{ id: "11", actor: "developer", comment: "" }];
    await expect(client.editComment("task", 12, 11, "补备注")).rejects.toMatchObject({
      code: "validation_error",
    });
    expect(posts).toHaveLength(2);
  });
});

describe("network failure hints", () => {
  it("tells a server to check its network and proxy, and lets the IDE give its own hint", async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture failed to bind");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const request: ZenTaoRequest = {
      url: new URL(`http://127.0.0.1:${address.port}/zentao/api.php/v1/user`),
      method: "GET",
      headers: {},
      timeoutMs: 2_000,
      tlsMode: "strict",
    };
    const message = (transport: NodeZenTaoTransport) =>
      transport.request(request).then(
        () => "",
        (error: unknown) => (error as Error).message,
      );
    const hint = await message(new NodeZenTaoTransport());
    expect(hint).toContain("ECONNREFUSED");
    expect(hint).toContain("代理 (HTTP_PROXY / NO_PROXY) 和防火墙");
    expect(hint).not.toContain("VSCode");
    expect(await message(new NodeZenTaoTransport({ networkHint: "检查 IDE 代理" }))).toContain(
      "检查 IDE 代理",
    );
  });
});

describe("work item field normalization", () => {
  const baseUrl = new URL("https://zentao.example.test/zentao/");

  it("extracts bug severity, builds, confirmation, module path, users, and attachments", () => {
    const detail = normalizeDetail(
      {
        users: { qa: "李测试", dev: "张开发" },
        builds: { "15": "V2.1" },
        modulePath: [{ name: "核心" }, { name: "登录" }],
        execution: { id: 3, name: "Sprint 1" },
        bug: {
          id: 42,
          title: "登录超时",
          status: "active",
          pri: 1,
          severity: 2,
          type: { value: "codeerror", title: "Code error" },
          confirmed: 0,
          openedBy: "qa",
          openedDate: "2026-12-10 10:00:00",
          openedBuild: "trunk,15",
          resolvedBuild: "15",
          resolvedBy: "dev",
          resolvedDate: "2026-12-11 11:00:00",
          resolution: "fixed",
          activatedCount: 2,
          steps: "<p>重现步骤</p>",
          files: {
            "9": { id: 9, title: "crash-log", extension: "zip", size: 2048 },
          },
        },
      },
      "bug",
      baseUrl,
    );
    expect(detail).toMatchObject({
      priority: "1",
      severity: "2",
      type: "codeerror",
      typeLabel: "Code error",
      confirmed: false,
      openedBy: "李测试",
      openedAt: "2026-12-10 10:00:00",
      openedBuild: "主干, V2.1",
      resolvedBuild: "V2.1",
      resolvedBy: "张开发",
      resolution: "fixed",
      activatedCount: 2,
      execution: "Sprint 1",
      module: "核心 / 登录",
      attachments: [
        {
          id: 9,
          name: "crash-log.zip",
          extension: "zip",
          size: 2048,
          url: "https://zentao.example.test/zentao/file-download-9.html",
        },
      ],
    });
  });

  it("extracts task type/completion and story plan/source while omitting zero priority", () => {
    const task = normalizeDetail(
      {
        users: { dev: "张开发" },
        task: {
          id: 10,
          name: "实现缓存",
          status: "done",
          pri: 0,
          type: "devel",
          realStarted: "2026-12-09 09:00:00",
          finishedBy: "dev",
          finishedDate: "2026-12-10 18:00:00",
        },
      },
      "task",
      baseUrl,
    );
    expect(task.priority).toBeUndefined();
    expect(task).toMatchObject({
      type: "devel",
      realStarted: "2026-12-09 09:00:00",
      finishedBy: "张开发",
      finishedAt: "2026-12-10 18:00:00",
    });

    const story = normalizeDetail(
      {
        story: {
          id: 20,
          title: "支持暗色主题",
          status: "active",
          stage: "developing",
          pri: 2,
          planTitle: "V3.0 计划",
          source: "customer",
          estimate: 6,
        },
      },
      "story",
      baseUrl,
    );
    expect(story).toMatchObject({
      priority: "2",
      plan: "V3.0 计划",
      source: "customer",
      estimateHours: 6,
    });
  });

  it("extracts parentTask and childTasks while ignoring parent 0 and -1", () => {
    const parent = normalizeDetail(
      {
        users: { dev: "张开发" },
        task: {
          id: 50,
          name: "主任务",
          status: "doing",
          parent: -1,
          children: {
            "51": { id: 51, name: "子任务 A", status: "wait", assignedTo: "dev" },
            "52": { id: 52, name: "子任务 B", status: "done" },
          },
        },
      },
      "task",
      baseUrl,
    );
    expect(parent.parentTask).toBeUndefined();
    expect(parent.childTasks).toHaveLength(2);
    expect(parent.childTasks?.[0]).toMatchObject({
      id: 51,
      title: "子任务 A",
      assignedTo: "张开发",
    });

    const child = normalizeDetail(
      {
        task: {
          id: 51,
          name: "子任务 A",
          status: "wait",
          parent: 50,
          parentName: "主任务",
        },
      },
      "task",
      baseUrl,
    );
    expect(child.parentTask).toEqual({ id: 50, title: "主任务" });
    expect(child.childTasks).toBeUndefined();

    const standalone = normalizeDetail(
      { task: { id: 53, name: "独立任务", status: "wait", parent: 0 } },
      "task",
      baseUrl,
    );
    expect(standalone.parentTask).toBeUndefined();
  });

  it("reads available resolve builds and task assignees, and assigns tasks safely", async () => {
    const writes: Array<{ path: string; body: string }> = [];
    const transport: ZenTaoTransport = {
      async request(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/api.php/v2/users/login")) {
          return { status: 200, headers: {}, body: JSON.stringify({ token: "tok" }) };
        }
        if (path.endsWith("/bug-resolve-21.json")) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              data: JSON.stringify({
                builds: { "": "", "12": "V2.1", "15": "V2.2" },
              }),
            }),
          };
        }
        if (path.endsWith("/task-assignTo-33.json") && req.method === "GET") {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              data: JSON.stringify({
                task: { id: 33, status: "doing", left: 4 },
                users: { "": "", alice: "爱丽丝", closed: "Closed" },
              }),
            }),
          };
        }
        if (path.endsWith("/task-assignTo-33.json") && req.method === "POST") {
          writes.push({ path, body: typeof req.body === "string" ? req.body : "" });
          return { status: 200, headers: {}, body: JSON.stringify({ result: "success" }) };
        }
        if (path.endsWith("/task-assignTo-34.json") && req.method === "GET") {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              data: JSON.stringify({ task: { id: 34, status: "done", left: 0 }, users: {} }),
            }),
          };
        }
        return { status: 404, headers: {}, body: "{}" };
      },
    };
    const client = new ZenTaoClient({
      baseUrl: "https://zentao.example.test",
      account: "dev",
      password: "secret",
      transport,
    });
    const builds = await client.bugResolveBuilds(21);
    expect(builds).toEqual([
      { id: "trunk", name: "主干" },
      { id: "12", name: "V2.1" },
      { id: "15", name: "V2.2" },
    ]);

    const assignees = await client.taskAssignees(33);
    expect(assignees).toEqual([{ account: "alice", displayName: "爱丽丝" }]);

    await client.transitionTask(33, { action: "assign", assignedTo: "alice", comment: "请跟进" });
    expect(writes).toHaveLength(1);
    const form = new URLSearchParams(writes[0]?.body);
    expect(form.get("assignedTo")).toBe("alice");
    expect(form.get("left")).toBe("4");
    expect(form.get("comment")).toBe("请跟进");

    await expect(
      client.transitionTask(34, { action: "assign", assignedTo: "alice" }),
    ).rejects.toThrow("不能指派");
  });

  it("streams JPEG images served as application/octet-stream or image/jpg via magic-byte sniffing and rejects HTML", async () => {
    const jpegBytes = Buffer.from([
      0xff, 0xd8, 0xff, 0xe1, 0x06, 0x6a, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00,
      0x2a, 0x11, 0x22,
    ]);
    const htmlBytes = Buffer.from("<html><body>login</body></html>", "utf8");
    const transport: ZenTaoTransport = {
      async request(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/api.php/v2/users/login")) {
          return { status: 200, headers: {}, body: JSON.stringify({ token: "tok" }) };
        }
        return { status: 404, headers: {}, body: "{}" };
      },
      async requestStream(req) {
        const path = new URL(req.url).pathname;
        const makeStream = (chunks: Buffer[]) => ({
          status: 200,
          headers: {
            "content-type": path.includes("alias") ? "image/jpg" : "application/octet-stream",
          },
          stream: (async function* () {
            for (const chunk of chunks) yield chunk;
          })(),
          close: () => {},
        });
        if (path.endsWith("/file-read-1.html")) {
          // Split across tiny chunks to verify multi-chunk peeking and replay.
          return makeStream([jpegBytes.subarray(0, 4), jpegBytes.subarray(4)]);
        }
        if (path.endsWith("/file-read-alias.html")) {
          return makeStream([jpegBytes]);
        }
        return makeStream([htmlBytes]);
      },
    };
    const client = new ZenTaoClient({
      baseUrl: "https://zentao.example.test",
      account: "dev",
      password: "secret",
      transport,
    });
    const allowed = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"];

    const sniffed = await client.streamFile(
      "https://zentao.example.test/file-read-1.html",
      allowed,
      AbortSignal.timeout(5000),
    );
    expect(sniffed.mime).toBe("image/jpeg");
    const chunks: Uint8Array[] = [];
    for await (const chunk of sniffed.stream) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(jpegBytes);

    const aliased = await client.streamFile(
      "https://zentao.example.test/file-read-alias.html",
      allowed,
      AbortSignal.timeout(5000),
    );
    expect(aliased.mime).toBe("image/jpeg");

    await expect(
      client.streamFile(
        "https://zentao.example.test/file-read-html.html",
        allowed,
        AbortSignal.timeout(5000),
      ),
    ).rejects.toThrow("禅道返回的文件格式无效");
  });

  function cachedClient(request: ZenTaoTransport["request"], apiVersion: "v1" | "v2" = "v1") {
    const baseUrl = "https://zentao.example.test/";
    return new ZenTaoClient({
      baseUrl,
      account: "dev",
      password: "fixture-password",
      token: "fixture-token",
      transport: { request },
      capabilityCache: {
        version: 1,
        baseUrl,
        apiVersion,
        routes: { taskDetail: "api.php/v{id}/tasks/1" },
      },
    });
  }
  function reply(value: unknown, status = 200) {
    return { status, headers: {}, body: JSON.stringify(value) };
  }

  it.each(["v1", "v2"] as const)(
    "repairs a poisoned detail route and caches the correct template on %s",
    async (version) => {
      const requested: string[] = [];
      const client = cachedClient(async ({ url }) => {
        requested.push(url.pathname);
        return reply({ id: Number(url.pathname.split("/").pop()), name: "task", status: "doing" });
      }, version);
      const id = version === "v1" ? 1 : 2;
      await client.getTask(id);
      expect((await client.getTask(42)).id).toBe(42);
      expect(requested).toEqual([id, 42].map((n) => `/api.php/${version}/tasks/${n}`));
      expect(client.serializeCapabilityCache().routes.taskDetail).toBe(
        `api.php/${version}/tasks/{id}`,
      );
    },
  );

  it("recovers after an expired session and failed API probes", async () => {
    let online = false;
    const client = cachedClient(async ({ method, headers }) =>
      method === "POST"
        ? online
          ? reply({ token: "fresh" })
          : reply({}, 404)
        : headers.Token === "fresh"
          ? reply({ id: 1, name: "task" })
          : reply({}, 401),
    );
    await expect(client.getTask(1)).rejects.toMatchObject({ code: "unsupported_version" });
    online = true;
    await expect(client.getTask(1)).resolves.toMatchObject({ id: 1 });
  });

  it("shares refresh with concurrent reads, including late 401s", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resume!: () => void;
    const late = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const stale: string[] = [];
    let logins = 0;
    const client = cachedClient(async ({ method, headers, url }) => {
      if (method === "POST") {
        logins++;
        await pending;
        return reply({ token: "fresh" });
      }
      if (headers.Token === "fixture-token") {
        stale.push(url.pathname);
        if (url.pathname.endsWith("/2")) await late;
        return reply({}, 401);
      }
      return reply({ id: 1, name: "task" });
    });
    const first = client.getTask(1);
    const second = client.getTask(2);
    await vi.waitFor(() => expect(logins).toBe(1));
    const third = client.getTask(3);
    release();
    await Promise.all([first, third]);
    resume();
    await second;
    expect(stale).toHaveLength(2);
    expect(logins).toBe(1);
  });

  it("masks credentials before preview and diagnostic truncation", async () => {
    const body = `${"x".repeat(193)}fixture-password${" ".repeat(84)}fixture-token${"y".repeat(19700)}fixture-password${"!".repeat(100)}`;
    const client = cachedClient(async () => ({ status: 500, headers: {}, body }));
    const error = (await client.getTask(1).catch((e) => e)) as ZenTaoError;
    expect(error.code).toBe("response_error");
    expect(error.message).not.toContain("fixt");
    expect(error.body).not.toContain("fixt");
    expect(error.body).toHaveLength(20000);
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect((error.cause as Error).message).not.toContain("fixt");
  });

  it("does not silently truncate personnel lists or swallow strict page errors", async () => {
    let pages = 201;
    const client = cachedClient(async ({ url }) =>
      url.pathname.endsWith("-2.json")
        ? reply({}, 503)
        : reply({ users: [], pager: { pageTotal: pages } }),
    );
    await expect(client.listUsers("inside", { strict: true })).rejects.toThrow("200");
    await expect(client.listDeptMembers("inside", 45)).rejects.toThrow("200");
    pages = 2;
    await expect(client.listUsers("inside", { strict: true })).rejects.toMatchObject({
      status: 503,
    });
  });

  it("redacts password and token when non-JSON error responses echo them", async () => {
    const transport: ZenTaoTransport = {
      async request(req) {
        if (req.url.pathname.includes("/api.php/v2/users/login")) {
          return {
            status: 500,
            headers: { "content-type": "text/html" },
            body: "Fatal error: invalid login for my-secret-pass-999",
          };
        }
        return { status: 404, headers: {}, body: "" };
      },
    };
    const client = new ZenTaoClient({
      baseUrl: "https://zentao.example.test/",
      account: "dev",
      password: "my-secret-pass-999",
      transport,
    });
    const error = await client.connect().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ZenTaoError);
    expect((error as ZenTaoError).message).not.toContain("my-secret-pass-999");
  });

  it("extracts task work hours in list summaries including unit-suffixed values", () => {
    const summary = normalizeSummary(
      {
        id: 88,
        name: "补齐列表工时",
        status: "doing",
        estimate: "8h",
        consumed: "2.5 小时",
        left: 5.5,
      },
      "task",
      baseUrl,
    );
    expect(summary).toMatchObject({
      estimateHours: 8,
      consumedHours: 2.5,
      remainingHours: 5.5,
    });
  });
});
