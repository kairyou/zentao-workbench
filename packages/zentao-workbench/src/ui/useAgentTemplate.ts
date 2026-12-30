import { useEffect, useState } from "react";
import type { AgentHandoffAction } from "../view-model/agent-handoff";

export interface AgentTemplateSettings {
  agentTemplate: string;
  defaultAgentTemplate: string;
}

export function useAgentTemplate(
  settings: AgentTemplateSettings,
  action: AgentHandoffAction["label"] | "复制给 Agent" = "复制给 Agent",
) {
  const { agentTemplate, defaultAgentTemplate: builtin } = settings;
  const saved = agentTemplate.trim() && agentTemplate.trim() !== builtin ? agentTemplate : "";
  const [draft, setDraft] = useState(saved || builtin);
  const [useBuiltin, setUseBuiltin] = useState(!saved);
  useEffect(() => {
    setDraft(saved || builtin);
    setUseBuiltin(!saved);
  }, [saved, builtin]);
  const value = useBuiltin ? "" : draft;
  return {
    value,
    title: action === "添加到当前对话" ? "添加到当前对话时的提示词" : `${action} 时的提示词`,
    hint: useBuiltin
      ? "提示词放在禅道任务, Bug 或需求的详情前. 内置提示词随插件升级更新."
      : "自动附加工作项详情和禁止修改禅道状态的说明. 可用变量: {{reference}}, {{title}}, {{url}}, {{workspace}}.",
    dirty: useBuiltin ? Boolean(saved) : draft !== (saved || builtin),
    invalid: !useBuiltin && !draft.trim(),
    prompt: {
      builtin,
      draft,
      useBuiltin,
      onModeChange: setUseBuiltin,
      onDraftChange: setDraft,
    },
  };
}
