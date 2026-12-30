import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionToWebviewMessage,
  ExtensionViewState,
  WebviewToExtensionMessage,
  WorkItemDetailView,
} from "@zentao-workbench/protocol";
import { createWebviewHtml, type WebviewChannel } from "@zentao-workbench/vscode-core/extension";
import Mocha from "mocha";
import * as vscode from "vscode";
import type { DevToolkitExtensionApi } from "../../extension";
import { imageCacheRoot } from "../../WorkItemService";
import { ZenTaoViewProvider } from "../../ZenTaoViewProvider";

const DEV_PORT = 6173;

async function listen(port: number): Promise<http.Server> {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/javascript" });
    response.end("export {}");
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

async function activateExtension(): Promise<DevToolkitExtensionApi> {
  const extension = vscode.extensions.getExtension("kairyou.zentao-workbench");
  if (!extension) throw new Error("ZenTao extension was not found");
  return (await extension.activate()) as DevToolkitExtensionApi;
}

export async function run(): Promise<void> {
  const featureConfig = vscode.workspace.getConfiguration("devToolkit.features");
  const previousZenTao = featureConfig.inspect<boolean>("zentao")?.globalValue;
  const previousCommit = featureConfig.inspect<boolean>("commitMessage")?.globalValue;
  await featureConfig.update("zentao", true, vscode.ConfigurationTarget.Global);
  await featureConfig.update("commitMessage", true, vscode.ConfigurationTarget.Global);
  const mocha = new Mocha({ color: true, ui: "tdd", timeout: 20_000 });
  const extensionSuite = Mocha.Suite.create(mocha.suite, "ZenTao Workbench extension");

  extensionSuite.addTest(
    new Mocha.Test("initializes component colors before client scripts execute", async () => {
      const extension = vscode.extensions.getExtension("kairyou.zentao-workbench");
      if (!extension) throw new Error("Missing extension");
      const panel = vscode.window.createWebviewPanel(
        "theme-startup-test",
        "Theme startup test",
        vscode.ViewColumn.One,
        {
          enableScripts: true,
          localResourceRoots: [extension.extensionUri],
        },
      );
      try {
        for (const mode of ["dark", "light"] as const) {
          const html = await createWebviewHtml(panel.webview, extension.extensionUri, {
            resourceRoot: ["dist", "webview"],
            entry: { script: "main.js", style: "main.css" },
            themeKind: mode,
          });
          const nonce = html.match(/nonce="([^"]+)"/)?.[1];
          if (!nonce) throw new Error("Missing script nonce");
          const result = new Promise<{
            mode: string;
            componentTheme: boolean;
            input: string;
            expected: string;
            colorScheme: string;
          }>((resolve, reject) => {
            const timer = setTimeout(() => {
              listener.dispose();
              reject(new Error("Initial theme test timed out"));
            }, 5000);
            const listener = panel.webview.onDidReceiveMessage((message) => {
              clearTimeout(timer);
              listener.dispose();
              resolve(message);
            });
          });
          // Replace the bundle with a probe: no theme/update or application code can fix the initial theme.
          panel.webview.html = html.replace(
            /<script nonce="[^"]+" src="[^"]+"><\/script>/,
            `<script nonce="${nonce}">
            const style = getComputedStyle(document.body);
            acquireVsCodeApi().postMessage({
              mode: document.documentElement.getAttribute('theme-mode'),
              componentTheme: document.body.classList.contains('theme-${mode}'),
              input: style.getPropertyValue('--td-bg-color-component').trim(),
              expected: style.getPropertyValue('--vscode-input-background').trim(),
              colorScheme: getComputedStyle(document.documentElement).colorScheme,
            });
          </script>`,
          );
          const actual = await result;
          if (
            actual.mode !== mode ||
            !actual.componentTheme ||
            !actual.input ||
            actual.input !== actual.expected ||
            actual.colorScheme !== mode
          )
            throw new Error(`Incorrect initial component theme: ${JSON.stringify(actual)}`);
        }
      } finally {
        panel.dispose();
      }
    }),
  );

  extensionSuite.addTest(
    new Mocha.Test(
      "copies detail pixels to the image clipboard and opens a native image editor",
      async () => {
        const extension = vscode.extensions.getExtension("kairyou.zentao-workbench");
        if (!extension) throw new Error("Missing extension");
        const directory = await mkdtemp(join(tmpdir(), "toolkit.preview-test-"));
        const imageUri = vscode.Uri.file(join(directory, "screenshot.png"));
        await writeFile(
          imageUri.fsPath,
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0foAAAAASUVORK5CYII=",
            "base64",
          ),
        );
        const provider = await ZenTaoViewProvider.create({
          subscriptions: [],
          extensionUri: extension.extensionUri,
          globalStorageUri: vscode.Uri.file(directory),
          globalState: {
            get: (_key: string, fallback: unknown) => fallback,
            update: async () => {},
          },
          secrets: {
            get: async () => undefined,
            onDidChange: () => ({ dispose: () => undefined }),
          },
        } as unknown as vscode.ExtensionContext);
        const panel = vscode.window.createWebviewPanel(
          "preview-test",
          "Preview test",
          vscode.ViewColumn.One,
          {
            enableScripts: true,
            localResourceRoots: [extension.extensionUri, vscode.Uri.file(directory)],
          },
        );
        const subscriptions: vscode.Disposable[] = [];
        const internals = provider as unknown as {
          view: { webview: vscode.Webview };
          state: ExtensionViewState;
          channel: WebviewChannel<WebviewToExtensionMessage, ExtensionToWebviewMessage>;
          service: { detail(): Promise<WorkItemDetailView> };
          loadDetail(kind: "task", id: number): Promise<WorkItemDetailView>;
        };
        const findPreview = () =>
          vscode.window.tabGroups.all
            .flatMap((group) => group.tabs)
            .find(
              (tab) =>
                tab.input instanceof vscode.TabInputCustom &&
                tab.input.uri.toString() === imageUri.toString(),
            );
        try {
          internals.view = panel;
          internals.channel.attach(panel.webview, subscriptions);
          internals.state.connection.status = "ready";
          internals.state.workbench.storiesLoaded = true;
          const image = { alt: "Preview fixture", localPath: imageUri.fsPath };
          internals.service.detail = async () => ({
            kind: "task",
            id: 12,
            title: "Preview test",
            status: "doing",
            statusKey: "doing",
            assignee: "test",
            dueState: "none",
            terminal: false,
            url: "http://example.test/task/12",
            description: "",
            descriptionBlocks: [{ type: "image", image }],
            images: [image],
            comments: [],
            availableActions: [],
          });
          internals.state.workbench.selected = await internals.loadDetail("task", 12);
          const html = await createWebviewHtml(panel.webview, extension.extensionUri, {
            resourceRoot: ["dist", "webview"],
            entry: { script: "main.js", style: "main.css" },
            themeKind: "dark",
          });
          const nonce = html.match(/nonce="([^"]+)"/)?.[1];
          if (!nonce) throw new Error("Missing script nonce");
          const copied = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error("Image clipboard test timed out")),
              10_000,
            );
            subscriptions.push(new vscode.Disposable(() => clearTimeout(timer)));
            subscriptions.push(
              panel.webview.onDidReceiveMessage((message) => {
                if (message.type !== "test/image-copy") return;
                clearTimeout(timer);
                if (message.width === 1 && message.height === 1 && message.png === true) resolve();
                else reject(new Error(`Image clipboard failed: ${JSON.stringify(message)}`));
              }),
            );
          });
          panel.webview.html = html
            .replace(
              "</head>",
              `<script nonce="${nonce}">
              window.__DEV_TOOLKIT_TEST_API = acquireVsCodeApi();
              window.acquireVsCodeApi = () => window.__DEV_TOOLKIT_TEST_API;
            </script></head>`,
            )
            .replace(
              "</body>",
              `<script nonce="${nonce}">
          let copying = false;
          const timer = setInterval(() => {
            const image = document.querySelector('.detail-image img');
            if (image && image.complete && image.naturalWidth) {
              if (!copying) {
                copying = true;
                image.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 160 }));
              }
              const action = document.querySelector('.t-dropdown__item');
              if (action && !action.dataset.clicked) {
                action.dataset.clicked = 'true';
                action.click();
              }
              const failed = document.querySelector('.detail-image [role=alert]');
              const status = document.querySelector('.detail-image [role=status]');
              if (failed || status?.textContent === '图片已复制') {
                clearInterval(timer);
                (async () => {
                  try {
                    if (failed) throw new Error(failed.textContent);
                    const items = await navigator.clipboard.read();
                    const item = items.find(item => item.types.includes('image/png'));
                    if (!item) throw new Error('No PNG in clipboard');
                    const pixels = await createImageBitmap(await item.getType('image/png'));
                    window.__DEV_TOOLKIT_TEST_API.postMessage({ type: 'test/image-copy', png: true, width: pixels.width, height: pixels.height });
                    pixels.close();
                    image.click();
                  } catch (error) {
                    window.__DEV_TOOLKIT_TEST_API.postMessage({ type: 'test/image-copy', error: String(error) });
                  }
                })();
              }
            }
          }, 50);
        </script></body>`,
            );
          await copied;
          const deadline = Date.now() + 10_000;
          while (!findPreview() && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 50));
          const preview = findPreview();
          if (
            !preview ||
            !(preview.input instanceof vscode.TabInputCustom) ||
            preview.input.viewType !== "imagePreview.previewEditor"
          )
            throw new Error(`Unexpected image preview: ${JSON.stringify(preview?.input)}`);
        } finally {
          const preview = findPreview();
          if (preview) await vscode.window.tabGroups.close(preview);
          for (const disposable of subscriptions) disposable.dispose();
          panel.dispose();
          provider.dispose();
          await rm(directory, { recursive: true, force: true });
        }
      },
    ),
  );

  extensionSuite.addTest(
    new Mocha.Test(
      "authorizes cached file images without exposing other storage files",
      async () => {
        const directory = await mkdtemp(join(tmpdir(), "toolkit.image-test-"));
        const storage = vscode.Uri.file(
          join(directory, "Administrator.DESKTOP test", "globalStorage"),
        );
        const root = imageCacheRoot(storage.with({ scheme: "vscode-userdata" }));
        const image = vscode.Uri.joinPath(root, "bug-32118-0.png").with({ query: "v=refresh-1" });
        const outside = vscode.Uri.joinPath(storage, "private.png");
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0foAAAAASUVORK5CYII=",
          "base64",
        );
        const panel = vscode.window.createWebviewPanel(
          "image-test",
          "Image test",
          vscode.ViewColumn.One,
          {
            enableScripts: true,
            localResourceRoots: [root],
          },
        );
        try {
          await vscode.workspace.fs.createDirectory(root);
          await writeFile(image.fsPath, png);
          await writeFile(outside.fsPath, png);
          for (const allowedRoot of [storage.with({ scheme: "vscode-userdata" }), root]) {
            panel.webview.options = { enableScripts: true, localResourceRoots: [allowedRoot] };
            const result = new Promise<{
              loaded: boolean;
              imageStatus: number;
              outsideStatus: number;
            }>((resolve, reject) => {
              const timer = setTimeout(() => {
                listener.dispose();
                reject(new Error("Image test timed out"));
              }, 10_000);
              const listener = panel.webview.onDidReceiveMessage((message) => {
                clearTimeout(timer);
                listener.dispose();
                resolve(message);
              });
            });
            panel.webview.html = `<!doctype html><html><head><!-- ${allowedRoot.scheme} -->
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${panel.webview.cspSource}; connect-src ${panel.webview.cspSource}; script-src 'nonce-image-test';">
          </head><body><script nonce="image-test">
          const api = acquireVsCodeApi();
          const image = new Image();
          const loaded = new Promise(resolve => { image.onload = () => resolve(image.naturalWidth === 1); image.onerror = () => resolve(false); });
          image.src = ${JSON.stringify(panel.webview.asWebviewUri(image).toString())};
          document.body.append(image);
          Promise.all([loaded, fetch(image.src).then(response => response.status), fetch(${JSON.stringify(panel.webview.asWebviewUri(outside).toString())}).then(response => response.status)])
            .then(([loaded, imageStatus, outsideStatus]) => api.postMessage({loaded, imageStatus, outsideStatus}));
          </script></body></html>`;
            const actual = await result;
            const expectedLoad = allowedRoot.scheme === "file";
            if (actual.loaded !== expectedLoad || actual.imageStatus !== (expectedLoad ? 200 : 401))
              throw new Error(
                `Unexpected image access with ${allowedRoot.scheme} root: ${JSON.stringify(actual)}`,
              );
            if (actual.outsideStatus !== 401)
              throw new Error(`Unrelated storage file was not denied: ${actual.outsideStatus}`);
          }
        } finally {
          panel.dispose();
          await rm(directory, { recursive: true, force: true });
        }
      },
    ),
  );

  extensionSuite.addTest(
    new Mocha.Test("opens the commit gateway settings as a reusable webview tab", async () => {
      await activateExtension();
      await vscode.commands.executeCommand("devToolkit.commitMessage.configure");
      await vscode.commands.executeCommand("devToolkit.commitMessage.configure");
      const findSettings = () =>
        vscode.window.tabGroups.all
          .flatMap((group) => group.tabs)
          .filter((tab) => tab.label === "ZenTao Workbench 设置");
      const deadline = Date.now() + 5000;
      while (!findSettings().length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      const settings = findSettings();
      if (settings.length !== 1 || !(settings[0]?.input instanceof vscode.TabInputWebview))
        throw new Error("Settings command did not open a single webview tab");
      await vscode.window.tabGroups.close(settings);
    }),
  );

  extensionSuite.addTest(
    new Mocha.Test("loads commit settings from the F5 dev server without dist assets", async () => {
      const server = await listen(DEV_PORT);
      const previousPort = process.env.DEV_TOOLKIT_WEBVIEW_PORT;
      try {
        process.env.DEV_TOOLKIT_WEBVIEW_PORT = String(DEV_PORT);
        const api = await activateExtension();
        await vscode.commands.executeCommand("devToolkit.commitMessage.configure");
        const html = api.settingsHtml();
        if (!html?.includes("@vite/client") || !html.includes("/src/main.tsx"))
          throw new Error("Settings did not load the F5 Vite entry");
        if (!html.includes('data-page="commit-settings"') || html.includes("main.css"))
          throw new Error("Settings routed to the wrong page or still required dist CSS");
      } finally {
        if (previousPort === undefined) delete process.env.DEV_TOOLKIT_WEBVIEW_PORT;
        else process.env.DEV_TOOLKIT_WEBVIEW_PORT = previousPort;
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }),
  );

  extensionSuite.addTest(
    new Mocha.Test("registers the public ZenTao commands", async () => {
      await activateExtension();
      const commands = await vscode.commands.getCommands(true);

      for (const command of [
        "zentao.refresh",
        "devToolkit.showModelApiLog",
        "devToolkit.captureNextModelRequest",
        "zentao.showZenTaoApiLog",
        "zentao.configure",
        "zentao.signOut",
        "zentao.copyLink",
        "zentao.copySummary",
        "zentao.copyForAgent",
        "devToolkit.commitMessage.generate",
        "devToolkit.commitMessage.stop",
        "devToolkit.commitMessage.configure",
        "devToolkit.commitMessage.setApiKey",
        "devToolkit.commitMessage.clearApiKey",
        "devToolkit.commitMessage.editPrompt",
        "devToolkit.commitMessage.resetPrompt",
      ]) {
        if (!commands.includes(command)) throw new Error(`Missing command: ${command}`);
      }
    }),
  );

  extensionSuite.addTest(
    new Mocha.Test(
      "edits the commit prompt through an editable virtual document and persists user settings",
      async () => {
        await activateExtension();
        const configuration = vscode.workspace.getConfiguration("devToolkit.commitMessage");
        const previous = configuration.inspect<string>("prompt")?.globalValue;
        const uri = vscode.Uri.parse("dev-toolkit-commit-prompt:/Generate-Commit-Message.md");
        try {
          await configuration.update("prompt", undefined, vscode.ConfigurationTarget.Global);
          const document = await vscode.workspace.openTextDocument(uri);
          if (!document.getText().includes("默认使用中文"))
            throw new Error("Default Chinese prompt missing");
          await vscode.commands.executeCommand("devToolkit.commitMessage.editPrompt");
          if (vscode.window.activeTextEditor?.document.uri.toString() !== uri.toString())
            throw new Error("Prompt editor was not opened");
          const edit = new vscode.WorkspaceEdit();
          edit.replace(
            uri,
            new vscode.Range(
              document.positionAt(0),
              document.positionAt(document.getText().length),
            ),
            "Custom test prompt",
          );
          if (!(await vscode.workspace.applyEdit(edit)) || !(await document.save()))
            throw new Error("Prompt could not be saved");
          if (
            vscode.workspace
              .getConfiguration("devToolkit.commitMessage")
              .get<string>("prompt")
              ?.trim() !== "Custom test prompt"
          )
            throw new Error("Prompt not persisted to settings");
          await configuration.update("prompt", undefined, vscode.ConfigurationTarget.Global);
          const restored = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
          if (!restored.includes("默认使用中文"))
            throw new Error("Default prompt was not restored");
        } finally {
          await configuration.update("prompt", previous, vscode.ConfigurationTarget.Global);
          await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        }
      },
    ),
  );

  extensionSuite.addTest(
    new Mocha.Test("falls back to the bundle quickly when no dev server listens", async () => {
      // Runs inside the real Extension Host, so this exercises VSCode's
      // patched fetch (proxy support) and the abort timeout together.
      const webview = {
        cspSource: "https://csp.test",
        asWebviewUri: (uri: vscode.Uri) => uri,
      } as unknown as vscode.Webview;
      const started = Date.now();
      const html = await createWebviewHtml(webview, vscode.Uri.file("D:/ext"), {
        resourceRoot: ["dist", "webview"],
        entry: { script: "main.js", style: "main.css" },
        devServerUrl: `http://127.0.0.1:${DEV_PORT + 1}`,
        themeKind: "dark",
      });
      const elapsed = Date.now() - started;
      if (!html.includes('id="root"') || html.includes("@vite/client")) {
        throw new Error(`expected bundle html, got: ${html.slice(0, 200)}`);
      }
      if (elapsed > 3_000) throw new Error(`dev-server probe took ${elapsed}ms`);
      console.log(`bundle fallback after ${elapsed}ms`);
    }),
  );

  extensionSuite.addTest(
    new Mocha.Test("serves the workbench webview from a reachable dev server", async () => {
      // Mirrors the F5 launch config: DEV_TOOLKIT_WEBVIEW_PORT set and vite listening.
      // The view keeps its context once resolved, so this is the only test
      // that opens it.
      const server = await listen(DEV_PORT);
      try {
        process.env.DEV_TOOLKIT_WEBVIEW_PORT = String(DEV_PORT);
        const api = await activateExtension();
        const started = Date.now();
        await vscode.commands.executeCommand("zentao.workbench.focus");
        let html = api.webviewHtml();
        while (!html && Date.now() - started < 10_000) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          html = api.webviewHtml();
        }
        if (!html) throw new Error("webview html was never assigned within 10s");
        if (!html.includes("@vite/client")) throw new Error(`dev html not used: ${html}`);
        console.log(`dev-server html assigned after ${Date.now() - started}ms`);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }),
  );

  extensionSuite.addTest(
    new Mocha.Test(
      "toggles modules independently while preserving the extension identity and saved settings",
      async () => {
        const api = await activateExtension();
        const extension = vscode.extensions.getExtension("kairyou.zentao-workbench");
        if (extension?.packageJSON.displayName !== "ZenTao Workbench")
          throw new Error("Extension identity or display name changed incorrectly");
        const config = vscode.workspace.getConfiguration("devToolkit.features");
        const zen = config.inspect<boolean>("zentao")?.globalValue;
        const commit = config.inspect<boolean>("commitMessage")?.globalValue;
        const gateway = vscode.workspace
          .getConfiguration("devToolkit.commitMessage")
          .get("baseUrl");
        try {
          await config.update("zentao", false, vscode.ConfigurationTarget.Global);
          const until = Date.now() + 3000;
          while (api.webviewHtml() && Date.now() < until)
            await new Promise((resolve) => setTimeout(resolve, 20));
          if (api.webviewHtml()) throw new Error("Disabled ZenTao view is still active");
          await vscode.commands.executeCommand("devToolkit.commitMessage.editPrompt");
          if (vscode.window.activeTextEditor?.document.uri.scheme !== "dev-toolkit-commit-prompt")
            throw new Error("Commit module depends on ZenTao");
          await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
          await config.update("commitMessage", false, vscode.ConfigurationTarget.Global);
          if (
            vscode.workspace.getConfiguration("devToolkit.commitMessage").get("baseUrl") !== gateway
          )
            throw new Error("Disabling module changed gateway settings");
          await config.update("zentao", true, vscode.ConfigurationTarget.Global);
          await vscode.commands.executeCommand("zentao.workbench.focus");
          const deadline = Date.now() + 5000;
          while (!api.webviewHtml() && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 20));
          if (!api.webviewHtml()) throw new Error("ZenTao did not restart independently");
        } finally {
          await config.update("zentao", zen, vscode.ConfigurationTarget.Global);
          await config.update("commitMessage", commit, vscode.ConfigurationTarget.Global);
        }
      },
    ),
  );

  try {
    await new Promise<void>((resolve, reject) => {
      mocha.run((failures) => {
        if (failures > 0) reject(new Error(`${failures} extension test(s) failed`));
        else resolve();
      });
    });
  } finally {
    await featureConfig.update("zentao", previousZenTao, vscode.ConfigurationTarget.Global);
    await featureConfig.update("commitMessage", previousCommit, vscode.ConfigurationTarget.Global);
  }
}
