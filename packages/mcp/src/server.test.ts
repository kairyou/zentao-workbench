import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type WorkItemDetail, type WorkItemSummary, ZenTaoError } from "@zentao-workbench/client";
import { describe, expect, it, vi } from "vitest";
import { createZenTaoMcpServer, type ZenTaoMcpClient } from "./server.js";

const SAMPLE_TASK_1: WorkItemSummary = {
  id: 101,
  kind: "task",
  title: "Implement permission check",
  status: "doing",
  statusLabel: "进行中",
  isTerminal: false,
  assignedTo: "Alex Chen",
  assignedAccount: "achen",
  deadline: "2026-09-08",
  priority: "2",
  estimateHours: 8,
  consumedHours: 4,
  remainingHours: 4,
  canonicalUrl: "https://zentao.example.com/zentao/task-view-101.html",
};

const SAMPLE_TASKS: WorkItemSummary[] = [
  SAMPLE_TASK_1,
  {
    id: 102,
    kind: "task",
    title: "Publish release checklist",
    status: "wait",
    statusLabel: "未开始",
    isTerminal: false,
    assignedTo: "Alex Chen",
    assignedAccount: "achen",
    deadline: "2026-09-07",
    priority: "1",
    canonicalUrl: "https://zentao.example.com/zentao/task-view-102.html",
  },
  {
    id: 103,
    kind: "task",
    title: "Closed legacy migration",
    status: "closed",
    statusLabel: "已关闭",
    isTerminal: true,
    assignedTo: "Pat Wu",
    assignedAccount: "pwu",
    deadline: "2026-09-01",
    canonicalUrl: "https://zentao.example.com/zentao/task-view-103.html",
  },
];

const SAMPLE_BUG_DETAIL: WorkItemDetail = {
  id: 42,
  kind: "bug",
  title: "Fix login redirect loop",
  status: "active",
  statusLabel: "激活",
  isTerminal: false,
  assignedTo: "Alex Chen",
  assignedAccount: "achen",
  priority: "1",
  severity: "2",
  type: "codeerror",
  typeLabel: "代码错误",
  product: "Core Portal",
  openedBy: "QA Bot",
  openedAt: "2026-09-07 10:00:00",
  openedBuild: "trunk",
  description: "Steps to reproduce: sign in twice on an expired session.",
  images: [{ url: "https://zentao.example.com/file-read-1.png" }],
  attachments: [{ id: 9, name: "trace.log", size: 2048, url: "https://zentao.example.com/f/9" }],
  comments: [
    { id: "1", author: "QA Bot", content: "Attached browser trace", createdAt: "2026-09-07 10:05" },
    { id: "2", author: "Alex Chen", content: "Reproduced locally", createdAt: "2026-09-07 11:00" },
  ],
  availableActions: ["confirm", "resolve", "assign", "comment"],
  canonicalUrl: "https://zentao.example.com/zentao/bug-view-42.html",
};

const SAMPLE_TASK_DETAIL: WorkItemDetail = {
  ...SAMPLE_TASK_1,
  project: "Platform 2.0",
  execution: "Sprint 12",
  story: { id: 88, title: "Role-based access control" },
  description: "Add server-side role guard for workspace endpoints.",
  acceptance: "Unauthorized requests return 403.",
  images: [],
  comments: [],
  availableActions: ["pause", "finish", "logHours", "assign", "comment"],
};

const SAMPLE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const SAMPLE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function createMockClient(): ZenTaoMcpClient {
  return {
    baseUrl: "https://zentao.example.com/zentao",
    connect: vi.fn().mockResolvedValue({
      user: { id: 7, account: "achen", displayName: "Alex Chen" },
      capabilities: { apiVersion: "v1", routes: {} },
    }),
    listWorkItems: vi.fn().mockResolvedValue(SAMPLE_TASKS),
    getTask: vi.fn().mockResolvedValue(SAMPLE_TASK_DETAIL),
    getBug: vi.fn().mockResolvedValue(SAMPLE_BUG_DETAIL),
    getStory: vi.fn().mockResolvedValue({
      ...SAMPLE_TASK_DETAIL,
      id: 88,
      kind: "story",
      title: "Role-based access control",
      canonicalUrl: "https://zentao.example.com/zentao/story-view-88.html",
    }),
    downloadFile: vi.fn().mockResolvedValue({
      bytes: SAMPLE_PNG,
      contentType: "application/octet-stream",
    }),
    browsePrograms: vi.fn().mockResolvedValue([{ id: 1, name: "Engineering", parent: 0 }]),
    browseProjects: vi
      .fn()
      .mockResolvedValue([{ id: 10, name: "Platform 2.0", status: "doing", multiple: true }]),
    projectExecutions: vi
      .fn()
      .mockResolvedValue([{ id: 20, name: "Sprint 12", projectId: 10, status: "doing" }]),
    browseExecutionTasks: vi.fn().mockResolvedValue(SAMPLE_TASKS),
    browseScopeBugs: vi.fn().mockResolvedValue([SAMPLE_BUG_DETAIL]),
    browseScopeStories: vi.fn().mockResolvedValue([]),
    listTaskEfforts: vi
      .fn()
      .mockResolvedValue([{ id: 5, date: "2026-09-07", consumed: 4, left: 4, work: "API draft" }]),
    listMembers: vi.fn().mockResolvedValue([
      { id: 7, account: "achen", displayName: "Alex Chen" },
      { id: 8, account: "pwu", displayName: "Pat Wu" },
    ]),
    taskAssignees: vi.fn().mockResolvedValue([{ account: "achen", displayName: "Alex Chen" }]),
    bugAssignees: vi.fn().mockResolvedValue([{ account: "pwu", displayName: "Pat Wu" }]),
    bugResolveBuilds: vi.fn().mockResolvedValue([{ id: "trunk", name: "trunk" }]),
    addComment: vi.fn().mockResolvedValue({ ok: true, message: "Comment added" }),
    recordTaskEffort: vi.fn().mockResolvedValue({ ok: true }),
    updateTaskEffort: vi.fn().mockResolvedValue({ ok: true }),
    transitionTask: vi.fn().mockResolvedValue({ ok: true }),
    transitionBug: vi.fn().mockResolvedValue({ ok: true }),
  };
}

async function connectTestPair(options: { readOnly?: boolean; mockClient?: ZenTaoMcpClient } = {}) {
  const mockClient = options.mockClient ?? createMockClient();
  const server = createZenTaoMcpServer({
    client: mockClient,
    readOnly: options.readOnly ?? false,
    dueSoonDays: 3,
    version: "0.1.4-test",
    now: () => new Date(2026, 8, 8, 9, 0, 0),
  });
  const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  return { mcpClient, mockClient, close: () => Promise.all([mcpClient.close(), server.close()]) };
}

function firstText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((block) => block.type === "text")?.text ?? "";
}

describe("ZenTao MCP Server (read tools, resources, prompts & read-only mode)", () => {
  it("omits write tools when readOnly is enabled", async () => {
    const { mcpClient, close } = await connectTestPair({ readOnly: true });
    try {
      const { tools } = await mcpClient.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("zentao_whoami");
      expect(names).toContain("zentao_list_my_items");
      expect(names).toContain("zentao_get_item");
      expect(names).toContain("zentao_list_scope_items");
      expect(names).toContain("zentao_get_item_options");
      expect(names).not.toContain("zentao_add_comment");
      expect(names).not.toContain("zentao_log_task_effort");
      expect(names).not.toContain("zentao_update_task_effort");
      expect(names).not.toContain("zentao_transition_task");
      expect(names).not.toContain("zentao_transition_bug");
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }

      const whoami = JSON.parse(
        firstText(await mcpClient.callTool({ name: "zentao_whoami", arguments: {} })),
      );
      expect(whoami.mode).toBe("read-only");
    } finally {
      await close();
    }
  });

  it("returns connection metadata from zentao_whoami in default read-write mode", async () => {
    const { mcpClient, close } = await connectTestPair();
    try {
      const result = await mcpClient.callTool({ name: "zentao_whoami", arguments: {} });
      expect(result.isError).toBeFalsy();
      const data = JSON.parse(firstText(result));
      expect(data.user.account).toBe("achen");
      expect(data.apiVersion).toBe("v1");
      expect(data.mode).toBe("read-write");
    } finally {
      await close();
    }
  });

  it("filters user work items by due state, open status, and keyword", async () => {
    const { mcpClient, close } = await connectTestPair();
    try {
      const overdue = await mcpClient.callTool({
        name: "zentao_list_my_items",
        arguments: { kind: "task", due: "overdue" },
      });
      const overdueData = JSON.parse(firstText(overdue));
      expect(overdueData.items.map((item: { ref: string }) => item.ref)).toEqual(["task#102"]);

      const attention = await mcpClient.callTool({
        name: "zentao_list_my_items",
        arguments: { kind: "task", status: "open", due: "attention" },
      });
      const attentionData = JSON.parse(firstText(attention));
      expect(attentionData.items.map((item: { ref: string }) => item.ref)).toEqual([
        "task#101",
        "task#102",
      ]);

      const byQuery = await mcpClient.callTool({
        name: "zentao_list_my_items",
        arguments: { kind: "task", query: "permission" },
      });
      const queryData = JSON.parse(firstText(byQuery));
      expect(queryData.items.map((item: { id: number }) => item.id)).toEqual([101]);
    } finally {
      await close();
    }
  });

  it("renders normalized Markdown detail with comment limits", async () => {
    const { mcpClient, close } = await connectTestPair();
    try {
      const result = await mcpClient.callTool({
        name: "zentao_get_item",
        arguments: { kind: "bug", id: 42, maxComments: 1 },
      });
      const text = firstText(result);
      expect(text).toContain("# bug#42 Fix login redirect loop");
      expect(text).toContain("1 earlier entries omitted");
      expect(text).toContain("Reproduced locally");
      expect(text).not.toContain("Attached browser trace");
      expect(text).toContain("Attachment #9: trace.log");
      expect(text).toContain("zentao_get_item_images");
    } finally {
      await close();
    }
  });

  it("fetches authenticated screenshots as MCP image blocks and enforces size/MIME bounds", async () => {
    const mockClient = createMockClient();
    mockClient.getBug = vi.fn().mockResolvedValue({
      ...SAMPLE_BUG_DETAIL,
      images: [
        { url: "https://zentao.example.com/img-1.png", alt: "Login error" },
        { url: "https://zentao.example.com/img-2.html", alt: "Bad HTML" },
        { url: "https://zentao.example.com/img-3.png", alt: "Huge screenshot" },
      ],
      attachments: [
        {
          id: 9,
          name: "trace.log",
          extension: "log",
          size: 2048,
          url: "https://zentao.example.com/f/9",
        },
        {
          id: 10,
          name: "console.jpg",
          extension: "jpg",
          size: 6,
          url: "https://zentao.example.com/f/10",
        },
      ],
    });
    mockClient.downloadFile = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith("img-1.png"))
        return { bytes: SAMPLE_PNG, contentType: "application/octet-stream" };
      if (url.endsWith("img-2.html")) {
        return { bytes: new TextEncoder().encode("<html>login</html>"), contentType: "image/png" };
      }
      if (url.endsWith("img-3.png")) {
        const big = new Uint8Array(2 * 1024 * 1024 + 10);
        big.set(SAMPLE_PNG);
        return { bytes: big, contentType: "image/png" };
      }
      return { bytes: SAMPLE_JPEG, contentType: "image/jpg" };
    });

    const { mcpClient, close } = await connectTestPair({ mockClient });
    try {
      // Fetch first 3 candidates (inline #1 valid PNG, #2 spoofed HTML rejected, #3 >2MB rejected)
      const firstBatch = await mcpClient.callTool({
        name: "zentao_get_item_images",
        arguments: { kind: "bug", id: 42, maxImages: 3 },
      });
      expect(firstBatch.isError).toBeFalsy();
      const blocks = firstBatch.content as Array<{
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }>;
      const summary = blocks[0]?.text ?? "";
      expect(summary).toContain("returned 1 of 4 available");
      expect(summary).toContain("unsupported or non-image content");
      expect(summary).toContain("exceeds 2 MB limit");
      expect(summary).toContain("More images available (4..4)");
      expect(blocks[1]).toEqual({
        type: "image",
        data: Buffer.from(SAMPLE_PNG).toString("base64"),
        mimeType: "image/png",
      });

      // Fetch attachment image #4 explicitly via 1-based indices (trace.log was excluded)
      const fourth = await mcpClient.callTool({
        name: "zentao_get_item_images",
        arguments: { kind: "bug", id: 42, indices: [4] },
      });
      const fourthBlocks = fourth.content as Array<{
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }>;
      expect(fourthBlocks[0]?.text).toContain("console.jpg");
      expect(fourthBlocks[1]).toEqual({
        type: "image",
        data: Buffer.from(SAMPLE_JPEG).toString("base64"),
        mimeType: "image/jpeg",
      });

      // Out-of-range index returns clear error
      const outOfRange = await mcpClient.callTool({
        name: "zentao_get_item_images",
        arguments: { kind: "bug", id: 42, indices: [99] },
      });
      expect(outOfRange.isError).toBe(true);

      // Item with no images returns friendly text
      const noImages = await mcpClient.callTool({
        name: "zentao_get_item_images",
        arguments: { kind: "task", id: 101 },
      });
      expect(noImages.isError).toBeFalsy();
      expect(firstText(noImages)).toContain("No images found on task#101");
    } finally {
      await close();
    }
  });

  it("browses programs, projects, executions, scope items, efforts, members, and options", async () => {
    const { mcpClient, close } = await connectTestPair();
    try {
      const programs = JSON.parse(
        firstText(await mcpClient.callTool({ name: "zentao_list_programs", arguments: {} })),
      );
      expect(programs.programs[0].name).toBe("Engineering");

      const projects = JSON.parse(
        firstText(
          await mcpClient.callTool({ name: "zentao_list_projects", arguments: { programId: 1 } }),
        ),
      );
      expect(projects.projects[0].id).toBe(10);

      const executions = JSON.parse(
        firstText(
          await mcpClient.callTool({
            name: "zentao_list_executions",
            arguments: { projectId: 10 },
          }),
        ),
      );
      expect(executions.executions[0].id).toBe(20);

      const scopeMissing = await mcpClient.callTool({
        name: "zentao_list_scope_items",
        arguments: { kind: "bug" },
      });
      expect(scopeMissing.isError).toBe(true);

      const scopeTasks = JSON.parse(
        firstText(
          await mcpClient.callTool({
            name: "zentao_list_scope_items",
            arguments: { kind: "task", executionId: 20, assignedTo: "pwu" },
          }),
        ),
      );
      expect(scopeTasks.items.map((item: { id: number }) => item.id)).toEqual([103]);

      const efforts = JSON.parse(
        firstText(
          await mcpClient.callTool({
            name: "zentao_list_task_efforts",
            arguments: { taskId: 101 },
          }),
        ),
      );
      expect(efforts.efforts[0].consumed).toBe(4);

      const members = JSON.parse(
        firstText(
          await mcpClient.callTool({ name: "zentao_list_members", arguments: { query: "pat" } }),
        ),
      );
      expect(members.members.map((m: { account: string }) => m.account)).toEqual(["pwu"]);

      const bugOptions = JSON.parse(
        firstText(
          await mcpClient.callTool({
            name: "zentao_get_item_options",
            arguments: { kind: "bug", id: 42 },
          }),
        ),
      );
      expect(bugOptions.resolveBuilds).toEqual([{ id: "trunk", name: "trunk" }]);
    } finally {
      await close();
    }
  });

  it("formats ZenTaoError cleanly as tool error result", async () => {
    const mockClient = createMockClient();
    mockClient.getBug = vi
      .fn()
      .mockRejectedValue(new ZenTaoError("permission_error", "No permission for Bug #999"));
    const { mcpClient, close } = await connectTestPair({ mockClient });
    try {
      const result = await mcpClient.callTool({
        name: "zentao_get_item",
        arguments: { kind: "bug", id: 999 },
      });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain("[ZenTao permission_error] No permission for Bug #999");
    } finally {
      await close();
    }
  });

  it("serves zentao://{kind}/{id} resources and tool-neutral prompts", async () => {
    const { mcpClient, close } = await connectTestPair();
    try {
      const resource = await mcpClient.readResource({ uri: "zentao://bug/42" });
      const block = resource.contents[0];
      expect(block && "text" in block ? block.text : "").toContain(
        "# bug#42 Fix login redirect loop",
      );

      await expect(mcpClient.readResource({ uri: "zentao://invalid/42" })).rejects.toThrow(
        /Invalid ZenTao resource URI/,
      );

      const bugPrompt = await mcpClient.getPrompt({
        name: "zentao-fix-bug",
        arguments: { bugId: "42" },
      });
      const bugText =
        bugPrompt.messages[0]?.content.type === "text" ? bugPrompt.messages[0].content.text : "";
      expect(bugText).toContain("bug#42");
      expect(bugText).toContain("Cause");
      expect(bugText).toContain("Commit: <hash>");
      expect(bugText).toContain(
        "Do not resolve or close the bug in ZenTao without my explicit confirmation",
      );

      const taskPrompt = await mcpClient.getPrompt({
        name: "zentao-implement-task",
        arguments: { taskId: "101" },
      });
      const taskText =
        taskPrompt.messages[0]?.content.type === "text" ? taskPrompt.messages[0].content.text : "";
      expect(taskText).toContain("task#101");
      expect(taskText).toContain("Completed");
      expect(taskText).toContain("Do not finish the task or set remaining hours to 0");
    } finally {
      await close();
    }
  });
});

describe("ZenTao MCP Server (default write tools & safety guards)", () => {
  it("exposes write tools by default and enforces explicit confirmation for terminal lifecycle changes and left=0 efforts", async () => {
    const { mcpClient, mockClient, close } = await connectTestPair();
    try {
      const { tools } = await mcpClient.listTools();
      expect(tools.map((t) => t.name)).toContain("zentao_add_comment");
      expect(tools.map((t) => t.name)).toContain("zentao_log_task_effort");
      expect(tools.map((t) => t.name)).toContain("zentao_update_task_effort");
      expect(tools.map((t) => t.name)).toContain("zentao_transition_task");
      expect(tools.map((t) => t.name)).toContain("zentao_transition_bug");

      // left=0 blocked without finishTask=true
      const blockedEffort = await mcpClient.callTool({
        name: "zentao_log_task_effort",
        arguments: { taskId: 101, consumed: 2, left: 0 },
      });
      expect(blockedEffort.isError).toBe(true);
      expect(firstText(blockedEffort)).toContain("Confirmation required");
      expect(mockClient.recordTaskEffort).not.toHaveBeenCalled();

      // left=0 allowed with finishTask=true
      const confirmedEffort = await mcpClient.callTool({
        name: "zentao_log_task_effort",
        arguments: { taskId: 101, consumed: 2, left: 0, work: "Done", finishTask: true },
      });
      expect(confirmedEffort.isError).toBeFalsy();
      expect(mockClient.recordTaskEffort).toHaveBeenCalledWith(101, {
        consumed: 2,
        left: 0,
        work: "Done",
        finishTask: true,
      });

      // update effort rejects empty patch and left=0 without finishTask=true
      const emptyUpdate = await mcpClient.callTool({
        name: "zentao_update_task_effort",
        arguments: { taskId: 101, effortId: 5 },
      });
      expect(emptyUpdate.isError).toBe(true);
      const blockedUpdate = await mcpClient.callTool({
        name: "zentao_update_task_effort",
        arguments: { taskId: 101, effortId: 5, left: 0 },
      });
      expect(blockedUpdate.isError).toBe(true);
      expect(mockClient.updateTaskEffort).not.toHaveBeenCalled();

      // update effort succeeds with partial patch
      const updatedEffort = await mcpClient.callTool({
        name: "zentao_update_task_effort",
        arguments: { taskId: 101, effortId: 5, work: "Corrected worklog, commit abc1234" },
      });
      expect(updatedEffort.isError).toBeFalsy();
      expect(mockClient.updateTaskEffort).toHaveBeenCalledWith(101, 5, {
        work: "Corrected worklog, commit abc1234",
      });

      // finish task blocked without confirm=true
      const blockedFinish = await mcpClient.callTool({
        name: "zentao_transition_task",
        arguments: { taskId: 101, action: "finish" },
      });
      expect(blockedFinish.isError).toBe(true);
      expect(mockClient.transitionTask).not.toHaveBeenCalled();

      // assign task blocked without assignedTo
      const blockedAssign = await mcpClient.callTool({
        name: "zentao_transition_task",
        arguments: { taskId: 101, action: "assign" },
      });
      expect(blockedAssign.isError).toBe(true);
      expect(mockClient.transitionTask).not.toHaveBeenCalled();

      // non-terminal start allowed without confirm=true
      const started = await mcpClient.callTool({
        name: "zentao_transition_task",
        arguments: { taskId: 101, action: "start", left: 4 },
      });
      expect(started.isError).toBeFalsy();
      expect(mockClient.transitionTask).toHaveBeenCalledWith(101, { action: "start", left: 4 });

      // finish task allowed with confirm=true
      const finished = await mcpClient.callTool({
        name: "zentao_transition_task",
        arguments: { taskId: 101, action: "finish", confirm: true, comment: "Verified" },
      });
      expect(finished.isError).toBeFalsy();
      expect(mockClient.transitionTask).toHaveBeenCalledWith(101, {
        action: "finish",
        comment: "Verified",
      });

      // resolve/close bug blocked without confirm=true
      for (const action of ["resolve", "close"] as const) {
        const blocked = await mcpClient.callTool({
          name: "zentao_transition_bug",
          arguments: { bugId: 42, action },
        });
        expect(blocked.isError).toBe(true);
      }
      expect(mockClient.transitionBug).not.toHaveBeenCalled();

      // resolve bug allowed with confirm=true
      const resolved = await mcpClient.callTool({
        name: "zentao_transition_bug",
        arguments: {
          bugId: 42,
          action: "resolve",
          resolution: "fixed",
          resolvedBuild: "trunk",
          confirm: true,
        },
      });
      expect(resolved.isError).toBeFalsy();
      expect(mockClient.transitionBug).toHaveBeenCalledWith(42, {
        action: "resolve",
        resolution: "fixed",
        resolvedBuild: "trunk",
      });

      // comment succeeds
      const commented = await mcpClient.callTool({
        name: "zentao_add_comment",
        arguments: { kind: "bug", id: 42, comment: "Investigated in bug#42" },
      });
      expect(commented.isError).toBeFalsy();
      expect(mockClient.addComment).toHaveBeenCalledWith("bug", 42, "Investigated in bug#42");
    } finally {
      await close();
    }
  });
});
