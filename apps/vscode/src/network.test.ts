import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { generate } from "selfsigned";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({ verify: undefined as boolean | undefined }));
vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, fallback: boolean) => config.verify ?? fallback,
    }),
  },
}));

import { generateMessage } from "./commit/gateway";
import { listModels } from "./commit/models";
import { disposeNetwork, gatewayFetch, verifyCertificates } from "./network";
import { downloadUpdate } from "./updates";

let server: ReturnType<typeof createServer>;
let baseUrl: string;
beforeAll(async () => {
  const certificate = await generate([{ name: "commonName", value: "localhost" }]);
  server = createServer({ key: certificate.private, cert: certificate.cert }, (req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "/models" });
      res.end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        req.url === "/models"
          ? { data: [{ id: "local-model" }] }
          : { choices: [{ finish_reason: "stop", message: { content: "test: local TLS" } }] },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  disposeNetwork();
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("defaults to disabled verification and applies changes to models and generation", async () => {
  const gateway = { baseUrl, protocol: "chat-completions" as const, model: "local-model" };
  const signal = new AbortController().signal;
  const previousGlobal = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  expect(verifyCertificates()).toBe(false);
  expect((await listModels(gateway, "fake-key", signal, gatewayFetch)).models).toEqual([
    { value: "local-model", id: "local-model" },
  ]);
  expect(await generateMessage(gateway, "fake-key", "test", "test", signal, gatewayFetch)).toBe(
    "test: local TLS",
  );
  config.verify = true;
  await expect(listModels(gateway, "fake-key", signal, gatewayFetch)).rejects.toThrow();
  await expect(
    generateMessage(gateway, "fake-key", "test", "test", signal, gatewayFetch),
  ).rejects.toThrow("无法连接");
  config.verify = false;
  expect((await listModels(gateway, "fake-key", signal, gatewayFetch)).models).toEqual([
    { value: "local-model", id: "local-model" },
  ]);
  expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe(previousGlobal);
});

it("preserves redirect rejection and cancellation with certificate verification disabled", async () => {
  config.verify = false;
  await expect(gatewayFetch(`${baseUrl}/redirect`, { redirect: "error" })).rejects.toThrow();
  const abort = new AbortController();
  abort.abort();
  await expect(gatewayFetch(`${baseUrl}/models`, { signal: abort.signal })).rejects.toThrow();
});

it("applies the shared certificate setting to update downloads", async () => {
  config.verify = false;
  expect(
    (await downloadUpdate(`${baseUrl}/latest.json`, 4096, new AbortController().signal)).byteLength,
  ).toBeGreaterThan(0);
  config.verify = true;
  await expect(
    downloadUpdate(`${baseUrl}/latest.json`, 4096, new AbortController().signal),
  ).rejects.toThrow();
  config.verify = false;
});

it("downloads custom-feed updates independently of an IDE-patched global fetch", async () => {
  const httpServer = createHttpServer((req, res) => {
    if (req.url?.startsWith("/redirect")) {
      res.writeHead(302, { Location: "/latest.json" });
      res.end();
      return;
    }
    res.end('{"schemaVersion":1}');
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const patched = vi.fn(async () => {
    throw new DOMException("IDE transport aborted", "AbortError");
  });
  vi.stubGlobal("fetch", patched);
  try {
    const bytes = await downloadUpdate(`${url}/latest.json`, 4096, new AbortController().signal);
    expect(Buffer.from(bytes).toString()).toBe('{"schemaVersion":1}');
    expect(patched).not.toHaveBeenCalled();
    await expect(
      downloadUpdate(`${url}/redirect`, 4096, new AbortController().signal),
    ).rejects.toThrow();
    await expect(
      downloadUpdate(`${url}/latest.json`, 4, new AbortController().signal),
    ).rejects.toThrow("大小上限");
    const controller = new AbortController();
    controller.abort();
    await expect(downloadUpdate(`${url}/latest.json`, 4096, controller.signal)).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
