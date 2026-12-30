import {
  type WorkItemDetail,
  type WorkItemKind,
  type WorkItemSummary,
  ZenTaoError,
} from "@zentao-workbench/client";
import { classifyDeadline, type DeadlineState, isTerminal } from "@zentao-workbench/reminder-core";

export interface EnrichedSummary {
  ref: string;
  id: number;
  kind: WorkItemKind;
  title: string;
  status: string;
  statusLabel: string;
  isTerminal: boolean;
  assignedTo?: string;
  assignedAccount?: string;
  priority?: string;
  severity?: string;
  type?: string;
  typeLabel?: string;
  stage?: string;
  stageLabel?: string;
  startDate?: string;
  deadline?: string;
  dueState: DeadlineState | "terminal";
  daysUntilDeadline?: number;
  estimateHours?: number;
  consumedHours?: number;
  remainingHours?: number;
  projectId?: number;
  executionId?: number;
  productId?: number;
  relations?: WorkItemSummary["relations"];
  updatedAt?: string;
  canonicalUrl: string;
}

export function itemRef(kind: WorkItemKind, id: number): string {
  return `${kind}#${id}`;
}

export function enrichSummary(
  item: WorkItemSummary,
  now: Date,
  dueSoonDays: number,
): EnrichedSummary {
  const terminal = isTerminal({ status: item.status, terminal: item.isTerminal });
  const due = terminal
    ? { state: "terminal" as const, daysUntilDeadline: undefined }
    : classifyDeadline(item.deadline, now, dueSoonDays);
  return {
    ref: itemRef(item.kind, item.id),
    id: item.id,
    kind: item.kind,
    title: item.title,
    status: item.status,
    statusLabel: item.statusLabel,
    isTerminal: terminal,
    ...(item.assignedTo ? { assignedTo: item.assignedTo } : {}),
    ...(item.assignedAccount ? { assignedAccount: item.assignedAccount } : {}),
    ...(item.priority ? { priority: item.priority } : {}),
    ...(item.severity ? { severity: item.severity } : {}),
    ...(item.type ? { type: item.type } : {}),
    ...(item.typeLabel ? { typeLabel: item.typeLabel } : {}),
    ...(item.stage ? { stage: item.stage } : {}),
    ...(item.stageLabel ? { stageLabel: item.stageLabel } : {}),
    ...(item.startDate ? { startDate: item.startDate } : {}),
    ...(item.deadline ? { deadline: item.deadline } : {}),
    dueState: due.state,
    ...(due.daysUntilDeadline !== undefined ? { daysUntilDeadline: due.daysUntilDeadline } : {}),
    ...(item.estimateHours !== undefined ? { estimateHours: item.estimateHours } : {}),
    ...(item.consumedHours !== undefined ? { consumedHours: item.consumedHours } : {}),
    ...(item.remainingHours !== undefined ? { remainingHours: item.remainingHours } : {}),
    ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
    ...(item.executionId !== undefined ? { executionId: item.executionId } : {}),
    ...(item.productId !== undefined ? { productId: item.productId } : {}),
    ...(item.relations?.length ? { relations: item.relations } : {}),
    ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
    canonicalUrl: item.canonicalUrl,
  };
}

export function formatWorkItemDetailMarkdown(
  detail: WorkItemDetail,
  options: { includeComments?: boolean; maxComments?: number } = {},
): string {
  const includeComments = options.includeComments ?? true;
  const maxComments = options.maxComments ?? 20;
  const ref = itemRef(detail.kind, detail.id);
  const lines: string[] = [`# ${ref} ${detail.title}`, ""];

  const meta: string[] = [
    `- Reference: \`${ref}\``,
    `- Status: ${detail.statusLabel} (\`${detail.status}\`)`,
    `- URL: ${detail.canonicalUrl}`,
  ];
  if (detail.assignedTo) {
    const account = detail.assignedAccount ? ` (${detail.assignedAccount})` : "";
    meta.push(`- Assigned To: ${detail.assignedTo}${account}`);
  }
  if (detail.priority) meta.push(`- Priority: ${detail.priority}`);
  if (detail.severity) meta.push(`- Severity: ${detail.severity}`);
  if (detail.typeLabel || detail.type) {
    meta.push(`- Type: ${detail.typeLabel ?? detail.type}`);
  }
  if (detail.stageLabel || detail.stage) {
    meta.push(`- Stage: ${detail.stageLabel ?? detail.stage}`);
  }
  if (detail.project) meta.push(`- Project: ${detail.project}`);
  if (detail.execution) meta.push(`- Execution: ${detail.execution}`);
  if (detail.product) meta.push(`- Product: ${detail.product}`);
  if (detail.module) meta.push(`- Module: ${detail.module}`);
  if (detail.plan) meta.push(`- Plan: ${detail.plan}`);
  if (detail.startDate) meta.push(`- Start Date: ${detail.startDate}`);
  if (detail.deadline) meta.push(`- Deadline: ${detail.deadline}`);
  if (
    detail.estimateHours !== undefined ||
    detail.consumedHours !== undefined ||
    detail.remainingHours !== undefined
  ) {
    const parts: string[] = [];
    if (detail.estimateHours !== undefined) parts.push(`estimate ${detail.estimateHours}h`);
    if (detail.consumedHours !== undefined) parts.push(`consumed ${detail.consumedHours}h`);
    if (detail.remainingHours !== undefined) parts.push(`remaining ${detail.remainingHours}h`);
    meta.push(`- Hours: ${parts.join(", ")}`);
  }
  if (detail.openedBy) {
    meta.push(`- Opened By: ${detail.openedBy}${detail.openedAt ? ` (${detail.openedAt})` : ""}`);
  }
  if (detail.openedBuild) meta.push(`- Opened Build: ${detail.openedBuild}`);
  if (detail.resolution) {
    meta.push(
      `- Resolution: ${detail.resolution}${detail.resolvedBuild ? ` (build: ${detail.resolvedBuild})` : ""}`,
    );
  }
  if (detail.availableActions.length > 0) {
    meta.push(`- Available Actions: ${detail.availableActions.join(", ")}`);
  }

  lines.push(...meta);

  if (detail.story || detail.task || detail.parentTask) {
    lines.push("", "## Linked Items", "");
    if (detail.story) lines.push(`- Story: \`story#${detail.story.id}\` ${detail.story.title}`);
    if (detail.task) lines.push(`- Task: \`task#${detail.task.id}\` ${detail.task.title}`);
    if (detail.parentTask) {
      lines.push(`- Parent Task: \`task#${detail.parentTask.id}\` ${detail.parentTask.title}`);
    }
  }

  if (detail.childTasks?.length) {
    lines.push("", "## Child Tasks", "");
    for (const child of detail.childTasks) {
      lines.push(`- \`task#${child.id}\` [${child.statusLabel}] ${child.title}`);
    }
  }

  if (detail.relatedTasks?.length) {
    lines.push("", "## Related Tasks", "");
    for (const related of detail.relatedTasks) {
      lines.push(`- \`task#${related.id}\` [${related.statusLabel}] ${related.title}`);
    }
  }

  lines.push("", "## Description", "", detail.description.trim() || "(empty)");

  if (detail.acceptance?.trim()) {
    lines.push("", "## Acceptance Criteria", "", detail.acceptance.trim());
  }

  if (detail.images.length > 0 || (detail.attachments?.length ?? 0) > 0) {
    lines.push("", "## Media & Attachments", "");
    if (detail.images.length > 0) {
      lines.push(
        `- Inline images: ${detail.images.length} (call \`zentao_get_item_images\` to view screenshots)`,
      );
    }
    for (const file of detail.attachments ?? []) {
      const size = file.size !== undefined ? ` (${file.size} bytes)` : "";
      lines.push(`- Attachment #${file.id}: ${file.name}${size}`);
    }
  }

  if (includeComments && detail.comments.length > 0) {
    const visible = detail.comments.slice(-Math.max(1, maxComments));
    const omitted = detail.comments.length - visible.length;
    lines.push("", "## Recent Comments & History", "");
    if (omitted > 0) {
      lines.push(`_(${omitted} earlier entries omitted)_`, "");
    }
    for (const entry of visible) {
      const timestamp = entry.createdAt ? ` (${entry.createdAt})` : "";
      lines.push(`- **${entry.author}**${timestamp}: ${entry.content.trim() || "(no text)"}`);
    }
  }

  return lines.join("\n");
}

export function formatErrorMessage(error: unknown): string {
  if (error instanceof ZenTaoError) {
    return `[ZenTao ${error.code}] ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
