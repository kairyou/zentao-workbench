import type { IncomingMessage } from "node:http";
import * as http from "node:http";
import * as https from "node:https";
import { ZenTaoError, ZenTaoResponseSizeError } from "./errors.js";
import type {
  WorkItemKind,
  ZenTaoRequest,
  ZenTaoResponse,
  ZenTaoStreamResponse,
  ZenTaoTransport,
} from "./types.js";
import { projectWorkItemListJson, WorkItemListSizeError } from "./work-item-list-json.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_LARGE_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_STREAMED_LIST_BYTES = 64 * 1024 * 1024;
const TLS_TRUST_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
]);

function isTlsTrustError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    TLS_TRUST_ERROR_CODES.has(error.code)
  );
}

function openRequest(
  request: ZenTaoRequest,
  rejectUnauthorized: boolean,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const client = request.url.protocol === "https:" ? https : http;
    let incoming: IncomingMessage | undefined;
    const nativeRequest = client.request(
      request.url,
      {
        method: request.method,
        headers: request.headers,
        signal,
        ...(request.url.protocol === "https:" ? { rejectUnauthorized } : {}),
      },
      (response) => {
        incoming = response;
        // A stream can fail while the panel is between chunk requests.
        response.on("error", () => {});
        resolve(response);
      },
    );
    nativeRequest.setTimeout(request.timeoutMs, () => {
      const error = new ZenTaoError("timeout", "连接禅道超时", { retryable: true });
      incoming?.destroy(error);
      nativeRequest.destroy(error);
      reject(error);
    });
    nativeRequest.on("error", reject);
    if (request.body) nativeRequest.write(request.body);
    nativeRequest.end();
  });
}

function responseBodyShape(chunks: readonly Uint8Array[]): ZenTaoResponseSizeError["bodyShape"] {
  const prefix = Buffer.alloc(512);
  let size = 0;
  for (const chunk of chunks) {
    const portion = chunk.subarray(0, prefix.length - size);
    prefix.set(portion, size);
    size += portion.byteLength;
    if (size === prefix.length) break;
  }
  const first = prefix.toString("utf8", 0, size).trimStart()[0];
  if (first === "{" || first === "[") return "json";
  if (first === "<") return "html";
  return "unknown";
}

export async function bufferResponse(
  response: ZenTaoStreamResponse,
  {
    allowLargeJson = false,
    streamWorkItemList,
  }: { allowLargeJson?: boolean; streamWorkItemList?: WorkItemKind } = {},
): Promise<ZenTaoResponse> {
  try {
    const chunks: Uint8Array[] = [];
    const input = response.stream[Symbol.asyncIterator]();
    const remaining = { [Symbol.asyncIterator]: () => input };
    let size = 0;
    let limit = MAX_RESPONSE_BYTES;
    let bodyShape: ZenTaoResponseSizeError["bodyShape"] | undefined;
    const tooLarge = (limitBytes: number) => {
      const contentType = response.headers["content-type"];
      return new ZenTaoResponseSizeError(
        response.status,
        Array.isArray(contentType) ? contentType[0] : contentType,
        size,
        limitBytes,
        bodyShape ?? "unknown",
      );
    };
    for await (const chunk of remaining) {
      size += chunk.byteLength;
      chunks.push(chunk);
      if (size <= limit) continue;
      bodyShape ??= responseBodyShape(chunks);
      // Classic .json routes may declare text/html even when the body starts with JSON.
      if (response.status >= 200 && response.status < 300 && bodyShape === "json") {
        if (streamWorkItemList) {
          async function* replay(): AsyncGenerator<Uint8Array> {
            if (size > MAX_STREAMED_LIST_BYTES) throw tooLarge(MAX_STREAMED_LIST_BYTES);
            yield* chunks;
            chunks.length = 0;
            for await (const next of remaining) {
              size += next.byteLength;
              if (size > MAX_STREAMED_LIST_BYTES) throw tooLarge(MAX_STREAMED_LIST_BYTES);
              yield next;
            }
          }
          try {
            const body = await projectWorkItemListJson(replay(), streamWorkItemList);
            return {
              status: response.status,
              headers: response.headers,
              body,
              receivedBytes: size,
            };
          } catch (cause) {
            if (cause instanceof ZenTaoError) throw cause;
            if (cause instanceof WorkItemListSizeError) throw tooLarge(MAX_RESPONSE_BYTES);
            throw new ZenTaoError("response_error", "禅道工作项列表响应无法解析为有效摘要", {
              status: response.status,
              cause,
            });
          }
        }
        if (allowLargeJson) limit = MAX_LARGE_JSON_RESPONSE_BYTES;
      }
      if (size > limit) throw tooLarge(limit);
    }
    const bodyBytes = Buffer.concat(chunks, size);
    return {
      status: response.status,
      headers: response.headers,
      body: bodyBytes.toString("utf8"),
      bodyBytes,
    };
  } finally {
    response.close();
  }
}

/** What to check when ZenTao cannot be reached; the IDE passes its own proxy settings hint. */
const SERVER_NETWORK_HINT = "请检查本机到禅道地址的网络, 代理 (HTTP_PROXY / NO_PROXY) 和防火墙";

export class NodeZenTaoTransport implements ZenTaoTransport {
  readonly #networkHint: string;

  constructor(options: { networkHint?: string } = {}) {
    this.#networkHint = options.networkHint ?? SERVER_NETWORK_HINT;
  }

  async request(request: ZenTaoRequest): Promise<ZenTaoResponse> {
    return bufferResponse(
      await this.requestStream(request, AbortSignal.timeout(request.timeoutMs)),
      {
        allowLargeJson: request.method === "GET" && request.allowLargeJson === true,
        streamWorkItemList: request.method === "GET" ? request.streamWorkItemList : undefined,
      },
    );
  }

  async requestStream(request: ZenTaoRequest, signal: AbortSignal): Promise<ZenTaoStreamResponse> {
    const headersTimeout = new AbortController();
    const timer = setTimeout(
      () => headersTimeout.abort(new DOMException("Request timed out", "TimeoutError")),
      request.timeoutMs,
    );
    const response = await this.#open(
      request,
      AbortSignal.any([signal, headersTimeout.signal]),
    ).finally(() => clearTimeout(timer));
    const failure = (error: unknown) => this.#failure(error, request, signal);
    return {
      status: response.statusCode ?? 0,
      headers: response.headers,
      stream: {
        async *[Symbol.asyncIterator]() {
          try {
            for await (const chunk of response) yield chunk as Buffer;
          } catch (error) {
            throw failure(error);
          }
        },
      },
      close: () => {
        if (!response.readableEnded) response.destroy();
      },
    };
  }

  async #open(request: ZenTaoRequest, signal: AbortSignal): Promise<IncomingMessage> {
    try {
      if (request.url.protocol !== "https:" || request.tlsMode === "insecure")
        return await openRequest(request, request.tlsMode !== "insecure", signal);
      try {
        return await openRequest(request, true, signal);
      } catch (error) {
        if (request.tlsMode === "auto" && isTlsTrustError(error))
          return await openRequest(request, false, signal);
        throw error;
      }
    } catch (error) {
      throw this.#failure(error, request, signal);
    }
  }

  #failure(error: unknown, request: ZenTaoRequest, signal: AbortSignal): ZenTaoError {
    if (error instanceof ZenTaoError) return error;
    if (signal.aborted && signal.reason?.name === "TimeoutError")
      return new ZenTaoError("timeout", "连接禅道超时", { retryable: true });
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return new ZenTaoError(
      "network_error",
      `无法连接禅道${code ? ` (${code})` : ""}. ${this.#networkHint} (禅道地址: ${request.url.protocol}//${request.url.host})`,
      { cause: error, retryable: true },
    );
  }
}
