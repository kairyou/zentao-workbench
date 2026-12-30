export const IMAGE_CLIPBOARD_HANDLER = "zentao.image-clipboard";
// Leave room for Base64 and the plugin.request envelope under the 64 KiB input limit.
export const IMAGE_CLIPBOARD_CHUNK_BYTES = 36 * 1024;
export const IMAGE_CLIPBOARD_MAX_BYTES = 64 * 1024 * 1024;
