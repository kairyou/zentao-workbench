import { imageClipboardPng } from "@zentao-workbench/workbench/image-clipboard";

export async function copyImage(image: HTMLImageElement): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined")
    return Promise.reject(new Error("Image clipboard is unavailable"));
  // Start the clipboard operation during the user's click, not after encoding.
  return navigator.clipboard.write([new ClipboardItem({ "image/png": imageClipboardPng(image) })]);
}
