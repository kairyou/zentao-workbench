# VS Code Webview page find

Checked 2026-10-20 against official VS Code public API and source, pinned to commit `85379af45f073b1d8dc97c060c96ae1540ff3a9e`. This concerns finding text in rendered page content, not workspace search or querying ZenTao.

## Native support

- `WebviewPanel`, opened in an editor tab, supports `enableFindWidget: true` in its creation options. The public API documents that this option defaults to `false`. It is a `WebviewPanelOptions` property, not a general `WebviewOptions` property. [Public API](https://github.com/microsoft/vscode/blob/85379af45f073b1d8dc97c060c96ae1540ff3a9e/src/vscode-dts/vscode.d.ts#L10056-L10062).
- `WebviewView`, hosted in the sidebar or panel area, has no equivalent public option. `registerWebviewViewProvider` exposes only `retainContextWhenHidden` in its `webviewOptions`. [Registration API](https://github.com/microsoft/vscode/blob/85379af45f073b1d8dc97c060c96ae1540ff3a9e/src/vscode-dts/vscode.d.ts#L11752-L11775).
- The sidebar does not silently enable native find. `WebviewViewPane` creates its webview with `options: { purpose: WebviewContentPurpose.WebviewView }`. [View creation](https://github.com/microsoft/vscode/blob/85379af45f073b1d8dc97c060c96ae1540ff3a9e/src/vs/workbench/contrib/webviewView/browser/webviewViewPane.ts#L174-L181).
- A native find widget is instantiated only when `initInfo.options.enableFindWidget` is true. Calling `showFind` only reveals an existing widget through optional chaining; it does not construct one. [Widget construction](https://github.com/microsoft/vscode/blob/85379af45f073b1d8dc97c060c96ae1540ff3a9e/src/vs/workbench/contrib/webview/browser/webviewElement.ts#L343-L345), [showFind](https://github.com/microsoft/vscode/blob/85379af45f073b1d8dc97c060c96ae1540ff3a9e/src/vs/workbench/contrib/webview/browser/webviewElement.ts#L1081-L1083).

## Commands do not bypass the limitation

The native find command is `editor.action.webvieweditor.showFind`. Its Ctrl+F / Cmd+F binding requires an active webview editor and `webviewFindWidgetEnabled`. Its handler obtains `editorService.activeEditor` and returns a webview only when that editor is a `WebviewInput`. It therefore targets an editor panel, not a sidebar webview. Merely adding a keybinding or calling the command cannot enable sidebar native find. [Command and binding](https://github.com/microsoft/vscode/blob/85379af45f073b1d8dc97c060c96ae1540ff3a9e/src/vs/workbench/contrib/webviewPanel/browser/webviewCommands.ts#L19-L39), [target resolution](https://github.com/microsoft/vscode/blob/85379af45f073b1d8dc97c060c96ae1540ff3a9e/src/vs/workbench/contrib/webviewPanel/browser/webviewCommands.ts).

The widget-enabled context key also directly reflects `Boolean(options.enableFindWidget)`; changing a context key would not create the widget. [Overlay context](https://github.com/microsoft/vscode/blob/85379af45f073b1d8dc97c060c96ae1540ff3a9e/src/vs/workbench/contrib/webview/browser/overlayWebview.ts#L170-L172).

## Upstream status and implementation consequence

The official request [Support find widget in WebviewViewProvider, #173643](https://github.com/microsoft/vscode/issues/173643) remains open in the backlog. [Webview View does not have enableFindWidget capability, #233045](https://github.com/microsoft/vscode/issues/233045) was closed as a duplicate of that request, not because support shipped.

Reuse native find for editor-tab webviews by setting `enableFindWidget: true`. To provide find directly inside the existing sidebar with the current public API, the extension needs its own page-find interaction. An alternative is opening the relevant content in an editor-tab `WebviewPanel` and using native find there. A type cast or unrecognized property on sidebar options cannot add host support.
