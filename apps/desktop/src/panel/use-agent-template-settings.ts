import {
  type AgentTemplateSettings,
  useAgentTemplate,
} from "@zentao-workbench/workbench/agent-template";
import { useState } from "react";
import type { PanelEvent, PanelRequest } from "../panel-protocol";

export type RequestAgentTemplate = (
  input: Extract<PanelRequest, { type: "desktop/agent-template" }>,
) => Promise<unknown>;

export function useAgentTemplateSettings(
  request: RequestAgentTemplate,
  action: Parameters<typeof useAgentTemplate>[1],
) {
  const [settings, setSettings] = useState<AgentTemplateSettings & { persistent: boolean }>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; template?: string }>();
  const editor = useAgentTemplate(
    settings ?? { agentTemplate: "", defaultAgentTemplate: "" },
    action,
  );

  async function update(template?: string) {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const reply = await request({
        type: "desktop/agent-template",
        ...(template === undefined ? {} : { template }),
      });
      const result = Array.isArray(reply)
        ? (reply as PanelEvent[]).find((event) => event.type === "desktop/agent-template-result")
        : undefined;
      if (result?.settings) setSettings(result.settings);
      else setFailure({ template, message: result?.error || "交接模板暂不可用, 请重试" });
    } catch {
      setFailure({ template, message: "交接模板暂不可用, 请重试" });
    } finally {
      setBusy(false);
    }
  }

  const temporary = settings?.persistent === false;
  const builtin = editor.prompt.useBuiltin;
  function saveStatus() {
    if (!settings) return "";
    if (busy) return temporary ? "正在应用..." : "正在保存...";
    if (!temporary) return editor.dirty ? "有未保存修改" : "已保存";
    if (builtin) return editor.dirty ? "尚未恢复内置提示词" : "";
    return editor.dirty || !settings.agentTemplate
      ? "插件重启后恢复内置提示词"
      : "已应用, 插件重启后恢复内置提示词";
  }

  return {
    editor,
    ready: Boolean(settings),
    busy,
    error: failure && (!settings || failure.template === editor.value) ? failure.message : "",
    canSave: Boolean(settings) && !busy && editor.dirty && !editor.invalid,
    status: saveStatus(),
    saveLabel:
      temporary && !builtin
        ? "临时应用"
        : temporary && editor.dirty
          ? "恢复内置提示词"
          : "保存提示词",
    load: () => {
      if (!settings) void update();
    },
    save: () => void update(editor.value),
  };
}
