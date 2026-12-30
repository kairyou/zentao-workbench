import { CommitCliFields } from "@zentao-workbench/workbench/commit-cli-fields";
import { DEFAULT_INPUT_KB, INPUT_KB_RANGE } from "@zentao-workbench/workbench/commit-input";
import {
  COMMIT_API_PROTOCOLS,
  COMMIT_SOURCE_OPTIONS,
} from "@zentao-workbench/workbench/commit-types";
import { AgentTemplateEditor, PromptEditor } from "@zentao-workbench/workbench/prompt-editor";
import type { AgentHandoffAction } from "@zentao-workbench/workbench/view-model";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button, Collapse, Input, InputNumber, Select } from "tdesign-react";
import { type RequestAgentTemplate, useAgentTemplateSettings } from "./use-agent-template-settings";
import { type CommitConfiguration, useCommitConfiguration } from "./use-commit-configuration";
import type { RequestCommit } from "./use-commit-generation";

const modelInputProps = { placeholder: "选择模型或输入自定义模型", name: "commitModel" };

export function CommitSelectors({
  state,
  disabled = false,
}: {
  state: CommitConfiguration;
  disabled?: boolean;
}) {
  const { settings } = state;
  return (
    <div className="commit-generation-form">
      <fieldset className="commit-generation-field" aria-label="生成来源">
        <span>生成来源</span>
        <Select
          inputProps={{ name: "commitSource" }}
          value={state.isApi ? "api" : "cli"}
          options={COMMIT_SOURCE_OPTIONS}
          disabled={disabled || state.loading}
          onChange={(source) => state.selectSource(source === "api" ? "api" : "cli")}
        />
      </fieldset>
      {state.isApi ? (
        <>
          <fieldset className="commit-generation-field" aria-label="API 地址">
            <span>API 地址</span>
            <Input
              name="commitApiBase"
              value={state.api.baseUrl}
              placeholder="https://api.example.com/v1"
              disabled={disabled || state.loading}
              onChange={(baseUrl) => state.editApi({ baseUrl })}
            />
          </fieldset>
          <fieldset className="commit-generation-field" aria-label="API Key">
            <span>API Key</span>
            <Input
              name="commitApiKey"
              type="password"
              autocomplete="off"
              value={state.apiKey}
              disabled={disabled || state.loading}
              placeholder={state.keepsApiKey ? "已保存, 留空保留" : "填写此 API 地址的 Key"}
              onChange={state.editApiKey}
            />
            {!state.persistentApiKey && <span className="muted">重启后需重新填写 Key.</span>}
          </fieldset>
        </>
      ) : (
        <CommitCliFields
          agent={settings.agent}
          model={settings.model}
          catalog={state.catalog}
          loading={state.discovering}
          disabled={disabled || state.loading}
          onAgent={state.selectAgent}
          onModel={state.selectModel}
          onRefresh={state.refreshCatalog}
        />
      )}
      {state.isApi && (
        <>
          <fieldset className="commit-generation-field" aria-label="生成提交的模型">
            <div className="commit-catalog-status">
              <span>模型</span>
              <Button
                size="small"
                variant="text"
                loading={state.discovering}
                disabled={disabled || state.loading || state.discovering}
                onClick={state.refreshCatalog}
              >
                获取模型
              </Button>
            </div>
            <Select
              key={`api-model:${state.api.baseUrl}:${state.api.protocol}`}
              inputProps={modelInputProps}
              value={state.selectedModel}
              options={state.models}
              filterable
              creatable
              loading={state.discovering}
              disabled={disabled || state.loading}
              placeholder="选择模型或输入自定义模型"
              onChange={(model) => state.selectModel(String(model))}
              onCreate={(model) => state.selectModel(String(model))}
            />
          </fieldset>
          {state.catalog?.warning && <span className="muted">{state.catalog.warning}</span>}
        </>
      )}
      {
        <Collapse borderless>
          <Collapse.Panel header="高级设置" value="api">
            <fieldset className="commit-generation-field" aria-label="最大输入">
              <span>最大输入 (KB)</span>
              <InputNumber
                inputProps={{ name: "commitMaxInputKB" }}
                value={state.maxInputText ? Number(state.maxInputText) : ""}
                min={INPUT_KB_RANGE[0]}
                max={INPUT_KB_RANGE[1]}
                decimalPlaces={0}
                disabled={disabled || state.loading}
                onChange={(value) => state.editMaxInput(String(value))}
              />
              <span className="muted">默认 {DEFAULT_INPUT_KB} KB.</span>
            </fieldset>
            {state.isApi && (
              <>
                <fieldset className="commit-generation-field" aria-label="API 协议">
                  <span>API 协议</span>
                  <Select
                    value={state.api.protocol}
                    options={COMMIT_API_PROTOCOLS}
                    disabled={disabled || state.loading}
                    onChange={(protocol) =>
                      state.editApi({ protocol: protocol as typeof state.api.protocol })
                    }
                  />
                </fieldset>
                <fieldset className="commit-generation-field">
                  <span>模型字段</span>
                  <Input
                    value={state.api.modelField ?? "id"}
                    placeholder="id"
                    disabled={disabled || state.loading}
                    onChange={(modelField) => state.editApi({ modelField })}
                  />
                </fieldset>
                {(state.keepsApiKey || state.removeApiKey) && (
                  <div className="commit-catalog-status">
                    {state.removeApiKey ? (
                      <>
                        <span className="muted" role="status">
                          保存后将清除当前 API 地址的 Key
                        </span>
                        <Button
                          variant="text"
                          size="small"
                          disabled={disabled || state.loading}
                          onClick={state.undoClearApiKey}
                        >
                          撤销清除
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="text"
                        size="small"
                        disabled={disabled || state.loading}
                        onClick={state.clearApiKey}
                      >
                        清除已保存的 Key
                      </Button>
                    )}
                  </div>
                )}
              </>
            )}
          </Collapse.Panel>
        </Collapse>
      }
    </div>
  );
}

export function CommitSettings({
  request,
  requestTemplate,
  agentAction,
}: {
  request: RequestCommit;
  requestTemplate: RequestAgentTemplate;
  agentAction?: AgentHandoffAction["label"];
}) {
  const state = useCommitConfiguration(request, true);
  const template = useAgentTemplateSettings(requestTemplate, agentAction);
  return (
    <div className="desktop-commit-settings">
      <section className="connection-settings-card">
        <h2>AI 配置</h2>
        {!state.ready && !state.loading && (
          <Button variant="outline" onClick={state.reconfigure}>
            重新配置
          </Button>
        )}
        {(state.ready || state.loading) && (
          <CommitSelectors state={state} disabled={state.saving} />
        )}
        {state.error && (
          <div className="commit-feedback" data-tone="error" role="alert">
            {state.error}
          </div>
        )}
        <div className="form-actions">
          <span className="muted" role="status">
            {state.saving
              ? "正在保存..."
              : state.saveFailed
                ? "保存失败, 修改已保留"
                : state.modelDirty
                  ? "有未保存修改"
                  : state.ready && state.configured
                    ? "已保存"
                    : ""}
          </span>
          <Button
            tag="button"
            theme="primary"
            loading={state.saving}
            disabled={
              !state.ready ||
              state.loading ||
              state.saving ||
              state.savingRules ||
              !state.modelDirty
            }
            onClick={() => void state.save()}
          >
            保存模型配置
          </Button>
        </div>
      </section>
      <PromptCard title="提交信息生成规则" dirty={state.rulesDirty}>
        {state.ready ? (
          <>
            <PromptEditor
              maxRows={8}
              title="通用提交规则"
              hint="根据 Git 暂存改动生成提交信息."
              contentLabel="提示词内容"
              modeLabel="提示词来源"
              {...state.prompt}
              disabled={state.saving || state.savingRules}
            />
            <PromptEditor
              maxRows={8}
              title="任务和 Bug 的补充规则"
              hint="关联任务或 Bug 时追加, 可自定义编号格式或省略编号."
              contentLabel="任务和 Bug 的补充规则"
              modeLabel="补充规则来源"
              {...state.workItemPrompt}
              disabled={state.saving || state.savingRules}
            />
            {state.rulesError && (
              <div className="commit-feedback" data-tone="error" role="alert">
                {state.rulesError}
              </div>
            )}
            <div className="form-actions">
              <span className="muted" role="status">
                {state.savingRules ? "正在保存..." : state.rulesDirty ? "有未保存修改" : "已保存"}
              </span>
              <Button
                tag="button"
                theme="primary"
                loading={state.savingRules}
                disabled={state.saving || state.savingRules || !state.rulesDirty}
                onClick={() => void state.saveRules()}
              >
                保存生成规则
              </Button>
            </div>
          </>
        ) : (
          <span className="muted">
            {state.loading ? "正在读取..." : "无法读取规则, 请先重新配置模型"}
          </span>
        )}
      </PromptCard>
      <PromptCard
        title={template.editor.title}
        dirty={template.editor.dirty}
        onOpen={template.load}
        loading={!template.ready && template.busy}
      >
        {template.error && (
          <div className="commit-feedback" data-tone="error" role="alert">
            {template.error}
          </div>
        )}
        {template.ready ? (
          <>
            <AgentTemplateEditor editor={template.editor} disabled={template.busy} />
            <div className="form-actions">
              <span className="muted" role="status">
                {template.status}
              </span>
              <Button
                tag="button"
                theme="primary"
                loading={template.busy}
                disabled={!template.canSave}
                onClick={template.save}
              >
                {template.saveLabel}
              </Button>
            </div>
          </>
        ) : template.busy ? (
          <span className="muted">正在读取...</span>
        ) : (
          <Button variant="outline" onClick={template.load}>
            重试
          </Button>
        )}
      </PromptCard>
    </div>
  );
}

function PromptCard({
  title,
  dirty,
  onOpen,
  loading = false,
  children,
}: {
  title: string;
  dirty: boolean;
  onOpen?: () => void;
  loading?: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const card = useRef<HTMLElement>(null);
  const openTop = useRef<number | undefined>(undefined);
  useEffect(() => {
    const panel = card.current;
    const body = panel?.querySelector(".t-collapse-panel__body");
    if (!expanded || loading || !panel || !body || typeof ResizeObserver === "undefined") return;
    // The template can finish loading while Collapse is still animating its initial height.
    const observer = new ResizeObserver(() => {
      if (body.clientHeight < body.scrollHeight) return;
      observer.disconnect();
      // Do not pull the user back if they scrolled away while the editor was loading.
      const top = openTop.current;
      openTop.current = undefined;
      if (top !== undefined && Math.abs(panel.getBoundingClientRect().top - top) < 1) {
        panel.scrollIntoView?.({ block: "nearest" });
      }
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [expanded, loading]);
  return (
    <section ref={card} className="connection-settings-card desktop-prompt-card">
      <Collapse
        borderless
        expandIconPlacement="right"
        onChange={(values) => {
          const open = values.length > 0;
          openTop.current = open ? card.current?.getBoundingClientRect().top : undefined;
          if (open) onOpen?.();
          setExpanded(open);
        }}
      >
        <Collapse.Panel
          value="prompt"
          destroyOnCollapse
          header={
            <button type="button" className="prompt-toggle" aria-expanded={expanded}>
              {title}
            </button>
          }
          headerRightContent={
            dirty && !expanded ? <span className="muted">未保存</span> : undefined
          }
        >
          {children}
        </Collapse.Panel>
      </Collapse>
    </section>
  );
}
