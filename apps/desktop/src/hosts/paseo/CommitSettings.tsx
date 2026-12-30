import { DEFAULT_INPUT_KB } from "@zentao-workbench/workbench/commit-input";
import {
  COMMIT_API_PROTOCOLS,
  COMMIT_SOURCE_OPTIONS,
} from "@zentao-workbench/workbench/commit-types";
import type { AgentHandoffAction } from "@zentao-workbench/workbench/view-model";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  type RequestAgentTemplate,
  useAgentTemplateSettings,
} from "../../panel/use-agent-template-settings";
import {
  type CommitConfiguration,
  useCommitConfiguration,
} from "../../panel/use-commit-configuration";
import type { RequestCommit } from "../../panel/use-commit-generation";
import { Action, ChoiceField, Field, useStyles } from "./controls";

export function CommitSelectors({
  state,
  disabled = false,
}: {
  state: CommitConfiguration;
  disabled?: boolean;
}) {
  const s = useStyles();
  const [custom, setCustom] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const { settings } = state;
  return (
    <View style={s.section}>
      <ChoiceField
        label="生成来源"
        disabled={disabled || state.loading}
        values={[state.isApi ? "api" : "cli"]}
        options={COMMIT_SOURCE_OPTIONS}
        onChange={([source]) => {
          state.selectSource(source === "api" ? "api" : "cli");
          setCustom(false);
        }}
      />
      {state.isApi ? (
        <>
          <Field
            label="API 地址"
            value={state.api.baseUrl}
            editable={!disabled && !state.loading}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="https://api.example.com/v1"
            onChangeText={(baseUrl) => state.editApi({ baseUrl })}
          />
          <Field
            label="API Key"
            value={state.apiKey}
            editable={!disabled && !state.loading}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={state.keepsApiKey ? "已保存, 留空保留" : "填写此 API 地址的 Key"}
            onChangeText={state.editApiKey}
          />
          {!state.persistentApiKey && <Text style={s.muted}>重启后需重新填写 Key.</Text>}
        </>
      ) : (
        <ChoiceField
          label="Agent"
          disabled={disabled || state.loading}
          values={[settings.agent]}
          options={(state.catalog?.agents ?? [{ id: settings.agent, label: settings.agent }]).map(
            (agent) => ({
              value: agent.id,
              label: `${agent.label}${agent.available === false ? " (未检测到)" : ""}`,
            }),
          )}
          onChange={([agent]) => {
            if (agent) state.selectAgent(agent);
            setCustom(false);
          }}
        />
      )}
      <ChoiceField
        key={
          state.isApi ? `api:${state.api.baseUrl}:${state.api.protocol}` : `cli:${settings.agent}`
        }
        label="模型"
        disabled={disabled || state.loading || state.discovering}
        values={[custom ? "__custom__" : state.selectedModel]}
        options={[...state.models, { value: "__custom__", label: "自定义模型..." }]}
        onChange={([model]) => {
          if (model === "__custom__") setCustom(true);
          else {
            setCustom(false);
            state.selectModel(model ?? "");
          }
        }}
      />
      {custom && (
        <Field
          label="自定义模型"
          value={state.selectedModel}
          editable={!disabled}
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={state.selectModel}
        />
      )}
      <Text style={s.muted}>
        {state.discovering
          ? "正在读取 Agent 和模型..."
          : (state.catalog?.warning ??
            (state.isApi ? "" : "使用插件所在机器上已登录的 CLI, 选择会保留."))}
      </Text>
      <Action
        label={state.isApi ? "获取模型" : "重新检测"}
        disabled={disabled || state.loading || state.discovering}
        onPress={state.refreshCatalog}
      />
      {
        <>
          <Action
            label={advanced ? "收起高级设置" : "高级设置"}
            onPress={() => setAdvanced(!advanced)}
          />
          {advanced && (
            <>
              <Field
                label="最大输入 (KB)"
                value={state.maxInputText}
                keyboardType="number-pad"
                editable={!disabled && !state.loading}
                onChangeText={state.editMaxInput}
              />
              <Text style={s.muted}>默认 {DEFAULT_INPUT_KB} KB.</Text>
              {state.isApi && (
                <>
                  <ChoiceField
                    label="API 协议"
                    disabled={disabled || state.loading}
                    values={[state.api.protocol]}
                    options={COMMIT_API_PROTOCOLS}
                    onChange={([protocol]) => {
                      if (protocol) state.editApi({ protocol });
                    }}
                  />
                  <Field
                    label="模型字段"
                    value={state.api.modelField ?? "id"}
                    editable={!disabled}
                    onChangeText={(modelField) => state.editApi({ modelField })}
                  />
                  {(state.keepsApiKey || state.removeApiKey) &&
                    (state.removeApiKey ? (
                      <>
                        <Text style={s.muted}>保存后将清除当前 API 地址的 Key</Text>
                        <Action
                          label="撤销清除"
                          disabled={disabled || state.loading}
                          onPress={state.undoClearApiKey}
                        />
                      </>
                    ) : (
                      <Action
                        label="清除已保存的 Key"
                        disabled={disabled || state.loading}
                        onPress={state.clearApiKey}
                      />
                    ))}
                </>
              )}
            </>
          )}
        </>
      }
    </View>
  );
}

function Rule({
  title,
  state,
  disabled,
}: {
  title: string;
  state: CommitConfiguration["prompt"];
  disabled: boolean;
}) {
  return (
    <View>
      <ChoiceField
        label={title}
        disabled={disabled}
        values={[state.useBuiltin ? "builtin" : "custom"]}
        options={[
          { value: "builtin", label: "内置提示词" },
          { value: "custom", label: "自定义提示词" },
        ]}
        onChange={([mode]) => state.onModeChange(mode === "builtin")}
      />
      <Field
        label={`${title}内容`}
        multiline
        value={state.useBuiltin ? state.builtin : state.draft}
        editable={!disabled && !state.useBuiltin}
        onChangeText={state.onDraftChange}
      />
    </View>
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
  const s = useStyles();
  const [rules, setRules] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const template = useAgentTemplateSettings(requestTemplate, agentAction);
  return (
    <>
      <View style={s.card}>
        <Text accessibilityRole="header" style={s.heading}>
          AI 配置
        </Text>
        {!state.ready && !state.loading && <Action label="重新配置" onPress={state.reconfigure} />}
        {(state.ready || state.loading) && (
          <CommitSelectors state={state} disabled={state.saving} />
        )}
        {!!state.error && (
          <Text accessibilityRole="alert" style={s.error}>
            {state.error}
          </Text>
        )}
        {(state.ready || state.saving) && (
          <Text accessibilityLiveRegion="polite" style={s.muted}>
            {state.saving
              ? "正在保存..."
              : state.saveFailed
                ? "保存失败, 修改已保留"
                : state.modelDirty
                  ? "有未保存修改"
                  : state.configured
                    ? "已保存"
                    : ""}
          </Text>
        )}
        <Action
          label="保存模型配置"
          selected
          loading={state.saving}
          disabled={
            !state.ready || state.loading || state.saving || state.savingRules || !state.modelDirty
          }
          onPress={() => void state.save()}
        />
      </View>
      <View style={s.card}>
        <Action
          label={rules ? "收起提交信息生成规则" : "提交信息生成规则"}
          disabled={!state.ready}
          onPress={() => setRules(!rules)}
        />
        {rules && (
          <>
            <Text style={s.muted}>
              根据 Git 暂存改动生成提交信息. 自定义规则不会随插件升级覆盖.
            </Text>
            <Rule
              title="通用提交规则"
              state={state.prompt}
              disabled={state.saving || state.savingRules}
            />
            <Rule
              title="任务和 Bug 的补充规则"
              state={state.workItemPrompt}
              disabled={state.saving || state.savingRules}
            />
            {!!state.rulesError && (
              <Text accessibilityRole="alert" style={s.error}>
                {state.rulesError}
              </Text>
            )}
            <Text accessibilityLiveRegion="polite" style={s.muted}>
              {state.savingRules ? "正在保存..." : state.rulesDirty ? "有未保存修改" : "已保存"}
            </Text>
            <Action
              label="保存生成规则"
              selected
              loading={state.savingRules}
              disabled={state.saving || state.savingRules || !state.rulesDirty}
              onPress={() => void state.saveRules()}
            />
          </>
        )}
      </View>
      <View style={s.card}>
        <Action
          label={expanded ? "收起提示词" : template.editor.title}
          onPress={() => {
            if (!expanded) template.load();
            setExpanded(!expanded);
          }}
        />
        {expanded && (
          <View style={s.section}>
            {!!template.error && (
              <Text accessibilityRole="alert" style={s.error}>
                {template.error}
              </Text>
            )}
            {template.ready ? (
              <>
                <Text style={s.muted}>{template.editor.hint}</Text>
                <Rule
                  title={template.editor.title}
                  state={template.editor.prompt}
                  disabled={template.busy}
                />
                {template.editor.invalid && (
                  <Text style={s.error}>请填写提示词或切换到内置提示词.</Text>
                )}
                <Text accessibilityLiveRegion="polite" style={s.muted}>
                  {template.status}
                </Text>
                <Action
                  label={template.saveLabel}
                  selected
                  loading={template.busy}
                  disabled={!template.canSave}
                  onPress={template.save}
                />
              </>
            ) : template.busy ? (
              <Text style={s.muted}>正在读取...</Text>
            ) : (
              <Action label="重试" onPress={template.load} />
            )}
          </View>
        )}
      </View>
    </>
  );
}
