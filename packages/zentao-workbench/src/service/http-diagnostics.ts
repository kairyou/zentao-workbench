import {
  NodeZenTaoTransport,
  ZenTaoError,
  ZenTaoResponseSizeError,
  type ZenTaoTransport,
} from "@zentao-workbench/client";

export type ApiService = "Model API" | "ZenTao API";
export type DiagnosticLog = (level: "info" | "error", message: string) => void;

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
  "UND_ERR_CONNECT_TIMEOUT",
]);

let requestSequence = 0;

function endpoint(value: string | URL, service: ApiService): string {
  try {
    const url = new URL(value);
    if (service === "ZenTao API") {
      // Only expose recognized routes. Custom prefixes and path arguments can contain secrets.
      const rest = url.pathname.match(
        /\/(?:api\.php\/)?v[12]\/(?:tasks|bugs|stories|user|users|tokens|projects|executions|products)(?:\/\d+(?:\/(?:tasks|bugs|stories|executions))?)?\/?$/,
      )?.[0];
      const legacy = url.pathname.match(
        /\/(?:my-profile|user-(?:task|bug|story)-\d+(?:-(?:story-)?(?:assignedTo|finishedBy|resolvedBy|closedBy|canceledBy)(?:-(?:id|finishedDate|resolvedDate|closedDate|canceledDate)_desc)?-\d+-\d+-\d+)?|(?:task|bug|story)-view-\d+)\.json$/,
      )?.[0];
      const route = rest ?? legacy;
      if (route) {
        const prefix = url.pathname.length > route.length ? "/..." : "";
        return `${url.origin}${prefix}${route}`;
      }
    }
    // Omit credentials, queries and arbitrary path segments, including gateway prefixes.
    const modelRoute = url.pathname.match(/\/(chat\/completions|responses|messages|models)$/)?.[1];
    const legacyRoute = url.pathname.match(
      /\/(api|user|my|task|bug|file|program|project|execution|company)-/,
    )?.[1];
    const restRoute = url.pathname.match(
      /\/(tasks|bugs|users|tokens|projects|executions|products)(?:\/|$)/,
    )?.[1];
    return `${url.origin}/.../${modelRoute ?? restRoute ?? (legacyRoute ? `${legacyRoute}-[route]` : "[route]")}`;
  } catch {
    return "[invalid URL]";
  }
}

function transportFailure(error: unknown): string | undefined {
  const code = (value: unknown) =>
    value && typeof value === "object" && "code" in value ? value.code : undefined;
  const cause = error && typeof error === "object" && "cause" in error ? error.cause : undefined;
  return [code(error), code(cause)].find(
    (value): value is string => typeof value === "string" && NETWORK_ERROR_CODES.has(value),
  );
}

export function zenTaoFailure(error: unknown): string {
  if (!(error instanceof ZenTaoError)) return "unexpected error";
  const status = error.status === undefined ? "" : ` (HTTP ${error.status})`;
  if (error instanceof ZenTaoResponseSizeError)
    return `response too large${status}, declared format: ${error.format}, received at least ${error.receivedBytes} bytes, limit ${error.limitBytes} bytes, body starts with: ${error.bodyShape}`;
  const reason =
    error.code === "response_error" && error.cause instanceof SyntaxError
      ? "invalid JSON"
      : (transportFailure(error) ?? error.code);
  return `${reason}${status}`;
}

function startHttpTrace(
  log: DiagnosticLog,
  service: ApiService,
  url: string | URL | undefined,
  method: string,
  signal?: AbortSignal,
) {
  const write: DiagnosticLog = (level, message) => {
    try {
      log(level, message);
    } catch {
      /* Diagnostics must not break requests. */
    }
  };
  const id = ++requestSequence;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const verb = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method) ? method : "HTTP";
  write("info", `[request ${id}] ${verb} ${url ? endpoint(url, service) : "[file download]"}`);
  return {
    response(status: number, bytes?: number) {
      write(
        status >= 400 ? "error" : "info",
        `[request ${id}] HTTP ${status}, ${elapsed()} ms${bytes === undefined ? "" : `, ${bytes} bytes`}`,
      );
    },
    failure(error: unknown) {
      const reason = signal?.aborted
        ? "cancelled or timed out"
        : error instanceof ZenTaoError
          ? zenTaoFailure(error)
          : (transportFailure(error) ?? "transport error");
      write("error", `[request ${id}] ${reason}, ${elapsed()} ms`);
    },
  };
}

export async function traceHttpRequest<
  T extends { status: number; body?: unknown; bodyBytes?: Uint8Array; receivedBytes?: number },
>(
  log: DiagnosticLog,
  service: ApiService,
  url: string | URL | undefined,
  method: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const trace = startHttpTrace(log, service, url, method, signal);
  try {
    const response = await run();
    const bytes =
      service === "ZenTao API"
        ? (response.receivedBytes ??
          response.bodyBytes?.byteLength ??
          (typeof response.body === "string" ? Buffer.byteLength(response.body) : undefined))
        : undefined;
    trace.response(response.status, bytes);
    return response;
  } catch (error) {
    trace.failure(error);
    throw error;
  }
}

export function loggedZenTaoTransport(
  log: DiagnosticLog,
  options?: ConstructorParameters<typeof NodeZenTaoTransport>[0],
): ZenTaoTransport {
  const transport = new NodeZenTaoTransport(options);
  return {
    request: (request) =>
      traceHttpRequest(
        log,
        "ZenTao API",
        request.fileDownload ? undefined : request.url,
        request.method,
        () => transport.request(request),
      ),
    async requestStream(request, signal) {
      const trace = startHttpTrace(log, "ZenTao API", undefined, request.method, signal);
      try {
        const response = await transport.requestStream(request, signal);
        let bytes = 0;
        let logged = false;
        const finish = (report: () => void) => {
          if (logged) return;
          logged = true;
          signal.removeEventListener("abort", cancelled);
          report();
        };
        const cancelled = () => finish(() => trace.failure(signal.reason));
        signal.addEventListener("abort", cancelled, { once: true });
        if (signal.aborted) cancelled();
        return {
          ...response,
          stream: {
            async *[Symbol.asyncIterator]() {
              try {
                for await (const chunk of response.stream) {
                  bytes += chunk.byteLength;
                  yield chunk;
                }
                finish(() => trace.response(response.status, bytes));
              } catch (error) {
                finish(() => trace.failure(error));
                throw error;
              } finally {
                response.close();
              }
            },
          },
          close() {
            response.close();
            finish(() => trace.response(response.status, bytes));
          },
        };
      } catch (error) {
        trace.failure(error);
        throw error;
      }
    },
  };
}
