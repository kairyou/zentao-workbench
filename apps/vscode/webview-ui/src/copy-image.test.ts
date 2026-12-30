import { afterEach, expect, it, vi } from "vitest";
import { copyImage } from "./copy-image";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("starts PNG clipboard writing in the gesture and copies original dimensions", async () => {
  let encode: BlobCallback | undefined;
  let pending: Promise<Blob> | undefined;
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
    this: HTMLCanvasElement,
    callback,
  ) {
    expect(this.width).toBe(1600);
    expect(this.height).toBe(900);
    encode = callback;
  });
  vi.stubGlobal(
    "ClipboardItem",
    class {
      constructor(data: Record<string, Promise<Blob>>) {
        pending = data["image/png"];
      }
    },
  );
  const write = vi.fn(async () => void (await pending));
  vi.stubGlobal("navigator", { clipboard: { write } });
  const image = document.createElement("img");
  Object.defineProperties(image, {
    complete: { value: true },
    naturalWidth: { value: 1600 },
    naturalHeight: { value: 900 },
  });
  const result = copyImage(image);
  expect(write).toHaveBeenCalledOnce();
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(image, 0, 0);
  expect(toBlob).toHaveBeenCalledWith(expect.any(Function), "image/png");
  const png = new Blob(["fixture"], { type: "image/png" });
  encode?.(png);
  await expect(result).resolves.toBeUndefined();
  await expect(pending).resolves.toBe(png);

  const failure = copyImage(image);
  encode?.(null);
  await expect(failure).rejects.toThrow("Image encoding failed");
});

it("rejects unloaded images and unavailable clipboard access without copying a blank image", async () => {
  const write = vi.fn();
  vi.stubGlobal("ClipboardItem", class {});
  vi.stubGlobal("navigator", { clipboard: { write } });
  await expect(copyImage(document.createElement("img"))).rejects.toThrow("not loaded");
  expect(write).not.toHaveBeenCalled();
  vi.stubGlobal("navigator", {});
  await expect(copyImage(document.createElement("img"))).rejects.toThrow("unavailable");
});
