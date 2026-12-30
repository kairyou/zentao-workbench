import type { ExtensionViewState } from "@zentao-workbench/protocol";
import { useAgentTemplate } from "@zentao-workbench/workbench/agent-template";
import { AgentTemplateEditor } from "@zentao-workbench/workbench/prompt-editor";
import { useEffect, useState } from "react";
import { SaveIcon } from "tdesign-icons-react";
import { Alert, Button, Switch } from "tdesign-react";
import { vscodeApi } from "./vscode";

type SettingsProps = {
  settings: NonNullable<ExtensionViewState["handoffSettings"]>;
};

function useHandoffSave(target: "export" | "template", value: string | boolean) {
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ error?: string; saved?: boolean }>({});
  useEffect(() => {
    setResult({});
  }, [value]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.data?.type !== "settings/handoff-result" || event.data.target !== target) return;
      setSaving(false);
      setResult(event.data.error ? { error: event.data.error } : { saved: true });
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [target]);
  function save() {
    setSaving(true);
    setResult({});
    vscodeApi.postMessage(
      typeof value === "boolean"
        ? { type: "settings/handoff", includeComments: value }
        : { type: "settings/handoff", agentTemplate: value },
    );
  }
  const feedback = result.error ? (
    <Alert theme="error" message={result.error} />
  ) : result.saved ? (
    <Alert theme="success" message={target === "export" ? "导出设置已保存" : "提示词已保存"} />
  ) : null;
  return { saving, save, feedback };
}

export function AgentPromptSettings({ settings }: SettingsProps) {
  const editor = useAgentTemplate(settings);
  const { saving, save, feedback } = useHandoffSave("template", editor.value);
  return (
    <section className="handoff-settings">
      <AgentTemplateEditor editor={editor} disabled={saving} />
      <div className="form-actions">
        <Button
          theme="primary"
          icon={<SaveIcon />}
          loading={saving}
          disabled={saving || editor.invalid || !editor.dirty}
          onClick={save}
        >
          保存提示词
        </Button>
      </div>
      {feedback}
    </section>
  );
}

export function HandoffSettings({ settings }: SettingsProps) {
  const [includeComments, setIncludeComments] = useState(settings.includeComments);
  const { saving, save, feedback } = useHandoffSave("export", includeComments);
  useEffect(() => {
    setIncludeComments(settings.includeComments);
  }, [settings.includeComments]);
  return (
    <section className="handoff-settings connection-settings-card">
      <h2>详情导出</h2>
      <div className="handoff-toggle">
        <span>导出时包含评论与备注</span>
        <Switch
          aria-label="导出时包含评论与备注"
          aria-checked={includeComments}
          value={includeComments}
          disabled={saving}
          onChange={(value) => setIncludeComments(Boolean(value))}
        />
      </div>
      <p className="muted">包含评论中的图片. 仅影响导出文件.</p>
      <div className="form-actions">
        <Button
          theme="primary"
          loading={saving}
          disabled={saving || includeComments === settings.includeComments}
          onClick={save}
        >
          保存导出设置
        </Button>
      </div>
      {feedback}
    </section>
  );
}
