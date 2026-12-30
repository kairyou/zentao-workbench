/**
 * 服务端发 HTTP 请求的共用部分: 按连接决定是否校验 HTTPS 证书, 以及连不上时说清原因.
 * 代码托管客户端, 模型网关和各应用都用它, 提示一致.
 */
import { Agent, fetch as request } from "undici";

const agents = new Map<boolean, Agent>();

function agent(verify: boolean): Agent {
  let found = agents.get(verify);
  if (!found) {
    found = new Agent({ connect: { rejectUnauthorized: verify } });
    agents.set(verify, found);
  }
  return found;
}

/**
 * 按连接的 "校验 HTTPS 证书" 发请求. 每次请求时读开关, 后台改了立即生效.
 * 用独立的 dispatcher, 不改 NODE_TLS_REJECT_UNAUTHORIZED, 不影响其他连接.
 * 打开校验时信任系统证书和 NODE_EXTRA_CA_CERTS 里的证书.
 */
export function connectionFetch(verify: () => boolean): typeof fetch {
  return (async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    const merged =
      input instanceof Request
        ? {
            method: input.method,
            headers: input.headers,
            body: input.body,
            redirect: input.redirect,
            signal: input.signal,
            ...(input.body ? { duplex: "half" as const } : {}),
            ...init,
          }
        : init;
    return (await request(target, {
      ...merged,
      dispatcher: agent(verify()),
    } as Parameters<typeof request>[1])) as unknown as Response;
  }) as typeof fetch;
}

export function closeNetwork(): void {
  for (const item of agents.values()) void item.destroy();
  agents.clear();
}

/** 按错误码说明的原因; 没列出的证书错误码都算 "证书不受信任". */
const NETWORK_REASONS: Record<string, string> = {
  ENOTFOUND: "域名解析不了",
  EAI_AGAIN: "域名解析不了",
  ECONNREFUSED: "端口拒绝连接",
  ECONNRESET: "连接被断开",
  UND_ERR_SOCKET: "连接被断开",
  ETIMEDOUT: "网络不通或超时",
  EHOSTUNREACH: "网络不通或超时",
  ENETUNREACH: "网络不通或超时",
  UND_ERR_CONNECT_TIMEOUT: "网络不通或超时",
  EPROTO: "HTTPS 握手失败, 检查地址是不是 http",
  ERR_TLS_CERT_ALTNAME_INVALID: "HTTPS 证书和域名对不上",
  CERT_HAS_EXPIRED: "HTTPS 证书过期",
};

/**
 * fetch 失败时连不上的原因, 如 "HTTPS 证书不受信任 (SELF_SIGNED_CERT_IN_CHAIN)".
 * 只用错误码, 不带原始错误消息: 消息里可能有地址或凭据.
 */
export function networkReason(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
    return "超时";
  const code = errorCode(error);
  if (!code) return "网络错误";
  const reason =
    NETWORK_REASONS[code] ??
    (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code)
      ? "HTTPS 证书不受信任"
      : undefined);
  return reason ? `${reason} (${code})` : code;
}

/** 连接中途断开, 拒绝连接 (服务在重启), 超时: 过一会儿再试多半能成; 证书和域名错误不算. */
const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** fetch 失败是不是过一会儿再试就可能成功的那种 (见 TRANSIENT_CODES); 调用方主动取消的不算. */
export function isTransientNetworkError(error: unknown): boolean {
  if (error instanceof Error && error.name === "TimeoutError") return true;
  const code = errorCode(error);
  return code !== undefined && TRANSIENT_CODES.has(code);
}

/** fetch 把底层错误放在 cause 里, 有时再套一层, 或是多个地址的 AggregateError. */
function errorCode(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== "object" || depth > 4) return undefined;
  const { code, cause, errors } = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof code === "string") return code;
  return (
    errorCode(cause, depth + 1) ??
    (Array.isArray(errors) ? errorCode(errors[0], depth + 1) : undefined)
  );
}
