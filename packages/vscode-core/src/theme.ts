/**
 * Theme kind shared by the Extension Host and the Webview.
 * Mirrors vscode.ColorThemeKind but is safe to import from webview code.
 */
export type ThemeKindName = "light" | "dark" | "high-contrast" | "high-contrast-light";

export function isDarkTheme(kind: ThemeKindName): boolean {
  return kind === "dark" || kind === "high-contrast";
}

export function themeModeFor(kind: ThemeKindName): "dark" | "light" {
  return isDarkTheme(kind) ? "dark" : "light";
}
