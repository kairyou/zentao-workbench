import { Button, Select } from "tdesign-react";
import type { CommitCatalog } from "../commit/types";

export function CommitCliFields({
  agent,
  model,
  catalog,
  disabled = false,
  loading = false,
  onAgent,
  onModel,
  onRefresh,
}: {
  agent: string;
  model: string;
  catalog?: CommitCatalog;
  disabled?: boolean;
  loading?: boolean;
  onAgent(agent: string): void;
  onModel(model: string): void;
  onRefresh(): void;
}) {
  const agents = catalog?.agents ?? [{ id: agent, label: agent }];
  const models = [
    { value: "", label: "CLI 默认模型" },
    ...(catalog?.models ?? []).map((row) => ({ value: row.id, label: row.label })),
  ];
  if (model && !models.some((row) => row.value === model))
    models.push({ value: model, label: model });
  return (
    <div className="commit-cli-fields">
      <fieldset aria-label="生成提交的 Agent">
        <span>Agent</span>
        <Select
          inputProps={{ name: "commitAgent", placeholder: "选择 Agent" }}
          value={agent}
          options={agents.map((row) => ({
            value: row.id,
            label: `${row.label}${row.available === false ? " (未检测到)" : ""}`,
          }))}
          disabled={disabled}
          onChange={(value) => onAgent(String(value))}
        />
      </fieldset>
      <fieldset aria-label="生成提交的模型">
        <span>模型</span>
        <Select
          inputProps={{ name: "commitModel", placeholder: "选择模型或输入自定义模型" }}
          value={model}
          options={models}
          filterable
          creatable
          loading={loading}
          disabled={disabled}
          onChange={(value) => onModel(String(value))}
          onCreate={(value) => onModel(String(value))}
        />
      </fieldset>
      <div className="commit-cli-status">
        <span>{catalog?.warning ?? "使用插件所在环境中已登录的 CLI, 不需要 API Key."}</span>
        <Button
          size="small"
          variant="text"
          disabled={disabled || loading}
          loading={loading}
          onClick={onRefresh}
        >
          重新检测
        </Button>
      </div>
    </div>
  );
}
