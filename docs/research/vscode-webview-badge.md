# Webview view badge lifecycle

Checked against VS Code main source on 2026-10-05.

- [Extension Host view](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/api/common/extHostWebviewView.ts): each new ExtHostWebviewView starts with an undefined badge. Its setter compares value and tooltip and skips equal assignments before sending the badge RPC. Setting undefined on a new host view therefore sends nothing.
- [Workbench view pane](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/webviewView/browser/webviewViewPane.ts): the webview wrapper's disposal resets activation and clears webview resources; it does not clear the pane badge. updateBadge clears activity only when it receives a changed undefined badge.
- [Main thread bridge](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/api/browser/mainThreadWebviewViews.ts): the badge RPC forwards the supplied value to the pane.

Together these paths permit a retained workbench activity and a fresh host view to disagree. This is a source-backed lifecycle scenario, not proof that every stale badge reported by a user has this cause. Dev Toolkit synchronizes on view attachment and forces a zero assignment before clearing a zero-count badge. Regression coverage models the host equality guard separately from the displayed workbench badge.
