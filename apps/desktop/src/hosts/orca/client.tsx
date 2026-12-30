import "tdesign-react/es/style/index.css";
import { useRef, useState, useSyncExternalStore } from "react";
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
  const dark = useSyncExternalStore(subscribeToOrcaTheme, () =>
    document.documentElement.classList.contains("dark"),
  );
  return (
    <SharedPanel
      transport={transport}
      colorScheme={dark ? "dark" : "light"}
      settingsHeaderActions={
        <>
          <span className="settings-version-badge">版本 {__ORCA_PLUGIN_VERSION__}</span>
          {__ORCA_UPDATE_ENABLED__ ? (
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
        __ORCA_UPDATE_ENABLED__
          ? (notify) => <UpdateBanner ref={updates} notify={notify} />
          : undefined
      }
    />
  );
}

createRoot(root).render(<OrcaPanel />);
