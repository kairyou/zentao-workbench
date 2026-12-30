import type { ExtensionViewState } from "@zentao-workbench/protocol";
import { connectWebview } from "@zentao-workbench/vscode-core/webview";
import { ConnectionPage, WorkbenchBridgeContext } from "@zentao-workbench/workbench/ui";
import { useEffect, useState } from "react";
import { Button, Skeleton, Tabs } from "tdesign-react";
import { CommitSettings } from "./CommitSettings";
import { AgentPromptSettings, HandoffSettings } from "./HandoffSettings";
import { vscodeApi } from "./vscode";
import { vscodeWorkbenchBridge } from "./workbench-bridge";

export function ToolkitSettings() {
  const [section, setSection] = useState("connection");
  const [state, setState] = useState<ExtensionViewState>();
  const [unavailable, setUnavailable] = useState(false);
  const [aiLoaded, setAiLoaded] = useState(false);
  const [version, setVersion] = useState<{ version: string; updatesEnabled: boolean }>();
  useEffect(() => {
    if (section === "ai") setAiLoaded(true);
  }, [section]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.data?.type === "state/update") setState(event.data.state);
      if (event.data?.type === "settings/section") setSection(event.data.section);
      if (event.data?.type === "settings/unavailable") setUnavailable(true);
      if (event.data?.type === "settings/version") setVersion(event.data);
    };
    window.addEventListener("message", receive);
    const disconnect = connectWebview();
    vscodeApi.postMessage({ type: "settings/ready" });
    return () => {
      disconnect();
      window.removeEventListener("message", receive);
    };
  }, []);
  return (
    <main className="toolkit-settings">
      <header className="toolkit-settings-header">
        <div>
          <h1>ZenTao Workbench 设置</h1>
          <p className="muted">连接, 同步, 离线存储和 AI 配置</p>
        </div>
        {version?.version && (
          <div className="toolkit-settings-version">
            <span className="toolkit-version-badge">版本 {version.version}</span>
            {version.updatesEnabled && (
              <Button
                size="small"
                variant="outline"
                onClick={() => vscodeApi.postMessage({ type: "settings/check-updates" })}
              >
                检查更新
              </Button>
            )}
          </div>
        )}
      </header>
      <Tabs value={section} onChange={(value) => setSection(String(value))}>
        <Tabs.TabPanel value="connection" label="禅道连接" />
        <Tabs.TabPanel value="sync" label="提醒与同步" />
        <Tabs.TabPanel value="offline" label="离线与存储" />
        <Tabs.TabPanel value="handoff" label="详情导出" />
        <Tabs.TabPanel value="ai" label="AI 配置" />
      </Tabs>
      <div hidden={section === "ai" || section === "handoff"}>
        {state ? (
          <WorkbenchBridgeContext.Provider value={vscodeWorkbenchBridge}>
            <ConnectionPage state={state} embedded section={section} />
          </WorkbenchBridgeContext.Provider>
        ) : unavailable ? (
          <p>
            禅道功能未启用或暂不可用. 请在编辑器设置中启用 ZenTao Workbench 的 ZenTao
            功能后重新打开此页面.
          </p>
        ) : (
          <Skeleton animation="none" theme="paragraph" />
        )}
      </div>
      <div hidden={section !== "handoff"}>
        {state?.handoffSettings ? (
          <HandoffSettings settings={state.handoffSettings} />
        ) : (
          <p>导出设置暂不可用, 请启用禅道功能后重新打开设置.</p>
        )}
      </div>
      <div hidden={section !== "ai"}>
        {aiLoaded && <CommitSettings />}
        {aiLoaded && state?.handoffSettings && (
          <AgentPromptSettings settings={state.handoffSettings} />
        )}
      </div>
    </main>
  );
}
