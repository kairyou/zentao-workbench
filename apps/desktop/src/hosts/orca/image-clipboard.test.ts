import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { OrcaImageClipboard } from "./image-clipboard";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0foAAAAASUVORK5CYII=",
  "base64",
);
const id = "a".repeat(32);
const clipboards: OrcaImageClipboard[] = [];
afterEach(() => {
  for (const clipboard of clipboards) clipboard.dispose();
});

it("binds ordered image chunks to a panel and consumes a copy only once", async () => {
  const write = vi.fn().mockResolvedValue(undefined);
  const clipboard = new OrcaImageClipboard(write);
  clipboards.push(clipboard);
  const stage = { type: "stage", id, offset: 0, data: png.subarray(0, 40).toString("base64") };
  await clipboard.request(stage, "panel-a");
  await expect(clipboard.request({ type: "copy", id, bytes: 40 }, "panel-b")).rejects.toThrow(
    "owner",
  );
  await expect(clipboard.request({ ...stage, offset: 1 }, "panel-a")).rejects.toThrow("invalid");
  await clipboard.request(
    { ...stage, offset: 40, data: png.subarray(40).toString("base64") },
    "panel-a",
  );
  await clipboard.request({ type: "copy", id, bytes: png.length }, "panel-a");
  expect(write).toHaveBeenCalledExactlyOnceWith(png, undefined);
  await expect(
    clipboard.request({ type: "copy", id, bytes: png.length }, "panel-a"),
  ).rejects.toThrow("Incomplete");
  expect(write).toHaveBeenCalledOnce();
});

it("rejects expired, cancelled, incomplete and non-image transfers without writing", async () => {
  const write = vi.fn();
  const clipboard = new OrcaImageClipboard(write);
  clipboards.push(clipboard);
  const stage = { type: "stage", id, offset: 0, data: png.toString("base64") };
  await expect(clipboard.request(stage)).rejects.toThrow("panel");
  await clipboard.request(stage, "a");
  await expect(clipboard.request({ type: "copy", id, bytes: 1 }, "a")).rejects.toThrow(
    "Incomplete",
  );
  await clipboard.request({ ...stage, data: Buffer.alloc(40).toString("base64") }, "a");
  await expect(clipboard.request({ type: "copy", id, bytes: 40 }, "a")).rejects.toThrow("PNG");
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    await clipboard.request(stage, "a");
    clock.mockReturnValue(62_000);
    await expect(clipboard.request({ type: "copy", id, bytes: png.length }, "a")).rejects.toThrow(
      "Incomplete",
    );
  } finally {
    clock.mockRestore();
  }
  await clipboard.request(stage, "a");
  await clipboard.request({ type: "discard", id }, "a");
  await expect(clipboard.request({ type: "copy", id, bytes: png.length }, "a")).rejects.toThrow(
    "Incomplete",
  );
  expect(write).not.toHaveBeenCalled();
});

it.runIf(process.platform === "win32" && process.env.TEST_NATIVE_IMAGE_CLIPBOARD === "1")(
  "keeps a native clipboard bitmap after the helper process exits",
  async () => {
    const clipboard = new OrcaImageClipboard();
    clipboards.push(clipboard);
    await clipboard.request(
      { type: "stage", id, offset: 0, data: png.toString("base64") },
      "fixture",
    );
    await clipboard.request({ type: "copy", id, bytes: png.length }, "fixture");
    const result = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-STA",
        "-Command",
        "Add-Type -AssemblyName System.Windows.Forms; $image = [System.Windows.Forms.Clipboard]::GetImage(); if (!$image) { throw 'No clipboard image' }; try { Write-Output ($image.Width.ToString() + 'x' + $image.Height.ToString()) } finally { $image.Dispose() }",
      ],
      { encoding: "utf8", windowsHide: true },
    );
    expect(result.trim()).toBe("1x1");
  },
);
