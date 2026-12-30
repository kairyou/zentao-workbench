import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import parser, { type Token } from "stream-json/parser.js";
import { extractList } from "./normalize.js";
import type { WorkItemKind } from "./types.js";

type JsonRecord = Record<string, unknown>;

const MAX_SUMMARY_CHARS = 4 * 1024 * 1024;
const MAX_PAGE_ROWS = 2000;
const MAX_CHILD_DEPTH = 20;
const MAX_EXECUTION_KEYS = 10_000;
// A server can place users before items. Bound that optional lookup until the assignees are known.
const MAX_NAMES_BEFORE_ROWS_CHARS = 512 * 1024;
const MAX_DISPLAY_NAME_CHARS = 256;

export class WorkItemListSizeError extends RangeError {}

const LIST_KEYS: Readonly<Record<WorkItemKind, ReadonlySet<string>>> = {
  bug: new Set(["bugs", "items"]),
  task: new Set(["tasks", "items"]),
  story: new Set(["stories", "items"]),
};

const COMMON_ITEM_FIELDS = [
  "id",
  "name",
  "title",
  "status",
  "statusName",
  "statusLabel",
  "assignedTo",
  "assignedToRealName",
  "estStarted",
  "startDate",
  "begin",
  "deadline",
  "pri",
  "priority",
  "lastEditedDate",
  "editedDate",
  "openedDate",
  "closedDate",
  "resolvedDate",
  "project",
  "execution",
  "product",
  "productName",
  "productTitle",
] as const;

const TYPE_FIELDS = ["type", "typeName", "typeLabel"] as const;
const ITEM_FIELDS: Readonly<Record<WorkItemKind, ReadonlySet<string>>> = {
  bug: new Set([
    ...COMMON_ITEM_FIELDS,
    "severity",
    "confirmed",
    ...TYPE_FIELDS,
    "closedBy",
    "resolvedBy",
    "resolution",
  ]),
  task: new Set([
    ...COMMON_ITEM_FIELDS,
    ...TYPE_FIELDS,
    "finishedDate",
    "canceledDate",
    "children",
  ]),
  story: new Set([
    ...COMMON_ITEM_FIELDS,
    "stage",
    "stageName",
    "stageLabel",
    "type",
    "reviewedDate",
  ]),
};

const PERSON_OBJECT_FIELDS = new Set(["account", "realname", "realName", "name"]);
const ITEM_OBJECT_FIELDS = new Map<string, ReadonlySet<string>>([
  ["assignedTo", PERSON_OBJECT_FIELDS],
  ["closedBy", PERSON_OBJECT_FIELDS],
  ["resolvedBy", PERSON_OBJECT_FIELDS],
  ["product", new Set(["id", "name"])],
  ["status", new Set(["key", "name"])],
  ["stage", new Set(["key", "name"])],
  ["type", new Set(["key", "name", "value", "title"])],
]);

const PAGER_FIELDS = new Set(["recTotal", "recPerPage", "pageID", "pageTotal"]);
const EXECUTION_FIELDS = new Set(["id", "project", "status", "name"]);
const RESPONSE_FIELDS = new Set([
  "status",
  "result",
  "locate",
  "message",
  "error",
  "reason",
  "msg",
  "code",
  "page",
  "total",
  "limit",
]);

class ProjectionBudget {
  #remaining = MAX_SUMMARY_CHARS;

  retain(chars: number): void {
    this.#remaining -= chars;
    if (this.#remaining < 0)
      throw new WorkItemListSizeError("ZenTao work item list summary exceeds its size budget");
  }
}

class Tokens {
  constructor(
    readonly iterator: AsyncIterator<Token>,
    readonly budget: ProjectionBudget,
  ) {}

  async next(): Promise<Token> {
    const next = await this.iterator.next();
    if (next.done) throw new SyntaxError("Incomplete ZenTao work item list JSON");
    return next.value;
  }

  async *stringChunks(): AsyncGenerator<string> {
    for (;;) {
      const token = await this.next();
      if (token.name === "endString") return;
      if (token.name !== "stringChunk") throw new SyntaxError("Invalid ZenTao JSON string");
      yield token.value;
    }
  }

  async skip(token: Token): Promise<undefined> {
    if (token.name === "startString") {
      for (let next = await this.next(); next.name !== "endString"; next = await this.next()) {
        // Do not retain chunks from skipped strings.
      }
    } else if (token.name === "startObject" || token.name === "startArray") {
      let depth = 1;
      while (depth > 0) {
        const next = await this.next();
        if (next.name === "startObject" || next.name === "startArray") depth++;
        else if (next.name === "endObject" || next.name === "endArray") depth--;
      }
    }
    return undefined;
  }

  async scalar(token: Token): Promise<unknown> {
    switch (token.name) {
      case "startString": {
        const parts: string[] = [];
        for await (const part of this.stringChunks()) {
          this.budget.retain(part.length);
          parts.push(part);
        }
        return parts.join("");
      }
      case "numberValue":
        return Number(token.value);
      case "nullValue":
      case "trueValue":
      case "falseValue":
        return token.value;
      default:
        return this.skip(token);
    }
  }
}

async function readObject(
  tokens: Tokens,
  readField: (key: string, token: Token, object: JsonRecord) => Promise<unknown>,
): Promise<JsonRecord> {
  const object: JsonRecord = Object.create(null);
  for (let key = await tokens.next(); key.name !== "endObject"; key = await tokens.next()) {
    if (key.name !== "keyValue") throw new SyntaxError("Invalid ZenTao JSON object");
    const value = await readField(key.value, await tokens.next(), object);
    if (value === undefined) delete object[key.value];
    else {
      tokens.budget.retain(key.value.length + 16);
      object[key.value] = value;
    }
  }
  return object;
}

function readFields(tokens: Tokens, fields: ReadonlySet<string>): Promise<JsonRecord> {
  return readObject(tokens, (key, value) =>
    fields.has(key) ? tokens.scalar(value) : tokens.skip(value),
  );
}

async function readItem(
  tokens: Tokens,
  token: Token,
  kind: WorkItemKind,
  rowCount: { count: number },
  depth: number,
): Promise<unknown> {
  if (token.name !== "startObject") {
    await tokens.skip(token);
    return null;
  }
  const allowedFields = ITEM_FIELDS[kind];
  return readObject(tokens, (key, value) => {
    if (!allowedFields.has(key)) return tokens.skip(value);
    if (kind === "task" && key === "children") {
      if (value.name === "startArray" || value.name === "startObject") {
        if (depth >= MAX_CHILD_DEPTH)
          throw new RangeError("ZenTao task children exceed depth limit");
        return readItems(tokens, value, kind, rowCount, depth + 1);
      }
      return tokens.scalar(value);
    }
    const fields = ITEM_OBJECT_FIELDS.get(key);
    return fields && value.name === "startObject"
      ? readFields(tokens, fields)
      : tokens.scalar(value);
  });
}

async function readItems(
  tokens: Tokens,
  token: Token,
  kind: WorkItemKind,
  rowCount: { count: number },
  depth: number,
): Promise<unknown> {
  const listKey = kind === "bug" ? "bugs" : kind === "task" ? "tasks" : "stories";
  if (token.name === "startObject") {
    return readObject(tokens, (key, value) => {
      if (depth === 0 && key === listKey && value.name === "startArray")
        return readItems(tokens, value, kind, rowCount, depth);
      if (++rowCount.count > MAX_PAGE_ROWS)
        throw new WorkItemListSizeError("ZenTao work item page has too many rows");
      return readItem(tokens, value, kind, rowCount, depth);
    });
  }
  if (token.name !== "startArray") return tokens.scalar(token);
  const items: unknown[] = [];
  for (let row = await tokens.next(); row.name !== "endArray"; row = await tokens.next()) {
    if (++rowCount.count > MAX_PAGE_ROWS)
      throw new WorkItemListSizeError("ZenTao work item page has too many rows");
    tokens.budget.retain(16);
    items.push(await readItem(tokens, row, kind, rowCount, depth));
  }
  return items;
}

function collectAssignedAccounts(
  rows: unknown,
  kind: WorkItemKind,
  accounts: Set<string>,
  depth = 0,
) {
  if (!rows || typeof rows !== "object" || depth > MAX_CHILD_DEPTH) return;
  const list = Array.isArray(rows) ? rows : Object.values(rows);
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as JsonRecord;
    const assignee = record.assignedTo;
    const account =
      typeof assignee === "string" ? assignee : (assignee as JsonRecord | null)?.account;
    if (typeof account === "string" && account.trim()) accounts.add(account.trim());
    if (kind === "task" && record.children)
      collectAssignedAccounts(record.children, kind, accounts, depth + 1);
  }
}

function assignedAccounts(list: JsonRecord, kind: WorkItemKind): Set<string> {
  const accounts = new Set<string>();
  collectAssignedAccounts(extractList(list, kind), kind, accounts);
  return accounts;
}

async function readUsers(tokens: Tokens, token: Token, accounts?: ReadonlySet<string>) {
  if (token.name !== "startObject") return tokens.skip(token);
  const names: Record<string, string> = Object.create(null);
  let remaining = MAX_NAMES_BEFORE_ROWS_CHARS;
  for (let key = await tokens.next(); key.name !== "endObject"; key = await tokens.next()) {
    if (key.name !== "keyValue") throw new SyntaxError("Invalid ZenTao users dictionary");
    const value = await tokens.next();
    const account = key.value.trim();
    if (
      value.name !== "startString" ||
      key.value.length > MAX_DISPLAY_NAME_CHARS ||
      !account ||
      (accounts ? !accounts.has(account) : remaining <= 0)
    ) {
      await tokens.skip(value);
      continue;
    }
    let name = "";
    for await (const part of tokens.stringChunks()) {
      if (name.length <= MAX_DISPLAY_NAME_CHARS) {
        name += part.slice(0, MAX_DISPLAY_NAME_CHARS + 1 - name.length);
      }
    }
    if (name.length > MAX_DISPLAY_NAME_CHARS) continue;
    names[account] = name;
    remaining -= account.length + name.length + 32;
  }
  return names;
}

async function readExecutionMap(tokens: Tokens, token: Token): Promise<unknown> {
  if (token.name !== "startObject") return tokens.skip(token);
  const executions: Record<string, string> = Object.create(null);
  let count = 0;
  for (let key = await tokens.next(); key.name !== "endObject"; key = await tokens.next()) {
    if (key.name !== "keyValue") throw new SyntaxError("Invalid ZenTao executions dictionary");
    await tokens.skip(await tokens.next());
    const id = key.value.trim();
    if (!id || !Number.isFinite(Number(id))) continue;
    if (++count > MAX_EXECUTION_KEYS)
      throw new WorkItemListSizeError("ZenTao execution list exceeds key budget");
    tokens.budget.retain(id.length + 8);
    executions[id] = "";
  }
  return executions;
}

async function readList(
  tokens: Tokens,
  kind: WorkItemKind,
  decodeData: boolean,
): Promise<JsonRecord> {
  const listKeys = LIST_KEYS[kind];
  const rowCount = { count: 0 };
  const list = await readObject(tokens, async (key, token, result) => {
    if (listKeys.has(key)) return readItems(tokens, token, kind, rowCount, 0);
    switch (key) {
      case "pager":
        return token.name === "startObject"
          ? readFields(tokens, PAGER_FIELDS)
          : tokens.scalar(token);
      case "execution":
        return kind === "task" && token.name === "startObject"
          ? readFields(tokens, EXECUTION_FIELDS)
          : tokens.skip(token);
      case "executions":
        return kind === "task" ? readExecutionMap(tokens, token) : tokens.skip(token);
      case "users": {
        const hasRows = [...listKeys].some((candidate) => Object.hasOwn(result, candidate));
        const accounts = hasRows ? assignedAccounts(result, kind) : undefined;
        return readUsers(tokens, token, accounts);
      }
      case "data":
        if (token.name === "startObject") return readList(tokens, kind, false);
        if (token.name === "startArray") return readItems(tokens, token, kind, rowCount, 0);
        if (decodeData && token.name === "startString") {
          // Classic ZenTao encodes its entire view as a string inside the response.
          return JSON.stringify(await parseList(tokens.stringChunks(), tokens.budget, kind, false));
        }
        return tokens.skip(token);
      default:
        return RESPONSE_FIELDS.has(key) ? tokens.scalar(token) : tokens.skip(token);
    }
  });
  if (list.users) {
    const accounts = assignedAccounts(list, kind);
    for (const key of Object.keys(list.users)) {
      if (!accounts.has(key)) delete (list.users as JsonRecord)[key];
    }
  }
  return list;
}

function parseList(
  source: AsyncIterable<Uint8Array | string>,
  budget: ProjectionBudget,
  kind: WorkItemKind,
  decodeData: boolean,
): Promise<JsonRecord> {
  return pipeline(
    Readable.from(source),
    parser.asStream({
      packStrings: false,
      streamKeys: false,
      streamNumbers: false,
      maxDepth: 64,
      maxPackedLength: 4096,
    }),
    async (source: AsyncIterable<Token>) => {
      const tokens = new Tokens(source[Symbol.asyncIterator](), budget);
      if ((await tokens.next()).name !== "startObject")
        throw new SyntaxError("Invalid ZenTao work item list JSON");
      const list = await readList(tokens, kind, decodeData);
      if (!(await tokens.iterator.next()).done)
        throw new SyntaxError("Unexpected ZenTao work item list JSON content");
      return list;
    },
  );
}

export async function projectWorkItemListJson(
  source: AsyncIterable<Uint8Array>,
  kind: WorkItemKind,
): Promise<string> {
  return JSON.stringify(await parseList(source, new ProjectionBudget(), kind, true));
}
