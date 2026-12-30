import type {
  PluginClientContext,
  PluginScreenProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import {
  EMPTY_WORKBENCH_STATE,
  type ExtensionViewState,
  navigationWorkItems,
  type WorkbenchViewState,
  type WorkItemDetailView,
  type WorkItemImageView,
  type WorkItemKind,
} from "@zentao-workbench/protocol";
import {
  type ActionDrafts,
  useActionDraftReady,
  useCompletedActionDraft,
} from "@zentao-workbench/workbench/action-drafts";
import {
  formatFileSize,
  formatHours,
  formatItemType,
  formatPersonWithDate,
  formatPriority,
  formatResolution,
  formatSeverity,
  formatStorySource,
  itemStageLabel,
  itemStatusLabel,
  useWorkbenchFilters,
} from "@zentao-workbench/workbench/view-model";
import { useEffect, useState } from "react";
import { Modal, ScrollView, Text, View } from "react-native";
import { AgentAction, AgentHandoffContext } from "./AgentAction";
import { CommitDialog } from "./CommitDialog";
import { CommitSettings } from "./CommitSettings";
import { Action, ChoiceDialog, ChoiceField, Field, PanelTheme, useStyles } from "./controls";
import { DetailBlocks, DetailImagePreview, ImageLink } from "./DetailMedia";
import { KIND_LABELS, KindTabs, PersonalList, ProjectList } from "./Lists";
import { PageFind } from "./PageFind";
import { type Send, usePanel } from "./use-panel";
import { WorkItemActions } from "./WorkItemActions";

type GenerateCommit = (kind: "task" | "bug", id: number) => void;

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({
    id: "zentao",
    title: "禅道",
    Component: WorkbenchScreen,
  });
  const removePanel = client.addWorkspacePanel({
    id: "zentao",
    title: "禅道",
    icon: "Bug",
    locations: ["workspace", "explorer"],
    Component: WorkbenchPanel,
  });
  return () => {
    removePanel();
    removeScreen();
  };
}

function WorkbenchScreen({ host, theme, layout, params }: PluginScreenProps) {
  return (
    <PanelTheme theme={theme} compact={layout.compact}>
      <HostWorkbench
        key={`${host.id}:${params.notice ?? ""}`}
        colors={theme.colors}
        initialAssignment={params.assignment}
      />
    </PanelTheme>
  );
}

function WorkbenchPanel({ host, theme, layout, workspaceId }: PluginWorkspacePanelProps) {
  return (
    <PanelTheme theme={theme} compact={layout.compact}>
      <HostWorkbench key={host.id} colors={theme.colors} workspaceId={workspaceId} />
    </PanelTheme>
  );
}

function HostWorkbench({
  colors,
  workspaceId,
  initialAssignment,
}: {
  colors: PluginWorkspacePanelProps["theme"]["colors"];
  workspaceId?: string;
  initialAssignment?: string;
}) {
  const panel = usePanel(workspaceId, initialAssignment);
  const [commit, setCommit] = useState<{
    kind: "task" | "bug";
    id: number;
    connectionKey: string;
  }>();
  const { state, busy, notice, confirmation, preparedCopy, members, send } = panel;
  const s = useStyles();
  const selected = state?.workbench.selected;
  const connection = state?.connection;
  const connectionKey = JSON.stringify([
    connection?.profile.baseUrl,
    connection?.profile.account,
    connection?.status,
  ]);
  useEffect(() => {
    setCommit((current) => (current?.connectionKey === connectionKey ? current : undefined));
  }, [connectionKey]);
  const filters = useWorkbenchFilters(state?.workbench ?? EMPTY_WORKBENCH_STATE);
  const settings = state && (state.connection.status !== "ready" || state.connection.showSettings);
  return (
    <AgentHandoffContext.Provider value={panel.agentHandoff}>
      <View style={s.root}>
        {commit && (
          <CommitDialog
            item={commit}
            request={panel.requestCommit}
            copy={panel.copy}
            close={() => setCommit(undefined)}
            configure={() => {
              setCommit(undefined);
              void send({ type: "connection/show-settings" });
            }}
          />
        )}
        <PageFind colors={colors}>
          <ScrollView
            key={settings ? "settings" : selected ? `${selected.kind}:${selected.id}` : "list"}
            contentContainerStyle={s.contents}
            keyboardShouldPersistTaps="handled"
          >
            {!!notice && (
              <Text
                accessibilityRole={notice.level === "error" ? "alert" : "text"}
                accessibilityLiveRegion="polite"
                style={notice.level === "error" ? s.error : s.muted}
              >
                {notice.message}
              </Text>
            )}
            {panel.draftError && (
              <Text accessibilityRole="alert" style={s.error}>
                {panel.draftError === "read" ? "草稿恢复失败" : "草稿保存失败, 请保留当前面板"}
              </Text>
            )}
            {!!preparedCopy && (
              <View style={s.section}>
                <Action label="复制" onPress={() => void panel.copy(preparedCopy)} />
                <Text selectable style={s.text}>
                  {preparedCopy}
                </Text>
              </View>
            )}
            {panel.preparedArchive && (
              <View style={s.section}>
                <Text accessibilityLiveRegion="polite" style={s.text}>
                  已准备 {panel.preparedArchive.name}
                </Text>
                {panel.preparedArchive.missing > 0 && (
                  <Text style={s.muted}>有 {panel.preparedArchive.missing} 张图片未导出</Text>
                )}
                <View style={s.row}>
                  <Action label="下载 ZIP" onPress={panel.downloadArchive} />
                </View>
              </View>
            )}
            {panel.exportingArchive && (
              <Text accessibilityLiveRegion="polite" style={s.muted}>
                正在准备导出...
              </Text>
            )}
            {state ? (
              settings ? (
                <>
                  <ConnectionForm state={state} busy={busy} send={send} />
                  <CommitSettings
                    request={panel.requestCommit}
                    agentAction={panel.agentHandoff?.label}
                    requestTemplate={panel.requestTemplate}
                  />
                </>
              ) : (
                <ConnectedPanel
                  state={state}
                  busy={busy || Boolean(confirmation)}
                  canExport={panel.canExport}
                  send={send}
                  writeVersion={panel.writeVersion}
                  drafts={panel.drafts}
                  filters={filters}
                  generateCommit={(kind, id) => setCommit({ kind, id, connectionKey })}
                />
              )
            ) : busy ? (
              <Text style={s.muted}>正在读取禅道工作台...</Text>
            ) : (
              <Action label="重试" onPress={() => void send({ type: "webview/ready" })} />
            )}
          </ScrollView>
        </PageFind>
        {members && (
          <ChoiceDialog
            label="选择成员"
            disabled={busy}
            options={[
              { label: "我的工作项", value: 0 },
              ...members.map((member) => ({
                label: `${member.displayName} (${member.account})`,
                value: member.id,
              })),
            ]}
            values={[]}
            onClose={panel.closeMembers}
            onChange={([id]) => panel.selectMember(id || null)}
          />
        )}
        {confirmation && (
          <Modal transparent animationType="fade" onRequestClose={() => void panel.answer(false)}>
            <View style={s.backdrop}>
              <View accessibilityViewIsModal style={s.dialog}>
                <Text accessibilityRole="header" style={s.heading}>
                  {confirmation.title}
                </Text>
                <Text style={s.text}>{confirmation.message}</Text>
                {notice?.level === "error" && (
                  <Text accessibilityRole="alert" style={s.error}>
                    {notice.message}
                  </Text>
                )}
                <View style={s.row}>
                  <Action label="取消" disabled={busy} onPress={() => void panel.answer(false)} />
                  <Action
                    label="确认"
                    disabled={busy}
                    selected
                    onPress={() => void panel.answer(true)}
                  />
                </View>
              </View>
            </View>
          </Modal>
        )}
      </View>
    </AgentHandoffContext.Provider>
  );
}

function ConnectedPanel({
  state,
  busy,
  canExport,
  send,
  writeVersion,
  drafts,
  filters,
  generateCommit,
}: {
  state: ExtensionViewState;
  busy: boolean;
  canExport: boolean;
  send: Send;
  writeVersion: number;
  drafts: ActionDrafts;
  filters: ReturnType<typeof useWorkbenchFilters>;
  generateCommit: GenerateCommit;
}) {
  const s = useStyles();
  const { workbench } = state;
  const project = workbench.viewMode === "project";
  const [showLookup, setShowLookup] = useState(false);
  if (workbench.selected) {
    return (
      <Detail
        detail={workbench.selected}
        connectionReady={state.connection.status === "ready" && !state.connection.offline}
        workbench={workbench}
        busy={busy}
        canExport={canExport}
        send={send}
        writeVersion={writeVersion}
        drafts={drafts}
        generateCommit={generateCommit}
      />
    );
  }
  return (
    <>
      <Text accessibilityRole="header" style={s.heading}>
        工作台
      </Text>
      <View style={s.row}>
        <Action
          label="个人"
          selected={!project}
          disabled={busy}
          onPress={() => {
            if (project) void send({ type: "workbench/select-view", mode: "personal" });
          }}
        />
        <Action
          label="项目"
          selected={project}
          disabled={busy}
          onPress={() => {
            if (!project) void send({ type: "workbench/select-view", mode: "project" });
          }}
        />
        <Action
          label="按 ID 打开"
          selected={showLookup}
          disabled={busy}
          onPress={() => setShowLookup(!showLookup)}
        />
        <Action
          label="刷新"
          disabled={busy}
          onPress={() => void send({ type: "workbench/refresh" })}
        />
        <Action
          label="设置"
          disabled={busy}
          onPress={() => void send({ type: "connection/show-settings" })}
        />
      </View>
      {showLookup && (
        <Lookup
          initialKind={state.lastOpenedKind ?? workbench.activeKind}
          busy={busy}
          send={send}
        />
      )}
      {project ? (
        <ProjectList state={state} busy={busy} send={send} />
      ) : (
        <PersonalList state={state} busy={busy} send={send} filter={filters} />
      )}
    </>
  );
}

function Lookup({
  initialKind,
  busy,
  send,
}: {
  initialKind: WorkItemKind;
  busy: boolean;
  send: Send;
}) {
  const s = useStyles();
  const [kind, setKind] = useState(initialKind);
  const [input, setInput] = useState("");
  const id = Number(input);
  const valid = id > 0 && Number.isSafeInteger(id);
  const open = () => {
    if (!busy && valid) void send({ type: "workbench/open-id", kind, id, requestId: 1 });
  };
  return (
    <View style={s.section}>
      <KindTabs kind={kind} disabled={busy} onChange={setKind} />
      <Field
        label="工作项 ID"
        keyboardType="number-pad"
        value={input}
        editable={!busy}
        onChangeText={(value) => {
          const prefix = /^(task|bug|story)\s*#/i.exec(value.trim())?.[1]?.toLowerCase();
          if (prefix === "task" || prefix === "bug" || prefix === "story") setKind(prefix);
          setInput(value.replace(/\D/g, ""));
        }}
        onSubmitEditing={open}
      />
      <Action label="打开" selected disabled={busy || !valid} onPress={open} />
    </View>
  );
}

const refreshChoices = [0, 2, 5, 10, 15].map((value) => ({
  value,
  label: value ? `${value} 分钟` : "关闭",
}));

function ConnectionForm({
  state,
  busy,
  send,
}: {
  state: ExtensionViewState;
  busy: boolean;
  send: Send;
}) {
  const s = useStyles();
  const { connection } = state;
  const [baseUrl, setBaseUrl] = useState(connection.profile.baseUrl);
  const [account, setAccount] = useState(connection.profile.account);
  const [password, setPassword] = useState("");
  const sameAccount =
    baseUrl.trim() === connection.profile.baseUrl && account.trim() === connection.profile.account;
  const ready =
    !busy &&
    !!(
      baseUrl.trim() &&
      account.trim() &&
      (password || (sameAccount && connection.hasSavedPassword))
    );
  const save = () => {
    if (ready)
      void send({
        type: "connection/save",
        profile: { ...connection.profile, baseUrl: baseUrl.trim(), account: account.trim() },
        password,
      });
  };
  return (
    <View style={s.card}>
      <Text accessibilityRole="header" style={s.heading}>
        禅道设置
      </Text>
      <Text style={s.muted}>登录在当前 Paseo 插件会话内有效</Text>
      {!!connection.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {connection.error}
        </Text>
      )}
      <Field
        label="禅道地址"
        autoCapitalize="none"
        autoCorrect={false}
        value={baseUrl}
        editable={!busy}
        onChangeText={setBaseUrl}
      />
      <Field
        label="用户名"
        autoCapitalize="none"
        autoCorrect={false}
        value={account}
        editable={!busy}
        onChangeText={setAccount}
      />
      <Field
        label="密码"
        secureTextEntry
        value={password}
        editable={!busy}
        onChangeText={setPassword}
        placeholder={sameAccount && connection.hasSavedPassword ? "留空沿用当前密码" : "输入密码"}
        onSubmitEditing={save}
      />
      <ChoiceField
        label="列表自动刷新"
        disabled={busy}
        options={refreshChoices}
        values={[state.listRefreshMinutes ?? 5]}
        onChange={([minutes]) => {
          if (minutes !== undefined) void send({ type: "settings/list-refresh", minutes });
        }}
      />
      <View style={s.row}>
        <Action label={busy ? "连接中..." : "连接"} selected disabled={!ready} onPress={save} />
        {connection.status === "ready" && (
          <>
            <Action
              label="返回"
              disabled={busy}
              onPress={() => void send({ type: "connection/hide-settings" })}
            />
            <Action
              label="退出登录"
              disabled={busy}
              onPress={() => void send({ type: "connection/sign-out" })}
            />
          </>
        )}
      </View>
    </View>
  );
}

function Detail({
  detail,
  connectionReady,
  workbench,
  busy,
  canExport,
  send,
  writeVersion,
  drafts,
  generateCommit,
}: {
  detail: WorkItemDetailView;
  connectionReady: boolean;
  workbench: WorkbenchViewState;
  busy: boolean;
  canExport: boolean;
  send: Send;
  writeVersion: number;
  drafts: ActionDrafts;
  generateCommit: GenerateCommit;
}) {
  const s = useStyles();
  const { kind, id } = detail;
  const draftKey = `${kind}:${id}`;
  const draftReady = useActionDraftReady(drafts, draftKey);
  const completedRevision = useCompletedActionDraft(
    drafts,
    detail,
    draftReady &&
      connectionReady &&
      !busy &&
      !workbench.loading &&
      !workbench.submitting &&
      !workbench.detailError &&
      !workbench.actionError,
  );
  const [image, setImage] = useState<WorkItemImageView>();
  const embedded = new Set(
    [
      ...(detail.descriptionBlocks ?? []),
      ...(detail.acceptanceBlocks ?? []),
      ...detail.comments.flatMap(({ blocks }) => blocks ?? []),
    ].map(({ image }) => image?.imageId),
  );
  const attachments = detail.images.filter(({ imageId }) => imageId && !embedded.has(imageId));
  const items = navigationWorkItems(workbench, kind);
  const index = items.findIndex((item) => item.id === id);
  const related = [
    ...(detail.parentTask
      ? [{ ...detail.parentTask, kind: "task" as const, relationLabel: "父任务" }]
      : []),
    ...(detail.story ? [{ ...detail.story, kind: "story" as const, relationLabel: "需求" }] : []),
    ...(detail.task ? [{ ...detail.task, kind: "task" as const, relationLabel: "任务" }] : []),
    ...(detail.childTasks ?? []).map((item) => ({ ...item, relationLabel: "子任务" })),
    ...(detail.relatedTasks ?? []).map((item) => ({ ...item, relationLabel: "关联任务" })),
  ];
  return (
    <>
      <View style={s.row}>
        <Action
          label="返回"
          disabled={busy}
          onPress={() => void send({ type: "workbench/clear-selection" })}
        />
        <Text style={s.muted}>
          {KIND_LABELS[kind]} #{id}
        </Text>
        <Action
          label="刷新"
          disabled={busy}
          onPress={() => void send({ type: "workbench/refresh" })}
        />
        {index > 0 && (
          <Action
            label="上一条"
            disabled={busy}
            onPress={() => void send({ type: "workbench/previous-item" })}
          />
        )}
        {index >= 0 && index < items.length - 1 && (
          <Action
            label="下一条"
            disabled={busy}
            onPress={() => void send({ type: "workbench/next-item" })}
          />
        )}
      </View>
      <Text accessibilityRole="header" style={s.heading}>
        {detail.title}
      </Text>
      {!!workbench.detailError && (
        <Text accessibilityRole="alert" style={s.error}>
          {workbench.detailError}
        </Text>
      )}
      <View style={s.row}>
        <AgentAction item={{ kind, id }} disabled={busy} send={send} />
        {kind !== "story" && (
          <Action label="生成提交" disabled={busy} onPress={() => generateCommit(kind, id)} />
        )}
        <Action
          label="复制链接"
          disabled={busy}
          onPress={() => void send({ type: "workbench/copy-link", kind, id })}
        />
        {canExport && (
          <Action
            label="导出详情"
            disabled={busy}
            onPress={() => void send({ type: "workbench/export-detail" })}
          />
        )}
        <Action
          label="在禅道打开"
          disabled={busy}
          onPress={() => void send({ type: "workbench/open-item", url: detail.url })}
        />
      </View>
      <View style={s.metaCard}>
        {(
          [
            ["状态", itemStatusLabel(detail)],
            ["优先级", formatPriority(detail.priority)],
            ["严重程度", kind === "bug" ? formatSeverity(detail.severity) : undefined],
            [
              "确认状态",
              kind === "bug" && detail.confirmed !== undefined
                ? detail.confirmed
                  ? "已确认"
                  : "未确认"
                : undefined,
            ],
            ["阶段", kind === "story" ? itemStageLabel(detail) : undefined],
            [
              "类型",
              kind === "bug" || kind === "task"
                ? formatItemType(kind, detail.type, detail.typeLabel)
                : undefined,
            ],
            ["指派给", detail.assignee],
            ["创建人", formatPersonWithDate(detail.openedBy, detail.openedAt)],
            ["预计开始", kind === "task" ? detail.startDate : undefined],
            ["实际开始", kind === "task" ? detail.realStarted?.slice(0, 10) : undefined],
            ["截止", kind !== "story" ? detail.deadline : undefined],
            ["产品", detail.product],
            ["项目", detail.project],
            ["执行", detail.execution],
            ["模块", detail.module],
            ["计划", kind === "story" ? detail.plan : undefined],
            ["来源", kind === "story" ? formatStorySource(detail.source) : undefined],
            [
              "预计工时",
              kind === "story" && detail.estimateHours !== undefined
                ? formatHours(detail.estimateHours)
                : undefined,
            ],
            ["影响版本", kind === "bug" ? detail.openedBuild : undefined],
            [
              "激活次数",
              kind === "bug" && detail.activatedCount ? `${detail.activatedCount} 次` : undefined,
            ],
            ["解决方案", kind === "bug" ? formatResolution(detail.resolution) : undefined],
            ["解决版本", kind === "bug" ? detail.resolvedBuild : undefined],
            [
              "解决人",
              kind === "bug"
                ? formatPersonWithDate(detail.resolvedBy, detail.resolvedAt)
                : undefined,
            ],
            [
              "完成人",
              kind === "task"
                ? formatPersonWithDate(detail.finishedBy, detail.finishedAt)
                : undefined,
            ],
          ] as const
        ).map(([label, value]) =>
          value ? (
            <View key={label} style={s.metaRow}>
              <Text style={s.metaLabel}>{label}</Text>
              <Text style={s.metaValue}>{value}</Text>
            </View>
          ) : null,
        )}
      </View>
      <Text accessibilityRole="header" style={s.sectionHeading}>
        描述
      </Text>
      <View style={s.card}>
        <DetailBlocks
          blocks={detail.descriptionBlocks}
          text={detail.description || "暂无描述"}
          onImage={setImage}
        />
      </View>
      {!!detail.acceptanceBlocks?.length && (
        <>
          <Text accessibilityRole="header" style={s.sectionHeading}>
            验收标准
          </Text>
          <View style={s.card}>
            <DetailBlocks blocks={detail.acceptanceBlocks} text="" onImage={setImage} />
          </View>
        </>
      )}
      {!!attachments.length && (
        <>
          <Text accessibilityRole="header" style={s.heading}>
            附图
          </Text>
          {attachments.map((attachment) => (
            <ImageLink key={attachment.imageId} image={attachment} onImage={setImage} />
          ))}
        </>
      )}
      {!!detail.attachments?.length && (
        <>
          <Text accessibilityRole="header" style={s.heading}>
            附件 ({detail.attachments.length})
          </Text>
          {detail.attachments.map((file) => {
            const size = formatFileSize(file.size);
            return (
              <Action
                key={file.id}
                label={size ? `${file.name} (${size})` : file.name}
                disabled={busy}
                onPress={() =>
                  void send({
                    type: "workbench/download-attachment",
                    id: file.id,
                    name: file.name,
                    url: file.url,
                  })
                }
              />
            );
          })}
        </>
      )}
      {!!related.length && (
        <>
          <Text accessibilityRole="header" style={s.heading}>
            相关工作项
          </Text>
          {related.map((item) => (
            <Action
              key={`${item.relationLabel}:${item.kind}:${item.id}`}
              label={`${item.relationLabel} #${item.id} ${item.title}`}
              disabled={busy}
              onPress={() =>
                void send({ type: "workbench/open-related", kind: item.kind, id: item.id })
              }
            />
          ))}
        </>
      )}
      {draftReady ? (
        <WorkItemActions
          key={`${draftKey}:${writeVersion}:${completedRevision}`}
          detail={detail}
          workbench={workbench}
          busy={busy}
          send={send}
          drafts={drafts}
        />
      ) : (
        <Text style={s.muted}>正在恢复草稿...</Text>
      )}
      {!!detail.comments.length && (
        <Text accessibilityRole="header" style={s.sectionHeading}>
          评论与记录
        </Text>
      )}
      {detail.comments.map((comment) => (
        <View key={comment.id} style={s.commentCard}>
          <Text style={s.muted}>
            {comment.actor} · {comment.date}
          </Text>
          <DetailBlocks blocks={comment.blocks} text={comment.content} onImage={setImage} />
        </View>
      ))}
      {image && <DetailImagePreview image={image} onClose={() => setImage(undefined)} />}
    </>
  );
}
