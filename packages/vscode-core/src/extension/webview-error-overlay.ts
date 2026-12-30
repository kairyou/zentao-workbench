/**
 * Dev-only error overlay for webviews, injected by the Extension Host into
 * the dev-server HTML. A blank panel with no visible error is undebuggable:
 * this paints runtime errors on the page itself. Dev-only by design - the
 * production bundle HTML never includes it.
 */
export const WEBVIEW_ERROR_OVERLAY_SCRIPT = `
  window.addEventListener("error", (event) => showDevError(event.error || event.message));
  window.addEventListener("unhandledrejection", (event) => showDevError(event.reason));
  function showDevError(error) {
    var host = document.getElementById("dev-error-overlay");
    if (!host) {
      host = document.createElement("pre");
      host.id = "dev-error-overlay";
      host.style.cssText = "position:fixed;inset:0;z-index:99999;padding:12px;margin:0;color:#f66;background:#200;white-space:pre-wrap;font:12px/1.5 monospace;";
      document.body.appendChild(host);
    }
    host.textContent += String((error && error.stack) || error) + "\\n";
  }
`;
