import {
  type AssigneeList,
  applicableWorkItemActions,
  assigneeListMatches,
  WORK_ITEM_ACTION_LABELS as labels,
  type ResolveBuildList,
  type SubmitActionPayload,
  supportsCommentImages,
  type TaskEffortView,
  type WorkbenchViewState,
  type WorkItemAction,
  type WorkItemDetailView,
} from "@zentao-workbench/protocol";
import {
  type ActionDraft,
  type ActionDrafts,
  isPersistableAction,
} from "@zentao-workbench/workbench/action-drafts";
import {
  formatHours,
  isDirectAction,
  localToday,
  RESOLUTION_OPTIONS,
  remainingAfterEffort,
  taskActionTimes,
} from "@zentao-workbench/workbench/view-model";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { CommentImages, useCommentImages } from "./CommentImages";
import { Action, ChoiceField, Field, useStyles } from "./controls";
import type { Send } from "./use-panel";

type Draft = { action: WorkItemAction; effort?: TaskEffortView };

export function WorkItemActions({
  detail,
  workbench,
  busy,
  send,
  drafts,
}: {
  detail: WorkItemDetailView;
  workbench: WorkbenchViewState;
  busy: boolean;
  send: Send;
  drafts: ActionDrafts;
}) {
  const s = useStyles();
  const key = `${detail.kind}:${detail.id}`;
  const [draft, setDraft] = useState<Draft | undefined>(() => drafts.get(key));
  const initial = useRef(drafts.get(key));
  const sending = useRef(false);
  const [showEfforts, setShowEfforts] = useState(false);
  const actions = applicableWorkItemActions(detail);
  const disabled = busy || !!detail.offline;
  const save = useCallback((value: ActionDraft) => drafts.set(key, value), [drafts, key]);
  const submit = async (payload: SubmitActionPayload) => {
    if (sending.current) return;
    sending.current = true;
    try {
      const draftId = payload.action === draft?.action ? drafts.id(key) : undefined;
      if (draftId) await drafts.flush(key);
      if (draftId && drafts.id(key) !== draftId) return;
      await send({ type: "workbench/submit-action", payload: { ...payload, draftId } });
    } finally {
      sending.current = false;
    }
  };
  const base = (action: WorkItemAction) => ({ kind: detail.kind, id: detail.id, action });
  const loadAssignees = () =>
    void send({
      type: "workbench/load-assignees",
      id: detail.id,
      ...(detail.kind === "task" ? { kind: "task" as const } : {}),
    });
  const loadResolveBuilds = () =>
    void send({ type: "workbench/load-resolve-builds", id: detail.id });
  const select = (action: WorkItemAction) => {
    if (isDirectAction(action)) void submit(base(action));
    else {
      setDraft({ action });
      if (action === "assign-bug" || action === "assign-task") loadAssignees();
      if (action === "resolve-bug") loadResolveBuilds();
    }
  };
  const assignees = assigneeListMatches(workbench.assignees, detail.kind, detail.id)
    ? workbench.assignees
    : undefined;
  const resolveBuilds =
    workbench.resolveBuilds?.bugId === detail.id ? workbench.resolveBuilds : undefined;
  const error = workbench.actionError;
  return (
    <View style={s.section}>
      <Text accessibilityRole="header" style={s.heading}>
        操作
      </Text>
      {detail.offline && <Text style={s.muted}>请刷新详情后再提交</Text>}
      {error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error.message}
        </Text>
      )}
      {draft ? (
        <WriteForm
          detail={detail}
          draft={draft}
          disabled={
            disabled ||
            (draft.action === "edit-hours"
              ? !detail.efforts?.some(({ id }) => id === draft.effort?.id)
              : !actions.includes(draft.action))
          }
          assignees={assignees}
          loadAssignees={loadAssignees}
          resolveBuilds={resolveBuilds}
          loadResolveBuilds={loadResolveBuilds}
          initial={initial.current?.action === draft.action ? initial.current : undefined}
          save={save}
          cancel={() => {
            drafts.delete(key);
            initial.current = undefined;
            setDraft(undefined);
          }}
          submit={(payload) => void submit(payload)}
        />
      ) : (
        <View style={s.row}>
          {actions.map((action) => (
            <Action
              key={action}
              label={labels[action]}
              disabled={disabled}
              onPress={() => select(action)}
            />
          ))}
        </View>
      )}
      {detail.kind === "task" && (
        <>
          <Text style={s.muted}>
            已消耗 {formatHours(detail.consumedHours)} · 剩余 {formatHours(detail.remainingHours)} ·
            预计 {formatHours(detail.estimateHours)}
          </Text>
          {detail.efforts?.length ? (
            <>
              <Action
                label={showEfforts ? "收起工时记录" : `工时记录 (${detail.efforts.length})`}
                onPress={() => setShowEfforts(!showEfforts)}
              />
              {showEfforts &&
                detail.efforts.map((effort) => (
                  <View key={effort.id} style={s.item}>
                    <Text style={s.text}>
                      {effort.date ?? "-"} · 消耗 {formatHours(effort.consumed)} · 剩余{" "}
                      {formatHours(effort.left)}
                    </Text>
                    {!!effort.work && <Text style={s.muted}>{effort.work}</Text>}
                    <Action
                      label={`修改工时 #${effort.id}`}
                      disabled={disabled || Boolean(draft)}
                      onPress={() => setDraft({ action: "edit-hours", effort })}
                    />
                  </View>
                ))}
            </>
          ) : null}
        </>
      )}
    </View>
  );
}

const dateFormat = /^\d{4}-\d{2}-\d{2}$/;
const dateTimeFormat = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function numericValue(text: string): number | undefined {
  const value = Number(text.trim());
  return text.trim() && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function WriteForm({
  detail,
  draft,
  disabled,
  assignees,
  loadAssignees,
  resolveBuilds,
  loadResolveBuilds,
  cancel,
  submit,
  initial,
  save,
}: {
  detail: WorkItemDetailView;
  draft: Draft;
  disabled: boolean;
  assignees?: AssigneeList;
  loadAssignees(): void;
  resolveBuilds?: ResolveBuildList;
  loadResolveBuilds(): void;
  cancel(): void;
  submit(payload: SubmitActionPayload): void;
  initial?: ActionDraft;
  save(draft: ActionDraft): void;
}) {
  const s = useStyles();
  const { action, effort } = draft;
  const [comment, setComment] = useState(initial?.values.comment ?? "");
  const images = useCommentImages(supportsCommentImages(action), disabled, initial?.images);
  const [times] = useState(() => taskActionTimes(action, detail, initial?.values));
  const [start, setStart] = useState(times.start);
  const [finish, setFinish] = useState(times.finish);
  const [date, setDate] = useState(effort?.date ?? localToday());
  const [used, setUsed] = useState(
    String(effort?.consumed ?? initial?.values.currentConsumed ?? ""),
  );
  const [leftText, setLeftText] = useState(
    String(effort?.left ?? initial?.values.left ?? detail.remainingHours ?? 0),
  );
  const [leftEdited, setLeftEdited] = useState(false);
  const [work, setWork] = useState(effort?.work ?? "");
  const [resolution, setResolution] = useState(initial?.values.resolution ?? "fixed");
  const [build, setBuild] = useState(initial?.values.resolvedBuild ?? "trunk");
  const [duplicateId, setDuplicateId] = useState(String(initial?.values.duplicateBugId ?? ""));
  const [assignee, setAssignee] = useState(initial?.values.assignedTo ?? "");
  const [validation, setValidation] = useState("");
  const restoring = useRef(Boolean(initial));
  const starting = action === "start-task";
  const finishing = action === "finish-task";
  const logging = action === "log-hours";
  const hoursRecord = logging || action === "edit-hours";
  const resolving = action === "resolve-bug";
  const assigning = action === "assign-bug" || action === "assign-task";
  const showStart = starting || finishing;
  const showLeft = hoursRecord || starting;
  const completes =
    numericValue(leftText) === 0 && (starting || logging || (hoursRecord && effort?.left !== 0));

  useEffect(() => {
    if (!isPersistableAction(action)) return;
    if (restoring.current) {
      restoring.current = false;
      return;
    }
    const [startDate, startTime] = start.trim().split(" ");
    const [finishDate, finishTime] = finish.trim().split(" ");
    save({
      action,
      values: {
        comment,
        ...(showStart ? { startDate, startTime } : {}),
        ...(finishing ? { finishDate, finishTime } : {}),
        left: numericValue(leftText),
        currentConsumed: numericValue(used),
        resolution,
        resolvedBuild: build,
        duplicateBugId: numericValue(duplicateId),
        assignedTo: assignee,
      },
      images: images.drafts.map(({ dataUrl }) => ({ dataUrl })),
      content: [],
    });
  }, [
    action,
    comment,
    start,
    finish,
    showStart,
    finishing,
    leftText,
    used,
    resolution,
    build,
    duplicateId,
    assignee,
    images.drafts,
    save,
  ]);

  const submitForm = () => {
    const payload: SubmitActionPayload = {
      kind: detail.kind,
      id: detail.id,
      action,
      comment: comment.trim() || undefined,
      images: images.drafts.length ? images.drafts.map(({ dataUrl }) => ({ dataUrl })) : undefined,
    };
    let error: string | undefined;
    if (action === "comment" && !payload.comment && !payload.images)
      error = images.available ? "请填写回复内容或添加截图" : "请填写回复内容";
    if (showStart) {
      payload.realStarted = start.trim();
      if (!dateTimeFormat.test(payload.realStarted))
        error = "请输入有效的实际开始时间 (YYYY-MM-DD HH:mm:ss)";
    }
    if (finishing) {
      payload.finishedDate = finish.trim();
      if (!dateTimeFormat.test(payload.finishedDate))
        error = "请输入有效的实际完成时间 (YYYY-MM-DD HH:mm:ss)";
    }
    if (showLeft) {
      payload.left = numericValue(leftText);
      if (payload.left === undefined) error = "请输入不小于 0 的剩余工时";
    }
    if (finishing && used.trim()) {
      payload.currentConsumed = numericValue(used);
      if (payload.currentConsumed === undefined) error = "请输入不小于 0 的本次消耗工时";
    }
    if (hoursRecord) {
      payload.currentConsumed = numericValue(used);
      if (!payload.currentConsumed) error = "请输入大于 0 的本次消耗工时";
      if (!dateFormat.test(date.trim())) error = "请输入有效的工时日期 (YYYY-MM-DD)";
      payload.date = date.trim();
      payload.work = work.trim();
      payload.effortId = effort?.id;
    }
    if (resolving) {
      payload.resolution = resolution;
      payload.resolvedBuild = build.trim() || undefined;
      if (resolution === "fixed" && !payload.resolvedBuild) error = "请输入解决版本";
      if (resolution === "duplicate") {
        const id = numericValue(duplicateId);
        if (id === undefined || !Number.isSafeInteger(id) || id <= 0)
          error = "请输入有效的重复 Bug ID";
        else payload.duplicateBugId = id;
      }
    }
    if (assigning) {
      payload.assignedTo = assignee;
      if (!assignees?.members.some(({ account }) => account === assignee))
        error = "请从可指派名单中选择";
    }
    setValidation(error ?? "");
    if (!error) submit(payload);
  };

  return (
    <View style={s.section}>
      <Text accessibilityRole="header" style={s.heading}>
        {labels[action]}
      </Text>
      {showStart && (
        <Field
          label="实际开始时间"
          placeholder="YYYY-MM-DD HH:mm:ss"
          value={start}
          onChangeText={setStart}
          editable={!disabled}
        />
      )}
      {finishing && (
        <Field
          label="实际完成时间"
          placeholder="YYYY-MM-DD HH:mm:ss"
          value={finish}
          onChangeText={setFinish}
          editable={!disabled}
        />
      )}
      {hoursRecord && (
        <Field
          label="工时日期"
          placeholder="YYYY-MM-DD"
          value={date}
          onChangeText={setDate}
          editable={!disabled}
        />
      )}
      {(hoursRecord || finishing) && (
        <Field
          label="本次消耗工时"
          placeholder={finishing ? "选填, 留空或填 0 不增加工时" : undefined}
          keyboardType="decimal-pad"
          value={used}
          editable={!disabled}
          onChangeText={(value) => {
            setUsed(value);
            if (logging && !leftEdited) {
              const remaining = remainingAfterEffort(
                detail.remainingHours ?? 0,
                numericValue(value) ?? 0,
              );
              setLeftText(String(remaining));
            }
          }}
        />
      )}
      {showLeft && (
        <Field
          label="剩余工时"
          keyboardType="decimal-pad"
          value={leftText}
          editable={!disabled}
          onChangeText={(value) => {
            setLeftEdited(true);
            setLeftText(value);
          }}
        />
      )}
      {completes && <Text style={s.muted}>剩余工时为 0, 提交前会确认是否完成任务</Text>}
      {resolving && (
        <>
          <ChoiceField
            label="解决方案"
            options={RESOLUTION_OPTIONS}
            values={[resolution]}
            disabled={disabled}
            onChange={([value]) => setResolution(value ?? "fixed")}
          />
          {resolveBuilds?.builds.length ? (
            <ChoiceField
              label="选择解决版本"
              options={resolveBuilds.builds}
              values={resolveBuilds.builds.some((item) => item.value === build) ? [build] : []}
              disabled={disabled}
              empty="手动输入"
              onChange={([value]) => {
                if (value) setBuild(value);
              }}
            />
          ) : null}
          <Field
            label="解决版本"
            placeholder="主干 (trunk) 或版本 ID"
            value={build}
            onChangeText={setBuild}
            editable={!disabled}
          />
          {!!resolveBuilds?.error && (
            <Text accessibilityRole="alert" style={s.error}>
              {resolveBuilds.error}
            </Text>
          )}
          {!resolveBuilds?.builds.length && (
            <Action label="重新加载版本列表" disabled={disabled} onPress={loadResolveBuilds} />
          )}
          {resolution === "duplicate" && (
            <Field
              label="重复 Bug ID"
              keyboardType="number-pad"
              value={duplicateId}
              onChangeText={setDuplicateId}
              editable={!disabled}
            />
          )}
        </>
      )}
      {assigning && (
        <>
          <ChoiceField
            label="指派给"
            options={
              assignees?.members.map(({ account, displayName }) => ({
                value: account,
                label: `${displayName} (${account})`,
              })) ?? []
            }
            values={assignee ? [assignee] : []}
            disabled={disabled || !assignees?.members.length}
            onChange={([value]) => setAssignee(value ?? "")}
          />
          {!!assignees?.error && (
            <Text accessibilityRole="alert" style={s.error}>
              {assignees.error}
            </Text>
          )}
          {!assignees?.members.length && (
            <Action label="重新加载指派名单" disabled={disabled} onPress={loadAssignees} />
          )}
        </>
      )}
      {hoursRecord ? (
        <Field
          label="工作内容"
          multiline
          value={work}
          onChangeText={setWork}
          editable={!disabled}
        />
      ) : (
        <>
          <Field
            label={action === "comment" ? "回复内容" : "备注"}
            inputRef={images.inputRef}
            multiline
            value={comment}
            onChangeText={setComment}
            editable={!disabled}
          />
          <CommentImages images={images} disabled={disabled} />
        </>
      )}
      {!!validation && (
        <Text accessibilityRole="alert" style={s.error}>
          {validation}
        </Text>
      )}
      <View style={s.row}>
        <Action label="提交" selected disabled={disabled || images.reading} onPress={submitForm} />
        <Action label="取消" onPress={cancel} />
      </View>
    </View>
  );
}
