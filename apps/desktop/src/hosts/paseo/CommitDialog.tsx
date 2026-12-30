import type { CommitGenerationInput } from "@zentao-workbench/workbench/commit-types";
import { useState } from "react";
import { Modal, ScrollView, Text, View } from "react-native";
import { type RequestCommit, useCommitGeneration } from "../../panel/use-commit-generation";
import { Action, Field, useStyles } from "./controls";

export function CommitDialog({
  item,
  request,
  copy,
  close,
  configure,
}: {
  item: Pick<CommitGenerationInput, "kind" | "id">;
  request: RequestCommit;
  copy(text: string): Promise<boolean>;
  close(): void;
  configure(): void;
}) {
  const s = useStyles();
  const state = useCommitGeneration(item, request);
  const [copied, setCopied] = useState(false);
  const [editingRepository, setEditingRepository] = useState(false);
  const disabled = state.busy || state.loading || state.actionBusy;
  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (!state.actionBusy) close();
      }}
    >
      <View style={s.backdrop}>
        <View accessibilityViewIsModal style={[s.dialog, { maxHeight: "90%" }]}>
          <ScrollView
            style={{ flexGrow: 0 }}
            contentContainerStyle={s.section}
            keyboardShouldPersistTaps="handled"
          >
            <Text accessibilityRole="header" style={s.heading}>
              生成提交: {item.kind}#{item.id}
            </Text>
            {state.loading ? (
              <Text style={s.muted}>正在读取 AI 配置和当前仓库...</Text>
            ) : state.repositorySource === "host" && !editingRepository ? (
              <View style={s.row}>
                <Text selectable style={s.text}>
                  当前仓库: {state.repository}
                </Text>
                <Action
                  label="更换仓库"
                  onPress={() => setEditingRepository(true)}
                  disabled={disabled || Boolean(state.committed)}
                />
              </View>
            ) : (
              <Field
                label="仓库目录"
                value={state.repository}
                onChangeText={state.setRepository}
                editable={!disabled && !state.committed}
                placeholder="插件所在机器的 Git 仓库绝对路径"
              />
            )}
            <View style={s.row}>
              <Text style={s.text}>
                {state.sourceLabel}
                {state.ready ? ` / ${state.modelLabel}` : ""}
              </Text>
              <Action label="AI 配置" disabled={disabled} onPress={configure} />
            </View>
            {!state.loading && state.ready && !state.configured && (
              <Text style={s.muted}>请先在 AI 配置中保存生成来源和模型.</Text>
            )}
            {state.commitAction && (
              <View>
                <Text style={s.muted}>分支: {state.commitAction.branch}</Text>
                <Text style={s.muted}>提交身份: {state.commitAction.author}</Text>
                {state.commitAction.committer !== state.commitAction.author && (
                  <Text style={s.muted}>提交者: {state.commitAction.committer}</Text>
                )}
                {!!state.commitAction.destination && (
                  <Text selectable style={s.muted}>
                    推送到: {state.commitAction.destination} / {state.commitAction.remote}
                  </Text>
                )}
              </View>
            )}
            {!!state.commitUnavailable && <Text style={s.muted}>{state.commitUnavailable}</Text>}
            {(state.error || state.actionBusy || state.committed) && (
              <View
                style={[s.feedback, Boolean(state.error) && { borderLeftColor: s.error.color }]}
              >
                {!!state.error && (
                  <Text accessibilityRole="alert" style={s.error}>
                    {state.error}
                  </Text>
                )}
                {state.actionBusy && (
                  <Text accessibilityLiveRegion="polite" style={s.muted}>
                    正在执行 Git 操作...
                  </Text>
                )}
                {!!state.committed && (
                  <Text accessibilityLiveRegion="polite" style={s.muted}>
                    已提交 {state.committed.slice(0, 8)}
                    {state.pushed ? ", 已推送" : ", 未推送"}
                  </Text>
                )}
              </View>
            )}
            {state.hasResult &&
              (state.committed ? (
                <View style={s.field}>
                  <Text style={s.muted}>生成的提交信息</Text>
                  <Text selectable style={s.input}>
                    {state.message}
                  </Text>
                </View>
              ) : (
                <Field
                  label="生成的提交信息"
                  maxLength={4096}
                  value={state.message}
                  multiline
                  editable={!disabled && !state.committed}
                  onChangeText={(value) => {
                    state.editMessage(value);
                    setCopied(false);
                  }}
                />
              ))}
          </ScrollView>
          <View style={s.row}>
            {!!state.message && (
              <Action
                label={copied ? "已复制" : "复制"}
                onPress={() =>
                  void copy(state.message).then((ok) => {
                    setCopied(ok);
                    if (!ok) state.setError("复制失败, 请选中文字复制");
                  })
                }
              />
            )}
            {state.busy && <Action label="取消生成" onPress={() => void state.cancel()} />}
            {!state.committed && (
              <Action
                label={state.busy ? "正在生成..." : state.message ? "重新生成" : "生成"}
                selected={!state.hasResult}
                loading={state.busy || state.loading}
                disabled={
                  disabled ||
                  Boolean(state.committed) ||
                  !state.ready ||
                  !state.configured ||
                  !state.repository.trim()
                }
                onPress={() => {
                  setCopied(false);
                  void state.generate();
                }}
              />
            )}
            {state.commitAction && !state.committed && (
              <>
                <Action
                  label="提交"
                  selected
                  disabled={disabled || state.commitBlocked || !state.message.trim()}
                  onPress={() => void state.commit(false)}
                />
                {!!state.commitAction.destination && (
                  <Action
                    label="提交并推送"
                    selected
                    disabled={disabled || state.commitBlocked || !state.message.trim()}
                    onPress={() => void state.commit(true)}
                  />
                )}
              </>
            )}
            {!!state.committed && !state.pushed && !!state.commitAction?.destination && (
              <Action
                label="推送"
                selected
                disabled={disabled}
                loading={state.actionBusy}
                onPress={() => void state.commit(true)}
              />
            )}
            <Action label="关闭" disabled={state.actionBusy} onPress={close} />
          </View>
        </View>
      </View>
    </Modal>
  );
}
