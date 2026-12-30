import { type ThemeKindName, themeModeFor } from "../theme";

export { isDarkTheme, type ThemeKindName, themeModeFor } from "../theme";

interface VsCodeApi {
  getState(): unknown;
  setState(state: unknown): void;
  postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
function acquire(): VsCodeApi | undefined {
  const acquireFn = (globalThis as { acquireVsCodeApi?: () => VsCodeApi }).acquireVsCodeApi;
  return typeof acquireFn === "function" ? acquireFn() : undefined;
}

let sharedApi: VsCodeApi | undefined;

/** acquireVsCodeApi() wrapper; safe to import in tests (no-op outside VSCode). */
export function getVsCodeApi(): VsCodeApi {
  if (!sharedApi) sharedApi = acquire();
  return sharedApi as VsCodeApi;
}

export function postToExtension(message: unknown): void {
  getVsCodeApi()?.postMessage(message);
}

export const WEBVIEW_READY_MESSAGE = "webview/ready";
export const THEME_UPDATE_MESSAGE = "theme/update";

/**
 * Applies a theme kind to the document so TDesign tokens follow the
 * active VSCode theme: sets [theme-mode] on html and vscode / theme
 * classes on body. Call once at startup and on every theme/update message.
 */
export function applyTheme(kind: ThemeKindName): void {
  const dark = themeModeFor(kind) === "dark";
  document.documentElement.setAttribute("theme-mode", dark ? "dark" : "light");
  document.body.classList.toggle("vscode-dark", dark);
  document.body.classList.toggle("vscode-light", !dark);
  document.body.classList.toggle("theme-dark", dark);
  document.body.classList.toggle("theme-light", !dark);
}

/**
 * Signals readiness to the Extension Host and subscribes to theme/update
 * messages (applying them via applyTheme). Returns a dispose function.
 */
export function connectWebview(): () => void {
  const handler = (event: MessageEvent<unknown>): void => {
    const data: unknown = event.data;
    if (typeof data !== "object" || data === null) return;
    const message = data as { type?: unknown; kind?: unknown };
    if (message.type !== THEME_UPDATE_MESSAGE) return;
    if (
      message.kind === "light" ||
      message.kind === "dark" ||
      message.kind === "high-contrast" ||
      message.kind === "high-contrast-light"
    ) {
      applyTheme(message.kind);
    }
  };
  window.addEventListener("message", handler);
  postToExtension({ type: WEBVIEW_READY_MESSAGE });
  return () => window.removeEventListener("message", handler);
}
