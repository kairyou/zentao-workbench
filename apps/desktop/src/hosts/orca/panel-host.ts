import { imageClipboardPng } from "@zentao-workbench/workbench/image-clipboard";
import { sendChunkedAction } from "../../panel/action-transfer";
import { archiveChunks, validateArchive } from "../../panel/archive-transfer";
import {
  ARCHIVE_CHUNK_BYTES,
  isExportRequest,
  type PanelRequest,
  type PanelTransport,
} from "../../panel-protocol";
import { ORCA_ARCHIVE_CHUNK_HANDLER, ORCA_SAVE_ARCHIVE_LIMIT } from "./archive";
import { ORCA_ASSIGNMENTS_CHANGED } from "./assignment-events";
import {
  IMAGE_CLIPBOARD_CHUNK_BYTES,
  IMAGE_CLIPBOARD_HANDLER,
  IMAGE_CLIPBOARD_MAX_BYTES,
} from "./image-clipboard-protocol";
import { isPanelReplyTransfer, PANEL_REPLY_BYTES, PANEL_REPLY_CHUNK_HANDLER } from "./panel-reply";

interface OrcaFrame {
  plugin: {
    on(event: string, listener: (payload: unknown) => void): { dispose(): void };
  };
  host: {
    call(
      method: "plugin.request",
      params: { name: string; input?: unknown; timeoutMs?: number },
    ): Promise<{ output: unknown }>;
  };
  files?: {
    saveAs(options: {
      suggestedName: string;
      mimeType: string;
      data: ArrayBuffer;
    }): Promise<{ status: "saved" | "cancelled" }>;
  };
  shell: { openExternal(url: string): Promise<{ opened: boolean }> };
}

const BASE64_ENCODE_SLICE = 8192;

function decodeBase64(chunk: string): Uint8Array<ArrayBuffer> {
  const binary = atob(chunk);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_ENCODE_SLICE) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + BASE64_ENCODE_SLICE)));
  }
  return btoa(parts.join(""));
}

function copyOnGesture(text: string): boolean {
  // Orca's isolated frame denies the async clipboard permission.
  const focused = document.activeElement;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export function orcaWorkbenchHost(orca: OrcaFrame): PanelTransport {
  const files = orca.files;
  const decodeReply = async (output: unknown) => {
    if (!isPanelReplyTransfer(output)) return output;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const parts: string[] = [];
    for (let offset = 0; offset < output.bytes; offset += PANEL_REPLY_BYTES) {
      const chunk =
        offset === 0
          ? output.first
          : (
              await orca.host.call("plugin.request", {
                name: PANEL_REPLY_CHUNK_HANDLER,
                input: { transferId: output.transferId, offset },
              })
            ).output;
      if (typeof chunk !== "string" || chunk.length > Math.ceil(PANEL_REPLY_BYTES / 3) * 4)
        throw new Error("Invalid panel reply chunk");
      const bytes = decodeBase64(chunk);
      if (bytes.length !== Math.min(PANEL_REPLY_BYTES, output.bytes - offset))
        throw new Error("Incomplete panel reply");
      parts.push(decoder.decode(bytes, { stream: offset + bytes.length < output.bytes }));
    }
    return JSON.parse(parts.join(""));
  };
  const call = async (input: PanelRequest, traceId?: string) => {
    const { output } = await orca.host.call("plugin.request", {
      name: "zentao.panel",
      input: JSON.parse(JSON.stringify(traceId ? { ...input, traceId } : input)),
      timeoutMs:
        input.type === "desktop/commit-generate" ||
        input.type === "desktop/commit-execute" ||
        input.type === "desktop/commit-push"
          ? 120_000
          : isExportRequest(input.type) ||
              input.type === "workbench/copy-agent" ||
              input.type === "desktop/prepare-agent"
            ? 120_000
            : 60_000,
    });
    return decodeReply(output);
  };
  return {
    async copyImage(image) {
      const png = await imageClipboardPng(image);
      if (png.size > IMAGE_CLIPBOARD_MAX_BYTES) throw new Error("Clipboard image is too large");
      const data = new Uint8Array(await png.arrayBuffer());
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
        value.toString(16).padStart(2, "0"),
      ).join("");
      const request = async (input: unknown) => {
        let output: unknown;
        for (let attempt = 0; ; attempt += 1) {
          try {
            ({ output } = await orca.host.call("plugin.request", {
              name: IMAGE_CLIPBOARD_HANDLER,
              input,
            }));
            break;
          } catch (error) {
            // Orca rejects these before invoking the worker; retry no other failures.
            const refusal = error as { code?: string; retryAfterMs?: number };
            if (refusal?.code !== "rate_limited" || attempt >= 2) throw error;
            const delay = Math.min(15_000, Math.max(100, refusal.retryAfterMs ?? 10_000));
            await new Promise((resolve) => globalThis.setTimeout(resolve, delay));
          }
        }
        if (!output || typeof output !== "object" || !("ok" in output) || output.ok !== true)
          throw new Error("Image clipboard request failed");
      };
      try {
        for (let offset = 0; offset < data.length; offset += IMAGE_CLIPBOARD_CHUNK_BYTES) {
          await request({
            type: "stage",
            id,
            offset,
            data: encodeBase64(data.subarray(offset, offset + IMAGE_CLIPBOARD_CHUNK_BYTES)),
          });
        }
        await request({ type: "copy", id, bytes: data.length });
      } finally {
        void request({ type: "discard", id }).catch(() => {});
      }
    },
    agentHandoff: {
      mode: "choose",
      async available() {
        return (
          (await orca.host.call("plugin.request", { name: "zentao.agent.available" })).output ===
          true
        );
      },
      async destinations() {
        const { output } = await orca.host.call("plugin.request", { name: "zentao.agent.list" });
        const reply = output as { targets?: { id: string; label: string }[]; error?: string };
        if (reply?.error) throw new Error(reply.error);
        if (!Array.isArray(reply?.targets)) throw new Error("无法读取 Agent 会话");
        return reply.targets.map((target) => ({
          ...target,
          localFiles: true,
          current: async () => {
            const { output } = await orca.host.call("plugin.request", {
              name: "zentao.agent.current",
              input: target.id,
            });
            if (output === true) return true;
            if (output && typeof output === "object" && "ok" in output) {
              if (output.ok === true) return true;
              if ("reason" in output && typeof output.reason === "string" && output.reason)
                throw new Error(output.reason);
            }
            return false;
          },
          async deliver(content) {
            const { output } = await orca.host.call("plugin.request", {
              name: "zentao.agent.send",
              input: { target: target.id, content: content.token },
              timeoutMs: 45_000,
            });
            const result = output as { sent?: boolean; error?: string };
            if (result?.sent !== true)
              throw new Error(result?.error ?? "发送结果未能确认, 请检查目标会话");
          },
        }));
      },
    },
    correlateRequests: true,
    checkAssignmentsOnForeground: true,
    async snapshot() {
      const { output } = await orca.host.call("plugin.request", {
        name: "zentao.panel.snapshot",
        input: {},
        timeoutMs: 5_000,
      });
      return decodeReply(output);
    },
    onAssignmentsChanged(listener) {
      const subscription = orca.plugin.on(ORCA_ASSIGNMENTS_CHANGED, () => listener());
      return () => subscription.dispose();
    },
    request(input, traceId) {
      if (input.type === "workbench/submit-action" || input.type === "workbench/draft")
        return sendChunkedAction(call, input);
      const request =
        files && isExportRequest(input.type) ? { ...input, preferArchive: true as const } : input;
      return call(request, traceId);
    },
    prepareArchive:
      files &&
      (async (archive, signal) => {
        validateArchive(archive, ORCA_SAVE_ARCHIVE_LIMIT);
        const data = new Uint8Array(archive.bytes);
        const read = async (offset: number) => {
          const { output } = await orca.host.call("plugin.request", {
            name: ORCA_ARCHIVE_CHUNK_HANDLER,
            input: { id: archive.id, offset },
          });
          const size = Math.min(ARCHIVE_CHUNK_BYTES, archive.bytes - offset);
          if (typeof output !== "string" || output.length !== Math.ceil(size / 3) * 4)
            throw new Error("Invalid archive chunk");
          return decodeBase64(output);
        };
        for await (const { chunk, offset } of archiveChunks(archive, read, signal)) {
          data.set(chunk, offset);
        }
        signal.throwIfAborted();
        return async () => {
          const result = await files.saveAs({
            suggestedName: archive.name,
            mimeType: "application/zip",
            data: data.buffer,
          });
          return result.status === "saved";
        };
      }),
    async copyText(text) {
      if (copyOnGesture(text)) return true;
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
    async openExternal(url) {
      await orca.shell.openExternal(url);
    },
  };
}

declare global {
  interface Window {
    orca: OrcaFrame;
  }
}
