import * as vscode from "vscode";
import type { ThemeKindName } from "../theme";
import { themeKindFromColorTheme } from "./theme";

export { isDarkTheme, type ThemeKindName, themeModeFor } from "../theme";
export { themeClassFor, themeKindFromColorTheme } from "./theme";
export { THEME_UPDATE_MESSAGE, WEBVIEW_READY_MESSAGE, WebviewChannel } from "./webview-channel";
export { WEBVIEW_ERROR_OVERLAY_SCRIPT } from "./webview-error-overlay";
export { createWebviewHtml, type WebviewHtmlOptions } from "./webview-html";

/**
 * Watches VSCode color theme changes and forwards them as webview messages.
 * Returns the disposable to add to context.subscriptions.
 */
export function onColorThemeChange(post: (kind: ThemeKindName) => void): vscode.Disposable {
  return vscode.window.onDidChangeActiveColorTheme((theme) => post(themeKindFromColorTheme(theme)));
}
