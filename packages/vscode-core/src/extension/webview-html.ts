import * as vscode from "vscode";
import { type ThemeKindName, themeClassFor, themeModeFor } from "./theme";
import { WEBVIEW_ERROR_OVERLAY_SCRIPT } from "./webview-error-overlay";

function createNonce(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(
    { length: 32 },
    () => alphabet[Math.floor(Math.random() * alphabet.length)],
  ).join("");
}

export interface WebviewHtmlOptions {
  /** Absolute paths under the extension dir, e.g. ["dist", "webview"]. */
  resourceRoot: string[];
  /** Bundle entry file names inside resourceRoot, e.g. { script: "main.js", style: "main.css" }. */
  entry: { script: string; style?: string };
  /** Dev entry inside resourceRoot's source, e.g. "/src/main.tsx". */
  devEntry?: string;
  /** Dev server base (e.g. http://127.0.0.1:6173). When reachable, the webview is served from it with HMR. */
  devServerUrl?: string;
  themeKind: ThemeKindName;
  lang?: string;
  title?: string;
}

async function isDevServerAvailable(url: string, timeoutMs = 400): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      return response.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

/**
 * Produces the HTML for a webview bundle.
 *
 * - Production (or dev server not running): CSP-compliant shell pointing at
 *   the built bundle. The body carries the initial theme class so first paint
 *   already matches the active VSCode theme.
 * - Development with a reachable Vite dev server: serves module scripts from
 *   the dev server with a permissive CSP (ws: + unsafe-eval) so Vite HMR
 *   works - edits hot-reload in the open panel without reloading the webview.
 */
export async function createWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  options: WebviewHtmlOptions,
): Promise<string> {
  const devServerUrl = options.devServerUrl;
  if (devServerUrl) {
    const available = await isDevServerAvailable(`${devServerUrl}/@vite/client`);
    if (available) return devServerHtml(webview, devServerUrl, options);
  }
  return createBundleHtml(webview, extensionUri, options);
}

function createBundleHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  options: WebviewHtmlOptions,
): string {
  const nonce = createNonce();
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, ...options.resourceRoot, options.entry.script),
  );
  const styleLink = options.entry.style
    ? `\n    <link rel="stylesheet" href="${webview.asWebviewUri(
        vscode.Uri.joinPath(extensionUri, ...options.resourceRoot, options.entry.style),
      )}" />`
    : "";

  return `<!doctype html>
<html lang="${options.lang ?? "en"}" theme-mode="${themeModeFor(options.themeKind)}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />${styleLink}
    <title>${options.title ?? "Extension"}</title>
  </head>
  <body class="${themeClassFor(options.themeKind)} theme-${themeModeFor(options.themeKind)}">
    <div id="root"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}

function devServerHtml(
  webview: vscode.Webview,
  devServerUrl: string,
  options: WebviewHtmlOptions,
): string {
  // The dev server serves bare module scripts and the HMR websocket; the CSP
  // admits the server origin plus the ws endpoints. CSP does not support
  // port wildcards, so derive the explicit ws origins from the dev port.
  const { port } = new URL(devServerUrl);
  const csp = [
    "default-src 'none';",
    `img-src ${devServerUrl} ${webview.cspSource} data:;`,
    `style-src 'unsafe-inline' ${devServerUrl};`,
    `script-src 'unsafe-inline' 'unsafe-eval' ${devServerUrl};`,
    `connect-src ${devServerUrl} ws://127.0.0.1:${port} ws://localhost:${port};`,
    `font-src ${devServerUrl};`,
  ].join(" ");
  const entry = options.devEntry ?? "/src/main.tsx";
  const reactRefreshPreamble = `<script type="module">
    import RefreshRuntime from "${devServerUrl}/@react-refresh";
    RefreshRuntime.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => (type) => type;
    window.__vite_plugin_react_preamble_installed__ = true;
  </script>`;
  // The trailing error-overlay script surfaces webview runtime errors on the
  // page itself: a blank panel with no visible error is undebuggable.
  return `<!doctype html>
<html lang="${options.lang ?? "en"}" theme-mode="${themeModeFor(options.themeKind)}">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <title>${options.title ?? "Extension"}</title>
  </head>
  <body class="${themeClassFor(options.themeKind)} theme-${themeModeFor(options.themeKind)}">
    <div id="root"></div>
    <script type="module" src="${devServerUrl}/@vite/client"></script>
    ${reactRefreshPreamble}
    <script type="module" src="${devServerUrl}${entry}"></script>
    <script>${WEBVIEW_ERROR_OVERLAY_SCRIPT}</script>
  </body>
</html>`;
}
