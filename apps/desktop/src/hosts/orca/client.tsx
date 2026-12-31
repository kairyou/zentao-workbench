import "tdesign-react/es/style/index.css";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "tdesign-react";
import { SharedPanel } from "../../panel/SharedPanel";
import { orcaWorkbenchHost } from "./panel-host";
import { UpdateBanner, type UpdateController } from "./UpdateBanner";
import "@zentao-workbench/workbench/styles.scss";
import "@zentao-workbench/workbench/page-find.scss";
import "../../panel/shared-panel.scss";
import "./styles.scss";

declare const __ORCA_UPDATE_ENABLED__: boolean;
declare const __ORCA_PLUGIN_VERSION__: string;

const root = document.getElementById("root");
if (!root) throw new Error("Missing ZenTao panel root");
const transport = orcaWorkbenchHost(window.orca);

function subscribeToOrcaTheme(change: () => void) {
  const observer = new MutationObserver(change);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

function OrcaPanel() {
  const updates = useRef<UpdateController>(null);
  const [checking, setChecking] = useState(false);
  const [pluginVersion, setPluginVersion] = useState(__ORCA_PLUGIN_VERSION__);
  const [updateEnabled, setUpdateEnabled] = useState(__ORCA_UPDATE_ENABLED__);
  const dark = useSyncExternalStore(subscribeToOrcaTheme, () =>
    document.documentElement.classList.contains("dark"),
  );

  useEffect(() => {
    let active = true;
    void window.orca.host
      .call("plugin.request", { name: "zentao.plugin.meta", timeoutMs: 5_000 })
      .then(({ output }) => {
        if (!active || !output || typeof output !== "object") return;
        const meta = output as { version?: unknown; updateEnabled?: unknown };
        if (typeof meta.version === "string" && meta.version) setPluginVersion(meta.version);
        if (typeof meta.updateEnabled === "boolean") setUpdateEnabled(meta.updateEnabled);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <SharedPanel
      transport={transport}
      colorScheme={dark ? "dark" : "light"}
      settingsHeaderActions={
        <>
          <span className="settings-version-badge">版本 {pluginVersion}</span>
          {updateEnabled ? (
            <Button
              variant="outline"
              size="small"
              loading={checking}
              disabled={checking}
              onClick={() => {
                setChecking(true);
                void updates.current?.check().finally(() => setChecking(false));
              }}
            >
              检查更新
            </Button>
          ) : null}
        </>
      }
      footer={
        updateEnabled ? (notify) => <UpdateBanner ref={updates} notify={notify} /> : undefined
      }
    />
  );
}

createRoot(root).render(<OrcaPanel />);
