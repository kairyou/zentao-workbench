export type ZenTaoErrorCode =
  | "config_error"
  | "unsafe_url"
  | "redirect_error"
  | "authentication_error"
  /** The saved Token's session ended on the server; the password is still valid. */
  | "session_expired"
  | "permission_error"
  | "unsupported_version"
  | "login_probe_error"
  | "http_error"
  | "network_error"
  | "timeout"
  | "response_error"
  | "validation_error";

export class ZenTaoError extends Error {
  readonly code: ZenTaoErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  /** Full upstream reply when it could not be parsed, for diagnosis; callers redact before showing it. */
  readonly body?: string;

  constructor(
    code: ZenTaoErrorCode,
    message: string,
    options: { status?: number; retryable?: boolean; cause?: unknown; body?: string } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ZenTaoError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.body = options.body;
  }
}

export class ZenTaoResponseSizeError extends ZenTaoError {
  readonly format: "json" | "html" | "image" | "unknown";

  constructor(
    status: number,
    contentType: string | undefined,
    readonly receivedBytes: number,
    readonly limitBytes: number,
    readonly bodyShape: "json" | "html" | "unknown",
  ) {
    super("response_error", `禅道响应内容过大 (上限 ${limitBytes / (1024 * 1024)} MiB)`, {
      status,
    });
    this.name = "ZenTaoResponseSizeError";
    const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType === "application/json" || mediaType?.endsWith("+json")) this.format = "json";
    else if (mediaType === "text/html" || mediaType === "application/xhtml+xml")
      this.format = "html";
    else if (mediaType?.startsWith("image/")) this.format = "image";
    else this.format = "unknown";
  }
}

export function maskSecrets(value: string, secrets: readonly string[]): string {
  const patterns = new Set(
    secrets.filter(Boolean).flatMap((secret) => [secret, encodeURIComponent(secret)]),
  );
  for (const pattern of [...patterns].sort((a, b) => b.length - a.length))
    value = value.replaceAll(pattern, "***");
  return value;
}

export function redactSecrets(value: string, secrets: readonly string[]): string {
  return maskSecrets(value, secrets).slice(0, 500);
}

/** Strings inside a field-error object or array, nested at most a few levels. */
function fieldMessages(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (depth > 3 || !value || typeof value !== "object") return [];
  return Object.values(value).flatMap((entry) => fieldMessages(entry, depth + 1));
}

export function getSafeRemoteMessage(
  body: unknown,
  secrets: readonly string[],
): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  for (const key of ["message", "error", "reason", "msg"]) {
    if (typeof record[key] === "string" && record[key].length > 0) {
      return redactSecrets(record[key], secrets);
    }
    // Form validation answers with field errors, e.g. {"work[1]": ["工作内容不能为空"]}.
    const fields = fieldMessages(record[key]);
    if (fields.length) return redactSecrets([...new Set(fields)].slice(0, 5).join("; "), secrets);
  }
  return undefined;
}

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (raw, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? raw;
    const code =
      name[1] === "x" || name[1] === "X"
        ? Number.parseInt(name.slice(2), 16)
        : Number(name.slice(1));
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : raw;
  });
}

function decodeJsString(text: string): string {
  return text.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_raw, escaped: string) => {
    if (escaped[0] === "u") return String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
    return escaped === "n" ? " " : escaped;
  });
}

/**
 * Readable text of a non-JSON reply (a ZenTao deny page, login redirect or PHP error):
 * alert messages, title and visible text, without scripts, URLs or session-like tokens.
 */
export function readablePageText(
  body: string,
  max = 200,
  secrets: readonly string[] = [],
): string | undefined {
  const parts: string[] = [];
  for (const match of body.matchAll(/\balert\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g))
    parts.push(decodeJsString(match[2] ?? ""));
  if (/user-login|[?&]m=user&f=login/i.test(body)) parts.push("跳转到禅道登录页");
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1];
  if (title) parts.push(decodeEntities(title));
  parts.push(
    decodeEntities(
      body.replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " "),
    ),
  );
  const seen = new Set<string>();
  const text = parts
    .map((part) =>
      maskSecrets(part, secrets)
        .replace(/https?:\/\/\S+/gi, "[URL]")
        .replace(/\b(?=[a-z0-9_-]*\d)[a-z0-9_-]{20,}\b/gi, "***")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((part) => part && !seen.has(part) && seen.add(part))
    .join(" | ");
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/**
 * Recognizes well-known non-ZenTao services from an HTML response body so
 * users who paste the wrong URL get an actionable hint instead of a generic
 * parse error. Returns a friendly message, or undefined when unrecognized.
 */
export function describeNonZenTaoBody(
  body: string,
  headers: Record<string, string | string[] | undefined> = {},
): string | undefined {
  const headerText = Object.entries(headers)
    .map(([key, value]) => `${key}:${Array.isArray(value) ? value.join(",") : value}`)
    .join("\n");
  if (/squid/i.test(headerText) || /squid software foundation/i.test(body)) {
    return "请求被 Squid 代理拦截, 本机代理未放行禅道地址, 请将禅道地址加入系统代理例外(或不走代理)后重试";
  }
  // ZenTao pages mention GitLab (DevOps integration), so check for ZenTao first.
  if (/zentaopms|zentao/i.test(body) || /zentaopms|zentao/i.test(headerText)) {
    return undefined;
  }
  if (/gitlab/i.test(headerText) || /gitlab|users\/sign_in/i.test(body)) {
    return "目标地址似乎是 GitLab, 不是禅道服务, 请检查禅道地址";
  }
  if (/<html[\s>]/i.test(body) || /<b>fatal error<\/b>|fatal error/i.test(body)) {
    if (/jenkins/i.test(body)) return "目标地址似乎是 Jenkins, 不是禅道服务, 请检查禅道地址";
    if (/sonarqube/i.test(body)) return "目标地址似乎是 SonarQube, 不是禅道服务, 请检查禅道地址";
    if (/jira/i.test(body)) return "目标地址似乎是 Jira, 不是禅道服务, 请检查禅道地址";
    return "目标地址返回了网页而不是禅道接口数据, 请确认该地址是禅道服务";
  }
  return undefined;
}
