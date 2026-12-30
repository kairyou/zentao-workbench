import { afterEach, expect, it, vi } from "vitest";
import { OrcaImageClipboard } from "./image-clipboard";
import { IMAGE_CLIPBOARD_CHUNK_BYTES, IMAGE_CLIPBOARD_HANDLER } from "./image-clipboard-protocol";
import { orcaWorkbenchHost } from "./panel-host";

afterEach(() => vi.unstubAllGlobals());

it("copies a large image through bounded panel requests and releases failed transfers", async () => {
  const png = Buffer.concat([
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0foAAAAASUVORK5CYII=",
      "base64",
    ),
    Buffer.alloc(1100 * 1024, 1),
  ]);
  const canvases: Array<{ width: number; height: number }> = [];
  vi.stubGlobal("document", {
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toBlob: (done: BlobCallback) => done(new Blob([png], { type: "image/png" })),
      };
      canvases.push(canvas);
      return canvas;
    },
  });
  const write = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("Clipboard busy"));
  const clipboard = new OrcaImageClipboard(write);
  const messages: Record<string, unknown>[] = [];
  let refused = false;
  const transport = orcaWorkbenchHost({
    host: {
      async call(_method, { name, input }) {
        expect(name).toBe(IMAGE_CLIPBOARD_HANDLER);
        if (!refused) {
          refused = true;
          throw Object.assign(new Error("Rate limited before execution"), {
            code: "rate_limited",
            retryAfterMs: 1,
          });
        }
        expect(
          Buffer.byteLength(JSON.stringify({ method: _method, params: { name, input } })),
        ).toBeLessThan(64 * 1024);
        messages.push(input as Record<string, unknown>);
        await clipboard.request(input, "fixture-panel");
        return { output: { ok: true } };
      },
    },
    plugin: { on: () => ({ dispose() {} }) },
    shell: { openExternal: async () => ({ opened: false }) },
  });
  const image = { complete: true, naturalWidth: 1, naturalHeight: 1 } as HTMLImageElement;
  try {
    await transport.copyImage?.(image);
    expect(write).toHaveBeenLastCalledWith(png, undefined);
    expect(messages.filter((message) => message.type === "stage")).toHaveLength(
      Math.ceil(png.length / IMAGE_CLIPBOARD_CHUNK_BYTES),
    );
    expect(messages.at(-1)?.type).toBe("discard");
    await expect(transport.copyImage?.(image)).rejects.toThrow("Clipboard busy");
    expect(messages.at(-1)?.type).toBe("discard");
    expect(write).toHaveBeenCalledTimes(2);
    expect(canvases.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
  } finally {
    clipboard.dispose();
  }
});
