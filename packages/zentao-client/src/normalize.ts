import type {
  TaskEffort,
  WorkItemAction,
  WorkItemAttachment,
  WorkItemComment,
  WorkItemDetail,
  WorkItemImage,
  WorkItemKind,
  WorkItemSummary,
  ZenTaoUser,
} from "./types.js";
import { storyStageLabel, workItemStatusLabel } from "./work-item-status.js";

type UnknownRecord = Record<string, unknown>;
const TASK_TERMINAL = new Set(["done", "closed", "cancel", "canceled"]);
const BUG_TERMINAL = new Set(["closed"]);
function record(value: unknown): UnknownRecord {
  return typeof value === "object" && value !== null ? (value as UnknownRecord) : {};
}

function stringValue(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

function numberValue(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Parses ZenTao work-hour fields, including personal-list strings with trailing units like "8h" or "2.5 小时". */
function hoursValue(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number") {
      if (Number.isFinite(value) && value >= 0) return value;
      continue;
    }
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const match = /^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hours?|小时)?$/i.exec(trimmed);
    if (!match) continue;
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function person(value: unknown, users?: unknown): string | undefined {
  if (typeof value === "string") {
    const account = value.trim();
    if (!account) return undefined;
    const names = record(users);
    const mapped = Object.hasOwn(names, account) ? names[account] : undefined;
    return typeof mapped === "string" && mapped.trim() ? mapped.trim() : account;
  }
  const item = record(value);
  return stringValue(item.realname, item.realName, item.name, item.account);
}

function rankValue(...values: unknown[]): string | undefined {
  const value = stringValue(...values);
  return !value || value === "0" ? undefined : value;
}

function positiveCount(value: unknown): number | undefined {
  const parsed = numberValue(value);
  return parsed !== undefined && Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function buildLabel(value: unknown, builds?: unknown): string | undefined {
  const lookup = record(builds);
  const mapToken = (raw: string): string | undefined => {
    const token = raw.trim();
    if (!token || token === "0") return undefined;
    if (Object.hasOwn(lookup, token)) {
      const mapped = lookup[token];
      if (typeof mapped === "string" && mapped.trim()) return mapped.trim();
      const obj = record(mapped);
      const name = stringValue(obj.name, obj.title);
      if (name) return name;
    }
    if (token === "trunk") return "主干";
    return token;
  };
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => {
        if (typeof entry === "string" || typeof entry === "number") return mapToken(String(entry));
        const obj = record(entry);
        return stringValue(obj.name, obj.title) ?? mapToken(stringValue(obj.id) ?? "");
      })
      .filter((entry): entry is string => Boolean(entry));
    return parts.length ? [...new Set(parts)].join(", ") : undefined;
  }
  if (typeof value === "object" && value !== null) {
    const obj = record(value);
    return stringValue(obj.name, obj.title) ?? mapToken(stringValue(obj.id) ?? "");
  }
  const text = stringValue(value);
  if (!text) return undefined;
  const parts = text
    .split(",")
    .map(mapToken)
    .filter((entry): entry is string => Boolean(entry));
  return parts.length ? [...new Set(parts)].join(", ") : undefined;
}

function moduleLabel(
  source: UnknownRecord,
  outer: UnknownRecord,
  data: UnknownRecord,
): string | undefined {
  const direct = stringValue(
    source.moduleTitle,
    source.moduleName,
    record(source.module).name,
    record(source.module).title,
  );
  if (direct && direct !== "/") return direct;
  const path = source.modulePath ?? outer.modulePath ?? data.modulePath;
  if (Array.isArray(path)) {
    const names = path
      .map((entry) =>
        stringValue(record(entry).name, typeof entry === "string" ? entry : undefined),
      )
      .filter((entry): entry is string => Boolean(entry) && entry !== "/");
    if (names.length) return names.join(" / ");
  }
  const moduleId = stringValue(record(source.module).id, source.module);
  if (moduleId && moduleId !== "0") {
    const modules = record(outer.modules ?? data.modules);
    const mapped = Object.hasOwn(modules, moduleId) ? modules[moduleId] : undefined;
    if (typeof mapped === "string" && mapped.trim() && mapped.trim() !== "/") return mapped.trim();
  }
  return undefined;
}

function planLabel(
  source: UnknownRecord,
  outer: UnknownRecord,
  data: UnknownRecord,
): string | undefined {
  const direct = stringValue(
    source.planTitle,
    source.planName,
    record(source.plan).title,
    record(source.plan).name,
  );
  if (direct) return direct;
  const planId = stringValue(record(source.plan).id, source.plan);
  if (planId && planId !== "0") {
    const plans = record(outer.plans ?? data.plans);
    const mapped = Object.hasOwn(plans, planId) ? plans[planId] : undefined;
    if (typeof mapped === "string" && mapped.trim()) return mapped.trim();
    const obj = record(mapped);
    return stringValue(obj.title, obj.name);
  }
  return undefined;
}

function normalizeAttachments(value: unknown, baseUrl: URL): WorkItemAttachment[] | undefined {
  const entries = Array.isArray(value) ? value : Object.values(record(value));
  const attachments: WorkItemAttachment[] = [];
  const seen = new Set<number>();
  for (const entry of entries) {
    const file = record(entry);
    const id = numberValue(file.id);
    if (id === undefined || !Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    const rawName = stringValue(file.title, file.name);
    if (!rawName) continue;
    seen.add(id);
    const extension = stringValue(file.extension)?.replace(/^\./, "");
    const name =
      extension && !rawName.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
        ? `${rawName}.${extension}`
        : rawName;
    const size = numberValue(file.size);
    attachments.push({
      id,
      name,
      ...(extension ? { extension } : {}),
      ...(size !== undefined && size >= 0 ? { size } : {}),
      url: new URL(`file-download-${id}.html`, baseUrl).toString(),
    });
  }
  return attachments.length ? attachments : undefined;
}

function dateValue(value: unknown): string | undefined {
  const text = stringValue(value);
  return !text || text.startsWith("0000-00-00") ? undefined : text;
}

function extractImages(value: string): WorkItemImage[] {
  const images: WorkItemImage[] = [];
  for (const match of value.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const url = tag.match(/\bsrc=["']([^"']+)["']/i)?.[1];
    if (!url) continue;
    images.push({
      url: url.replace(/&amp;/gi, "&"),
      id: tag.match(/\bdata-id=["']([^"']+)["']/i)?.[1],
      alt: tag.match(/\balt=["']([^"']*)["']/i)?.[1]?.trim() || undefined,
    });
  }
  return images;
}

/** ZenTao's raw tinyint, 0/1 or "0"/"1" depending on PDO; anything else is unknown. */
export function confirmedValue(value: unknown): boolean | undefined {
  if (value === 1 || value === "1" || value === true) return true;
  if (value === 0 || value === "0" || value === false) return false;
  return undefined;
}

function availableActions(
  kind: WorkItemKind,
  status: string,
  confirmed?: boolean,
): WorkItemAction[] {
  const actions: WorkItemAction[] = ["comment"];
  if (kind === "task") {
    if (["wait", "draft"].includes(status)) actions.push("start", "finish");
    if (status === "doing") actions.push("pause", "finish", "logHours");
    if (["pause", "paused"].includes(status)) actions.push("resume", "finish", "logHours");
    if (status && !TASK_TERMINAL.has(status)) actions.push("assign");
  } else if (kind === "bug") {
    if (["active", "reopened"].includes(status)) actions.push("resolve");
    if (status === "resolved") actions.push("activate", "close");
    if (status === "closed") actions.push("activate");
    // Mirrors ZenTao's isClickable: the server does not enforce either rule on write.
    if (status === "active" && confirmed === false) actions.push("confirm");
    if (status && status !== "closed") actions.push("assign");
  }
  return actions;
}

export function canonicalUrl(baseUrl: URL, kind: WorkItemKind, id: number): string {
  return new URL(`${kind}-view-${id}.html`, baseUrl).toString();
}

export function normalizeUser(value: unknown, fallbackAccount: string): ZenTaoUser {
  const source = record(value);
  const data = record(source.data);
  const payload = Object.keys(data).length > 0 ? data : source;
  const user = record(payload.profile ?? payload.user);
  const effective = Object.keys(user).length > 0 ? user : payload;
  const account =
    stringValue(effective.account, effective.username, effective.name, fallbackAccount) ??
    fallbackAccount;
  return {
    id: numberValue(effective.id),
    account,
    displayName:
      stringValue(
        effective.realname,
        effective.realName,
        effective.nickname,
        effective.name,
        account,
      ) ?? account,
  };
}

export function normalizeSummary(
  value: unknown,
  kind: WorkItemKind,
  baseUrl: URL,
  users?: unknown,
): WorkItemSummary {
  const source = record(value);
  const assignee = record(source.assignedTo);
  const assignedAccount =
    typeof source.assignedTo === "string"
      ? source.assignedTo.trim() || undefined
      : stringValue(assignee.account);
  const names = record(users);
  const mappedName =
    assignedAccount && Object.hasOwn(names, assignedAccount) ? names[assignedAccount] : undefined;
  const id = numberValue(source.id) ?? 0;
  const status = stringValue(record(source.status).key, source.status) ?? "unknown";
  const stage = kind === "story" ? stringValue(record(source.stage).key, source.stage) : undefined;
  const category = record(source.type);
  const terminal = kind === "task" ? TASK_TERMINAL.has(status) : BUG_TERMINAL.has(status);
  return {
    id,
    kind,
    title: stringValue(source.name, source.title) ?? `${kind}#${id}`,
    status,
    statusLabel: workItemStatusLabel(
      kind,
      status,
      stringValue(source.statusName, source.statusLabel, record(source.status).name),
    ),
    stage,
    stageLabel: stage
      ? storyStageLabel(
          stage,
          stringValue(source.stageName, source.stageLabel, record(source.stage).name),
        )
      : undefined,
    isTerminal: terminal,
    assignedTo: stringValue(
      assignee.realname,
      assignee.realName,
      assignee.name,
      assignedAccount ? source.assignedToRealName : undefined,
      typeof mappedName === "string" ? mappedName : undefined,
      person(source.assignedTo),
    ),
    assignedAccount,
    startDate: dateValue(source.estStarted ?? source.startDate ?? source.begin),
    deadline: dateValue(source.deadline),
    priority: rankValue(source.pri, source.priority),
    ...(kind === "bug" ? { severity: rankValue(source.severity) } : {}),
    ...(kind === "bug" || kind === "task"
      ? {
          type: stringValue(category.key, category.value, source.type),
          typeLabel: stringValue(source.typeName, source.typeLabel, category.name, category.title),
        }
      : {}),
    ...(kind === "bug" ? { confirmed: confirmedValue(source.confirmed) } : {}),
    ...(kind === "task"
      ? {
          estimateHours: hoursValue(source.estimate),
          consumedHours: hoursValue(source.consumed),
          remainingHours: hoursValue(source.left, source.remaining),
        }
      : kind === "story"
        ? { estimateHours: hoursValue(source.estimate) }
        : {}),
    updatedAt: dateValue(source.lastEditedDate ?? source.editedDate ?? source.openedDate),
    projectId: numberValue(source.project),
    executionId: numberValue(source.execution),
    productId: numberValue(record(source.product).id, source.product),
    product: stringValue(record(source.product).name, source.productName, source.productTitle),
    canonicalUrl: canonicalUrl(baseUrl, kind, id),
  };
}

export function normalizeComments(
  value: unknown,
  includeActions = false,
  users?: unknown,
): WorkItemComment[] {
  if (!Array.isArray(value)) return [];
  const usersMap = record(users);
  const hasUsers = Object.keys(usersMap).length > 0;
  return value.map((item, index) => {
    const source = record(item);
    const rawComment = stringValue(source.comment);
    const actorRecord = record(source.actor);
    const actorAccount = stringValue(
      source.rawActor,
      actorRecord.account,
      typeof source.actor === "string" && hasUsers && source.actor.trim() in usersMap
        ? source.actor
        : undefined,
    );
    return {
      id: stringValue(source.id) ?? String(index),
      author: person(source.actor) ?? person(source.openedBy) ?? stringValue(source.account) ?? "",
      ...(actorAccount ? { actorAccount } : {}),
      content:
        stringValue(
          source.comment,
          source.content,
          source.desc,
          includeActions ? (source.actionName ?? source.action) : undefined,
        ) ?? "",
      ...(rawComment ? { hasComment: true, commentHtml: rawComment } : {}),
      createdAt: dateValue(source.date ?? source.createdAt),
    };
  });
}

function titledReference(id: number | undefined, title: string | undefined) {
  return id && Number.isSafeInteger(id) && id > 0 && title ? { id, title } : undefined;
}

export function normalizeDetail(value: unknown, kind: WorkItemKind, baseUrl: URL): WorkItemDetail {
  const outer = record(value);
  const data = record(outer.data);
  const nested = record(outer[kind]);
  const dataNested = record(data[kind]);
  const source =
    Object.keys(nested).length > 0
      ? nested
      : Object.keys(dataNested).length > 0
        ? dataNested
        : Object.keys(data).length > 0
          ? data
          : outer;
  const users = outer.users ?? data.users;
  const summary = normalizeSummary(source, kind, baseUrl, users);
  const storyId = numberValue(record(source.story).id, source.storyID, source.story);
  const storyTitle = stringValue(record(source.story).title, source.storyTitle, source.storyName);
  const comments = normalizeComments(
    Array.isArray(source.actions ?? outer.actions)
      ? (source.actions ?? outer.actions)
      : Object.values(record(source.actions ?? outer.actions)),
    kind === "story",
    users,
  );
  const builds = outer.builds ?? data.builds ?? source.builds;
  const attachments = normalizeAttachments(source.files ?? outer.files ?? data.files, baseUrl);
  const parentRecord = record(source.parent);
  const outerParent = record(outer.parentTask ?? data.parentTask ?? source.parentTask);
  const rawParentId = numberValue(parentRecord.id, outerParent.id, source.parent);
  const parentId =
    kind === "task" &&
    rawParentId !== undefined &&
    Number.isSafeInteger(rawParentId) &&
    rawParentId > 0 &&
    rawParentId !== summary.id
      ? rawParentId
      : undefined;
  const parentTitle = stringValue(
    parentRecord.name,
    parentRecord.title,
    outerParent.name,
    outerParent.title,
    source.parentName,
    source.parentTitle,
  );
  const childTasks =
    kind === "task"
      ? collectTasks(
          source.children ?? outer.children ?? data.children ?? source.childTasks,
          baseUrl,
          users,
        ).filter((item) => item.id !== summary.id)
      : [];
  return {
    ...summary,
    story: kind !== "story" ? titledReference(storyId, storyTitle) : undefined,
    task:
      kind === "bug"
        ? titledReference(
            numberValue(record(source.task).id, source.taskID, source.task),
            stringValue(record(source.task).name, record(source.task).title, source.taskName),
          )
        : undefined,
    ...(parentId
      ? { parentTask: { id: parentId, title: parentTitle ?? `任务 #${parentId}` } }
      : {}),
    ...(childTasks.length ? { childTasks } : {}),
    acceptance: kind === "story" ? stringValue(source.verify) : undefined,
    relatedTasks:
      kind === "story" ? collectTasks(source.tasks ?? outer.tasks, baseUrl, users) : undefined,
    description:
      stringValue(
        source.desc,
        source.description,
        source.steps,
        source.reproSteps,
        source.reproductionSteps,
        source.spec,
        source.content,
      ) ?? "",
    images: [
      ...extractImages(
        stringValue(
          source.desc,
          source.description,
          source.steps,
          source.reproSteps,
          source.reproductionSteps,
          source.spec,
          source.content,
        ) ?? "",
      ),
      ...(kind === "story" ? extractImages(stringValue(source.verify) ?? "") : []),
      ...comments.flatMap((comment) => extractImages(comment.content)),
    ],
    ...(attachments ? { attachments } : {}),
    project: stringValue(
      record(source.project).name,
      source.projectName,
      record(outer.project).name,
    ),
    execution: stringValue(
      record(source.execution).name,
      source.executionName,
      record(outer.execution).name,
      record(data.execution).name,
    ),
    product: stringValue(
      record(source.product).name,
      source.productName,
      record(outer.product).name,
    ),
    module: moduleLabel(source, outer, data),
    openedBy: person(source.openedBy, users),
    openedAt: dateValue(source.openedDate ?? source.openedAt),
    realStarted: kind === "task" ? dateValue(source.realStarted) : undefined,
    finishedBy: kind === "task" ? person(source.finishedBy, users) : undefined,
    finishedAt: kind === "task" ? dateValue(source.finishedDate) : undefined,
    estimateHours: hoursValue(source.estimate) ?? summary.estimateHours,
    consumedHours: hoursValue(source.consumed) ?? summary.consumedHours,
    remainingHours: hoursValue(source.left, source.remaining) ?? summary.remainingHours,
    openedBuild: kind === "bug" ? buildLabel(source.openedBuild, builds) : undefined,
    resolution: stringValue(record(source.resolution).key, source.resolution),
    resolvedBuild: kind === "bug" ? buildLabel(source.resolvedBuild, builds) : undefined,
    resolvedBy: person(source.resolvedBy, users),
    resolvedAt: dateValue(source.resolvedDate),
    activatedCount: kind === "bug" ? positiveCount(source.activatedCount) : undefined,
    plan: kind === "story" ? planLabel(source, outer, data) : undefined,
    source: kind === "story" ? stringValue(record(source.source).key, source.source) : undefined,
    comments,
    availableActions: availableActions(kind, summary.status, confirmedValue(source.confirmed)),
  };
}

/**
 * Reads the records returned by the work-hour form: modern ZenTao answers
 * `efforts` (an id-keyed map or an array), legacy answers `estimates`.
 */
export function normalizeEfforts(value: unknown): TaskEffort[] {
  const source = record(value);
  const raw = source.efforts ?? source.estimates ?? [];
  const entries = Array.isArray(raw) ? raw : Object.values(record(raw));
  return entries.flatMap((entry): TaskEffort[] => {
    const effort = record(entry);
    const id = numberValue(effort.id);
    const consumed = numberValue(effort.consumed);
    const left = numberValue(effort.left);
    if (id === undefined || consumed === undefined || left === undefined) return [];
    return [
      {
        id,
        date: dateValue(effort.date ?? effort.dates),
        consumed,
        left,
        work: stringValue(effort.work),
        account: person(effort.account),
      },
    ];
  });
}

export function extractList(value: unknown, kind: WorkItemKind): unknown[] {
  if (Array.isArray(value)) return value;
  const source = record(value);
  const key = kind === "story" ? "stories" : kind === "task" ? "tasks" : "bugs";
  for (const candidate of [source[key], source.data, source.items]) {
    if (Array.isArray(candidate)) return candidate;
    const items = record(candidate)[key];
    if (Array.isArray(items)) return items;
  }
  if (source[key] && typeof source[key] === "object") return Object.values(record(source[key]));
  return [];
}

function collectTasks(value: unknown, baseUrl: URL, users?: unknown): WorkItemSummary[] {
  const tasks: WorkItemSummary[] = [];
  const seen = new Set<number>();
  const visit = (entry: unknown): void => {
    const item = record(entry);
    const id = Number(item.id);
    if (id > 0 && (item.name || item.title)) {
      if (!seen.has(id)) {
        seen.add(id);
        tasks.push(normalizeSummary(item, "task", baseUrl, users));
      }
    } else if (entry && typeof entry === "object") {
      for (const child of Object.values(entry)) visit(child);
    }
  };
  visit(value);
  return tasks;
}

export function decodeLegacyResponse(value: unknown): unknown {
  const source = record(value);
  if (typeof source.data !== "string") return value;
  try {
    return JSON.parse(source.data) as unknown;
  } catch {
    return value;
  }
}
