import type * as vscode from "vscode";
import type { ThemeKindName } from "../theme";

export const WEBVIEW_READY_MESSAGE = "webview/ready";
export const THEME_UPDATE_MESSAGE = "theme/update";

export interface WebviewChannelOptions {
  /**
   * Returns the current theme kind. Invoked whenever the webview signals ready
   * so the theme/update message beats the queued state messages.
   */
  getThemeKind?: () => ThemeKindName;
}

/**
 * Typed postMessage channel for a WebviewView:
 * - messages posted before the webview signals ready are queued and flushed after;
 * - ready is detected via the agreed WEBVIEW_READY_MESSAGE ping and is also
 *   forwarded to onMessage, so hosts can re-send state when the page reloads;
 * - a theme/update message is pushed on every ready when getThemeKind is provided.
 *
 * The webview side counterpart lives in @zentao-workbench/vscode-core/webview.
 */
export class WebviewChannel<In, Out> implements vscode.Disposable {
  private readonly queue: Out[] = [];
  private webview: vscode.Webview | undefined;
  private isReady = false;

  constructor(
    private readonly onMessage: (message: In) => void | Promise<void>,
    private readonly options: WebviewChannelOptions = {},
  ) {}

  /** Binds to a webview; the listener is pushed onto `disposables` (scope it to the view). */
  attach(
    webview: vscode.Webview,
    disposables: { push(disposable: vscode.Disposable): void },
  ): void {
    this.detach();
    this.webview = webview;
    disposables.push(
      webview.onDidReceiveMessage((message: In) => void this.handleMessage(message)),
    );
  }

  /** Forgets the current webview; queued messages wait for the next attach + ready. */
  detach(): void {
    this.webview = undefined;
    this.isReady = false;
  }

  /** Builds the theme/update message payload for the given kind. */
  static themeMessage(kind: ThemeKindName): {
    type: typeof THEME_UPDATE_MESSAGE;
    kind: ThemeKindName;
  } {
    return { type: THEME_UPDATE_MESSAGE, kind };
  }

  post(message: Out): void {
    if (this.webview && this.isReady) void this.webview.postMessage(message);
    else this.queue.push(message);
  }

  dispose(): void {
    this.detach();
    this.queue.length = 0;
  }

  private async handleMessage(message: In): Promise<void> {
    // A reload of the page (dev full-reload, "Reload Webviews") sends ready
    // again on the same Webview: re-sync theme and let the host re-send state.
    if ((message as { type?: unknown }).type === WEBVIEW_READY_MESSAGE) this.markReady();
    await this.onMessage(message);
  }

  private markReady(): void {
    if (!this.webview) return;
    this.isReady = true;
    const themeKind = this.options.getThemeKind?.();
    if (themeKind) void this.webview.postMessage(WebviewChannel.themeMessage(themeKind));
    while (this.queue.length > 0) {
      const queued = this.queue.shift();
      if (queued !== undefined) void this.webview.postMessage(queued);
    }
  }
}
