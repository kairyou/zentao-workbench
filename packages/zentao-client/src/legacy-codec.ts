import {
  describeNonZenTaoBody,
  maskSecrets,
  readablePageText,
  redactSecrets,
  ZenTaoError,
  ZenTaoResponseSizeError,
} from "./errors.js";
import { decodeLegacyResponse } from "./normalize.js";
import type { DeptRef, ZenTaoResponse } from "./types.js";

export type UnknownRecord = Record<string, unknown>;

/** Login errors that mean "try another API version", not "the user is wrong". */
export function isLoginProbeFailure(error: unknown): error is ZenTaoError {
  return (
    error instanceof ZenTaoError &&
    (error.code === "unsupported_version" || error.code === "login_probe_error")
  );
}

/**
 * ZenTao classic action endpoints may answer with an HTML preamble followed
 * by the actual JSON payload (`<html>...<script>...</script></head></html>\n{json}`).
 * Locate the first JSON object/array start after the last closing HTML tag
 * and retry parsing from there.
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

export function truncateBody(body: string, max = 300): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}...` : collapsed;
}

export function isShrinkableSizeError(error: unknown): error is ZenTaoResponseSizeError {
  return (
    error instanceof ZenTaoResponseSizeError &&
    error.status !== undefined &&
    error.status >= 200 &&
    error.status < 300 &&
    error.bodyShape !== "html"
  );
}

/** Requested accounts by lowercase, so a differently cased stored assignee still matches. */
export function accountLookup(accounts: readonly string[]): Map<string, string> {
  return new Map(accounts.map((account) => [account.toLowerCase(), account]));
}

export function scopedContainer(value: unknown, keys: readonly string[]): UnknownRecord {
  if (isRecord(value)) {
    if (keys.some((key) => value[key] && typeof value[key] === "object")) return value;
    if (isRecord(value.data)) return scopedContainer(value.data, keys);
  }
  throw new ZenTaoError("response_error", "禅道列表结构不完整, 已阻止摘要发送");
}

export function isFailureResponse(value: unknown): boolean {
  return (
    isRecord(value) &&
    [value.result, value.status].some(
      (entry) =>
        typeof entry === "string" && ["fail", "failed", "error"].includes(entry.toLowerCase()),
    )
  );
}

/** Classic routes can append a second JSON envelope to redirect after an error. */
export function legacyFailureBeforeRedirect(body: string): unknown {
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

export function parseJson(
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Legacy JSON routes answer a request without a live session with
 * `js::locate` to user-login: HTTP 200 and `{"status":"success","data":"{\"locate\":...}"}`.
 * See docs/research/zentao-session-expiry.md.
 */
export function isLoginRedirect(response: ZenTaoResponse): boolean {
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
export function deniedPrivilege(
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

export function valueAsNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * 在响应里按若干顶层键 (或它们嵌在 data 下) 收集记录列表.
 * ZenTao 同一类数据可能是数组, 也可能是 id->记录 的 map.
 */
export function collectRecords(value: unknown, keys: readonly string[]): UnknownRecord[] {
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
export function collectNumberKeys(value: unknown, key: string): number[] {
  const container = isRecord(value) ? value[key] : undefined;
  if (!isRecord(container)) return [];
  const ids: number[] = [];
  for (const candidate of Object.keys(container)) {
    const parsed = Number(candidate);
    if (Number.isFinite(parsed)) ids.push(parsed);
  }
  return ids;
}

export function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

export function deptUsers(value: unknown): Array<{ account: string; realname?: string }> {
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
export function walkDeptNodes(tree: unknown): DeptRef[] {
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
export function isDateTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value) &&
    Number.isFinite(Date.parse(value.replace(" ", "T"))) &&
    new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === value.slice(0, 10)
  );
}

export function localDateTime(): string {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60_000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 19).replace("T", " ");
}

export function localDate(): string {
  return localDateTime().slice(0, 10);
}

/** The form's raw `zt_bug` row; confirm and assign must echo it back. */
export function bugFormRecord(value: unknown, id: number): Record<string, unknown> {
  const bug = isRecord(value) && isRecord(value.bug) ? value.bug : undefined;
  if (!bug || valueAsNumber(bug.id) !== id)
    throw new ZenTaoError("response_error", "禅道未返回该 Bug 的当前信息");
  return bug;
}

/** Raw text columns; mailto may come back as an array on some versions. */
export function rawText(value: unknown): string {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string").join(",");
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

export function isValidDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return (
    date.getFullYear() === Number(match[1]) &&
    date.getMonth() === Number(match[2]) - 1 &&
    date.getDate() === Number(match[3])
  );
}

export function isPositiveHours(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function tokenFrom(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.token === "string") return value.token;
  if (isRecord(value.data) && typeof value.data.token === "string") return value.data.token;
  return undefined;
}

export function isUnsupportedRoute(response: ZenTaoResponse, value: unknown): boolean {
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
