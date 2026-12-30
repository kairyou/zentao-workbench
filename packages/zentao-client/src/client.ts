import { randomUUID } from "node:crypto";
import {
  describeNonZenTaoBody,
  getSafeRemoteMessage,
  maskSecrets,
  readablePageText,
  redactSecrets,
  ZenTaoError,
  ZenTaoResponseSizeError,
} from "./errors.js";
import {
  confirmedValue,
  decodeLegacyResponse,
  extractList,
  normalizeDetail,
  normalizeEfforts,
  normalizeSummary,
  normalizeUser,
} from "./normalize.js";
import { bufferResponse, NodeZenTaoTransport } from "./transport.js";
import type {
  ApiVersion,
  BrowseProject,
  BugTransitionInput,
  DeptRef,
  ExecutionRef,
  ProductRef,
  ProgramRef,
  ProgramTeam,
  ProjectRef,
  SerializedCapabilityCache,
  TaskEffort,
  TaskEffortInput,
  TaskTransitionInput,
  TeamProjectRef,
  WorkHistoryScope,
  WorkItemDetail,
  WorkItemKind,
  WorkItemPage,
  WorkItemSummary,
  WorkRelation,
  ZenTaoBuildOption,
  ZenTaoCapabilities,
  ZenTaoClientOptions,
  ZenTaoConnection,
  ZenTaoFile,
  ZenTaoMember,
  ZenTaoRequest,
  ZenTaoResponse,
  ZenTaoStreamResponse,
  ZenTaoUser,
  ZenTaoWriteResult,
} from "./types.js";
import { normalizeBaseUrl, resolveEndpoint } from "./url.js";

const ROUTES = {
  v2: {
    login: "api.php/v2/users/login",
    taskDetail: "api.php/v2/tasks/{id}",
    bugDetail: "api.php/v2/bugs/{id}",
  },
  v1: {
    login: "api.php/v1/tokens",
    taskDetail: "api.php/v1/tasks/{id}",
    bugDetail: "api.php/v1/bugs/{id}",
  },
} as const;

const USER_LIST_PAGE_SIZES = [100, 50, 25, 10, 5, 1] as const;
type UserWorkItems = { items: WorkItemSummary[]; complete: boolean };
type UserListPlan = { sizeIndex: number; allowLargeListJson?: true };

export function normalizeImageMime(value: string | undefined): string | undefined {
  const mime = value?.split(";")[0]?.trim().toLowerCase();
  if (!mime) return undefined;
  if (mime === "image/jpg" || mime === "image/pjpeg") return "image/jpeg";
  if (mime === "image/x-png") return "image/png";
  if (mime === "image/x-ms-bmp") return "image/bmp";
  return mime;
}

export function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  )
    return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  return undefined;
}

async function* replayStream(
  prefix: readonly Uint8Array[],
  iterator: AsyncIterator<Uint8Array>,
  close: () => void,
): AsyncIterable<Uint8Array> {
  try {
    for (const chunk of prefix) yield chunk;
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      yield next.value;
    }
  } finally {
    close();
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The relations a user-related list unions, in precedence order. Assignment
 * comes first; the rest are history that changes far less often.
 * See docs/research/zentao-user-related-work.md.
 */
export const RELATED_SCOPES: Readonly<Record<WorkItemKind, readonly WorkRelation[]>> = {
  task: ["assignedTo", "openedBy", "finishedBy", "closedBy", "canceledBy"],
  bug: ["assignedTo", "openedBy", "resolvedBy", "closedBy"],
  story: ["assignedTo", "openedBy", "reviewedBy", "closedBy"],
};

/**
 * A write after this long without a successful authenticated response first
 * checks the session, so an ended one signs in again quietly instead of
 * refusing the submit. Servers end idle sessions (PHP default 24 minutes).
 */
const WRITE_SESSION_CHECK_MS = 5 * 60_000;

/** Login errors that mean "try another API version", not "the user is wrong". */
function isLoginProbeFailure(error: unknown): error is ZenTaoError {
  return (
    error instanceof ZenTaoError &&
    (error.code === "unsupported_version" || error.code === "login_probe_error")
  );
}

interface RequestOptions {
  method?: "GET" | "POST";
  timeoutMs?: number;
  fileDownload?: true;
  allowLargeJson?: true;
  streamWorkItemList?: WorkItemKind;
  body?: unknown;
  authenticated?: boolean;
  allowRefresh?: boolean;
  form?: Record<string, string | number | undefined>;
  multipart?: { body: Uint8Array; contentType: string };
}

/**
 * ZenTao classic action endpoints may answer with an HTML preamble followed
 * by the actual JSON payload (`<html>...<script>...</script></head></html>\n{json}`).
 * Locate the first JSON object/array start after the last closing HTML tag
 * and retry parsing from there (same scenario as agent-tools zentao-cli).
 */
export function unwrapHtmlWrappedJson(body: string): string {
  if (!/[<{]/.test(body) || !body.includes("<")) return body;
  const anchors = [
    body.lastIndexOf("</script>"),
    body.lastIndexOf("</html>"),
    body.lastIndexOf("</head>"),
  ].filter((index) => index >= 0);
  const tail = anchors.length > 0 ? body.slice(Math.max(...anchors)) : body;
  const start = tail.search(/[{[]/);
  return start >= 0 ? tail.slice(start).trim() : body;
}

function truncateBody(body: string, max = 300): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}...` : collapsed;
}

// Strict consumers must not mistake an unsupported list shape or a partial page for a full scope.
/** Rows per page of the assignee task search, shrinking if an oversized page still exceeds limits. */
const ASSIGNED_TASK_PAGE_SIZES = [200, 100, 50, 20, 10, 1] as const;
const STRICT_SCOPED_PAGE_SIZES = [1000, 200, 100, 50, 20, 10, 1] as const;

function isShrinkableSizeError(error: unknown): error is ZenTaoResponseSizeError {
  return (
    error instanceof ZenTaoResponseSizeError &&
    error.status !== undefined &&
    error.status >= 200 &&
    error.status < 300 &&
    error.bodyShape !== "html"
  );
}

/** Requested accounts by lowercase, so a differently cased stored assignee still matches. */
function accountLookup(accounts: readonly string[]): Map<string, string> {
  return new Map(accounts.map((account) => [account.toLowerCase(), account]));
}

function scopedContainer(value: unknown, keys: readonly string[]): UnknownRecord {
  if (isRecord(value)) {
    if (keys.some((key) => value[key] && typeof value[key] === "object")) return value;
    if (isRecord(value.data)) return scopedContainer(value.data, keys);
  }
  throw new ZenTaoError("response_error", "禅道列表结构不完整, 已阻止摘要发送");
}

function isFailureResponse(value: unknown): boolean {
  return (
    isRecord(value) &&
    [value.result, value.status].some(
      (entry) =>
        typeof entry === "string" && ["fail", "failed", "error"].includes(entry.toLowerCase()),
    )
  );
}

/** Classic routes can append a second JSON envelope to redirect after an error. */
function legacyFailureBeforeRedirect(body: string): unknown {
  const source = body.trim();
  if (!source.startsWith("{")) return undefined;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{") depth++;
    else if (character === "}" && --depth === 0) {
      try {
        const first: unknown = JSON.parse(source.slice(0, index + 1));
        const second: unknown = JSON.parse(source.slice(index + 1));
        if (
          !isRecord(first) ||
          first.status !== "success" ||
          typeof first.data !== "string" ||
          !isRecord(second) ||
          second.status !== "success" ||
          typeof second.data !== "string"
        )
          return undefined;
        const redirect = decodeLegacyResponse(second);
        // Recover only an explicit failure. Concatenated successes stay invalid, including writes.
        if (
          isFailureResponse(decodeLegacyResponse(first)) &&
          isRecord(redirect) &&
          typeof redirect.locate === "string"
        )
          return first;
      } catch {
        // Malformed or additional payloads must still fail normal JSON validation.
      }
      return undefined;
    }
  }
  return undefined;
}

function parseJson(
  response: ZenTaoResponse,
  path?: string,
  secrets: readonly (string | undefined)[] = [],
): unknown {
  if (!response.body.trim()) return {};
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    const unwrapped = unwrapHtmlWrappedJson(response.body);
    if (unwrapped !== response.body) {
      try {
        return JSON.parse(unwrapped) as unknown;
      } catch {
        // 剥掉 HTML 包装后仍无效, 走下方统一报错.
      }
    }
    const failure =
      legacyFailureBeforeRedirect(response.body) ??
      (unwrapped !== response.body ? legacyFailureBeforeRedirect(unwrapped) : undefined);
    if (failure !== undefined) return failure;
    const hint = describeNonZenTaoBody(response.body, response.headers);
    const contentType = response.headers["content-type"];
    const contentTypeText = Array.isArray(contentType) ? contentType[0] : contentType;
    const activeSecrets = secrets.filter((item): item is string => Boolean(item));
    const sanitized = maskSecrets(response.body, activeSecrets);
    const bodyPreview = truncateBody(sanitized);
    // The page text comes before the raw excerpt, so a caller that drops the raw part keeps it.
    const page = readablePageText(sanitized, 200, activeSecrets);
    const detail = redactSecrets(
      `禅道响应无法解析为 JSON (HTTP ${response.status}${contentTypeText ? `, ${contentTypeText}` : ""})${path ? `, 接口 ${path.split("?")[0]}` : ""}${page ? `, 页面内容: ${page}` : ""}, 前 300 字符: ${bodyPreview}`,
      activeSecrets,
    );
    throw new ZenTaoError("response_error", hint ? `${hint} [${detail}]` : detail, {
      status: response.status,
      // Keep SyntaxError classification for diagnostics without echoing raw body fragments.
      cause: new SyntaxError("Invalid JSON response"),
      body: sanitized.slice(0, 20_000),
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Legacy JSON routes answer a request without a live session with
 * `js::locate` to user-login: HTTP 200 and `{"status":"success","data":"{\"locate\":...}"}`.
 * See docs/research/zentao-session-expiry.md.
 */
function isLoginRedirect(response: ZenTaoResponse): boolean {
  if (response.status < 200 || response.status >= 300 || response.body.length > 4096) return false;
  if (!/locate/.test(response.body)) return false;
  let value: unknown;
  try {
    value = decodeLegacyResponse(JSON.parse(response.body));
  } catch {
    return false;
  }
  return (
    isRecord(value) &&
    typeof value.locate === "string" &&
    /user-login|[?&]m=user&f=login/i.test(value.locate)
  );
}

/**
 * A legacy route the account has no privilege for answers HTTP 200 with a locate
 * to user-deny (`user-deny-<module>-<method>...` or `?m=user&f=deny&module=..&method=..`),
 * as JSON in the json view or a script redirect on a page. Returns the privilege it names.
 */
function deniedPrivilege(
  response: ZenTaoResponse,
): { module?: string; method?: string } | undefined {
  if (response.body.length > 4096 || !/deny/i.test(response.body)) return undefined;
  let locate: string | undefined;
  try {
    const value = decodeLegacyResponse(JSON.parse(response.body));
    if (isRecord(value) && typeof value.locate === "string") locate = value.locate;
  } catch {
    locate = /location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i.exec(response.body)?.[1];
  }
  if (!locate) return undefined;
  const path = /user-deny-([a-z0-9]+)-([a-z0-9]+)/i.exec(locate);
  if (path) return { module: path[1], method: path[2] };
  if (!/[?&]m=user&f=deny\b/i.test(locate)) return undefined;
  const query = new URLSearchParams(locate.slice(locate.indexOf("?") + 1));
  const name = (key: string) => query.get(key)?.replace(/[^a-z0-9]/gi, "") || undefined;
  return { module: name("module"), method: name("method") };
}

type UnknownRecord = Record<string, unknown>;

function valueAsNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * 在响应里按若干顶层键 (或它们嵌在 data 下) 收集记录列表.
 * ZenTao 同一类数据可能是数组, 也可能是 id->记录 的 map.
 */
function collectRecords(value: unknown, keys: readonly string[]): UnknownRecord[] {
  if (!isRecord(value)) return [];
  const take = (candidate: unknown): UnknownRecord[] | undefined => {
    if (Array.isArray(candidate)) return candidate.filter(isRecord);
    if (isRecord(candidate)) {
      const entries = Object.values(candidate).filter(isRecord);
      if (entries.length > 0) return entries;
    }
    return undefined;
  };
  for (const key of keys) {
    const found = take(value[key]);
    if (found) return found;
    if (isRecord(value.data)) {
      const nested = take(value.data[key]);
      if (nested) return nested;
    }
  }
  return [];
}

/** 收集一个 id->名字/记录 map 的数字键 (用于执行下拉 id 列表). */
function collectNumberKeys(value: unknown, key: string): number[] {
  const container = isRecord(value) ? value[key] : undefined;
  if (!isRecord(container)) return [];
  const ids: number[] = [];
  for (const candidate of Object.keys(container)) {
    const parsed = Number(candidate);
    if (Number.isFinite(parsed)) ids.push(parsed);
  }
  return ids;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

function deptUsers(value: unknown): Array<{ account: string; realname?: string }> {
  const rows: Array<{ account: string; realname?: string }> = [];
  for (const record of collectRecords(value, ["users"])) {
    const account = asString(record.account);
    if (!account) continue;
    rows.push({ account, realname: asString(record.realname) });
  }
  return rows;
}

/**
 * Parses ZenTao's deptTree HTML: nested <ul><li> where each node is
 * <a href="...-<id>.json" id="dept<id>">名称</a>. Nesting depth gives the
 * parent: a node's parent is the closest preceding less-indented open node.
 */
export function parseDeptTree(html: string): DeptRef[] {
  const depts: DeptRef[] = [];
  // Stack of [indent(open <ul> depth), deptId]; root open <ul> is depth 0.
  const stack: Array<[number, number]> = [];
  // Links carry the id as id='dept12', or only in the href (company-browse-inside-12).
  const tag =
    /<(\/?)ul\b[^>]*>|<a\b(?=[^>]*?(?:\bid=['"]dept(\d+)['"]|\bhref=['"][^'"]*company-browse-[a-z]+-(\d+)\b))[^>]*>([\s\S]*?)<\/a>/gi;
  let depth = 0;
  for (;;) {
    const match = tag.exec(html);
    if (!match) break;
    if (match[1]) {
      depth -= 1; // </ul>
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (!top || top[0] <= depth) break;
        stack.pop();
      }
      continue;
    }
    const rawId = match[2] ?? match[3];
    if (rawId === undefined) {
      depth += 1; // <ul>
      continue;
    }
    const id = Number(rawId);
    const name = (match[4] ?? "").replace(/<[^>]*>/g, "").trim();
    if (!Number.isSafeInteger(id) || id <= 0 || !name) continue;
    const parent = stack.length > 0 ? (stack[stack.length - 1] as [number, number])[1] : 0;
    depts.push({ id, name, parentId: parent });
    // A following <ul> (deeper nesting) will make this the parent.
    stack.push([depth + 1, id]);
  }
  return depts;
}

/** Department trees given as data (newer ZenTao UIs): nodes with id, name and nested items. */
function walkDeptNodes(tree: unknown): DeptRef[] {
  const depts: DeptRef[] = [];
  const seen = new Set<number>();
  const visit = (node: unknown, parentId: number) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parentId);
      return;
    }
    if (!isRecord(node)) return;
    const id = valueAsNumber(node.id);
    const name = asString(node.name) ?? asString(node.title) ?? asString(node.text);
    let parent = parentId;
    if (id !== undefined && Number.isSafeInteger(id) && id > 0 && name && !seen.has(id)) {
      seen.add(id);
      const declared = valueAsNumber(node.parent);
      depts.push({
        id,
        name,
        parentId: declared !== undefined && declared >= 0 ? declared : parentId,
      });
      parent = id;
    }
    for (const key of ["children", "items", "nodes"]) if (node[key]) visit(node[key], parent);
    // A map keyed by id ({"12": {...}}) carries the nodes as its values.
    if (id === undefined)
      for (const child of Object.values(node)) if (isRecord(child)) visit(child, parentId);
  };
  visit(tree, 0);
  return depts;
}

/** "YYYY-MM-DD HH:mm:ss" naming a real calendar day. */
function isDateTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value) &&
    Number.isFinite(Date.parse(value.replace(" ", "T"))) &&
    new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === value.slice(0, 10)
  );
}

function localDateTime(): string {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60_000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 19).replace("T", " ");
}

function localDate(): string {
  return localDateTime().slice(0, 10);
}

// Work-hour form routes, newest first. The legacy record form differs in
// field names; the edit form posts the same flat fields on both routes.
const EFFORT_ROUTES = [
  { template: "task-recordWorkhour-{id}.json", legacy: false },
  { template: "task-recordEstimate-{id}.json", legacy: true },
] as const;
const EFFORT_EDIT_ROUTES = [
  { template: "task-editEffort-{id}.json", legacy: false },
  { template: "task-editEstimate-{id}.json", legacy: true },
] as const;

// ZenTao 20.0 renamed bug::confirmBug to bug::confirm without an alias.
const BUG_CONFIRM_ROUTES = [
  { template: "bug-confirm-{id}.json", legacy: false },
  { template: "bug-confirmBug-{id}.json", legacy: true },
] as const;
const BUG_ASSIGN_ROUTES = [{ template: "bug-assignTo-{id}.json", legacy: false }] as const;
const BUG_RESOLVE_ROUTES = [{ template: "bug-resolve-{id}.json", legacy: false }] as const;
const TASK_ASSIGN_ROUTES = [{ template: "task-assignTo-{id}.json", legacy: false }] as const;
const TASK_ASSIGN_FORBIDDEN = new Set(["done", "closed", "cancel", "canceled"]);

/** The form's raw `zt_bug` row; confirm and assign must echo it back. */
function bugFormRecord(value: unknown, id: number): Record<string, unknown> {
  const bug = isRecord(value) && isRecord(value.bug) ? value.bug : undefined;
  if (!bug || valueAsNumber(bug.id) !== id)
    throw new ZenTaoError("response_error", "禅道未返回该 Bug 的当前信息");
  return bug;
}

/** Raw text columns; mailto may come back as an array on some versions. */
function rawText(value: unknown): string {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string").join(",");
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

interface RouteCandidate {
  readonly template: string;
  readonly legacy: boolean;
}

function isValidDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return (
    date.getFullYear() === Number(match[1]) &&
    date.getMonth() === Number(match[2]) - 1 &&
    date.getDate() === Number(match[3])
  );
}

function isPositiveHours(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function tokenFrom(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.token === "string") return value.token;
  if (isRecord(value.data) && typeof value.data.token === "string") return value.data.token;
  return undefined;
}

function isUnsupportedRoute(response: ZenTaoResponse, value: unknown): boolean {
  if (response.status === 404 || response.status === 405) return true;
  if (!isRecord(value)) return false;
  const text = [value.message, value.error, value.reason]
    .filter((item): item is string => typeof item === "string")
    .join(" ")
    .toLowerCase();
  return (
    response.status < 500 &&
    /(route|api|接口|页面).*(not found|不存在|unsupported|未找到)/i.test(text)
  );
}

export class ZenTaoClient {
  readonly #baseUrl: URL;
  readonly #account: string;
  readonly #password: string;
  readonly #timeoutMs: number;
  readonly #tlsMode;
  readonly #transport;
  readonly #routes = new Map<string, string>();
  #apiVersion?: ApiVersion;
  #token?: string;
  /** When an authenticated request last succeeded, proving the session was alive. */
  #sessionOkAt = 0;
  readonly #onToken?: (token: string) => void;
  #uploadSessions = new Map<string, string>();
  #refreshing?: Promise<void>;
  #user?: ZenTaoUser;
  readonly #userNames = new Map<string, string>();
  #bugTypes?: { expiresAt: number; labels: Promise<Map<string, string>> };
  #userRequest?: Promise<ZenTaoUser>;
  readonly #userListSignatures = new Map<WorkItemKind, Promise<"legacy" | "ordered">>();
  readonly #userListPlans = new Map<string, UserListPlan>();
  readonly #browserListPlans = new Map<string, UserListPlan>();
  readonly #strictListSizeIndex = new Map<string, number>();
  #assignedTaskPageIndex = 0;
  #assignedTaskSearch?: Promise<boolean>;
  #assignedTaskSearchExpires = 0;

  constructor(options: ZenTaoClientOptions) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#account = options.account.trim();
    this.#password = options.password;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#tlsMode = options.tlsMode ?? "auto";
    this.#transport = options.transport ?? new NodeZenTaoTransport();
    if (!this.#account || !this.#password)
      throw new ZenTaoError("config_error", "请输入禅道用户名和密码");
    if (this.#timeoutMs <= 0) throw new ZenTaoError("config_error", "请求超时时间必须大于 0");

    const cache = options.capabilityCache;
    if (cache?.version === 1 && cache.baseUrl === this.#baseUrl.toString()) {
      this.#apiVersion = cache.apiVersion;
      for (const [key, value] of Object.entries(cache.routes)) {
        if (
          (key === "taskDetail" || key === "bugDetail") &&
          value !== ROUTES.v1[key] &&
          value !== ROUTES.v2[key]
        )
          continue;
        if (key !== "taskList" && key !== "bugList") this.#routes.set(key, value);
      }
    }
    if (this.#apiVersion && options.token) this.#token = options.token;
    this.#onToken = options.onToken;
  }

  /**
   * Switches to a Token another client of the same account just signed in
   * with. An upload bound to the old Token then fails its write guard instead
   * of continuing on a different session.
   */
  adoptToken(token: string): void {
    if (token && !this.#refreshing && this.#apiVersion) this.#token = token;
  }

  get baseUrl(): string {
    return this.#baseUrl.toString();
  }

  async connect(): Promise<ZenTaoConnection> {
    // A given Token is checked by the profile read below; a rejected one signs in again there.
    await this.#ensureAuthenticated();
    this.#user = undefined;
    this.#userNames.clear();
    this.#bugTypes = undefined;
    this.#userListSignatures.clear();
    this.#userListPlans.clear();
    this.#browserListPlans.clear();
    this.#strictListSizeIndex.clear();
    this.#assignedTaskPageIndex = 0;
    return { user: await this.#currentUser(), capabilities: this.capabilities() };
  }

  capabilities(): ZenTaoCapabilities {
    if (!this.#apiVersion) throw new ZenTaoError("unsupported_version", "尚未完成禅道接口探测");
    return { apiVersion: this.#apiVersion, routes: Object.fromEntries(this.#routes) };
  }

  /** Resolve account-only rows using names already returned by this connection. */
  assigneeDisplayName(
    item: Pick<WorkItemSummary, "assignedTo" | "assignedAccount">,
  ): string | undefined {
    if (item.assignedTo && item.assignedTo !== item.assignedAccount) return item.assignedTo;
    return this.#userNames.get(item.assignedAccount ?? "") ?? item.assignedTo;
  }

  #rememberUserNames(value: unknown): void {
    if (!isRecord(value)) return;
    if (isRecord(value.users) && !Array.isArray(value.users)) {
      for (const [account, name] of Object.entries(value.users)) {
        if (
          account.trim() &&
          typeof name === "string" &&
          name.trim() &&
          name.trim() !== account.trim()
        )
          this.#userNames.set(account.trim(), name.trim());
      }
    }
    for (const candidate of [value.user, value.profile, value]) {
      if (!isRecord(candidate)) continue;
      const account = asString(candidate.account);
      const name = asString(candidate.realname) ?? asString(candidate.realName);
      if (account && name && account !== name) this.#userNames.set(account, name);
    }
  }

  serializeCapabilityCache(): SerializedCapabilityCache {
    const capabilities = this.capabilities();
    return {
      version: 1,
      baseUrl: this.#baseUrl.toString(),
      apiVersion: capabilities.apiVersion,
      routes: capabilities.routes,
    };
  }

  async listTasks(): Promise<WorkItemSummary[]> {
    return this.listWorkItems("task");
  }

  async listBugs(): Promise<WorkItemSummary[]> {
    return this.listWorkItems("bug");
  }

  async listMembers(): Promise<ZenTaoMember[]> {
    await this.#ensureAuthenticated();
    const rows = await this.#scopedPages(
      async (page) => {
        let value: unknown;
        try {
          // full=1 is required for numeric IDs on newer servers; older releases ignore it.
          value = decodeLegacyResponse(
            await this.#requestJson(
              `api.php/v1/users?full=1&browse=inside&type=bydept&order=id_asc&limit=100&page=${page}`,
            ),
          );
        } catch (error) {
          if (
            error instanceof ZenTaoError &&
            (error.code === "permission_error" || /no company-browse priv/i.test(error.message))
          )
            throw new ZenTaoError(
              "permission_error",
              "当前账号没有查看成员目录的权限 (company-browse)",
            );
          throw error;
        }
        const container = scopedContainer(value, ["users"]);
        const total = valueAsNumber(container.total);
        const size = valueAsNumber(container.limit);
        return {
          users: container.users,
          pager: {
            recTotal: total,
            recPerPage: size,
            pageID: valueAsNumber(container.page),
            pageTotal:
              total !== undefined && size && size > 0 ? Math.ceil(total / size) : undefined,
          },
        };
      },
      ["users"],
    );
    const members = rows.flatMap((row) => {
      const id = valueAsNumber(row.id);
      const account = asString(row.account);
      // Pagination validates IDs and completeness before filtering unselectable records.
      // A blank account must not hide the rest of the organization directory.
      if (!id || !Number.isSafeInteger(id) || id < 1 || !account?.trim()) return [];
      return [{ id, account, displayName: asString(row.realname)?.trim() || account }];
    });
    if (rows.length && !members.length)
      throw new ZenTaoError("response_error", "成员目录未包含有效的 ID 和 account 字段");
    return members;
  }

  /** Assigned work for the authenticated user or an explicitly selected member. */
  async listWorkItems(
    kind: WorkItemKind,
    memberId?: number,
    relation: WorkRelation | "related" = "assignedTo",
  ): Promise<WorkItemSummary[]> {
    const allowed = RELATED_SCOPES;
    if (!allowed[kind] || (relation !== "related" && !allowed[kind].includes(relation)))
      throw new ZenTaoError("validation_error", "Invalid user work relation");
    if (relation === "related") {
      if (memberId !== undefined) this.#validateId(memberId);
      await this.#ensureAuthenticated();
      const userId = memberId ?? (await this.#currentUserId());
      const result = new Map<number, WorkItemSummary>();
      // Bound concurrent requests and preserve deterministic relation precedence.
      for (const scope of allowed[kind]) {
        for (const item of await this.listWorkItems(kind, userId, scope)) {
          const existing = result.get(item.id);
          if (existing) existing.relations?.push(scope);
          else result.set(item.id, { ...item, relations: [scope] });
        }
      }
      return [...result.values()].sort((a, b) => b.id - a.id);
    }
    if (memberId !== undefined) this.#validateId(memberId);
    if (!["task", "bug", "story"].includes(kind))
      throw new ZenTaoError("validation_error", "不支持的工作项类型");
    await this.#ensureAuthenticated();
    const userId = memberId ?? (await this.#currentUserId());
    return (await this.#readUserWorkItems(userId, kind, relation)).items;
  }

  async #readUserWorkItems(
    userId: number,
    kind: WorkItemKind,
    relation: WorkRelation,
    maxItems = Infinity,
  ): Promise<UserWorkItems> {
    await this.#userListSignature(userId, kind);
    const deadline = Date.now() + 60_000;
    const key = `${kind}:${userId}:${relation}`;
    let plan: UserListPlan = this.#userListPlans.get(key) ?? { sizeIndex: 0 };
    for (;;) {
      const pageSize = USER_LIST_PAGE_SIZES[plan.sizeIndex];
      if (pageSize === undefined) throw new RangeError("Invalid user list page size");
      try {
        const result = await this.#collectUserWorkItems(userId, kind, relation, {
          pageSize,
          deadline,
          maxItems,
          allowLargeListJson: plan.allowLargeListJson,
        });
        if (plan.sizeIndex || plan.allowLargeListJson) {
          this.#userListPlans.delete(key);
          this.#userListPlans.set(key, plan);
          const oldest = this.#userListPlans.keys().next().value;
          if (this.#userListPlans.size > 64 && oldest !== undefined)
            this.#userListPlans.delete(oldest);
        }
        return result;
      } catch (error) {
        if (
          !(error instanceof ZenTaoResponseSizeError) ||
          error.status === undefined ||
          error.status < 200 ||
          error.status >= 300 ||
          error.bodyShape === "html"
        )
          throw error;
        // Page numbers use the requested size as an offset. Start a fresh result at page 1.
        if (pageSize !== 1) plan = { ...plan, sizeIndex: plan.sizeIndex + 1 };
        else if (kind !== "bug" && !plan.allowLargeListJson && error.bodyShape === "json") {
          // Each page can contain a large fixed dictionary. Resume with a normal page size.
          plan = { sizeIndex: 0, allowLargeListJson: true };
        } else throw error;
      }
    }
  }

  async #collectUserWorkItems(
    userId: number,
    kind: WorkItemKind,
    relation: WorkRelation,
    {
      pageSize,
      deadline,
      maxItems,
      allowLargeListJson,
    }: { pageSize: number; deadline: number; maxItems: number; allowLargeListJson?: true },
  ): Promise<UserWorkItems> {
    const result = new Map<number, WorkItemSummary>();
    let total: number | undefined;
    let effectiveSize: number | undefined;
    for (let page = 1; page <= 1000; page++) {
      if (Date.now() >= deadline) throw new ZenTaoError("timeout", "工作项分页超过时间上限");
      const next = await this.#userWorkItemPage(userId, kind, relation, page, {
        pageSize,
        allowLargeListJson,
      });
      if (total !== undefined && total !== next.total)
        throw new ZenTaoError("response_error", "工作项在分页期间发生变化, 请刷新重试");
      if (effectiveSize !== undefined && effectiveSize !== next.pageSize)
        throw new ZenTaoError("response_error", "工作项分页不完整, 请刷新后重试");
      total = next.total;
      effectiveSize = next.pageSize;
      for (const item of next.items) {
        if (result.has(item.id))
          throw new ZenTaoError("response_error", "工作项分页重复, 请刷新重试");
        result.set(item.id, item);
      }
      if (!next.hasMore && result.size !== next.total)
        throw new ZenTaoError("response_error", "工作项分页不完整, 请刷新重试");
      if (!next.hasMore || result.size >= maxItems)
        return {
          items:
            result.size > maxItems ? [...result.values()].slice(0, maxItems) : [...result.values()],
          complete: !next.hasMore && result.size <= maxItems,
        };
    }
    throw new ZenTaoError("response_error", "工作项超过分页上限");
  }

  /**
   * The newest 100 items of one relation, for history relations that
   * grow without bound. Needs a server that orders user lists newest first;
   * otherwise the first page need not hold the newest items, so the relation
   * is read completely. `complete` says whether nothing was left out.
   */
  async recentWorkItems(
    kind: WorkItemKind,
    memberId: number | undefined,
    relation: WorkRelation,
  ): Promise<{ items: WorkItemSummary[]; complete: boolean }> {
    if (!RELATED_SCOPES[kind]?.includes(relation))
      throw new ZenTaoError("validation_error", "Invalid user work relation");
    if (memberId !== undefined) this.#validateId(memberId);
    await this.#ensureAuthenticated();
    const userId = memberId ?? (await this.#currentUserId());
    if ((await this.#userListSignature(userId, kind)) !== "ordered")
      return { items: await this.listWorkItems(kind, userId, relation), complete: true };
    return this.#readUserWorkItems(userId, kind, relation, USER_LIST_PAGE_SIZES[0]);
  }

  /** Contributions by the target user, independent of the item's current assignee. */
  async listWorkHistory(
    kind: "task" | "bug",
    scope: WorkHistoryScope,
    page = 1,
    memberId?: number,
  ): Promise<WorkItemPage> {
    const scopes =
      kind === "task"
        ? ["finishedBy", "closedBy", "canceledBy"]
        : kind === "bug"
          ? ["resolvedBy", "closedBy"]
          : [];
    if (!scopes.includes(scope) || !Number.isSafeInteger(page) || page < 1 || page > 1000)
      throw new ZenTaoError("validation_error", "无效的历史查询条件");
    if (memberId !== undefined) this.#validateId(memberId);
    await this.#ensureAuthenticated();
    const userId = memberId ?? (await this.#currentUserId());
    const { items, total, hasMore } = await this.#userWorkItemPage(userId, kind, scope, page, {
      dateField: scope.replace(/By$/, "Date"),
    });
    return { items, total, hasMore, page };
  }

  async #userListSignature(userId: number, kind: WorkItemKind): Promise<"legacy" | "ordered"> {
    // Bug positions are identical in the inspected old/new controllers.
    if (kind === "bug") return "ordered";
    let signature = this.#userListSignatures.get(kind);
    if (!signature) {
      signature = (async () => {
        // Defaults are safe across signatures; never probe with shifted positional arguments.
        const value = decodeLegacyResponse(await this.#requestJson(`user-${kind}-${userId}.json`));
        const container = scopedContainer(value, [kind === "story" ? "stories" : "tasks"]);
        if (asString(container.orderBy) && (kind !== "story" || container.storyType === "story"))
          return "ordered" as const;
        if (
          container.type === "assignedTo" &&
          container.orderBy === undefined &&
          container.storyType === undefined
        )
          return "legacy" as const;
        throw new ZenTaoError("unsupported_version", "无法识别禅道用户列表参数, 请检查服务器版本");
      })();
      this.#userListSignatures.set(kind, signature);
      void signature.catch(() => this.#userListSignatures.delete(kind));
    }
    return signature;
  }

  async #userWorkItemPage(
    userId: number,
    kind: WorkItemKind,
    scope: WorkRelation,
    page: number,
    {
      dateField,
      pageSize = USER_LIST_PAGE_SIZES[0],
      allowLargeListJson,
    }: { dateField?: string; pageSize?: number; allowLargeListJson?: true } = {},
  ): Promise<WorkItemPage & { pageSize: number }> {
    const signature = await this.#userListSignature(userId, kind);
    const type = kind === "story" && signature === "ordered" ? `story-${scope}` : scope;
    const order = signature === "ordered" ? `-${dateField ?? "id"}_desc` : "";
    const route = `user-${kind}-${userId}-${type}${order}-0-${pageSize}-${page}.json`;
    const value = decodeLegacyResponse(
      await this.#requestJson(route, {
        allowLargeJson: allowLargeListJson,
        streamWorkItemList: kind,
      }),
    );
    const container = scopedContainer(value, [
      kind === "task" ? "tasks" : kind === "bug" ? "bugs" : "stories",
    ]);
    const pager = isRecord(container.pager) ? container.pager : undefined;
    const total = pager && valueAsNumber(pager.recTotal);
    const size = pager && valueAsNumber(pager.recPerPage);
    const actualPage = pager && valueAsNumber(pager.pageID);
    const pages = pager && valueAsNumber(pager.pageTotal);
    if (
      total === undefined ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      size === undefined ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 1000 ||
      pages === undefined ||
      !Number.isSafeInteger(pages) ||
      pages < 0 ||
      pages > 1000 ||
      Math.max(1, pages) !== Math.max(1, Math.ceil(total / size)) ||
      actualPage !== page
    )
      throw new ZenTaoError("response_error", "工作项分页信息无效, 请刷新后重试");
    const rows = extractList(container, kind);
    const flattened: UnknownRecord[] = [];
    for (const row of rows) {
      if (!isRecord(row)) throw new ZenTaoError("response_error", "工作项数据无效");
      flattened.push(row);
      if (kind === "task" && row.children && typeof row.children === "object") {
        for (const child of Object.values(row.children)) {
          if (!isRecord(child)) throw new ZenTaoError("response_error", "子任务数据无效");
          flattened.push(child);
        }
      }
    }
    const items = new Map<number, WorkItemSummary>();
    for (const row of flattened) {
      const item = normalizeSummary(row, kind, this.#baseUrl, container.users);
      item.assignedTo = this.assigneeDisplayName(item);
      if (!Number.isSafeInteger(item.id) || item.id <= 0 || !asString(row.status))
        throw new ZenTaoError("response_error", "工作项数据无效");
      if (kind === "story" && row.type && row.type !== "story")
        throw new ZenTaoError("response_error", "用户列表返回了非软件需求, 请检查服务器版本");
      const date = dateField ? asString(row[dateField]) : undefined;
      item.historyAt =
        date && /^\d{4}-\d{2}-\d{2}(?:[ T]|$)/.test(date) && !date.startsWith("0000-")
          ? date
          : undefined;
      items.set(item.id, item);
    }
    if (items.size !== Math.min(size, Math.max(0, total - (page - 1) * size)))
      throw new ZenTaoError("response_error", "工作项记录不完整, 请刷新后重试");
    const summaries = [...items.values()];
    if (kind === "bug") await this.#applyBugTypeLabels(summaries);
    return { items: summaries, page, total, hasMore: page < pages, pageSize: size };
  }

  /** Validate complete paged scopes, with REST metadata adapted at the boundary. */
  async #scopedPages(
    source: string | ((page: number) => Promise<unknown>),
    keys: readonly string[],
    identity = "id",
    exactCount = true,
    requestOptions?: RequestOptions,
  ): Promise<UnknownRecord[]> {
    const result = new Map<string, UnknownRecord>();
    let expectedTotal: number | undefined;
    let expectedSize: number | undefined;
    let expectedPages: number | undefined;
    const deadline = Date.now() + 60_000;
    for (let page = 1; page <= 500; page++) {
      if (Date.now() >= deadline) throw new ZenTaoError("timeout", "禅道分页超过时间上限");
      const decoded =
        typeof source === "string"
          ? decodeLegacyResponse(await this.#requestJson(`${source}${page}.json`, requestOptions))
          : await source(page);
      const container = scopedContainer(decoded, keys);
      const pager = isRecord(container.pager) ? container.pager : undefined;
      const total = pager ? valueAsNumber(pager.recTotal) : undefined;
      const size = pager ? valueAsNumber(pager.recPerPage) : undefined;
      const actualPage = pager ? valueAsNumber(pager.pageID) : undefined;
      const pages = pager ? valueAsNumber(pager.pageTotal) : undefined;
      if (
        total === undefined ||
        !Number.isInteger(total) ||
        total < 0 ||
        total > 50_000 ||
        size === undefined ||
        !Number.isInteger(size) ||
        size < 1 ||
        size > 1000 ||
        actualPage !== page ||
        pages === undefined ||
        !Number.isInteger(pages) ||
        pages < 0 ||
        pages > 500 ||
        (exactCount && Math.max(1, pages) !== Math.max(1, Math.ceil(total / size))) ||
        (exactCount && expectedTotal !== undefined && expectedTotal !== total) ||
        (expectedPages !== undefined && expectedPages !== pages) ||
        (expectedSize !== undefined && expectedSize !== size)
      )
        throw new ZenTaoError("response_error", "禅道分页信息缺失或变化, 已阻止不完整摘要");
      expectedTotal = total;
      expectedSize = size;
      expectedPages = pages;
      const key = keys.find(
        (candidate) => container[candidate] && typeof container[candidate] === "object",
      ) as string;
      const rows = Object.values(container[key] as object);
      if (
        rows.length > size ||
        (exactCount && rows.length !== Math.min(size, Math.max(0, total - (page - 1) * size)))
      )
        throw new ZenTaoError("response_error", "禅道分页数量不完整");
      for (const [index, row] of rows.entries()) {
        if (!isRecord(row)) throw new ZenTaoError("response_error", "禅道分页记录无效");
        const id = identity === "id" ? valueAsNumber(row.id) : asString(row[identity]);
        if (
          id === undefined ||
          id === "" ||
          (typeof id === "number" && (!Number.isSafeInteger(id) || id <= 0))
        )
          throw new ZenTaoError(
            "response_error",
            `禅道第 ${page} 页第 ${index + 1} 条记录的 ${identity === "id" ? "ID" : identity} 无效`,
          );
        if (result.has(String(id)))
          throw new ZenTaoError(
            "response_error",
            `禅道第 ${page} 页第 ${index + 1} 条记录的 ${identity === "id" ? "ID" : identity} 重复, 请刷新后重试`,
          );
        if ((keys.includes("tasks") || keys.includes("bugs")) && !asString(row.status))
          throw new ZenTaoError("response_error", "禅道事项缺少状态");
        result.set(String(id), row);
      }
      if (page >= pages) {
        if (exactCount && result.size !== total)
          throw new ZenTaoError("response_error", "禅道列表未完整读取");
        return [...result.values()];
      }
    }
    throw new ZenTaoError("response_error", "禅道分页超过安全上限");
  }

  /** Native lightweight program picker, including closed programs, without the list route's page cap. */
  async browsePrograms(): Promise<ProgramRef[]> {
    const value = decodeLegacyResponse(
      await this.#requestJson("api.php/v1/programs?fields=dropmenu&showClosed=1", {
        allowLargeJson: true,
      }),
    );
    if (!Array.isArray(value)) throw new ZenTaoError("response_error", "禅道项目集目录结构无效");
    const programs = new Map<number, ProgramRef>();
    const visit = (rows: unknown, parent: number, depth: number) => {
      if (!rows || typeof rows !== "object" || depth > 20)
        throw new ZenTaoError("response_error", "禅道项目集层级无效");
      for (const row of Object.values(rows)) {
        if (!isRecord(row)) throw new ZenTaoError("response_error", "禅道项目集记录无效");
        const id = valueAsNumber(row.id);
        const name = asString(row.name);
        if (
          id === undefined ||
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          !name ||
          valueAsNumber(row.parent) !== parent ||
          programs.has(id) ||
          programs.size >= 50_000
        )
          throw new ZenTaoError("response_error", "禅道项目集 ID, 名称或归属无效");
        programs.set(id, { id, name, parent });
        if (row.children !== undefined && row.children !== null) visit(row.children, id, depth + 1);
      }
    };
    visit(value, 0, 0);
    return [...programs.values()];
  }

  /** Complete projects in the selected program, including descendants and all statuses. */
  async browseProjects(programId: number): Promise<BrowseProject[]> {
    this.#validateId(programId);
    const rows = await this.#browserRows(
      `projects?program=${programId}&status=all&involved=0`,
      "projects",
    );
    return rows.map((row) => ({
      ...this.#browseRef(row),
      model: asString(row.model),
      multiple: [0, "0", false].includes(row.multiple as number | string | boolean)
        ? false
        : [1, "1", true].includes(row.multiple as number | string | boolean)
          ? true
          : undefined,
    }));
  }

  async projectExecutions(projectId: number): Promise<ExecutionRef[]> {
    this.#validateId(projectId);
    const rows = await this.#browserRows(
      `projects/${projectId}/executions?status=all&mergeChildren=0`,
      "executions",
    );
    return rows.map((row) => {
      const owner = valueAsNumber(isRecord(row.project) ? row.project.id : row.project);
      if (owner !== undefined && owner !== projectId)
        throw new ZenTaoError("response_error", "执行归属与所选项目不一致");
      return { ...this.#browseRef(row), projectId, type: asString(row.type) };
    });
  }

  /** All statuses, unlike executionTasks used by reminder queries. Also supports non-iterative project IDs. */
  async browseExecutionTasks(executionId: number): Promise<WorkItemSummary[]> {
    this.#validateId(executionId);
    const rows = await this.#browserRows(
      `executions/${executionId}/tasks?status=all&mergeChildren=0`,
      "tasks",
      50,
    );
    return rows.map((row) => normalizeSummary(row, "task", this.#baseUrl));
  }

  /**
   * Bugs of an execution, or of a non-iterative project, in every status.
   * These routes replace `status` with a display state (confirmed, postponed, delay,
   * storyChanged); the stored status is recovered from the closing and resolving fields.
   */
  async browseScopeBugs(scope: {
    executionId?: number;
    projectId: number;
  }): Promise<WorkItemSummary[]> {
    const id = scope.executionId ?? scope.projectId;
    this.#validateId(id);
    const owner = scope.executionId ? "executions" : "projects";
    const rows = await this.#browserRows(`${owner}/${id}/bugs?status=all`, "bugs");
    const bugs = rows.map((row) => {
      const shown = asString(row.status);
      if (!shown || ["active", "resolved", "closed"].includes(shown))
        return normalizeSummary(row, "bug", this.#baseUrl);
      const set = (value: unknown) =>
        isRecord(value) ? Boolean(asString(value.account)) : Boolean(asString(value));
      const dated = (value: unknown) => typeof value === "string" && /^[1-9]\d{3}-/.test(value);
      const status =
        set(row.closedBy) || dated(row.closedDate)
          ? "closed"
          : set(row.resolvedBy) || dated(row.resolvedDate) || asString(row.resolution)
            ? "resolved"
            : "active";
      return normalizeSummary({ ...row, status, statusName: undefined }, "bug", this.#baseUrl);
    });
    await this.#applyBugTypeLabels(bugs);
    return bugs;
  }

  /** Requirements linked to an execution, or to a non-iterative project, in every status. */
  async browseScopeStories(scope: {
    executionId?: number;
    projectId: number;
  }): Promise<WorkItemSummary[]> {
    const id = scope.executionId ?? scope.projectId;
    this.#validateId(id);
    const owner = scope.executionId ? "executions" : "projects";
    const rows = await this.#browserRows(`${owner}/${id}/stories?status=all`, "stories");
    return rows.map((row) => normalizeSummary(row, "story", this.#baseUrl));
  }

  #browseRef(row: UnknownRecord) {
    const name = asString(row.name);
    const status = asString(row.status);
    if (!name || !status) throw new ZenTaoError("response_error", "项目或执行缺少名称或状态");
    const date = (value: unknown) =>
      typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) && !value.startsWith("0000")
        ? value.slice(0, 10)
        : undefined;
    return { id: Number(row.id), name, status, startDate: date(row.begin), endDate: date(row.end) };
  }

  async #browserRows(
    route: string,
    key: "projects" | "executions" | "tasks" | "bugs" | "stories",
    limit = 100,
  ) {
    const streamKind: WorkItemKind | undefined =
      key === "tasks" ? "task" : key === "bugs" ? "bug" : key === "stories" ? "story" : undefined;
    const defaultSizeIndex = Math.max(
      0,
      USER_LIST_PAGE_SIZES.indexOf(limit as (typeof USER_LIST_PAGE_SIZES)[number]),
    );
    const planKey = `${key}:${route}`;
    let plan: UserListPlan = this.#browserListPlans.get(planKey) ?? { sizeIndex: defaultSizeIndex };
    for (;;) {
      const pageSize = USER_LIST_PAGE_SIZES[plan.sizeIndex] ?? limit;
      try {
        const result = await this.#scopedPages(
          async (page) => {
            const value = decodeLegacyResponse(
              await this.#requestJson(
                `api.php/v1/${route}&order=id_asc&limit=${pageSize}&page=${page}`,
                {
                  allowLargeJson: plan.allowLargeListJson,
                  streamWorkItemList: streamKind,
                },
              ),
            );
            const container = scopedContainer(value, [key]);
            const total = valueAsNumber(container.total);
            const size = valueAsNumber(container.limit);
            let rows = container[key];
            if (key === "tasks") {
              const flat: UnknownRecord[] = [];
              const flatten = (items: unknown, depth: number) => {
                if (!items || typeof items !== "object" || depth > 20)
                  throw new ZenTaoError("response_error", "禅道子任务结构无效");
                for (const row of Object.values(items)) {
                  if (!isRecord(row)) throw new ZenTaoError("response_error", "禅道任务记录无效");
                  flat.push(row);
                  if (row.children !== undefined && row.children !== null)
                    flatten(row.children, depth + 1);
                }
              };
              flatten(rows, 0);
              rows = flat;
            }
            return {
              [key]: rows,
              pager: {
                recTotal: total,
                recPerPage: size,
                pageID: valueAsNumber(container.page),
                pageTotal:
                  total !== undefined && size && size > 0 ? Math.ceil(total / size) : undefined,
              },
            };
          },
          [key],
        );
        if (plan.sizeIndex !== defaultSizeIndex || plan.allowLargeListJson) {
          this.#browserListPlans.delete(planKey);
          this.#browserListPlans.set(planKey, plan);
          const oldest = this.#browserListPlans.keys().next().value;
          if (this.#browserListPlans.size > 64 && oldest !== undefined)
            this.#browserListPlans.delete(oldest);
        }
        return result;
      } catch (error) {
        if (!isShrinkableSizeError(error)) throw error;
        if (pageSize !== 1 && plan.sizeIndex + 1 < USER_LIST_PAGE_SIZES.length) {
          plan = { ...plan, sizeIndex: plan.sizeIndex + 1 };
        } else if (!streamKind && !plan.allowLargeListJson && error.bodyShape === "json") {
          plan = { sizeIndex: defaultSizeIndex, allowLargeListJson: true };
        } else {
          throw error;
        }
      }
    }
  }

  /** 项目集下的项目引用列表 (含状态; 调用方自行过滤进行中). */
  async programProjects(
    programId: number,
    options: { strict?: boolean } = {},
  ): Promise<ProjectRef[]> {
    this.#validateId(programId);
    const value = options.strict
      ? {
          projects: await this.#scopedPages(
            `program-project-${programId}-doing-order_desc-0-100-`,
            ["projectStats", "projects", "allProjectsNum"],
            "id",
            true,
            { allowLargeJson: true },
          ),
        }
      : decodeLegacyResponse(
          await this.#requestJson(`program-project-${programId}.json`, { allowLargeJson: true }),
        );
    return collectRecords(value, ["allProjectsNum", "projects"]).flatMap((entry) => {
      const id = valueAsNumber(entry.id);
      const name = asString(entry.name);
      if (options.strict && (id === undefined || !name || !asString(entry.status)))
        throw new ZenTaoError("response_error", "项目引用不完整");
      if (id === undefined || !name) return [];
      return [
        {
          id,
          name,
          status: asString(entry.status) ?? "unknown",
          model: asString(entry.model),
        },
      ];
    });
  }

  /** 项目集下的产品引用列表. */
  async programProducts(
    programId: number,
    options: { strict?: boolean } = {},
  ): Promise<ProductRef[]> {
    this.#validateId(programId);
    const value = options.strict
      ? {
          products: await this.#scopedPages(
            `program-product-${programId}-noclosed-order_asc-0-100-`,
            ["products"],
            "id",
            true,
            { allowLargeJson: true },
          ),
        }
      : decodeLegacyResponse(
          await this.#requestJson(`program-product-${programId}.json`, { allowLargeJson: true }),
        );
    return collectRecords(value, ["products"]).flatMap((entry) => {
      const id = valueAsNumber(entry.id);
      const name = asString(entry.name);
      if (options.strict && (id === undefined || !name))
        throw new ZenTaoError("response_error", "产品引用不完整");
      if (id === undefined || !name) return [];
      return [{ id, name, type: asString(entry.type), status: asString(entry.status) }];
    });
  }

  /** 全部项目集引用列表 (program-browse 页). */
  async listPrograms(): Promise<ProgramRef[]> {
    const value = decodeLegacyResponse(
      await this.#requestJson("program-browse.json", { allowLargeJson: true }),
    );
    return collectRecords(value, ["programs"]).flatMap((entry) => {
      const id = valueAsNumber(entry.id);
      const name = asString(entry.name);
      if (id === undefined || !name) return [];
      return [
        {
          id,
          name,
          status: asString(entry.status),
          grade: valueAsNumber(entry.grade),
          parent: valueAsNumber(entry.parent),
        },
      ];
    });
  }

  /** 全部部门引用 (从组织视图 deptTree HTML 解析; 顶级部门 parentId 为 0). */
  async listDepartments(browseType = "inside"): Promise<DeptRef[]> {
    const value = decodeLegacyResponse(
      await this.#requestJson(`company-browse-${browseType}-0.json`, { allowLargeJson: true }),
    );
    const tree = isRecord(value) ? value.deptTree : undefined;
    const depts = typeof tree === "string" ? parseDeptTree(tree) : tree ? walkDeptNodes(tree) : [];
    // An empty list is trusted only when the tree has no department links at all;
    // otherwise its format is unknown here, and the raw reply goes with the error.
    if (
      depts.length === 0 &&
      (tree === undefined ||
        /\bdept\d+|company-browse-[a-z]+-\d+|"id"/i.test(JSON.stringify(tree) ?? ""))
    ) {
      const reason =
        tree === undefined
          ? `禅道返回里没有部门树 (deptTree), 返回的字段: ${isRecord(value) ? Object.keys(value).join(", ") || "无" : typeof value}`
          : "禅道返回了部门树, 但格式无法识别";
      throw new ZenTaoError(
        "response_error",
        `${reason}, 接口 company-browse-${browseType}-0.json`,
        {
          body: JSON.stringify(value)?.slice(0, 20_000),
        },
      );
    }
    return depts;
  }

  /** 全量用户列表 (company-browse 根页面分页, deptId=0 即全部). */
  async listUsers(
    browseType = "inside",
    options: { strict?: boolean } = {},
  ): Promise<Array<{ account: string; realname?: string }>> {
    if (options.strict === false || !/^[a-z]+$/.test(browseType))
      throw new ZenTaoError("validation_error", "无效人员筛选类型");
    const first = decodeLegacyResponse(
      await this.#requestJson(`company-browse-${browseType}-0.json`, { allowLargeJson: true }),
    );
    const seen = new Map<string, { account: string; realname?: string }>();
    for (const member of deptUsers(first)) seen.set(member.account, member);
    const pager = isRecord(first) && isRecord(first.pager) ? first.pager : undefined;
    const orderBy = isRecord(first) ? (asString(first.orderBy) ?? "id_asc") : "id_asc";
    const recTotal = pager ? (valueAsNumber(pager.recTotal) ?? 0) : 0;
    const recPerPage = pager ? (valueAsNumber(pager.recPerPage) ?? 20) : 20;
    const pageTotal = pager ? (valueAsNumber(pager.pageTotal) ?? 1) : 1;
    const deadline = Date.now() + 60_000;
    if (pageTotal > 200)
      throw new ZenTaoError("response_error", "禅道人员列表超过 200 页, 无法完整获取");
    for (let page = 2; page <= pageTotal; page += 1) {
      if (Date.now() >= deadline) throw new ZenTaoError("timeout", "禅道用户分页超过时间上限");
      try {
        const path = `company-browse-${browseType}-0-bydept-${orderBy}-${recTotal}-${recPerPage}-${page}.json`;
        const next = decodeLegacyResponse(await this.#requestJson(path, { allowLargeJson: true }));
        for (const member of deptUsers(next)) seen.set(member.account, member);
      } catch (error) {
        if (options.strict) throw error;
        // 某页失败就停, 已取到的用户仍然有效.
        break;
      }
    }
    return [...seen.values()];
  }

  /** 从 project-index 定位该项目的执行 id (scrum/无迭代项目会给). */
  async projectIndexExecution(projectId: number): Promise<number | undefined> {
    this.#validateId(projectId);
    const decoded = decodeLegacyResponse(
      await this.#requestJson(`project-index-${projectId}.json`, { allowLargeJson: true }),
    );
    if (isRecord(decoded) && isRecord(decoded.execution)) {
      const id = valueAsNumber(decoded.execution.id);
      if (id !== undefined) return id;
    }
    return collectNumberKeys(decoded, "executions")[0];
  }

  /** 项目集成员名单 (做中项目 + 项目 teamMembers) 与全组织 账号→中文名. */
  async programTeam(programId: number): Promise<ProgramTeam> {
    this.#validateId(programId);
    const decoded = decodeLegacyResponse(
      await this.#requestJson(`program-project-${programId}.json`, { allowLargeJson: true }),
    );
    const projects: TeamProjectRef[] = collectRecords(decoded, [
      "allProjectsNum",
      "projects",
    ]).flatMap((entry) => {
      const id = valueAsNumber(entry.id);
      const name = asString(entry.name);
      if (id === undefined || !name) return [];
      return [
        {
          id,
          name,
          status: asString(entry.status) ?? "unknown",
          model: asString(entry.model),
          teamMembers: stringArray(entry.teamMembers),
        },
      ];
    });
    const users: Record<string, string> = {};
    if (isRecord(decoded) && isRecord(decoded.users)) {
      for (const [account, value] of Object.entries(decoded.users)) {
        const realname = asString(value);
        if (account.trim() && realname) users[account.trim()] = realname;
      }
    }
    return { projects, users };
  }

  /** 从 project-execution locate 里解析该项目的执行种子 id (兼容 scrum 的 302 重定向). */
  async projectExecutionId(projectId: number): Promise<number | undefined> {
    this.#validateId(projectId);
    const decoded = decodeLegacyResponse(
      await this.#requestJson(`project-execution-${projectId}.json`),
    );
    const locate = isRecord(decoded) ? asString(decoded.locate) : undefined;
    if (locate) {
      const match = /execution-(?:task|bug)-(\d+)/.exec(locate);
      if (match) {
        const id = Number(match[1]);
        if (Number.isFinite(id)) return id;
      }
    }
    return undefined;
  }

  /** 组织架构: 按部门列出成员 (type 如 inside, deptId 部门 id), 自动翻页. */
  async listDeptMembers(
    browseType: string,
    deptId: number,
    options: { strict?: boolean } = {},
  ): Promise<Array<{ account: string; realname?: string }>> {
    this.#validateId(deptId);
    if (options.strict) {
      if (!/^[a-z]+$/.test(browseType))
        throw new ZenTaoError("validation_error", "无效部门筛选类型");
      return deptUsers({
        users: await this.#scopedPages(
          `company-browse-${browseType}-${deptId}-bydept-id_asc-0-100-`,
          ["users"],
          "account",
          true,
          { allowLargeJson: true },
        ),
      });
    }
    const first = decodeLegacyResponse(
      await this.#requestJson(`company-browse-${browseType}-${deptId}.json`, {
        allowLargeJson: true,
      }),
    );
    const seen = new Map<string, { account: string; realname?: string }>();
    for (const member of deptUsers(first)) seen.set(member.account, member);

    const pager = isRecord(first) && isRecord(first.pager) ? first.pager : undefined;
    const orderBy = isRecord(first) ? (asString(first.orderBy) ?? "id_asc") : "id_asc";
    const recTotal = pager ? (valueAsNumber(pager.recTotal) ?? 0) : 0;
    const recPerPage = pager ? (valueAsNumber(pager.recPerPage) ?? 20) : 20;
    const pageTotal = pager ? (valueAsNumber(pager.pageTotal) ?? 1) : 1;

    if (pageTotal > 200)
      throw new ZenTaoError("response_error", "禅道人员列表超过 200 页, 无法完整获取");
    for (let page = 2; page <= pageTotal; page += 1) {
      try {
        const path = `company-browse-${browseType}-${deptId}-bydept-${orderBy}-${recTotal}-${recPerPage}-${page}.json`;
        const next = decodeLegacyResponse(await this.#requestJson(path, { allowLargeJson: true }));
        for (const member of deptUsers(next)) seen.set(member.account, member);
      } catch {
        // 某页失败就停, 已取到的成员仍然有效.
        break;
      }
    }
    return [...seen.values()];
  }

  /** 单个执行页里的执行状态/归属项目 (用于建索引时跳过未开始与已关闭). */
  async executionMeta(
    executionId: number,
  ): Promise<{ id: number; projectId?: number; status: string; name: string }> {
    this.#validateId(executionId);
    const decoded = decodeLegacyResponse(
      await this.#requestJson(`execution-task-${executionId}.json`, {
        streamWorkItemList: "task",
      }),
    );
    if (isRecord(decoded) && isRecord(decoded.execution)) {
      const execution = decoded.execution;
      const id = valueAsNumber(execution.id);
      if (id !== undefined) {
        return {
          id,
          projectId: valueAsNumber(execution.project),
          status: asString(execution.status) ?? "unknown",
          name: asString(execution.name) ?? "",
        };
      }
    }
    return { id: executionId, status: "unknown", name: "" };
  }

  /** 从一个执行页读"切换执行"下拉里的全部执行 id (用于首次建索引). */
  async executionCandidateIds(
    seedExecutionId: number,
    options: { strict?: boolean } = {},
  ): Promise<number[]> {
    this.#validateId(seedExecutionId);
    const value = decodeLegacyResponse(
      await this.#requestJson(`execution-task-${seedExecutionId}.json`, {
        streamWorkItemList: "task",
      }),
    );
    if (
      options.strict &&
      (!isRecord(value) ||
        !isRecord(value.executions) ||
        Object.keys(value.executions).length === 0)
    )
      throw new ZenTaoError("response_error", "执行枚举不完整, 已阻止摘要发送");
    return collectNumberKeys(value, "executions");
  }

  /** Nonterminal tasks for multiple direct assignees. Undefined selects the classic compatibility path. */
  async searchAssignedTasks(accounts: readonly string[]): Promise<WorkItemSummary[] | undefined> {
    const sorted = [...new Set(accounts.map((account) => account.trim()).filter(Boolean))].sort();
    if (!sorted.length) return [];
    // The upstream IN filter uses comma-separated values; never broaden an unrepresentable scope.
    if (
      sorted.some((account) => account.includes(",") || encodeURIComponent(account).length > 1000)
    )
      return undefined;
    const chunks: string[][] = [];
    for (const account of sorted) {
      const last = chunks.at(-1);
      if (
        !last ||
        last.length >= 50 ||
        encodeURIComponent([...last, account].join(",")).length > 1500
      )
        chunks.push([account]);
      else last.push(account);
    }
    await this.#ensureAuthenticated();
    const deadline = Date.now() + 60_000;
    const statuses = new Set(["wait", "doing", "pause"]);
    const pageFor = async (
      chunk: string[],
      page: number,
      control = false,
      pageSize: number = ASSIGNED_TASK_PAGE_SIZES[this.#assignedTaskPageIndex] ??
        ASSIGNED_TASK_PAGE_SIZES[0],
    ) => {
      if (Date.now() >= deadline) throw new ZenTaoError("timeout", "禅道批量任务查询超过时间上限");
      const query = new URLSearchParams({
        search: "1",
        assignedTo: chunk.join(","),
        status: [...statuses].join(","),
        order: "id_asc",
        // The search selects every task column, rich-text descriptions included; stream projection
        // strips rich text and falls back to smaller pages if a page still exceeds size budgets.
        limit: String(pageSize),
        page: String(page),
        ...(control ? { id: "-1" } : {}),
      });
      const value = decodeLegacyResponse(
        await this.#requestJson(`api.php/v1/tasks?${query}`, { streamWorkItemList: "task" }),
      );
      const container = scopedContainer(value, ["tasks"]);
      const total = valueAsNumber(container.total);
      const size = valueAsNumber(container.limit);
      const actual = valueAsNumber(container.page);
      if (
        total === undefined ||
        !Number.isInteger(total) ||
        total < 0 ||
        total > 50_000 ||
        size === undefined ||
        !Number.isInteger(size) ||
        size < 1 ||
        size > 1000 ||
        actual !== page
      )
        throw new ZenTaoError(
          "response_error",
          `禅道批量任务分页信息无效 (请求页=${page}, 返回页=${actual}, total=${total}, limit=${size})`,
        );
      const rows = Object.values(container.tasks as object);
      if (rows.length !== Math.min(size, Math.max(0, total - (page - 1) * size)))
        throw new ZenTaoError(
          "response_error",
          `禅道批量任务分页数量不完整 (页=${page}, 实际=${rows.length}, 应有=${Math.min(size, Math.max(0, total - (page - 1) * size))}, total=${total}, limit=${size})`,
        );
      for (const row of rows) {
        const id = isRecord(row) ? valueAsNumber(row.id) : undefined;
        if (
          id === undefined ||
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          !isRecord(row) ||
          !asString(row.status)
        )
          throw new ZenTaoError("response_error", "禅道批量任务记录无效");
      }
      return {
        tasks: container.tasks,
        pager: {
          recTotal: total,
          recPerPage: size,
          pageID: actual,
          pageTotal: Math.ceil(total / size),
        },
      };
    };
    let first: Awaited<ReturnType<typeof pageFor>> | undefined;
    let firstPageSize: number | undefined;
    if (this.#assignedTaskSearchExpires <= Date.now()) this.#assignedTaskSearch = undefined;
    if (!this.#assignedTaskSearch) {
      this.#assignedTaskSearchExpires = Date.now() + 10 * 60_000;
      const firstChunk = chunks[0] as string[];
      const capability = (async () => {
        for (;;) {
          const pageSize =
            ASSIGNED_TASK_PAGE_SIZES[this.#assignedTaskPageIndex] ?? ASSIGNED_TASK_PAGE_SIZES[0];
          try {
            first = await pageFor(firstChunk, 1, false, pageSize);
            firstPageSize = pageSize;
            break;
          } catch (error) {
            if (
              isShrinkableSizeError(error) &&
              this.#assignedTaskPageIndex + 1 < ASSIGNED_TASK_PAGE_SIZES.length
            ) {
              this.#assignedTaskPageIndex++;
              continue;
            }
            throw error;
          }
        }
        const rows = Object.values(first.tasks as object);
        // An empty result cannot prove search was honored. Cache the conservative choice for this client.
        if (!rows.length) return false;
        const allowed = accountLookup(firstChunk);
        if (
          rows.some((row) => {
            if (!isRecord(row)) throw new ZenTaoError("response_error", "禅道批量任务记录无效");
            const task = normalizeSummary(row, "task", this.#baseUrl);
            return (
              !task.assignedAccount ||
              !allowed.has(task.assignedAccount.toLowerCase()) ||
              !statuses.has(task.status)
            );
          })
        )
          return false;
        // Older entries silently ignore search and return my-task. An impossible ID must remove a
        // known nonempty result, rather than treating a successful or empty response as capability proof.
        try {
          const control = await pageFor(firstChunk, 1, true);
          return (
            control.pager.recTotal === 0 && Object.values(control.tasks as object).length === 0
          );
        } catch (error) {
          // A stricter entry may reject the control's negative ID. Its search semantics remain
          // unconfirmed; this is not an authorization, timeout or server-error fallback.
          if (error instanceof ZenTaoError && error.code === "http_error" && error.status === 400)
            return false;
          throw error;
        }
      })().catch((error) => {
        if (error instanceof ZenTaoError && error.code === "unsupported_version") return false;
        this.#assignedTaskSearch = undefined;
        throw error;
      });
      this.#assignedTaskSearch = capability;
    }
    if (!(await this.#assignedTaskSearch)) return undefined;
    const items = new Map<number, WorkItemSummary>();
    for (const [index, chunk] of chunks.entries()) {
      const allowed = accountLookup(chunk);
      let rows: UnknownRecord[];
      for (;;) {
        const pageSize =
          ASSIGNED_TASK_PAGE_SIZES[this.#assignedTaskPageIndex] ?? ASSIGNED_TASK_PAGE_SIZES[0];
        try {
          rows = await this.#scopedPages(
            async (page) => {
              const result =
                index === 0 && page === 1 && first && firstPageSize === pageSize
                  ? first
                  : await pageFor(chunk, page, false, pageSize);
              for (const row of Object.values(result.tasks as object)) {
                const task = normalizeSummary(row, "task", this.#baseUrl);
                if (
                  !task.assignedAccount ||
                  !allowed.has(task.assignedAccount.toLowerCase()) ||
                  !statuses.has(task.status)
                )
                  throw new ZenTaoError(
                    "response_error",
                    `禅道批量任务筛选结果不一致 (页=${page}, 任务=${task.id})`,
                  );
              }
              return result;
            },
            ["tasks"],
          );
          break;
        } catch (error) {
          if (
            isShrinkableSizeError(error) &&
            this.#assignedTaskPageIndex + 1 < ASSIGNED_TASK_PAGE_SIZES.length
          ) {
            this.#assignedTaskPageIndex++;
            if (index === 0) first = undefined;
            continue;
          }
          throw error;
        }
      }
      for (const row of rows) {
        const task = normalizeSummary(row, "task", this.#baseUrl);
        if (items.has(task.id)) throw new ZenTaoError("response_error", "禅道批量任务记录重复");
        // The search spans every project these people work in. A task without a project or an
        // execution (legacy data) cannot be in any reminder scope, so it is left out rather than
        // failing everyone's reminders.
        if (!task.projectId || !task.executionId) continue;
        // MySQL matches accounts case-insensitively; callers compare the account they asked for.
        task.assignedAccount = allowed.get((task.assignedAccount as string).toLowerCase());
        items.set(task.id, task);
      }
      if (items.size > 50_000) throw new ZenTaoError("response_error", "禅道批量任务超过安全上限");
    }
    return [...items.values()];
  }

  async #strictScopedWorkItems(
    pathForPageSize: (pageSize: number) => string,
    keys: readonly string[],
    kind: WorkItemKind,
    exactCount: boolean,
  ): Promise<UnknownRecord[]> {
    const planKey = `${kind}:${pathForPageSize(0)}`;
    let sizeIndex = this.#strictListSizeIndex.get(planKey) ?? 0;
    for (;;) {
      const pageSize = STRICT_SCOPED_PAGE_SIZES[sizeIndex] ?? STRICT_SCOPED_PAGE_SIZES[0];
      try {
        const rows = await this.#scopedPages(pathForPageSize(pageSize), keys, "id", exactCount, {
          streamWorkItemList: kind,
        });
        if (sizeIndex > 0) {
          this.#strictListSizeIndex.delete(planKey);
          this.#strictListSizeIndex.set(planKey, sizeIndex);
          const oldest = this.#strictListSizeIndex.keys().next().value;
          if (this.#strictListSizeIndex.size > 64 && oldest !== undefined)
            this.#strictListSizeIndex.delete(oldest);
        }
        return rows;
      } catch (error) {
        if (isShrinkableSizeError(error) && sizeIndex + 1 < STRICT_SCOPED_PAGE_SIZES.length) {
          sizeIndex++;
          continue;
        }
        throw error;
      }
    }
  }

  /** 某执行/迭代下的任务列表. */
  async executionTasks(
    executionId: number,
    options: { strict?: boolean } = {},
  ): Promise<WorkItemSummary[]> {
    this.#validateId(executionId);
    const value = options.strict
      ? {
          tasks: await this.#strictScopedWorkItems(
            (pageSize) => `execution-task-${executionId}-unclosed-0-id_asc-0-${pageSize}-`,
            ["tasks"],
            "task",
            // 执行任务的 recTotal 可能包含筛选前的记录. 按 pageTotal 遍历, 不把它作为任务条数.
            false,
          ),
        }
      : decodeLegacyResponse(
          await this.#requestJson(`execution-task-${executionId}.json`, {
            streamWorkItemList: "task",
          }),
        );
    return collectRecords(value, ["tasks"]).map((row) =>
      normalizeSummary(row, "task", this.#baseUrl, isRecord(value) ? value.users : undefined),
    );
  }

  /** 某产品下的 Bug 列表. */
  async productBugs(
    productId: number,
    options: { strict?: boolean } = {},
  ): Promise<WorkItemSummary[]> {
    this.#validateId(productId);
    const value = options.strict
      ? {
          bugs: await this.#strictScopedWorkItems(
            (pageSize) => `bug-browse-${productId}-all-unclosed-0-id_asc-0-${pageSize}-`,
            ["bugs"],
            "bug",
            true,
          ),
        }
      : decodeLegacyResponse(
          await this.#requestJson(`bug-browse-${productId}.json`, {
            streamWorkItemList: "bug",
          }),
        );
    const bugs = collectRecords(value, ["bugs"]).map((row) =>
      normalizeSummary(row, "bug", this.#baseUrl, isRecord(value) ? value.users : undefined),
    );
    await this.#applyBugTypeLabels(bugs);
    return bugs;
  }

  async getTask(id: number): Promise<WorkItemDetail> {
    return this.#detail("task", id);
  }

  async getBug(id: number): Promise<WorkItemDetail> {
    const bug = await this.#detail("bug", id);
    await this.#applyBugTypeLabels([bug]);
    return bug;
  }

  async #applyBugTypeLabels(bugs: WorkItemSummary[]): Promise<void> {
    const missing = bugs.filter(
      (bug) => bug.type && (!bug.typeLabel || bug.typeLabel === bug.type),
    );
    if (!missing.length) return;

    // Share the lookup across concurrent reads and pages, including on unsupported sites.
    if (!this.#bugTypes || Date.now() >= this.#bugTypes.expiresAt) {
      this.#bugTypes = {
        expiresAt: Date.now() + 10 * 60_000,
        labels: this.#loadBugTypes().catch(() => new Map<string, string>()),
      };
    }
    const labels = await this.#bugTypes.labels;
    for (const bug of missing) {
      if (bug.type) bug.typeLabel = labels.get(bug.type);
    }
  }

  async #loadBugTypes(): Promise<Map<string, string>> {
    // The v1 options endpoint also serves v2 details. An optional lookup must not trigger login.
    const value = decodeLegacyResponse(
      await this.#requestJson("api.php/v1/options/bug", { allowRefresh: false, timeoutMs: 2000 }),
    );
    const labels = new Map<string, string>();
    const data = isRecord(value) && isRecord(value.data) ? value.data : value;
    if (isRecord(data) && isRecord(data.options) && isRecord(data.options.type)) {
      for (const [key, label] of Object.entries(data.options.type)) {
        const name = asString(label);
        if (key && name) labels.set(key, name);
      }
    }
    return labels;
  }

  async listStories(): Promise<WorkItemSummary[]> {
    return this.listWorkItems("story");
  }

  async getStory(id: number): Promise<WorkItemDetail> {
    this.#validateId(id);
    await this.#ensureAuthenticated();
    const value = decodeLegacyResponse(await this.#requestJson(`story-view-${id}.json`));
    const detail = normalizeDetail(value, "story", this.#baseUrl);
    if (detail.id !== id)
      throw new ZenTaoError("response_error", "未返回有效的软件需求详情, 请检查访问权限");
    return detail;
  }

  /** Fetches a file by relative or absolute URL; anything outside the base URL is rejected. */
  async downloadFile(url: string): Promise<ZenTaoFile> {
    await this.#ensureAuthenticated();
    const response = await this.#send(new URL(url, this.#baseUrl).toString(), {
      fileDownload: true,
    });
    if (response.status < 200 || response.status >= 300 || !response.bodyBytes) {
      this.#throwForStatus(response, response.body);
    }
    return {
      bytes: response.bodyBytes as Uint8Array,
      contentType: headerValue(response.headers["content-type"]),
    };
  }

  /** Streams an authenticated file once its status and media type have been validated. */
  async streamFile(
    url: string,
    mediaTypes: readonly string[],
    signal: AbortSignal,
  ): Promise<{ stream: AsyncIterable<Uint8Array>; mime: string }> {
    signal.throwIfAborted();
    await this.#ensureAuthenticated();
    const response = await this.#sendUsing<
      ZenTaoResponse & { file?: { stream: ZenTaoStreamResponse["stream"]; mime: string } }
    >(new URL(url, this.#baseUrl).toString(), { fileDownload: true }, async (request) => {
      signal.throwIfAborted();
      const stream = await this.#transport.requestStream?.(request, signal);
      if (!stream) throw new ZenTaoError("config_error", "当前连接不支持流式下载");
      const rawMime = headerValue(stream.headers["content-type"]);
      const mime = normalizeImageMime(rawMime);
      if (stream.status >= 200 && stream.status < 300) {
        if (mime && mediaTypes.includes(mime)) {
          return {
            status: stream.status,
            headers: stream.headers,
            body: "",
            file: { stream: stream.stream, mime },
          };
        }
        // ZenTao installs sometimes serve JPEG/PNG uploads as image/jpg or application/octet-stream.
        // Peek only the first few bytes and accept only verified binary image signatures.
        const canSniff =
          !mime ||
          mime === "application/octet-stream" ||
          mime === "binary/octet-stream" ||
          mime.startsWith("image/");
        if (canSniff) {
          const iterator = stream.stream[Symbol.asyncIterator]();
          const prefix: Uint8Array[] = [];
          let collected = 0;
          try {
            while (collected < 12) {
              const step = await iterator.next();
              if (step.done) break;
              if (step.value.byteLength > 0) {
                prefix.push(step.value);
                collected += step.value.byteLength;
              }
            }
          } catch (error) {
            stream.close();
            throw error;
          }
          const head = Buffer.concat(prefix, Math.min(collected, 16));
          const sniffed = sniffImageMime(head);
          if (sniffed && mediaTypes.includes(sniffed)) {
            return {
              status: stream.status,
              headers: stream.headers,
              body: "",
              file: {
                stream: replayStream(prefix, iterator, () => stream.close()),
                mime: sniffed,
              },
            };
          }
          stream.close();
          return {
            status: stream.status,
            headers: stream.headers,
            body: Buffer.concat(prefix).toString("utf8", 0, 512),
          };
        }
      }
      if (stream.status === 401 || (stream.status >= 300 && stream.status < 400)) {
        stream.close();
        return { status: stream.status, headers: stream.headers, body: "" };
      }
      return bufferResponse(stream);
    });
    this.#throwForStatus(response, response.body);
    if (!response.file) throw new ZenTaoError("response_error", "禅道返回的文件格式无效");
    return response.file;
  }

  async uploadCommentImage(bytes: Uint8Array, mimeType: string, uid: string): Promise<string> {
    const data = Buffer.from(bytes);
    const extension =
      mimeType === "image/png" &&
      data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? "png"
        : mimeType === "image/jpeg" && data[0] === 255 && data[1] === 216 && data[2] === 255
          ? "jpg"
          : mimeType === "image/webp" &&
              data.toString("ascii", 0, 4) === "RIFF" &&
              data.toString("ascii", 8, 12) === "WEBP"
            ? "webp"
            : undefined;
    if (!extension || !/^[a-f0-9]{32}$/.test(uid))
      throw new ZenTaoError("validation_error", "截图格式或上传标识无效, 仅支持 PNG, JPEG 或 WebP");
    // Before binding the uid: a sign-in after it would strand the upload on the old session.
    await this.#ensureLiveSession();
    const boundary = `zentao-${randomUUID()}`;
    if (this.#uploadSessions.has(uid)) this.#assertUploadSession(uid);
    else {
      if (this.#uploadSessions.size >= 32)
        this.#uploadSessions.delete(this.#uploadSessions.keys().next().value ?? "");
      this.#uploadSessions.set(uid, this.#token ?? "");
    }
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="imgFile"; filename="screenshot.${extension}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      ),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const value = await this.#requestJson(`file-ajaxUpload-${uid}.json`, {
      method: "POST",
      allowRefresh: false,
      multipart: { body, contentType: `multipart/form-data; boundary=${boundary}` },
    });
    const record = isRecord(value) ? value : {};
    this.#assertUploadSession(uid);
    const nested = isRecord(record.data) ? record.data : {};
    const url =
      typeof record.url === "string"
        ? record.url
        : typeof nested.url === "string"
          ? nested.url
          : record.status === "success" && typeof record.data === "string"
            ? record.data
            : undefined;
    const success =
      record.error === 0 ||
      record.error === "0" ||
      record.status === "success" ||
      record.result === "success";
    if (
      !success ||
      !url ||
      (record.error !== undefined && record.error !== 0 && record.error !== "0") ||
      [record.result, record.status].some(
        (status) =>
          typeof status === "string" && ["fail", "failed", "error"].includes(status.toLowerCase()),
      )
    )
      throw new ZenTaoError("response_error", "截图上传失败, 请检查禅道上传权限或大小限制");
    let target: URL;
    try {
      target = new URL(url, this.#baseUrl);
    } catch {
      throw new ZenTaoError("response_error", "禅道返回了无效的图片地址");
    }
    resolveEndpoint(this.#baseUrl, target.toString());
    if (target.username || target.password || /[<>"'\s]/.test(url))
      throw new ZenTaoError("unsafe_url", "禅道返回了不安全的图片地址");
    if (
      !/\.(png|jpe?g|webp)$/i.test(target.pathname) &&
      !/^(png|jpe?g|webp)$/i.test(target.searchParams.get("t") ?? "")
    )
      throw new ZenTaoError("response_error", "禅道返回了非图片地址");
    // Preserve relative file-read URLs: classic processImgURL recognizes these.
    return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("/")
      ? `${target.pathname}${target.search}`
      : url;
  }

  async addComment(
    kind: WorkItemKind,
    id: number,
    comment: string,
    uid?: string,
  ): Promise<ZenTaoWriteResult> {
    this.#validateId(id);
    if (!comment.trim()) throw new ZenTaoError("validation_error", "回复内容不能为空");
    return this.#writeForm(`action-comment-${kind}-${id}.json`, { comment: comment.trim(), uid });
  }

  /**
   * Edits the last comment of a work item after re-verifying against the classic item view
   * that the action belongs to this item, is still the final action, has a comment, and was
   * written by the signed-in account.
   */
  async editComment(
    kind: WorkItemKind,
    id: number,
    actionId: number,
    comment: string,
    uid?: string,
    beforeWrite?: () => void,
  ): Promise<ZenTaoWriteResult> {
    this.#validateId(id);
    this.#validateId(actionId);
    const trimmed = comment.trim();
    const meaningful = trimmed.replace(/<(?!img\b)[^>]*>/gi, "").trim();
    if (!meaningful) throw new ZenTaoError("validation_error", "回复内容不能为空");
    const decoded = decodeLegacyResponse(
      await this.#requestJson(`${kind}-view-${id}.json`, {
        allowRefresh: !uid,
        ...(kind === "bug" ? { allowLargeJson: true } : {}),
      }),
    );
    const outer = isRecord(decoded) ? decoded : {};
    const nested = isRecord(outer[kind]) ? outer[kind] : {};
    const rawActions = nested.actions ?? outer.actions;
    const actions = Array.isArray(rawActions)
      ? rawActions
      : isRecord(rawActions)
        ? Object.values(rawActions)
        : [];
    const last = actions.at(-1);
    if (!isRecord(last) || valueAsNumber(last.id) !== actionId) {
      throw new ZenTaoError(
        "validation_error",
        "仅支持编辑最后一条带备注的历史记录, 请刷新详情后确认",
      );
    }
    if (!asString(last.comment)) {
      throw new ZenTaoError("validation_error", "该历史记录没有可编辑的备注");
    }
    const actor =
      asString(last.rawActor) ??
      (isRecord(last.actor) ? asString(last.actor.account) : asString(last.actor));
    if (!actor || actor.toLowerCase() !== this.#account.toLowerCase()) {
      throw new ZenTaoError("validation_error", "仅支持编辑本人提交的备注");
    }
    beforeWrite?.();
    return this.#writeForm(`action-editComment-${actionId}.json`, {
      lastComment: trimmed,
      uid,
    });
  }

  async transitionTask(
    id: number,
    input: TaskTransitionInput,
    beforeWrite?: () => void,
  ): Promise<ZenTaoWriteResult> {
    this.#validateId(id);
    if (input.action === "assign") return this.#assignTask(id, input, beforeWrite);
    const methodCandidates = input.action === "resume" ? ["resume", "restart"] : [input.action];
    if (input.left !== undefined && (!Number.isFinite(input.left) || input.left < 0)) {
      throw new ZenTaoError("validation_error", "预计剩余工时不能小于 0");
    }
    if (input.realStarted !== undefined && !isDateTime(input.realStarted)) {
      throw new ZenTaoError("validation_error", "请填写有效的实际开始时间");
    }
    if (input.finishedDate !== undefined && !isDateTime(input.finishedDate)) {
      throw new ZenTaoError("validation_error", "请填写有效的实际完成时间");
    }
    let route = `task-${methodCandidates[0]}-${id}.json`;
    let form: unknown;
    try {
      form = decodeLegacyResponse(await this.#requestJson(route, { allowRefresh: !input.uid }));
    } catch (error) {
      if (
        methodCandidates.length !== 2 ||
        !(error instanceof ZenTaoError) ||
        error.code !== "unsupported_version"
      ) {
        throw error;
      }
      route = `task-${methodCandidates[1]}-${id}.json`;
      form = decodeLegacyResponse(await this.#requestJson(route));
    }
    const source = isRecord(form) && isRecord(form.task) ? form.task : isRecord(form) ? form : {};
    beforeWrite?.();
    const comment = input.comment?.trim();
    if (input.action === "pause") return this.#writeForm(route, { comment, uid: input.uid });

    // Older finish forms submit the member's total for team tasks, not the entire team's.
    const consumed = valueAsNumber(
      input.action === "finish" ? (source.myConsumed ?? source.consumed) : source.consumed,
    );
    const remaining = input.left ?? valueAsNumber(source.left);
    const now = localDateTime();
    // A task finished directly may have no actual start, even when a past finish date is supplied.
    const defaultStarted =
      input.action === "finish" && input.finishedDate && input.finishedDate < now
        ? input.finishedDate
        : now;
    const realStarted =
      input.realStarted ??
      (typeof source.realStarted === "string" &&
      source.realStarted.trim() &&
      !source.realStarted.startsWith("0000-00-00")
        ? source.realStarted
        : defaultStarted);
    if (consumed === undefined || consumed < 0) {
      throw new ZenTaoError("response_error", "禅道任务缺少有效的已消耗工时");
    }

    if (input.action === "finish") {
      const currentConsumed = input.currentConsumed ?? 0;
      if (!Number.isFinite(currentConsumed) || currentConsumed < 0) {
        throw new ZenTaoError("validation_error", "本次消耗工时不能小于 0");
      }
      const finishedDate = input.finishedDate ?? now;
      if (input.realStarted && input.realStarted > finishedDate) {
        throw new ZenTaoError("validation_error", "实际完成时间不能早于实际开始时间");
      }
      return this.#writeForm(route, {
        currentConsumed,
        consumed: consumed + currentConsumed,
        assignedTo: asString(source.nextBy),
        realStarted,
        finishedDate,
        status: "done",
        comment,
        uid: input.uid,
      });
    }

    if (remaining === undefined || remaining < 0 || (input.action !== "start" && remaining === 0)) {
      throw new ZenTaoError("response_error", "禅道任务缺少有效的剩余工时");
    }
    return this.#writeForm(route, {
      assignedTo: typeof source.assignedTo === "string" ? source.assignedTo : this.#account,
      consumed,
      left: remaining,
      realStarted,
      comment,
      uid: input.uid,
    });
  }

  /** Work-hour records of a Task, oldest first as ZenTao returns them. */
  async listTaskEfforts(id: number): Promise<TaskEffort[]> {
    this.#validateId(id);
    const { value } = await this.#effortForm(id);
    return normalizeEfforts(value);
  }

  /**
   * Adds one work-hour record. Never finishes the task: ZenTao treats
   * `left = 0` as completion, so that is rejected here before any request.
   */
  async recordTaskEffort(id: number, input: TaskEffortInput): Promise<ZenTaoWriteResult> {
    this.#validateId(id);
    if (!isPositiveHours(input.consumed)) {
      throw new ZenTaoError("validation_error", "本次消耗工时必须大于 0");
    }
    // Remaining 0 makes ZenTao finish the task, so it is accepted only once the user confirmed that.
    if (!isPositiveHours(input.left) && !(input.left === 0 && input.finishTask)) {
      throw new ZenTaoError("validation_error", "剩余工时为 0 会完成任务, 需先确认");
    }
    if (input.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
      throw new ZenTaoError("validation_error", "工时日期格式必须是 YYYY-MM-DD");
    }
    const { route, legacy } = await this.#effortForm(id);
    const date = input.date ?? localDate();
    const work = input.work?.trim() || undefined;
    return this.#writeForm(
      route,
      legacy
        ? {
            "id[1]": 1,
            "dates[1]": date,
            "consumed[1]": input.consumed,
            "left[1]": input.left,
            "work[1]": work,
          }
        : {
            "date[1]": date,
            "consumed[1]": input.consumed,
            "left[1]": input.left,
            "work[1]": work,
          },
    );
  }

  /**
   * Fetches the work-hour form, probing recordWorkhour then recordEstimate.
   * The winning route is cached under `taskEffort`; a cached route that stops
   * working falls back to probing again.
   */
  async #effortForm(id: number): Promise<{ route: string; legacy: boolean; value: unknown }> {
    return this.#probeForm("taskEffort", EFFORT_ROUTES, id, "当前禅道不支持记录工时");
  }

  /**
   * Updates one work-hour record through ZenTao's native edit form. Omitted
   * fields keep their current values; `work` may be cleared with "".
   */
  async updateTaskEffort(
    taskId: number,
    effortId: number,
    patch: Partial<TaskEffortInput>,
  ): Promise<ZenTaoWriteResult> {
    this.#validateId(taskId);
    this.#validateId(effortId);
    const { route, value } = await this.#probeForm(
      "taskEffortEdit",
      EFFORT_EDIT_ROUTES,
      effortId,
      "当前禅道不支持修改工时记录",
    );
    const source = isRecord(value) ? value : {};
    const current = isRecord(source.effort)
      ? source.effort
      : isRecord(source.estimate)
        ? source.estimate
        : undefined;
    if (!current) throw new ZenTaoError("response_error", "禅道未返回该工时记录");
    if (
      (typeof current.objectType === "string" && current.objectType !== "task") ||
      valueAsNumber(current.objectID) !== taskId
    ) {
      throw new ZenTaoError("validation_error", "该工时记录不属于当前任务");
    }
    const currentDate = typeof current.date === "string" ? current.date.slice(0, 10) : undefined;
    const currentLeft = valueAsNumber(current.left);
    const merged = {
      date: patch.date ?? currentDate ?? localDate(),
      consumed: patch.consumed ?? valueAsNumber(current.consumed),
      left: patch.left ?? currentLeft,
      work: patch.work ?? (typeof current.work === "string" ? current.work : ""),
    };
    if (!isValidDate(merged.date)) {
      throw new ZenTaoError("validation_error", "工时日期格式必须是 YYYY-MM-DD");
    }
    if (!isPositiveHours(merged.consumed)) {
      throw new ZenTaoError("validation_error", "消耗工时必须大于 0");
    }
    if (merged.left === undefined || !Number.isFinite(merged.left) || merged.left < 0) {
      throw new ZenTaoError("validation_error", "剩余工时不能为负");
    }
    // Setting the remaining hours to 0 is how ZenTao completes a task, so that needs the
    // user's confirmation; a record that already sits at 0 (the finishing entry) may keep it.
    if (merged.left === 0 && currentLeft !== 0 && !patch.finishTask) {
      throw new ZenTaoError("validation_error", "剩余工时改为 0 会完成任务, 需先确认");
    }
    return this.#writeForm(route, {
      date: merged.date,
      consumed: merged.consumed,
      left: merged.left,
      work: merged.work,
    });
  }

  /**
   * Fetches a form by probing route candidates newest first. The winning
   * template is cached under `cacheKey`; a cached route that stops working
   * falls back to probing the others again.
   */
  async #probeForm(
    cacheKey: string,
    routes: readonly RouteCandidate[],
    id: number,
    unsupportedMessage: string,
  ): Promise<{ route: string; legacy: boolean; value: unknown }> {
    const cached = this.#routes.get(cacheKey);
    const candidates = [
      ...routes.filter((route) => route.template === cached),
      ...routes.filter((route) => route.template !== cached),
    ];
    for (const candidate of candidates) {
      const route = candidate.template.replace("{id}", String(id));
      try {
        const value = decodeLegacyResponse(await this.#requestJson(route));
        this.#routes.set(cacheKey, candidate.template);
        return { route, legacy: candidate.legacy, value };
      } catch (error) {
        if (!(error instanceof ZenTaoError) || error.code !== "unsupported_version") throw error;
      }
    }
    this.#routes.delete(cacheKey);
    throw new ZenTaoError("unsupported_version", unsupportedMessage);
  }

  async transitionBug(
    id: number,
    input: BugTransitionInput,
    beforeWrite?: () => void,
  ): Promise<ZenTaoWriteResult> {
    this.#validateId(id);
    if (input.action === "confirm" || input.action === "assign")
      return this.#confirmOrAssignBug(id, input, beforeWrite);
    const route = `bug-${input.action}-${id}.json`;
    if (input.action !== "resolve")
      return this.#writeForm(route, { comment: input.comment?.trim(), uid: input.uid });
    if (!input.resolution?.trim()) throw new ZenTaoError("validation_error", "请选择 Bug 解决方案");
    if (input.resolution === "duplicate" && (!input.duplicateBugId || input.duplicateBugId <= 0)) {
      throw new ZenTaoError("validation_error", "重复 Bug 必须填写有效的 Bug ID");
    }
    if (input.resolution === "fixed" && !input.resolvedBuild?.trim()) {
      throw new ZenTaoError("validation_error", "已解决 Bug 必须填写解决版本");
    }
    return this.#writeForm(route, {
      resolution: input.resolution,
      resolvedBuild: input.resolvedBuild?.trim() || undefined,
      responsibleBy: this.#account,
      duplicateBug: input.duplicateBugId,
      comment: input.comment?.trim(),
      uid: input.uid,
    });
  }

  /**
   * Accounts the task assign form offers, as ZenTao's own dialog lists them.
   * Reading the form is a GET and never writes.
   */
  async taskAssignees(id: number): Promise<ZenTaoUser[]> {
    this.#validateId(id);
    const { value } = await this.#probeForm(
      "taskAssign",
      TASK_ASSIGN_ROUTES,
      id,
      "当前禅道不支持指派任务",
    );
    const source = isRecord(value) ? value : {};
    const users = isRecord(source.users)
      ? source.users
      : isRecord(source.members)
        ? source.members
        : {};
    return Object.entries(users).flatMap(([account, name]) =>
      account && account !== "closed"
        ? [
            {
              account,
              displayName: typeof name === "string" && name.trim() ? name.trim() : account,
            },
          ]
        : [],
    );
  }

  async #assignTask(
    id: number,
    input: TaskTransitionInput,
    beforeWrite?: () => void,
  ): Promise<ZenTaoWriteResult> {
    const assignedTo = input.assignedTo?.trim();
    if (!assignedTo) throw new ZenTaoError("validation_error", "请选择指派给谁");
    if (input.left !== undefined && (!Number.isFinite(input.left) || input.left < 0)) {
      throw new ZenTaoError("validation_error", "预计剩余工时不能小于 0");
    }
    const { route, value } = await this.#probeForm(
      "taskAssign",
      TASK_ASSIGN_ROUTES,
      id,
      "当前禅道不支持指派任务",
    );
    const source =
      isRecord(value) && isRecord(value.task) ? value.task : isRecord(value) ? value : {};
    const status = rawText(source.status);
    if (!status || TASK_ASSIGN_FORBIDDEN.has(status)) {
      throw new ZenTaoError("validation_error", "已完成, 已关闭或已取消的任务不能指派");
    }
    const left = input.left ?? valueAsNumber(source.left);
    beforeWrite?.();
    return this.#writeForm(route, {
      assignedTo,
      ...(left !== undefined ? { left } : {}),
      comment: input.comment?.trim(),
      uid: input.uid,
    });
  }

  /**
   * Builds the resolve dialog offers for this Bug. Reading the form is a GET and
   * never writes. Always includes `trunk` so the user can fall back to trunk.
   */
  async bugResolveBuilds(id: number): Promise<ZenTaoBuildOption[]> {
    this.#validateId(id);
    const { value } = await this.#probeForm(
      "bugResolve",
      BUG_RESOLVE_ROUTES,
      id,
      "当前禅道不支持读取 Bug 解决版本",
    );
    const rawBuilds = isRecord(value) ? value.builds : undefined;
    const options: ZenTaoBuildOption[] = [];
    const seen = new Set<string>();
    const push = (buildId: string, name: string) => {
      const cleanId = buildId.trim();
      if (!cleanId || cleanId === "0" || seen.has(cleanId)) return;
      seen.add(cleanId);
      options.push({
        id: cleanId,
        name: name.trim() || (cleanId === "trunk" ? "主干" : cleanId),
      });
    };
    if (Array.isArray(rawBuilds)) {
      for (const entry of rawBuilds) {
        if (!isRecord(entry)) continue;
        const entryId = rawText(entry.id);
        const entryName = rawText(entry.name) || rawText(entry.title);
        push(entryId, entryName);
      }
    } else if (isRecord(rawBuilds)) {
      for (const [entryId, entryValue] of Object.entries(rawBuilds)) {
        if (typeof entryValue === "string") {
          push(entryId, entryValue);
        } else if (isRecord(entryValue)) {
          push(
            rawText(entryValue.id) || entryId,
            rawText(entryValue.name) || rawText(entryValue.title),
          );
        }
      }
    }
    if (!seen.has("trunk")) {
      options.unshift({ id: "trunk", name: "主干" });
    }
    return options;
  }

  /**
   * Accounts the assign form offers, as ZenTao's own dialog lists them. Reading
   * the form is a GET and never writes.
   */
  async bugAssignees(id: number): Promise<ZenTaoUser[]> {
    this.#validateId(id);
    const { value } = await this.#probeForm(
      "bugAssign",
      BUG_ASSIGN_ROUTES,
      id,
      "当前禅道不支持指派 Bug",
    );
    const users = isRecord(value) && isRecord(value.users) ? value.users : {};
    return Object.entries(users).flatMap(([account, name]) =>
      account && account !== "closed"
        ? [
            {
              account,
              displayName: typeof name === "string" && name.trim() ? name.trim() : account,
            },
          ]
        : [],
    );
  }

  /**
   * Confirm and assign write every field they know from 20.0 on, and blank or
   * reset any field left out (type, pri, status, deadline, assignee, mailto).
   * Load the form first and echo the bug's current values; only the assignee
   * and comment come from the user. Preconditions are checked here because
   * ZenTao accepts both writes in any state.
   */
  async #confirmOrAssignBug(
    id: number,
    input: BugTransitionInput,
    beforeWrite?: () => void,
  ): Promise<ZenTaoWriteResult> {
    const confirm = input.action === "confirm";
    const assignedTo = input.assignedTo?.trim();
    if (!confirm && !assignedTo) throw new ZenTaoError("validation_error", "请选择指派给谁");
    const { route, legacy, value } = confirm
      ? await this.#probeForm("bugConfirm", BUG_CONFIRM_ROUTES, id, "当前禅道不支持确认 Bug")
      : await this.#probeForm("bugAssign", BUG_ASSIGN_ROUTES, id, "当前禅道不支持指派 Bug");
    const bug = bugFormRecord(value, id);
    const status = rawText(bug.status);
    if (confirm && (status !== "active" || confirmedValue(bug.confirmed) !== false))
      throw new ZenTaoError("validation_error", "只有未确认的激活 Bug 可以确认");
    if (!confirm && (!status || status === "closed"))
      throw new ZenTaoError("validation_error", "已关闭的 Bug 不能指派");
    const common = {
      assignedTo: assignedTo || rawText(bug.assignedTo),
      mailto: rawText(bug.mailto),
      comment: input.comment?.trim(),
      uid: input.uid,
    };
    if (!confirm) {
      beforeWrite?.();
      return this.#writeForm(route, common);
    }
    const type = rawText(bug.type);
    const pri = rawText(bug.pri);
    // Never let a missing value reach the server, where it would reset the field.
    if (!type || !pri) throw new ZenTaoError("response_error", "禅道返回的 Bug 缺少类型或优先级");
    const deadline = rawText(bug.deadline);
    beforeWrite?.();
    return this.#writeForm(route, {
      ...common,
      type,
      pri,
      // The old confirmBug route keeps unposted columns, and 16.5 cannot take '' as a date.
      ...(legacy ? {} : { status, deadline: deadline.startsWith("0000-00-00") ? "" : deadline }),
    });
  }

  async #authenticate(): Promise<void> {
    if (this.#apiVersion) {
      try {
        await this.#login(this.#apiVersion);
        return;
      } catch (error) {
        if (!isLoginProbeFailure(error)) throw error;
        this.#apiVersion = undefined;
      }
    }
    let lastError: ZenTaoError | undefined;
    let probeError: ZenTaoError | undefined;
    for (const version of ["v2", "v1"] as const) {
      try {
        await this.#login(version);
        this.#apiVersion = version;
        return;
      } catch (error) {
        if (!isLoginProbeFailure(error)) throw error;
        lastError = error;
        if (error.code === "login_probe_error") probeError = error;
      }
    }
    // Neither version answered. A probe failure wraps the parse error that
    // carries the non-ZenTao-server hint, which is the most useful message.
    if (probeError?.cause instanceof ZenTaoError) throw probeError.cause;
    throw lastError ?? new ZenTaoError("unsupported_version", "禅道登录接口探测失败");
  }

  async #login(version: ApiVersion): Promise<void> {
    const route = ROUTES[version].login;
    const response = await this.#send(route, {
      method: "POST",
      body: { account: this.#account, password: this.#password },
      authenticated: false,
      allowRefresh: false,
    });
    let value: unknown;
    try {
      value = parseJson(response, route, [this.#password, this.#token]);
    } catch (error) {
      // A broken/non-JSON login page (e.g. a PHP fatal error page on old
      // ZenTao installs) means this API version is unusable: #authenticate
      // tries the next version and falls back to the wrapped cause.
      throw new ZenTaoError("login_probe_error", `禅道 ${version} 登录接口不可用`, {
        cause: error,
      });
    }
    if (isUnsupportedRoute(response, value)) {
      throw new ZenTaoError("unsupported_version", `禅道不支持 ${version} 登录接口`);
    }
    // Login rejections (401, or 400 with the failure echoed back) are
    // authentication failures: classify them so callers stop auto-retrying.
    if (response.status === 401 || response.status === 400) {
      const secrets = [this.#password];
      const remote = getSafeRemoteMessage(value, secrets);
      throw new ZenTaoError(
        "authentication_error",
        redactSecrets(remote ?? "禅道用户名或密码错误", secrets),
        { status: response.status },
      );
    }
    this.#throwForStatus(response, value);
    const token = tokenFrom(value);
    if (!token) throw new ZenTaoError("authentication_error", "禅道登录失败, 未返回 Token");
    this.#token = token;
    this.#sessionOkAt = Date.now();
    this.#routes.set("login", route);
    try {
      this.#onToken?.(token);
    } catch {
      // Sharing the Token is optional; the sign-in itself succeeded.
    }
  }

  async #refreshToken(): Promise<void> {
    if (!this.#refreshing) {
      this.#token = undefined;
      this.#refreshing = this.#authenticate().finally(() => {
        this.#refreshing = undefined;
      });
    }
    await this.#refreshing;
  }

  async #getCurrentUserValue(): Promise<unknown> {
    // The authenticated profile contract is v1/user, independently of the login API version.
    const preferred =
      this.#routes.get("user") === "my-profile.json" ? "my-profile.json" : "api.php/v1/user";
    try {
      const value = await this.#requestJson(preferred);
      this.#routes.set("user", preferred);
      return value;
    } catch (error) {
      if (
        preferred !== "my-profile.json" &&
        error instanceof ZenTaoError &&
        error.code === "unsupported_version"
      ) {
        const fallback = "my-profile.json";
        const value = await this.#requestJson(fallback);
        this.#routes.set("user", fallback);
        return value;
      }
      throw error;
    }
  }

  async #currentUser(): Promise<ZenTaoUser> {
    await this.#ensureAuthenticated();
    if (this.#user) return this.#user;
    if (!this.#userRequest) {
      this.#userRequest = this.#getCurrentUserValue()
        .then((value) => {
          const user = normalizeUser(decodeLegacyResponse(value), this.#account);
          if (user.displayName !== user.account)
            this.#userNames.set(user.account, user.displayName);
          if (user.id !== undefined && Number.isSafeInteger(user.id) && user.id > 0)
            this.#user = user;
          return user;
        })
        .finally(() => {
          this.#userRequest = undefined;
        });
    }
    return this.#userRequest;
  }

  async #currentUserId(): Promise<number> {
    const { id } = await this.#currentUser();
    if (id === undefined || !Number.isSafeInteger(id) || id < 1)
      throw new ZenTaoError("response_error", "当前登录用户缺少有效的 ID, 无法查询工作项");
    return id;
  }

  async #detail(kind: "task" | "bug", id: number): Promise<WorkItemDetail> {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new ZenTaoError("validation_error", "任务或 Bug ID 必须是正整数");
    }
    await this.#ensureAuthenticated();
    const version = this.#requireVersion();
    const routeKey = `${kind}Detail` as const;
    const options: RequestOptions = kind === "bug" ? { allowLargeJson: true } : {};
    let template = this.#routes.get(routeKey) ?? ROUTES[version][routeKey];
    let route = template.replace("{id}", String(id));
    try {
      const value = decodeLegacyResponse(await this.#requestJson(route, options));
      this.#routes.set(routeKey, template);
      return normalizeDetail(value, kind, this.#baseUrl);
    } catch (error) {
      if (
        template === ROUTES.v1[routeKey] ||
        !(error instanceof ZenTaoError) ||
        error.code !== "unsupported_version"
      )
        throw error;
      template = ROUTES.v1[routeKey];
      route = template.replace("{id}", String(id));
      const value = decodeLegacyResponse(await this.#requestJson(route, options));
      this.#routes.set(routeKey, template);
      return normalizeDetail(value, kind, this.#baseUrl);
    }
  }

  async #ensureAuthenticated(): Promise<void> {
    if (this.#refreshing || !this.#token || !this.#apiVersion) await this.#refreshToken();
  }

  /** Before a write: after a quiet period, a profile read signs in again if the session ended. */
  async #ensureLiveSession(): Promise<void> {
    await this.#ensureAuthenticated();
    if (Date.now() - this.#sessionOkAt < WRITE_SESSION_CHECK_MS) return;
    await this.#getCurrentUserValue();
  }

  #requireVersion(): ApiVersion {
    if (!this.#apiVersion) throw new ZenTaoError("unsupported_version", "尚未完成禅道接口探测");
    return this.#apiVersion;
  }

  async #requestJson(path: string, options: RequestOptions = {}): Promise<unknown> {
    let requestToken: string | undefined;
    const response = await this.#sendUsing(path, options, (request) => {
      requestToken = request.headers.Token;
      return this.#transport.request(request);
    });
    const secrets = [this.#password, requestToken ?? "", this.#token ?? ""];
    let value: unknown;
    try {
      value = parseJson(response, path, secrets);
    } catch (error) {
      // A missing module method comes back as a plain-text sentence on
      // classic ZenTao, e.g. "the module task has no recordworkhour method".
      if (
        response.status === 404 ||
        response.status === 405 ||
        /has no \w+ method/i.test(response.body)
      ) {
        throw new ZenTaoError("unsupported_version", `当前禅道不支持该接口 ${path.split("?")[0]}`, {
          status: response.status,
        });
      }
      throw error;
    }
    if (isUnsupportedRoute(response, value)) {
      throw new ZenTaoError("unsupported_version", `当前禅道不支持该接口 ${path.split("?")[0]}`, {
        status: response.status,
      });
    }
    this.#throwForStatus(response, value, secrets);
    const decoded = decodeLegacyResponse(value);
    if (isFailureResponse(decoded)) {
      throw new ZenTaoError(
        "validation_error",
        getSafeRemoteMessage(decoded, secrets) ?? "禅道拒绝了本次操作",
        { status: response.status },
      );
    }
    this.#rememberUserNames(decoded);
    return value;
  }

  #send(path: string, options: RequestOptions): Promise<ZenTaoResponse> {
    return this.#sendUsing(path, options, (request) => this.#transport.request(request));
  }

  async #sendUsing<T extends ZenTaoResponse>(
    path: string,
    options: RequestOptions,
    send: (request: ZenTaoRequest) => Promise<T>,
  ): Promise<T> {
    const authenticated = options.authenticated ?? true;
    const method = options.method ?? "GET";
    if (authenticated && this.#refreshing) await this.#refreshing;
    const token = this.#token;
    // A delayed rejection of an older session must not invalidate a newer login.
    const refresh = () =>
      token === this.#token ? this.#refreshToken() : this.#ensureAuthenticated();
    const read = method === "GET";
    const canRefresh = authenticated && read && (options.allowRefresh ?? true);
    const refreshAndRead = async () => {
      await refresh();
      return this.#sendUsing(path, { ...options, allowRefresh: false }, send);
    };
    const formBody = options.form
      ? new URLSearchParams(
          Object.entries(options.form).flatMap(([key, value]) =>
            value === undefined ? [] : ([[key, String(value)]] as Array<[string, string]>),
          ),
        ).toString()
      : undefined;
    const request: ZenTaoRequest = {
      url: resolveEndpoint(this.#baseUrl, path),
      ...(options.fileDownload ? { fileDownload: true } : {}),
      ...(options.allowLargeJson ? { allowLargeJson: true } : {}),
      ...(options.streamWorkItemList ? { streamWorkItemList: options.streamWorkItemList } : {}),
      method,
      headers: {
        Accept: "application/json",
        ...(options.multipart
          ? {
              "Content-Type": options.multipart.contentType,
              "Content-Length": String(options.multipart.body.byteLength),
            }
          : options.form
            ? { "Content-Type": "application/x-www-form-urlencoded" }
            : options.body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
        ...(authenticated && token ? { Token: token } : {}),
      },
      body:
        options.multipart?.body ??
        formBody ??
        (options.body === undefined ? undefined : JSON.stringify(options.body)),
      timeoutMs: Math.min(options.timeoutMs ?? this.#timeoutMs, this.#timeoutMs),
      tlsMode: this.#tlsMode,
    };
    let response: T;
    try {
      response = await send(request);
    } catch (error) {
      // A proxy can attach a large body to a confirmed authentication failure.
      if (canRefresh && error instanceof ZenTaoResponseSizeError && error.status === 401)
        return refreshAndRead();
      throw error;
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      const target =
        typeof location === "string" ? location : Array.isArray(location) ? location[0] : undefined;
      throw new ZenTaoError(
        "redirect_error",
        target?.includes("/users/sign_in")
          ? "目标地址似乎是 GitLab, 不是禅道服务, 请检查禅道地址"
          : "禅道请求被重定向, 请检查服务地址",
        { status: response.status },
      );
    }
    if (canRefresh && response.status === 401) return refreshAndRead();
    if (authenticated && isLoginRedirect(response)) {
      // Legacy routes answer an ended session with HTTP 200 and a login locate,
      // not 401. The server refused before running the method, so a read can
      // sign in again and retry; a write signs in for the next submit but is
      // never resubmitted here.
      if (canRefresh) return refreshAndRead();
      if (!read) await refresh().catch(() => undefined);
      throw new ZenTaoError(
        "session_expired",
        read
          ? "禅道登录已过期, 请刷新重试"
          : "禅道登录已过期, 本次没有提交. 已重新登录, 请再提交一次",
      );
    }
    const denied = authenticated ? deniedPrivilege(response) : undefined;
    if (denied) {
      const privilege = denied.module && denied.method ? ` ${denied.module}-${denied.method}` : "";
      throw new ZenTaoError(
        "permission_error",
        `当前禅道账号缺少权限${privilege}, 请联系禅道管理员在权限分组里开通`,
        { status: response.status },
      );
    }
    if (authenticated && token === this.#token && response.status >= 200 && response.status < 300)
      this.#sessionOkAt = Date.now();
    return response;
  }

  async #writeForm(
    path: string,
    form: Record<string, string | number | undefined>,
  ): Promise<ZenTaoWriteResult> {
    await this.#ensureLiveSession();
    if (typeof form.uid === "string") this.#assertUploadSession(form.uid);
    const value = decodeLegacyResponse(
      await this.#requestJson(path, { method: "POST", form, allowRefresh: false }),
    );
    if (isRecord(value)) {
      const message = getSafeRemoteMessage(value, [this.#password, this.#token ?? ""]);
      return message ? { ok: true, message } : { ok: true };
    }
    return { ok: true };
  }

  #validateId(id: number): void {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new ZenTaoError("validation_error", "任务或 Bug ID 必须是正整数");
    }
  }

  #assertUploadSession(uid: string): void {
    if (!this.#token || this.#uploadSessions.get(uid) !== this.#token)
      throw new ZenTaoError("authentication_error", "截图上传后登录会话已变化, 请重新提交");
  }

  #throwForStatus(
    response: ZenTaoResponse,
    value: unknown,
    secrets = [this.#password, this.#token ?? ""],
  ): void {
    if (response.status >= 200 && response.status < 300) return;
    const remote = getSafeRemoteMessage(value, secrets);
    if (response.status === 401) {
      throw new ZenTaoError("authentication_error", remote ?? "禅道用户名或密码错误", {
        status: 401,
      });
    }
    if (response.status === 403) {
      throw new ZenTaoError("permission_error", remote ?? "当前禅道账号无权执行此操作", {
        status: 403,
      });
    }
    throw new ZenTaoError(
      "http_error",
      redactSecrets(remote ?? `禅道请求失败, HTTP ${response.status}`, secrets),
      { status: response.status, retryable: response.status >= 500 },
    );
  }
}
