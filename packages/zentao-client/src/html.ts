/** Block-level elements that start a new line in rendered HTML. */
const BLOCK_TAGS =
  /<\/(?:p|div|li|ul|ol|h[1-6]|pre|blockquote|table|tr|section|article|header|footer)>|<br\s*\/?\s*>/gi;

/**
 * Strips tags/scripts from server-provided HTML, decodes common entities, and
 * normalizes whitespace so a source newline next to a block tag does not turn
 * into a double line break.
 */
export function htmlToPlainText(value: string): string {
  const withoutBlocks = value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const alt = tag.match(/\balt=["']([^"']*)["']/i)?.[1]?.trim();
      const src = tag.match(/\bsrc=["']([^"']*)["']/i)?.[1]?.trim();
      return alt ? `[图片: ${alt}${src ? ` - ${src}` : ""}]` : src ? `[图片: ${src}]` : "[图片]";
    })
    .replace(BLOCK_TAGS, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:nbsp|#0*160|#x0*a0);/gi, "\u00a0")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");

  // Convert non-breaking spaces last to preserve indentation after line breaks.
  return withoutBlocks
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .replaceAll("\u00a0", " ");
}
