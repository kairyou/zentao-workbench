import { ZenTaoError } from "./errors.js";

export function normalizeBaseUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch (cause) {
    throw new ZenTaoError("config_error", "禅道地址格式不正确", { cause });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ZenTaoError("unsafe_url", "禅道地址只支持 HTTP 或 HTTPS");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ZenTaoError("unsafe_url", "禅道地址不能包含账号,密码,查询参数或锚点");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
}

export function resolveEndpoint(baseUrl: URL, relativePath: string): URL {
  const path = relativePath.replace(/^\/+/, "");
  const url = new URL(path, baseUrl);
  if (url.origin !== baseUrl.origin || !url.pathname.startsWith(baseUrl.pathname)) {
    throw new ZenTaoError("unsafe_url", "禅道请求必须位于已配置的服务地址内");
  }
  return url;
}
