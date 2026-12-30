import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  type BrowseProject,
  type BugTransitionInput,
  type ExecutionRef,
  type ProgramRef,
  sniffImageMime,
  type TaskEffort,
  type TaskEffortInput,
  type TaskTransitionInput,
  type WorkItemDetail,
  type WorkItemKind,
  type WorkItemSummary,
  type WorkRelation,
  type ZenTaoBuildOption,
  type ZenTaoConnection,
  type ZenTaoFile,
  type ZenTaoMember,
  type ZenTaoUser,
  type ZenTaoWriteResult,
} from "@zentao-workbench/client";
import { z } from "zod";
import {
  enrichSummary,
  formatErrorMessage,
  formatWorkItemDetailMarkdown,
  itemRef,
} from "./format.js";

export interface ZenTaoMcpClient {
  readonly baseUrl: string;
  connect(): Promise<ZenTaoConnection>;
  listWorkItems(
    kind: WorkItemKind,
    memberId?: number,
    relation?: WorkRelation | "related",
  ): Promise<WorkItemSummary[]>;
  getTask(id: number): Promise<WorkItemDetail>;
  getBug(id: number): Promise<WorkItemDetail>;
  getStory(id: number): Promise<WorkItemDetail>;
  downloadFile(url: string): Promise<ZenTaoFile>;
  browsePrograms(): Promise<ProgramRef[]>;
  browseProjects(programId: number): Promise<BrowseProject[]>;
  projectExecutions(projectId: number): Promise<ExecutionRef[]>;
  browseExecutionTasks(executionId: number): Promise<WorkItemSummary[]>;
  browseScopeBugs(scope: { executionId?: number; projectId: number }): Promise<WorkItemSummary[]>;
  browseScopeStories(scope: {
    executionId?: number;
    projectId: number;
  }): Promise<WorkItemSummary[]>;
  listTaskEfforts(id: number): Promise<TaskEffort[]>;
  listMembers(): Promise<ZenTaoMember[]>;
  taskAssignees(id: number): Promise<ZenTaoUser[]>;
  bugAssignees(id: number): Promise<ZenTaoUser[]>;
  bugResolveBuilds(id: number): Promise<ZenTaoBuildOption[]>;
  addComment(
    kind: WorkItemKind,
    id: number,
    comment: string,
    uid?: string,
  ): Promise<ZenTaoWriteResult>;
  recordTaskEffort(id: number, input: TaskEffortInput): Promise<ZenTaoWriteResult>;
  updateTaskEffort(
    taskId: number,
    effortId: number,
    patch: Partial<TaskEffortInput>,
  ): Promise<ZenTaoWriteResult>;
  transitionTask(id: number, input: TaskTransitionInput): Promise<ZenTaoWriteResult>;
  transitionBug(id: number, input: BugTransitionInput): Promise<ZenTaoWriteResult>;
}

export interface CreateZenTaoMcpServerOptions {
  /** Instantiated client or lazy factory (called on first tool/resource use). */
  client: ZenTaoMcpClient | (() => ZenTaoMcpClient);
  /** Disables all write tools when true. Defaults to false (read-write enabled). */
  readOnly?: boolean;
  /** Days threshold for due-soon classification. Defaults to 3. */
  dueSoonDays?: number;
  /** Package version exposed in MCP serverInfo. */
  version?: string;
  /** Clock override for deterministic tests. */
  now?: () => Date;
}

const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const WRITE_SAFE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const WRITE_LIFECYCLE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const WORK_ITEM_KIND_SCHEMA = z.enum(["task", "bug", "story"]);
const POSITIVE_INT_SCHEMA = z.number().int().positive();
const ALLOWED_MCP_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_ATTACHMENT_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 5 * 1024 * 1024;

interface ImageCandidate {
  index: number;
  url: string;
  label: string;
  source: "inline" | "attachment";
}

function collectImageCandidates(
  detail: WorkItemDetail,
  includeAttachments: boolean,
): ImageCandidate[] {
  const seen = new Set<string>();
  const candidates: ImageCandidate[] = [];

  for (const img of detail.images) {
    if (!img.url || seen.has(img.url)) continue;
    seen.add(img.url);
    candidates.push({
      index: candidates.length + 1,
      url: img.url,
      label: img.alt?.trim() || `inline image #${candidates.length + 1}`,
      source: "inline",
    });
  }

  if (includeAttachments) {
    for (const attachment of detail.attachments ?? []) {
      const ext = (attachment.extension ?? attachment.name.split(".").pop() ?? "")
        .trim()
        .toLowerCase();
      if (!IMAGE_ATTACHMENT_EXTS.has(ext) || !attachment.url || seen.has(attachment.url)) continue;
      seen.add(attachment.url);
      candidates.push({
        index: candidates.length + 1,
        url: attachment.url,
        label: attachment.name,
        source: "attachment",
      });
    }
  }

  return candidates;
}

function jsonToolResult(payload: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function textToolResult(text: string): CallToolResult {
  return {
    content: [{ type: "text", text }],
  };
}

function errorToolResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

async function runTool(action: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await action();
  } catch (error) {
    return errorToolResult(formatErrorMessage(error));
  }
}

function fetchDetail(
  client: ZenTaoMcpClient,
  kind: WorkItemKind,
  id: number,
): Promise<WorkItemDetail> {
  if (kind === "task") return client.getTask(id);
  if (kind === "bug") return client.getBug(id);
  return client.getStory(id);
}

function matchesQuery(item: Pick<WorkItemSummary, "id" | "title">, query?: string): boolean {
  const needle = query?.trim().toLowerCase();
  if (!needle) return true;
  return String(item.id) === needle || item.title.toLowerCase().includes(needle);
}

function matchesStatus(
  item: Pick<WorkItemSummary, "status" | "isTerminal">,
  status?: string,
): boolean {
  const filter = status?.trim().toLowerCase();
  if (!filter || filter === "all") return true;
  if (filter === "open") return !item.isTerminal;
  return item.status.toLowerCase() === filter;
}

export function createZenTaoMcpServer(options: CreateZenTaoMcpServerOptions): McpServer {
  const readOnly = options.readOnly ?? false;
  const dueSoonDays = options.dueSoonDays ?? 3;
  const getNow = options.now ?? (() => new Date());

  let cachedClient: ZenTaoMcpClient | undefined;
  const getClient = (): ZenTaoMcpClient => {
    if (!cachedClient) {
      cachedClient = typeof options.client === "function" ? options.client() : options.client;
    }
    return cachedClient;
  };

  const server = new McpServer(
    {
      name: "@zentao-workbench/mcp",
      version: options.version ?? "0.1.4",
    },
    {
      instructions: [
        "ZenTao PMS MCP server (ZenTao 12 ~ 22).",
        "Use tool-neutral references like task#<id>, bug#<id>, or story#<id> in commits and summaries.",
        readOnly
          ? "Server is running in read-only mode (ZENTAO_READ_ONLY is enabled)."
          : "Write tools are enabled. Always confirm with the user before finishing tasks, resolving/closing bugs, or logging 0 remaining hours.",
      ].join(" "),
    },
  );

  // --- Read-only tools (always registered) ---

  server.registerTool(
    "zentao_whoami",
    {
      title: "Verify ZenTao connection",
      description:
        "Verify ZenTao credentials and return the authenticated user, server base URL, detected API version, and whether write tools are enabled.",
      annotations: READ_ONLY_ANNOTATIONS,
    },
    () =>
      runTool(async () => {
        const client = getClient();
        const connection = await client.connect();
        return jsonToolResult({
          baseUrl: client.baseUrl,
          user: connection.user,
          apiVersion: connection.capabilities.apiVersion,
          mode: readOnly ? "read-only" : "read-write",
        });
      }),
  );

  server.registerTool(
    "zentao_list_my_items",
    {
      title: "List user work items",
      description:
        "List ZenTao tasks, bugs, or stories for the authenticated user (or a specified memberId), with optional status, due-date, and keyword filters.",
      inputSchema: {
        kind: WORK_ITEM_KIND_SCHEMA.default("task").describe(
          "Work item kind: task, bug, or story.",
        ),
        relation: z
          .enum([
            "assignedTo",
            "openedBy",
            "finishedBy",
            "resolvedBy",
            "closedBy",
            "canceledBy",
            "reviewedBy",
            "related",
          ])
          .default("assignedTo")
          .describe("Relation to the user (default: assignedTo)."),
        memberId: POSITIVE_INT_SCHEMA.optional().describe(
          "Optional ZenTao user ID to inspect instead of the signed-in user.",
        ),
        status: z
          .string()
          .optional()
          .describe("Filter by status (e.g. open, wait, doing, active, resolved, closed, all)."),
        due: z
          .enum(["all", "overdue", "due-today", "due-soon", "attention"])
          .default("all")
          .describe(
            "Filter by deadline state (attention = overdue, due-today, or due-soon non-terminal items).",
          ),
        query: z.string().optional().describe("Case-insensitive substring match on ID or title."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(30)
          .describe("Max items to return (1-100)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ kind, relation, memberId, status, due, query, limit }) =>
      runTool(async () => {
        const client = getClient();
        const items = await client.listWorkItems(kind, memberId, relation);
        const now = getNow();
        const enriched = items.map((item) => enrichSummary(item, now, dueSoonDays));
        const filtered = enriched.filter((item) => {
          if (!matchesStatus(item, status)) return false;
          if (!matchesQuery(item, query)) return false;
          if (due === "all") return true;
          if (due === "attention") {
            return (
              item.dueState === "overdue" ||
              item.dueState === "due-today" ||
              item.dueState === "due-soon"
            );
          }
          return item.dueState === due;
        });
        const sliced = filtered.slice(0, limit);
        return jsonToolResult({
          kind,
          relation,
          totalFetched: items.length,
          totalMatched: filtered.length,
          returned: sliced.length,
          items: sliced,
        });
      }),
  );

  server.registerTool(
    "zentao_get_item",
    {
      title: "Get ZenTao work item detail",
      description:
        "Fetch full normalized detail for a ZenTao task, bug, or story by ID, including description, acceptance criteria, hours, linked items, and comments.",
      inputSchema: {
        kind: WORK_ITEM_KIND_SCHEMA.describe("Work item kind: task, bug, or story."),
        id: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao item ID."),
        includeComments: z
          .boolean()
          .default(true)
          .describe("Include recent comments and history entries (default: true)."),
        maxComments: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum number of most-recent comments to include (default: 20)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ kind, id, includeComments, maxComments }) =>
      runTool(async () => {
        const detail = await fetchDetail(getClient(), kind, id);
        return textToolResult(
          formatWorkItemDetailMarkdown(detail, { includeComments, maxComments }),
        );
      }),
  );

  server.registerTool(
    "zentao_get_item_images",
    {
      title: "Inspect screenshots on a ZenTao work item",
      description:
        "Download authenticated inline screenshots (and optional image attachments) from a ZenTao task, bug, or story and return them as MCP image blocks so multimodal agents can inspect UI bugs directly.",
      inputSchema: {
        kind: WORK_ITEM_KIND_SCHEMA.describe("Work item kind: task, bug, or story."),
        id: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao item ID."),
        indices: z
          .array(POSITIVE_INT_SCHEMA)
          .max(5)
          .optional()
          .describe("Optional 1-based image indices to fetch (e.g. [1, 2])."),
        maxImages: z
          .number()
          .int()
          .min(1)
          .max(5)
          .default(3)
          .describe("Maximum images to return when indices is omitted (1-5, default: 3)."),
        includeAttachments: z
          .boolean()
          .default(true)
          .describe("Also include PNG/JPEG/GIF/WebP attachments (default: true)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ kind, id, indices, maxImages, includeAttachments }) =>
      runTool(async () => {
        const client = getClient();
        const detail = await fetchDetail(client, kind, id);
        const ref = itemRef(kind, id);
        const allCandidates = collectImageCandidates(detail, includeAttachments);

        if (allCandidates.length === 0) {
          return textToolResult(`No images found on ${ref}.`);
        }

        const selected = indices?.length
          ? [...new Set(indices)]
              .map((idx) => allCandidates.find((c) => c.index === idx))
              .filter((c): c is ImageCandidate => c !== undefined)
          : allCandidates.slice(0, maxImages);

        if (selected.length === 0) {
          return errorToolResult(
            `Requested image indices are out of range for ${ref} (available: 1..${allCandidates.length}).`,
          );
        }

        const loadedSummary: string[] = [];
        const skippedSummary: string[] = [];
        const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
        let totalBytes = 0;

        for (const candidate of selected) {
          try {
            const file = await client.downloadFile(candidate.url);
            const size = file.bytes.byteLength;
            if (size === 0) {
              skippedSummary.push(`#${candidate.index} (${candidate.label}): empty file`);
              continue;
            }
            if (size > MAX_IMAGE_BYTES) {
              skippedSummary.push(
                `#${candidate.index} (${candidate.label}): exceeds 2 MB limit (${Math.round(size / 1024)} KB)`,
              );
              continue;
            }
            if (totalBytes + size > MAX_TOTAL_IMAGE_BYTES) {
              skippedSummary.push(
                `#${candidate.index} (${candidate.label}): skipped to stay within 5 MB total limit`,
              );
              continue;
            }
            const sniffed = sniffImageMime(file.bytes);
            if (!sniffed || !ALLOWED_MCP_IMAGE_MIMES.has(sniffed)) {
              skippedSummary.push(
                `#${candidate.index} (${candidate.label}): unsupported or non-image content`,
              );
              continue;
            }
            totalBytes += size;
            loadedSummary.push(
              `#${candidate.index} (${candidate.label}, ${sniffed}, ${Math.max(1, Math.round(size / 1024))} KB)`,
            );
            imageBlocks.push({
              type: "image",
              data: Buffer.from(file.bytes).toString("base64"),
              mimeType: sniffed,
            });
          } catch (error) {
            skippedSummary.push(
              `#${candidate.index} (${candidate.label}): ${formatErrorMessage(error)}`,
            );
          }
        }

        const lines = [
          `Images for ${ref}: returned ${imageBlocks.length} of ${allCandidates.length} available (${Math.round(totalBytes / 1024)} KB total).`,
        ];
        if (loadedSummary.length > 0) {
          lines.push(`Loaded: ${loadedSummary.join("; ")}`);
        }
        if (skippedSummary.length > 0) {
          lines.push(`Skipped: ${skippedSummary.join("; ")}`);
        }
        if (!indices?.length && allCandidates.length > maxImages) {
          lines.push(
            `More images available (${maxImages + 1}..${allCandidates.length}); pass indices to fetch them.`,
          );
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }, ...imageBlocks],
        };
      }),
  );

  server.registerTool(
    "zentao_list_programs",
    {
      title: "List ZenTao programs",
      description: "List accessible ZenTao programs (top-level portfolios).",
      annotations: READ_ONLY_ANNOTATIONS,
    },
    () =>
      runTool(async () => {
        const programs = await getClient().browsePrograms();
        return jsonToolResult({ total: programs.length, programs });
      }),
  );

  server.registerTool(
    "zentao_list_projects",
    {
      title: "List ZenTao projects in a program",
      description: "List projects belonging to a given ZenTao programId.",
      inputSchema: {
        programId: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao program ID."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ programId }) =>
      runTool(async () => {
        const projects = await getClient().browseProjects(programId);
        return jsonToolResult({ programId, total: projects.length, projects });
      }),
  );

  server.registerTool(
    "zentao_list_executions",
    {
      title: "List ZenTao executions in a project",
      description: "List executions (sprints/stages) belonging to a given ZenTao projectId.",
      inputSchema: {
        projectId: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao project ID."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ projectId }) =>
      runTool(async () => {
        const executions = await getClient().projectExecutions(projectId);
        return jsonToolResult({ projectId, total: executions.length, executions });
      }),
  );

  server.registerTool(
    "zentao_list_scope_items",
    {
      title: "List work items in a project or execution",
      description:
        "List tasks, bugs, or stories scoped to a ZenTao project or execution, with optional status, assignee, and keyword filters.",
      inputSchema: {
        kind: WORK_ITEM_KIND_SCHEMA.describe("Work item kind: task, bug, or story."),
        projectId: POSITIVE_INT_SCHEMA.optional().describe(
          "Numeric ZenTao project ID (required for bugs/stories when executionId is omitted, or non-iterative projects).",
        ),
        executionId: POSITIVE_INT_SCHEMA.optional().describe("Numeric ZenTao execution/sprint ID."),
        status: z
          .string()
          .optional()
          .describe("Optional status filter (e.g. open, doing, active)."),
        assignedTo: z
          .string()
          .optional()
          .describe("Case-insensitive filter matching assignee name or account."),
        query: z.string().optional().describe("Case-insensitive substring match on ID or title."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(30)
          .describe("Max items to return (1-100)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ kind, projectId, executionId, status, assignedTo, query, limit }) =>
      runTool(async () => {
        if (projectId === undefined && executionId === undefined) {
          return errorToolResult("Provide at least one of projectId or executionId.");
        }
        const client = getClient();
        let items: WorkItemSummary[];
        if (kind === "task") {
          const scopeId = executionId ?? projectId;
          if (scopeId === undefined) {
            return errorToolResult("Provide executionId or projectId for tasks.");
          }
          items = await client.browseExecutionTasks(scopeId);
        } else {
          const scope = { projectId: projectId ?? (executionId as number), executionId };
          items =
            kind === "bug"
              ? await client.browseScopeBugs(scope)
              : await client.browseScopeStories(scope);
        }
        const now = getNow();
        const assigneeNeedle = assignedTo?.trim().toLowerCase();
        const enriched = items.map((item) => enrichSummary(item, now, dueSoonDays));
        const filtered = enriched.filter((item) => {
          if (!matchesStatus(item, status)) return false;
          if (!matchesQuery(item, query)) return false;
          if (assigneeNeedle) {
            const name = item.assignedTo?.toLowerCase() ?? "";
            const account = item.assignedAccount?.toLowerCase() ?? "";
            if (!name.includes(assigneeNeedle) && !account.includes(assigneeNeedle)) return false;
          }
          return true;
        });
        const sliced = filtered.slice(0, limit);
        return jsonToolResult({
          kind,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(executionId !== undefined ? { executionId } : {}),
          totalFetched: items.length,
          totalMatched: filtered.length,
          returned: sliced.length,
          items: sliced,
        });
      }),
  );

  server.registerTool(
    "zentao_list_task_efforts",
    {
      title: "List work-hour logs for a task",
      description: "List logged work-hour (effort) entries for a ZenTao task.",
      inputSchema: {
        taskId: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao task ID."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ taskId }) =>
      runTool(async () => {
        const efforts = await getClient().listTaskEfforts(taskId);
        return jsonToolResult({
          ref: itemRef("task", taskId),
          total: efforts.length,
          efforts,
        });
      }),
  );

  server.registerTool(
    "zentao_list_members",
    {
      title: "List ZenTao members",
      description:
        "List ZenTao users (id, account, displayName), optionally filtered by account or display name.",
      inputSchema: {
        query: z.string().optional().describe("Optional filter matching account or displayName."),
        limit: z.number().int().min(1).max(200).default(50).describe("Max members to return."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ query, limit }) =>
      runTool(async () => {
        const members = await getClient().listMembers();
        const needle = query?.trim().toLowerCase();
        const filtered = needle
          ? members.filter(
              (m) =>
                m.account.toLowerCase().includes(needle) ||
                m.displayName.toLowerCase().includes(needle),
            )
          : members;
        const sliced = filtered.slice(0, limit);
        return jsonToolResult({
          totalFetched: members.length,
          totalMatched: filtered.length,
          returned: sliced.length,
          members: sliced,
        });
      }),
  );

  server.registerTool(
    "zentao_get_item_options",
    {
      title: "Get valid assignees and resolve builds",
      description:
        "Fetch valid assignee accounts for a task or bug, and valid resolvedBuild options for a bug. Call this before assigning or resolving.",
      inputSchema: {
        kind: z.enum(["task", "bug"]).describe("Work item kind: task or bug."),
        id: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao task or bug ID."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ kind, id }) =>
      runTool(async () => {
        const client = getClient();
        if (kind === "task") {
          const assignees = await client.taskAssignees(id);
          return jsonToolResult({ ref: itemRef("task", id), assignees });
        }
        const [assignees, resolveBuilds] = await Promise.all([
          client.bugAssignees(id),
          client.bugResolveBuilds(id),
        ]);
        return jsonToolResult({ ref: itemRef("bug", id), assignees, resolveBuilds });
      }),
  );

  // --- Write tools (enabled by default; omitted when readOnly is true) ---

  if (!readOnly) {
    server.registerTool(
      "zentao_add_comment",
      {
        title: "Add comment to a ZenTao work item",
        description: "Post a plain-text comment on a ZenTao task, bug, or story.",
        inputSchema: {
          kind: WORK_ITEM_KIND_SCHEMA.describe("Work item kind: task, bug, or story."),
          id: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao item ID."),
          comment: z.string().trim().min(1).describe("Non-empty comment text."),
        },
        annotations: WRITE_SAFE_ANNOTATIONS,
      },
      ({ kind, id, comment }) =>
        runTool(async () => {
          const result = await getClient().addComment(kind, id, comment);
          return jsonToolResult({ ref: itemRef(kind, id), ...result });
        }),
    );

    server.registerTool(
      "zentao_log_task_effort",
      {
        title: "Log work hours on a ZenTao task",
        description:
          "Record consumed and remaining hours on a ZenTao task. Setting left=0 finishes the task in ZenTao and requires finishTask=true after explicit user confirmation.",
        inputSchema: {
          taskId: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao task ID."),
          consumed: z.number().positive().describe("Hours spent (> 0)."),
          left: z.number().min(0).describe("Remaining hours (>= 0). Setting 0 finishes the task."),
          date: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
            .optional()
            .describe("Work date in YYYY-MM-DD (defaults to today)."),
          work: z.string().optional().describe("Short description of work completed."),
          finishTask: z
            .boolean()
            .default(false)
            .describe(
              "Must be true when left=0 after confirming with the user that the task should be finished.",
            ),
        },
        annotations: WRITE_SAFE_ANNOTATIONS,
      },
      ({ taskId, consumed, left, date, work, finishTask }) =>
        runTool(async () => {
          if (left === 0 && !finishTask) {
            return errorToolResult(
              `Confirmation required: setting remaining hours to 0 will finish ${itemRef("task", taskId)} in ZenTao. Ask the user to confirm first, then retry with finishTask=true.`,
            );
          }
          const result = await getClient().recordTaskEffort(taskId, {
            consumed,
            left,
            ...(date ? { date } : {}),
            ...(work ? { work } : {}),
            ...(finishTask ? { finishTask: true } : {}),
          });
          return jsonToolResult({ ref: itemRef("task", taskId), ...result });
        }),
    );

    server.registerTool(
      "zentao_update_task_effort",
      {
        title: "Update an existing work-hour log on a ZenTao task",
        description:
          "Edit an existing work-hour (effort) record on a ZenTao task by effortId (from zentao_list_task_efforts). Omitted fields keep their current values. Setting left=0 requires finishTask=true after explicit user confirmation.",
        inputSchema: {
          taskId: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao task ID."),
          effortId: POSITIVE_INT_SCHEMA.describe(
            "Numeric effort/estimate ID returned by zentao_list_task_efforts.",
          ),
          date: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
            .optional()
            .describe("Updated work date in YYYY-MM-DD."),
          consumed: z.number().positive().optional().describe("Updated consumed hours (> 0)."),
          left: z
            .number()
            .min(0)
            .optional()
            .describe("Updated remaining hours (>= 0). Setting 0 may finish the task."),
          work: z
            .string()
            .optional()
            .describe("Updated work description (pass empty string to clear)."),
          finishTask: z
            .boolean()
            .default(false)
            .describe(
              "Must be true when changing left to 0 after confirming with the user that the task may be finished.",
            ),
        },
        annotations: WRITE_SAFE_ANNOTATIONS,
      },
      ({ taskId, effortId, date, consumed, left, work, finishTask }) =>
        runTool(async () => {
          if (
            date === undefined &&
            consumed === undefined &&
            left === undefined &&
            work === undefined
          ) {
            return errorToolResult(
              "Provide at least one field to update: date, consumed, left, or work.",
            );
          }
          if (left === 0 && !finishTask) {
            return errorToolResult(
              `Confirmation required: setting remaining hours to 0 on ${itemRef("task", taskId)} may finish the task in ZenTao. Ask the user to confirm first, then retry with finishTask=true.`,
            );
          }
          const result = await getClient().updateTaskEffort(taskId, effortId, {
            ...(date !== undefined ? { date } : {}),
            ...(consumed !== undefined ? { consumed } : {}),
            ...(left !== undefined ? { left } : {}),
            ...(work !== undefined ? { work } : {}),
            ...(finishTask ? { finishTask: true } : {}),
          });
          return jsonToolResult({ ref: itemRef("task", taskId), effortId, ...result });
        }),
    );

    server.registerTool(
      "zentao_transition_task",
      {
        title: "Transition or assign a ZenTao task",
        description:
          "Perform a lifecycle action on a ZenTao task (start, pause, resume, finish, assign). Finishing a task requires confirm=true after explicit user confirmation.",
        inputSchema: {
          taskId: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao task ID."),
          action: z
            .enum(["start", "pause", "resume", "finish", "assign"])
            .describe("Task transition action."),
          assignedTo: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Target user account (required when action=assign)."),
          left: z.number().min(0).optional().describe("Remaining hours (for start/assign/resume)."),
          currentConsumed: z
            .number()
            .min(0)
            .optional()
            .describe("Additional hours consumed in this transition (for finish/start)."),
          realStarted: z
            .string()
            .optional()
            .describe('Actual start datetime ("YYYY-MM-DD HH:mm:ss").'),
          finishedDate: z
            .string()
            .optional()
            .describe('Actual finish datetime ("YYYY-MM-DD HH:mm:ss").'),
          comment: z.string().optional().describe("Optional note recorded with this transition."),
          confirm: z
            .boolean()
            .default(false)
            .describe("Must be true for terminal action=finish after explicit user confirmation."),
        },
        annotations: WRITE_LIFECYCLE_ANNOTATIONS,
      },
      ({
        taskId,
        action,
        assignedTo,
        left,
        currentConsumed,
        realStarted,
        finishedDate,
        comment,
        confirm,
      }) =>
        runTool(async () => {
          if (action === "finish" && !confirm) {
            return errorToolResult(
              `Confirmation required: finishing ${itemRef("task", taskId)} is a terminal lifecycle change. Ask the user to confirm first, then retry with confirm=true.`,
            );
          }
          if (action === "assign" && !assignedTo) {
            return errorToolResult(
              "assignedTo is required when action=assign. Call zentao_get_item_options to look up valid accounts.",
            );
          }
          const result = await getClient().transitionTask(taskId, {
            action,
            ...(assignedTo ? { assignedTo } : {}),
            ...(left !== undefined ? { left } : {}),
            ...(currentConsumed !== undefined ? { currentConsumed } : {}),
            ...(realStarted ? { realStarted } : {}),
            ...(finishedDate ? { finishedDate } : {}),
            ...(comment ? { comment } : {}),
          });
          return jsonToolResult({ ref: itemRef("task", taskId), action, ...result });
        }),
    );

    server.registerTool(
      "zentao_transition_bug",
      {
        title: "Transition or assign a ZenTao bug",
        description:
          "Perform a lifecycle action on a ZenTao bug (confirm, resolve, activate, close, assign). Resolving or closing a bug requires confirm=true after explicit user confirmation.",
        inputSchema: {
          bugId: POSITIVE_INT_SCHEMA.describe("Numeric ZenTao bug ID."),
          action: z
            .enum(["confirm", "resolve", "activate", "close", "assign"])
            .describe("Bug transition action."),
          resolution: z
            .string()
            .optional()
            .describe(
              "Resolution code for action=resolve (e.g. fixed, bydesign, duplicate, external, notrepro, postponed, willnotfix).",
            ),
          resolvedBuild: z
            .string()
            .optional()
            .describe(
              "Build ID for action=resolve (use zentao_get_item_options to list valid builds, or 'trunk').",
            ),
          duplicateBugId: POSITIVE_INT_SCHEMA.optional().describe(
            "Duplicate bug ID when resolution=duplicate.",
          ),
          assignedTo: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Target user account (required for assign; optional for confirm/resolve)."),
          comment: z.string().optional().describe("Optional note recorded with this transition."),
          confirm: z
            .boolean()
            .default(false)
            .describe(
              "Must be true for action=resolve or action=close after explicit user confirmation.",
            ),
        },
        annotations: WRITE_LIFECYCLE_ANNOTATIONS,
      },
      ({
        bugId,
        action,
        resolution,
        resolvedBuild,
        duplicateBugId,
        assignedTo,
        comment,
        confirm,
      }) =>
        runTool(async () => {
          if ((action === "resolve" || action === "close") && !confirm) {
            return errorToolResult(
              `Confirmation required: "${action}" on ${itemRef("bug", bugId)} is a terminal lifecycle change. Ask the user to confirm first, then retry with confirm=true.`,
            );
          }
          if (action === "assign" && !assignedTo) {
            return errorToolResult(
              "assignedTo is required when action=assign. Call zentao_get_item_options to look up valid accounts.",
            );
          }
          const result = await getClient().transitionBug(bugId, {
            action,
            ...(resolution ? { resolution } : {}),
            ...(resolvedBuild ? { resolvedBuild } : {}),
            ...(duplicateBugId !== undefined ? { duplicateBugId } : {}),
            ...(assignedTo ? { assignedTo } : {}),
            ...(comment ? { comment } : {}),
          });
          return jsonToolResult({ ref: itemRef("bug", bugId), action, ...result });
        }),
    );
  }

  // --- MCP Resource: zentao://{kind}/{id} ---

  server.registerResource(
    "zentao-work-item",
    new ResourceTemplate("zentao://{kind}/{id}", { list: undefined }),
    {
      title: "ZenTao work item detail",
      description: "Normalized Markdown representation of a ZenTao task, bug, or story.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const rawKind = Array.isArray(variables.kind) ? variables.kind[0] : variables.kind;
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const parsedKind = WORK_ITEM_KIND_SCHEMA.safeParse(rawKind);
      const id = Number(rawId);
      if (!parsedKind.success || !Number.isSafeInteger(id) || id <= 0) {
        throw new Error(
          `Invalid ZenTao resource URI "${uri.href}". Expected zentao://{task|bug|story}/{positive-id}.`,
        );
      }
      const detail = await fetchDetail(getClient(), parsedKind.data, id);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: formatWorkItemDetailMarkdown(detail),
          },
        ],
      };
    },
  );

  // --- MCP Prompts ---

  server.registerPrompt(
    "zentao-fix-bug",
    {
      title: "Analyze and fix a ZenTao bug",
      description:
        "Fetch a ZenTao bug by ID and build a tool-neutral debugging prompt referencing bug#<id>.",
      argsSchema: {
        bugId: z
          .string()
          .regex(/^[1-9]\d*$/, "Positive numeric bug ID")
          .describe("Numeric ZenTao bug ID."),
      },
    },
    async ({ bugId }) => {
      const id = Number(bugId);
      const detail = await getClient().getBug(id);
      const markdown = formatWorkItemDetailMarkdown(detail);
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Please investigate and fix ZenTao bug \`bug#${id}\`.`,
                "1. Review all comments, inspect any inline screenshots with `zentao_get_item_images`, and read the linked Story (`zentao_get_item`) if referenced.",
                "2. Locate the root cause in this repository, implement a minimal fix with regression tests, and verify before staging.",
                `3. Use a Conventional Commit referencing \`bug#${id}\` right after \`type(scope):\` (e.g. \`fix(scope): bug#${id} ...\`). Ask before committing.`,
                "4. Do not resolve or close the bug in ZenTao without my explicit confirmation. When drafting a write-back comment for a verified fix, use concise `Label: content` lines (`Cause`, `Fix`, optional `Scope` and `Test suggestions`, and `Commit: <hash>` last with a real commit hash).",
                "",
                markdown,
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "zentao-implement-task",
    {
      title: "Implement a ZenTao task",
      description:
        "Fetch a ZenTao task by ID and build a tool-neutral implementation prompt referencing task#<id>.",
      argsSchema: {
        taskId: z
          .string()
          .regex(/^[1-9]\d*$/, "Positive numeric task ID")
          .describe("Numeric ZenTao task ID."),
      },
    },
    async ({ taskId }) => {
      const id = Number(taskId);
      const detail = await getClient().getTask(id);
      const markdown = formatWorkItemDetailMarkdown(detail);
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Please review and implement ZenTao task \`task#${id}\`.`,
                "1. Review all comments, inspect any inline screenshots with `zentao_get_item_images`, and read the linked Story (`zentao_get_item`) for acceptance criteria before coding.",
                "2. Summarize trade-offs first if the requirement is ambiguous, implement cleanly with tests, and verify.",
                `3. Use a Conventional Commit referencing \`task#${id}\` right after \`type(scope):\` (e.g. \`feat(scope): task#${id} ...\`). Ask before committing.`,
                "4. Do not finish the task or set remaining hours to 0 in ZenTao without my explicit confirmation. When drafting a completion comment, use concise `Label: content` lines (`Completed`, optional `Scope` and `Test suggestions`, and `Commit: <hash>` last when a commit exists).",
                "",
                markdown,
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}
