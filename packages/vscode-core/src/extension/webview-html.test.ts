import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebviewHtml } from "./webview-html";

const webview = {
  asWebviewUri: (uri: { toString(): string }) => `https://webview.test/${uri}`,
  cspSource: "https://csp.example",
};

afterEach(() => vi.unstubAllGlobals());

describe("webview html", () => {
  it.each(["dark", "light", "high-contrast", "high-contrast-light"] as const)(
    "initializes the full %s theme in both HTML shells before scripts run",
    async (themeKind) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: true })),
      );
      const mode = themeKind === "dark" || themeKind === "high-contrast" ? "dark" : "light";
      for (const devServerUrl of [undefined, "http://localhost:6173"]) {
        const html = await createWebviewHtml(webview as never, { fsPath: "/ext" } as never, {
          resourceRoot: ["dist", "webview"],
          entry: { script: "main.js", style: "main.css" },
          themeKind,
          devServerUrl,
        });
        expect(html).toContain(`<html lang="en" theme-mode="${mode}">`);
        expect(html).toContain(`<body class="vscode-${mode} theme-${mode}">`);
      }
    },
  );
  it("bundle html references the built bundle and carries the theme class", async () => {
    const html = await createWebviewHtml(webview as never, { fsPath: "/ext" } as never, {
      resourceRoot: ["dist", "webview"],
      entry: { script: "main.js", style: "main.css" },
      themeKind: "dark",
      title: "Test",
    });
    expect(html).toContain("dist/webview/main.js");
    expect(html).toContain("vscode-dark");
    expect(html).not.toContain("dev-error-overlay");
  });

  it("falls back to bundle html when the dev server is unavailable", async () => {
    const html = await createWebviewHtml(webview as never, { fsPath: "/ext" } as never, {
      resourceRoot: ["dist", "webview"],
      entry: { script: "main.js" },
      devServerUrl: "http://127.0.0.1:1",
      themeKind: "dark",
    });
    expect(html).toContain("dist/webview/main.js");
  });
});
