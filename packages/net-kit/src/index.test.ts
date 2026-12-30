import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { generate } from "selfsigned";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeNetwork, connectionFetch, isTransientNetworkError, networkReason } from "./index.js";
import { ResponseSizeLimitError, readLimitedBody } from "./limited-body.js";

describe("readLimitedBody", () => {
  it.each(["3", null])(
    "cancels an oversized download with Content-Length %s",
    async (contentLength) => {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2));
          controller.enqueue(Uint8Array.of(3));
        },
        cancel,
      });
      await expect(readLimitedBody(body, 2, { contentLength })).rejects.toBeInstanceOf(
        ResponseSizeLimitError,
      );
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    },
  );
});

describe("connectionFetch", () => {
  // 自托管环境常见的自签证书.
  let server: ReturnType<typeof createServer>;
  let url = "";
  beforeAll(async () => {
    const certificate = await generate([{ name: "commonName", value: "localhost" }]);
    server = createServer({ key: certificate.private, cert: certificate.cert }, (_req, res) =>
      res.end("ok"),
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => {
    closeNetwork();
    server.close();
  });

  it("follows the switch on every request without touching global TLS", async () => {
    let verify = false;
    const request = connectionFetch(() => verify);
    expect(await (await request(url)).text()).toBe("ok");
    verify = true;
    const error = await request(url).catch((e: unknown) => e);
    expect(networkReason(error)).toMatch(/^HTTPS 证书不受信任 \([A-Z_]+\)$/);
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
  });
});

describe("networkReason", () => {
  const failed = (code: string, message = "secret-token") =>
    new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });

  it("names the cause from the error code and never echoes the original message", () => {
    expect(networkReason(failed("ENOTFOUND"))).toBe("域名解析不了 (ENOTFOUND)");
    expect(networkReason(failed("ECONNREFUSED"))).toBe("端口拒绝连接 (ECONNREFUSED)");
    expect(networkReason(failed("ERR_TLS_CERT_ALTNAME_INVALID"))).toBe(
      "HTTPS 证书和域名对不上 (ERR_TLS_CERT_ALTNAME_INVALID)",
    );
    expect(networkReason(failed("UNABLE_TO_VERIFY_LEAF_SIGNATURE"))).toBe(
      "HTTPS 证书不受信任 (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    );
    // 多个地址都连不上时是 AggregateError.
    expect(
      networkReason(
        new TypeError("fetch failed", {
          cause: new AggregateError([Object.assign(new Error("x"), { code: "ECONNREFUSED" })]),
        }),
      ),
    ).toBe("端口拒绝连接 (ECONNREFUSED)");
    expect(networkReason(Object.assign(new Error("t"), { name: "TimeoutError" }))).toBe("超时");
    expect(networkReason(new Error("secret-token"))).toBe("网络错误");
  });
});

describe("isTransientNetworkError", () => {
  const failed = (code: string) =>
    new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) });

  it("retries dropped connections and timeouts, not certificate, DNS or cancelled requests", () => {
    expect(isTransientNetworkError(failed("ECONNRESET"))).toBe(true);
    expect(isTransientNetworkError(failed("ECONNREFUSED"))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error("t"), { name: "TimeoutError" }))).toBe(
      true,
    );
    expect(isTransientNetworkError(failed("SELF_SIGNED_CERT_IN_CHAIN"))).toBe(false);
    expect(isTransientNetworkError(failed("ENOTFOUND"))).toBe(false);
    expect(isTransientNetworkError(Object.assign(new Error("a"), { name: "AbortError" }))).toBe(
      false,
    );
    expect(isTransientNetworkError(new Error("plain"))).toBe(false);
  });
});
