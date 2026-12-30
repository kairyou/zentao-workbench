import { Radio, Textarea } from "tdesign-react";
import type { useAgentTemplate } from "./useAgentTemplate";

export function AgentTemplateEditor({
  editor,
  disabled,
}: {
  editor: ReturnType<typeof useAgentTemplate>;
  disabled: boolean;
}) {
  return (
    <div className="agent-template-editor">
      <PromptEditor
        title={editor.title}
        hint={editor.hint}
        contentLabel={editor.title}
        modeLabel="工作项提示词来源"
        {...editor.prompt}
        disabled={disabled}
      />
      {editor.invalid && <p role="alert">请填写提示词或切换到内置提示词.</p>}
    </div>
  );
}

interface PromptEditorProps {
  title: string;
  description?: string;
  maxRows?: number;
  hint?: string;
  contentLabel: string;
  modeLabel: string;
  builtin: string;
  draft: string;
  useBuiltin: boolean;
  disabled: boolean;
  onModeChange: (builtin: boolean) => void;
  onDraftChange: (value: string) => void;
}

export function PromptEditor(props: PromptEditorProps) {
  return (
    <section className="prompt-editor" aria-label={`${props.title}配置`}>
      <h3>{props.title}</h3>
      {props.description && <p>{props.description}</p>}
      <div className="prompt-mode">
        <Radio.Group
          aria-label={props.modeLabel}
          theme="button"
          value={props.useBuiltin ? "builtin" : "custom"}
          options={[
            { value: "builtin", label: "内置提示词" },
            { value: "custom", label: "自定义提示词" },
          ]}
          disabled={props.disabled}
          onChange={(value) => props.onModeChange(value === "builtin")}
        />
      </div>
      <p className="muted">
        {props.hint ??
          (props.useBuiltin
            ? "内置内容只读, 随插件升级更新. 选择自定义后可编辑, 切换来源不会丢失草稿."
            : "自定义内容保存后生效, 不随插件升级覆盖. 切回内置并保存可恢复默认规则.")}
      </p>
      <Textarea
        aria-label={props.contentLabel}
        value={props.useBuiltin ? props.builtin : props.draft}
        readOnly={props.useBuiltin}
        disabled={props.disabled}
        autosize={{ minRows: 6, maxRows: props.maxRows ?? 20 }}
        onChange={props.onDraftChange}
      />
    </section>
  );
}
