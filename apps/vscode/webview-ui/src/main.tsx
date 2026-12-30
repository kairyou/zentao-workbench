import "tdesign-react/es/_util/react-19-adapter.js";
// Composite controls can render internal markup without importing its component.
import "tdesign-react/dist/tdesign.css";
import "@zentao-workbench/workbench/styles.scss";
import "@zentao-workbench/workbench/page-find.scss";

import { PageFind, WorkbenchApp, WorkbenchBridgeContext } from "@zentao-workbench/workbench/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { ToolkitSettings } from "./ToolkitSettings";
import { vscodeApi } from "./vscode";
import { vscodeWorkbenchBridge } from "./workbench-bridge";

if (import.meta.hot) {
  // A full reload inside a VSCode webview reloads VSCode's placeholder iframe,
  // not our document. Ask the Extension Host to re-assign the html instead.
  import.meta.hot.on("vite:beforeFullReload", () => {
    vscodeApi.postMessage({ type: "webview/reload" });
  });
}

const root = document.getElementById("root");

if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    {root.dataset.page === "commit-settings" ? (
      <ToolkitSettings />
    ) : (
      <WorkbenchBridgeContext.Provider value={vscodeWorkbenchBridge}>
        <PageFind>
          <WorkbenchApp />
        </PageFind>
      </WorkbenchBridgeContext.Provider>
    )}
  </StrictMode>,
);
