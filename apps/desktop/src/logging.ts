type LogLevel = "info" | "error";

export interface DiagnosticLogEntry {
  at: string;
  level: LogLevel;
  source: "worker" | "panel";
  message: string;
}

const MAX_DIAGNOSTIC_LOGS = 200;
const MAX_LOG_MESSAGE_CHARS = 1000;
const diagnosticLogs: Array<Omit<DiagnosticLogEntry, "source">> = [];

export function readDiagnosticLogs(source: "worker" | "panel"): DiagnosticLogEntry[] {
  return diagnosticLogs.map((entry) => ({ ...entry, source }));
}

export function clearDiagnosticLogs(): void {
  diagnosticLogs.length = 0;
}

export function formatDiagnosticLogs(entries: readonly DiagnosticLogEntry[]): string {
  return entries
    .map((entry) => {
      const time = entry.at.replace("T", " ").slice(0, 19);
      return `[${time}] [${entry.source}] [${entry.level.toUpperCase()}] ${entry.message}`;
    })
    .join("\n");
}

export function logWorkbench(level: LogLevel, message: string): void {
  const safe =
    message.length > MAX_LOG_MESSAGE_CHARS
      ? `${message.slice(0, MAX_LOG_MESSAGE_CHARS)}...`
      : message;
  diagnosticLogs.push({ at: new Date().toISOString(), level, message: safe });
  if (diagnosticLogs.length > MAX_DIAGNOSTIC_LOGS) {
    diagnosticLogs.splice(0, diagnosticLogs.length - MAX_DIAGNOSTIC_LOGS);
  }
  try {
    console[level](`[ZenTao Workbench] ${safe}`);
  } catch {
    /* A host's logging failure must not affect the workbench. */
  }
}

type PanelOperation = "initialize" | "detail" | "export" | "view";

export function panelOperation(type: unknown): PanelOperation | undefined {
  switch (type) {
    case "webview/ready":
      return "initialize";
    case "workbench/select-view":
    case "workbench/project-kind":
      return "view";
    case "workbench/open-id":
    case "workbench/select-item":
    case "workbench/open-related":
    case "workbench/previous-item":
    case "workbench/next-item":
      return "detail";
    case "workbench/export-item":
    case "workbench/export-detail":
      return "export";
  }
}

export type PanelTrace = (stage: string, result: string, started: number, level?: LogLevel) => void;

export function panelTrace(id: string, operation: PanelOperation): PanelTrace {
  return (stage, result, started, level = "info") => {
    logWorkbench(
      level,
      `[panel ${id} ${operation}] ${stage}: ${result}, ${Math.round(performance.now() - started)} ms`,
    );
  };
}

export function hostRequestFailure(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  switch (code) {
    case "too_large":
      return "host payload exceeded size limit (too_large)";
    case "timeout":
      return "host request timed out (timeout)";
    case "unavailable":
    case "unknown_method":
    case "invalid_request":
    case "invalid_params":
    case "action_failed":
    case "consent_required":
    case "capability_denied":
    case "not_permitted":
    case "cancelled":
    case "rate_limited":
    case "conflict":
      return `host request rejected (${code})`;
  }
  const message = error instanceof Error ? error.message : "";
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || /\b(timeout|timed out)\b/i.test(message))
  )
    return "host request timed out";
  if (
    /\b(too large|max(?:imum)? bytes|byte (?:budget|limit)|more than 1 MiB|exceeds .{0,40} bytes)\b/i.test(
      message,
    )
  )
    return "host payload exceeded size limit";
  return "host request rejected";
}
