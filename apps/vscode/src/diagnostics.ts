import { type ApiService, traceHttpRequest } from "@zentao-workbench/workbench/service";

export type { ApiService } from "@zentao-workbench/workbench/service";

type Sink = (service: ApiService, level: "info" | "error", message: string) => void;
let sink: Sink | undefined;
let sequence = 0;
let captureNext = false;
let detailsEnabled = () => false;
export const MODEL_DETAILS_SETTING = "devToolkit.diagnostics.modelApiDetails";

export function captureNextModelRequest() {
  captureNext = true;
  apiLog(
    "Model API",
    "info",
    "Detailed capture armed for the next generation or connection test. Credentials and staged input are omitted; model output may contain source text.",
  );
}

export function beginModelCapture(key: string) {
  const single = captureNext;
  if (!single && !detailsEnabled()) return undefined;
  captureNext = false;
  const id = ++sequence;
  const redactText = (text: string) => {
    let clean = key ? text.split(key).join("[REDACTED]") : text;
    clean = clean.replace(/\bBearer\s+[^\s"'<>]+/gi, "Bearer [REDACTED]");
    return clean.replace(
      /((?:api[_-]?key|password|passwd|access[_-]?token|refresh[_-]?token)["']?\s*[=:]\s*["']?)[^\s"',;]+/gi,
      "$1[REDACTED]",
    );
  };
  const serialize = (value: unknown) =>
    JSON.stringify(
      value,
      (name, item) => {
        if (
          /^(authorization|x-api-key|api[_-]?key|password|passwd|cookie|set-cookie|access[_-]?token|refresh[_-]?token|session[_-]?id)$/i.test(
            name,
          )
        )
          return "[REDACTED]";
        return typeof item === "string" ? redactText(item) : item;
      },
      2,
    );
  const write = (part: string, value: unknown) => {
    if (!single && !detailsEnabled()) return;
    try {
      const text = serialize(value) ?? "null";
      const limit = 131_072;
      apiLog(
        "Model API",
        "info",
        `[capture ${id} ${part}]\n${text.slice(0, limit)}${text.length > limit ? "\n[diagnostic output truncated at 131072 characters]" : ""}`,
      );
    } catch {
      apiLog("Model API", "error", `[capture ${id}] Could not serialize diagnostic content`);
    }
  };
  return {
    request(body: Record<string, unknown>) {
      const summary = { ...body };
      if (typeof summary.input === "string")
        summary.input = `[input omitted, ${[...summary.input].length} characters]`;
      if (Array.isArray(summary.messages))
        summary.messages = summary.messages.map((message) =>
          message.role === "user"
            ? {
                ...message,
                content: `[input omitted, ${typeof message.content === "string" ? [...message.content].length : 0} characters]`,
              }
            : message,
        );
      write("request body, user input omitted", summary);
    },
    response(raw: string) {
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        value = raw;
      }
      write("response body", value);
    },
  };
}

export function configureDiagnostics(value: Sink, enabled = () => false) {
  sink = value;
  detailsEnabled = enabled;
  return {
    dispose: () => {
      if (sink === value) {
        sink = undefined;
        captureNext = false;
        detailsEnabled = () => false;
      }
    },
  };
}

/** Ordinary logs use fixed messages; captured content must pass through redaction. */
export function apiLog(service: ApiService, level: "info" | "error", message: string) {
  try {
    sink?.(service, level, message);
  } catch {
    /* Diagnostics must not break requests. */
  }
}

export function traceHttp<T extends { status: number }>(
  service: ApiService,
  url: string | URL,
  method: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return traceHttpRequest(
    (level, message) => apiLog(service, level, message),
    service,
    url,
    method,
    run,
    signal,
  );
}
