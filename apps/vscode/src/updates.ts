import { createHash } from "node:crypto";
import { ResponseSizeLimitError, readLimitedBody } from "@zentao-workbench/net-kit/limited-body";
import { unzipSync } from "fflate";
import { gt, satisfies, valid, validRange } from "semver";
import { gatewayFetch as updateFetch } from "./network";

// Only these controlled messages may reach notifications or logs.
export class UpdateError extends Error {}

export function safeUpdateUrl(value: string): string {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return "[invalid URL]";
    return `${url.origin}${url.pathname}`;
  } catch {
    return "[invalid URL]";
  }
}

function errorChain(error: unknown): Array<{ name?: string; code?: string; message?: string }> {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();
  const result: Array<{ name?: string; code?: string; message?: string }> = [];
  while (queue.length && visited.size < 16) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || visited.has(current)) continue;
    visited.add(current);
    const entry = current as {
      name?: string;
      code?: string;
      message?: string;
      cause?: unknown;
      errors?: unknown[];
    };
    result.push(entry);
    if (entry.cause) queue.push(entry.cause);
    if (Array.isArray(entry.errors)) queue.push(...entry.errors.slice(0, 16));
  }
  return result;
}

/** Codes and standard error names are useful without echoing raw messages or URLs. */
export function updateFailureDetails(error: unknown): string {
  const chain = errorChain(error);
  const names = [
    ...new Set(
      chain
        .map((entry) => entry.name)
        .filter((name) =>
          [
            "Error",
            "TypeError",
            "SyntaxError",
            "AggregateError",
            "TimeoutError",
            "AbortError",
          ].includes(name ?? ""),
        ),
    ),
  ];
  const codes = [
    ...new Set(
      chain
        .map((entry) => entry.code)
        .filter(
          (code) =>
            typeof code === "string" &&
            /^(?:E[A-Z_0-9]{2,50}|UND_ERR_[A-Z_]{1,40}|HPE_[A-Z_]{1,40}|CERT_[A-Z_]{1,40}|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)$/.test(
              code,
            ),
        ),
    ),
  ];
  return [...names, ...codes].join(", ") || "no transport code";
}

export function updateFailureReason(error: unknown): string {
  if (error instanceof UpdateError) return error.message;
  if (error instanceof SyntaxError) return "更新清单或安装包元数据不是有效 JSON, 请检查发布文件";
  const chain = errorChain(error);
  if (chain.some((entry) => entry.name === "TimeoutError"))
    return "连接更新服务器超时, 请检查网络或 VPN";
  if (chain.some((entry) => entry.name === "AbortError" || entry.code === "UND_ERR_ABORTED"))
    return "更新连接被底层网络客户端中止, 请检查代理或网络连接";
  if (chain.some((entry) => entry.message === "bad port"))
    return "更新源端口被 HTTP 客户端限制, 请检查发布地址";
  if (
    chain.some(
      (entry) =>
        entry.message === "unexpected redirect" || entry.message === "redirect count exceeded",
    )
  )
    return "更新服务器返回重定向, 请配置直接访问清单和安装包的地址";
  const codes = chain.map((entry) => entry.code);
  if (
    [
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "CERT_HAS_EXPIRED",
      "ERR_TLS_CERT_ALTNAME_INVALID",
    ].some((code) => codes.includes(code))
  )
    return "更新服务器证书校验失败, 请为更新服务器配置有效证书";
  if (["ENOTFOUND", "EAI_AGAIN"].some((code) => codes.includes(code)))
    return "无法解析更新服务器地址, 请检查 DNS 或 VPN";
  if (
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "UND_ERR_CONNECT_TIMEOUT",
      "ENETUNREACH",
      "EHOSTUNREACH",
    ].some((code) => codes.includes(code))
  )
    return "无法连接更新服务器, 请检查网络, VPN 或服务器端口";
  return "无法完成更新请求, 请检查网络和更新源发布文件";
}

export interface UpdateManifest {
  schemaVersion: 1;
  extensionId: string;
  version: string;
  engines: { vscode: string };
  url: string;
  sha256: string;
}

export function updateUrl(value: string, base?: string): URL {
  const url = new URL(value, base);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    (base && url.origin !== new URL(base).origin)
  )
    throw new UpdateError("更新地址无效");
  return url;
}

export function parseManifest(value: unknown, feed: string, id: string): UpdateManifest {
  const m = value as UpdateManifest | undefined;
  if (
    m?.schemaVersion !== 1 ||
    m.extensionId !== id ||
    typeof m.version !== "string" ||
    !valid(m.version) ||
    typeof m.engines?.vscode !== "string" ||
    !validRange(m.engines.vscode) ||
    typeof m.url !== "string" ||
    typeof m.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(m.sha256)
  ) {
    throw new UpdateError("更新清单无效或扩展标识不匹配");
  }
  return { ...m, url: updateUrl(m.url, feed).href };
}

export function newerCompatible(m: UpdateManifest, current: string, ide: string): boolean {
  if (!valid(current) || !valid(ide)) throw new UpdateError("无法识别当前插件或 IDE 版本");
  return gt(m.version, current) && satisfies(ide, m.engines.vscode, { includePrerelease: true });
}

export function validateVsix(bytes: Uint8Array, m: UpdateManifest, ide: string): void {
  if (createHash("sha256").update(bytes).digest("hex").toLowerCase() !== m.sha256.toLowerCase())
    throw new UpdateError("更新包校验不一致, 文件站可能正在发布");
  const files = unzipSync(bytes, {
    filter: (file) => file.name === "extension/package.json" && file.originalSize <= 1024 * 1024,
  });
  const pkg = JSON.parse(Buffer.from(files["extension/package.json"] ?? []).toString("utf8"));
  if (
    `${pkg.publisher}.${pkg.name}` !== m.extensionId ||
    pkg.version !== m.version ||
    pkg.engines?.vscode !== m.engines.vscode ||
    !satisfies(ide, pkg.engines.vscode, { includePrerelease: true })
  )
    throw new UpdateError("更新包的标识, 版本或 IDE 要求与清单不一致");
}

export async function downloadUpdate(
  url: string,
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const target = updateUrl(url);
  target.searchParams.set("_update", String(Date.now()));
  signal.throwIfAborted();
  let response: Awaited<ReturnType<typeof updateFetch>>;
  try {
    response = await updateFetch(target, {
      redirect: "error",
      signal,
      headers: { "Cache-Control": "no-cache, no-store", Pragma: "no-cache" },
    });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new UpdateError(`更新服务器返回 HTTP ${response.status}, 请检查更新源路径或访问权限`);
  }
  if (!response.body) throw new UpdateError("更新服务器未返回有效数据");
  try {
    return await readLimitedBody(response.body, limit, {
      contentLength: response.headers.get("content-length"),
      signal,
    });
  } catch (error) {
    if (error instanceof ResponseSizeLimitError) throw new UpdateError("更新文件超过大小上限");
    throw error;
  }
}
