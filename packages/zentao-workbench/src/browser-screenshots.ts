import type { CommentImageDraft } from "@zentao-workbench/protocol";

const screenshotTypes = ["image/png", "image/jpeg", "image/webp"];
export const screenshotAccept = screenshotTypes.join(",");

export function clipboardImageFiles(data: DataTransfer | null): File[] {
  return Array.from(data?.items ?? [])
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .flatMap((item) => {
      const file = item.getAsFile();
      return file ? [file] : [];
    });
}

export async function readScreenshots(files: File[]): Promise<CommentImageDraft[]> {
  if (files.some((file) => !screenshotTypes.includes(file.type) || !file.size))
    throw new Error("请选择非空的 PNG, JPEG 或 WebP 图片");

  return Promise.all(
    files.map(
      (file) =>
        new Promise<CommentImageDraft>((resolve, reject) => {
          const reader = new FileReader();
          const failed = () => reject(new Error("读取截图失败, 请重新选择或粘贴"));
          reader.onerror = failed;
          reader.onload = () => {
            if (typeof reader.result === "string") resolve({ dataUrl: reader.result });
            else failed();
          };
          reader.readAsDataURL(file);
        }),
    ),
  );
}
