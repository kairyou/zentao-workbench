/** Encode loaded original pixels without fetching an authenticated source URL. */
export function imageClipboardPng(image: HTMLImageElement): Promise<Blob> {
  if (!image.complete || !image.naturalWidth || !image.naturalHeight)
    throw new Error("Image is not loaded");
  return new Promise<Blob>((resolve, reject) => {
    const canvas = document.createElement("canvas");
    const release = () => {
      // Release GPU/Skia backing store immediately instead of waiting for GC.
      canvas.width = 0;
      canvas.height = 0;
    };
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) {
      release();
      reject(new Error("Image encoding is unavailable"));
      return;
    }
    try {
      context.drawImage(image, 0, 0);
      canvas.toBlob((blob) => {
        release();
        if (blob) resolve(blob);
        else reject(new Error("Image encoding failed"));
      }, "image/png");
    } catch (error) {
      release();
      reject(error);
    }
  });
}
