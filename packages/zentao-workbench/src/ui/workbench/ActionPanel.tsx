import type {
  AssigneeList,
  CommentContentBlock,
  CommentImageDraft,
  ResolveBuildList,
  WorkbenchViewState,
  WorkItemAction,
  WorkItemDetailView,
} from "@zentao-workbench/protocol";
import {
  WORK_ITEM_ACTION_LABELS as ACTION_LABELS,
  applicableWorkItemActions,
  assigneeListMatches,
} from "@zentao-workbench/protocol";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  DatePicker,
  Form,
  type FormInstanceFunctions,
  InputNumber,
  Select,
  TimePicker,
} from "tdesign-react";
import { isDirectAction, taskActionTimes } from "../../view-model/action-forms";
import { RESOLUTION_OPTIONS } from "../../view-model/options";
import { CommentInput, restoreCommentDocument } from "../CommentInput";
import type { ActionDraft, ActionDrafts, ActionFormData } from "./action-drafts";
import { useWorkbenchBridge } from "./bridge";
import { ErrorBanner } from "./ErrorBanner";

// Put the primary resolution action first so the footer leads with a full-weight primary CTA.
const BUG_ACTION_ORDER: WorkItemAction[] = [
  "resolve-bug",
  "confirm-bug",
  "activate-bug",
  "close-bug",
  "comment",
  "assign-bug",
];
// Work-hour actions live in the effort section next to the records they touch.
const EFFORT_ACTIONS = new Set<WorkItemAction>(["log-hours", "edit-hours"]);
const PRIMARY_ACTIONS = new Set<WorkItemAction>(["start-task", "finish-task", "resolve-bug"]);

// ZenTao accepts "trunk" or a build id; the select stays creatable so a real
// build id can be typed when the project uses builds.
const RESOLVED_BUILD_OPTIONS = [{ label: "主干 (trunk)", value: "trunk" }];

export function ActionPanel({
  detail,
  disabled,
  assignees,
  resolveBuilds,
  drafts,
  submissionBlocked,
  actionError,
  refreshing,
}: {
  detail: WorkItemDetailView;
  disabled: boolean;
  /** Loaded by the Host when the assign form opens. */
  assignees?: AssigneeList;
  /** Loaded by the Host when the resolve form opens. */
  resolveBuilds?: ResolveBuildList;
  drafts: ActionDrafts;
  submissionBlocked?: string;
  actionError?: WorkbenchViewState["actionError"];
  refreshing: boolean;
}): React.JSX.Element {
  const { postMessage } = useWorkbenchBridge();
  const draftKey = `${detail.kind}:${detail.id}`;
  const saved = useRef(drafts.get(draftKey));
  const sending = useRef(false);
  const [action, setAction] = useState<WorkItemAction | undefined>(saved.current?.action);
  const error = actionError && actionError.action === action ? actionError.message : undefined;
  const [form] = Form.useForm() as [FormInstanceFunctions];
  // Mirrors the resolution field so the dependent fields can be shown.
  const [resolution, setResolution] = useState(saved.current?.values.resolution ?? "fixed");
  const [images, setImages] = useState<CommentImageDraft[]>(saved.current?.images ?? []);
  const [commentContent, setCommentContent] = useState<CommentContentBlock[]>(
    saved.current?.content ?? [],
  );
  const [readingImages, setReadingImages] = useState(false);
  const save = (change: Partial<ActionDraft>) => {
    if (!saved.current) return;
    saved.current = { ...saved.current, ...change };
    drafts.set(draftKey, saved.current);
  };
  const initialValues = (item?: WorkItemAction): ActionFormData => {
    const values: ActionFormData = {
      left: detail.remainingHours,
      comment: "",
      resolution: "fixed",
      resolvedBuild: "trunk",
      ...saved.current?.values,
    };
    if (item === "start-task" || item === "finish-task") {
      const { start, finish } = taskActionTimes(item, detail, values);
      values.startDate = start.slice(0, 10);
      values.startTime = start.slice(11);
      if (item === "finish-task") {
        values.finishDate = finish.slice(0, 10);
        values.finishTime = finish.slice(11);
      }
    }
    return values;
  };
  const initialData = initialValues(action);
  const [remainingHours, setRemainingHours] = useState(initialData.left);
  const isAssign = action === "assign-bug" || action === "assign-task";
  const loadAssignees = () =>
    postMessage({
      type: "workbench/load-assignees",
      id: detail.id,
      ...(detail.kind === "task" ? { kind: "task" as const } : {}),
    });
  const loadResolveBuilds = () =>
    postMessage({ type: "workbench/load-resolve-builds", id: detail.id });
  // biome-ignore lint/correctness/useExhaustiveDependencies: load once per opened assign or resolve form.
  useEffect(() => {
    if (isAssign) loadAssignees();
    if (action === "resolve-bug") loadResolveBuilds();
  }, [action, detail.id]);
  const assigneeList = assigneeListMatches(assignees, detail.kind, detail.id)
    ? assignees
    : undefined;
  const resolveBuildList = resolveBuilds?.bugId === detail.id ? resolveBuilds : undefined;
  const resolvedBuildOptions = resolveBuildList?.builds.length
    ? resolveBuildList.builds
    : RESOLVED_BUILD_OPTIONS;
  const assigneeSearch = new Map(
    assigneeList?.members.map((member) => [member.account, member.search]) ?? [],
  );
  const refreshButton = (
    <Button
      tag="button"
      size="small"
      variant="outline"
      disabled={disabled || refreshing}
      onClick={() => postMessage({ type: "workbench/refresh" })}
    >
      刷新连接和详情
    </Button>
  );

  if (!action) {
    const actions = applicableWorkItemActions(detail).filter((item) => !EFFORT_ACTIONS.has(item));
    if (detail.kind === "bug")
      actions.sort((a, b) => BUG_ACTION_ORDER.indexOf(a) - BUG_ACTION_ORDER.indexOf(b));
    else actions.sort((a, b) => Number(PRIMARY_ACTIONS.has(b)) - Number(PRIMARY_ACTIONS.has(a)));
    return (
      <section className="action-bar-section" aria-label="操作">
        <h2 className="visually-hidden">操作</h2>
        {actionError && isDirectAction(actionError.action) ? (
          <ErrorBanner>{actionError.message}</ErrorBanner>
        ) : null}
        {submissionBlocked ? (
          <div className="action-blocked-row">
            <p className="muted" role="status">
              {submissionBlocked}
            </p>
            {refreshButton}
          </div>
        ) : null}
        <div className="action-buttons">
          {actions.map((item) => {
            const primary = PRIMARY_ACTIONS.has(item);
            return (
              <Button
                tag="button"
                key={item}
                className={primary ? "action-primary-btn" : undefined}
                size="small"
                theme={primary ? "primary" : "default"}
                variant={primary ? "base" : "outline"}
                disabled={disabled || Boolean(submissionBlocked)}
                onClick={() => {
                  if (isDirectAction(item)) {
                    postMessage({
                      type: "workbench/submit-action",
                      payload: { kind: detail.kind, id: detail.id, action: item },
                    });
                  } else {
                    saved.current = {
                      action: item,
                      values: initialValues(item),
                      images: [],
                      content: [],
                    };
                    drafts.set(draftKey, saved.current);
                    setRemainingHours(initialData.left);
                    setAction(item);
                  }
                }}
              >
                {ACTION_LABELS[item]}
              </Button>
            );
          })}
        </div>
      </section>
    );
  }

  const blocked =
    submissionBlocked ??
    (!applicableWorkItemActions(detail).includes(action)
      ? "状态已更新, 请刷新确认或取消此操作."
      : undefined);
  const showStart = action === "start-task" || action === "finish-task";

  return (
    <section className="detail-section action-panel">
      <h2>{ACTION_LABELS[action]}</h2>
      <Form
        key={action}
        form={form}
        labelAlign="top"
        initialData={initialData}
        rules={{
          startDate: showStart ? [{ required: true, message: "请选择实际开始时间" }] : [],
          startTime: showStart ? [{ required: true, message: "请选择实际开始时间" }] : [],
          finishDate:
            action === "finish-task" ? [{ required: true, message: "请选择实际完成时间" }] : [],
          finishTime:
            action === "finish-task" ? [{ required: true, message: "请选择实际完成时间" }] : [],
          left:
            action === "start-task"
              ? [
                  {
                    validator: (value: unknown) =>
                      typeof value === "number" && Number.isFinite(value) && value >= 0,
                    message: "请输入不小于 0 的预计剩余工时",
                  },
                ]
              : [],
          comment:
            action === "comment" && !images.length
              ? [{ required: true, message: "请填写回复内容或粘贴截图" }]
              : [],
          currentConsumed:
            action === "finish-task"
              ? [
                  {
                    validator: (value: unknown) =>
                      value == null ||
                      value === "" ||
                      (typeof value === "number" && Number.isFinite(value) && value >= 0),
                    message: "本次消耗工时不能小于 0",
                  },
                ]
              : [],
          assignedTo: isAssign ? [{ required: true, message: "请选择指派给谁" }] : [],
          resolution:
            action === "resolve-bug" ? [{ required: true, message: "请选择解决方案" }] : [],
          resolvedBuild:
            action === "resolve-bug" && resolution === "fixed"
              ? [{ required: true, message: "请输入解决版本" }]
              : [],
          duplicateBugId:
            action === "resolve-bug" && resolution === "duplicate"
              ? [
                  {
                    validator: (value: unknown) =>
                      typeof value === "number" && Number.isSafeInteger(value) && value > 0,
                    message: "请输入重复 Bug ID",
                  },
                ]
              : [],
        }}
        onValuesChange={(changed) => {
          save({ values: { ...(saved.current?.values ?? initialData), ...changed } });
          if (typeof changed.resolution === "string") setResolution(changed.resolution);
          if ("left" in changed) setRemainingHours(changed.left);
        }}
        onSubmit={({ validateResult, fields }) => {
          if (validateResult !== true) return;
          const data = fields as ActionFormData;
          if (disabled || readingImages || blocked || sending.current) return;
          const draftId = drafts.id(draftKey);
          const send = () =>
            postMessage({
              type: "workbench/submit-action",
              payload: {
                kind: detail.kind,
                id: detail.id,
                action,
                draftId,
                comment: data.comment?.trim() || undefined,
                images: images.length ? images : undefined,
                commentContent: commentContent.length ? commentContent : undefined,
                currentConsumed:
                  action === "finish-task" && typeof data.currentConsumed === "number"
                    ? data.currentConsumed
                    : undefined,
                realStarted: showStart ? `${data.startDate} ${data.startTime}` : undefined,
                finishedDate:
                  action === "finish-task" ? `${data.finishDate} ${data.finishTime}` : undefined,
                left: action === "start-task" ? data.left : undefined,
                resolution: action === "resolve-bug" ? data.resolution : undefined,
                resolvedBuild:
                  action === "resolve-bug" ? data.resolvedBuild?.trim() || undefined : undefined,
                duplicateBugId:
                  action === "resolve-bug" && data.resolution === "duplicate"
                    ? data.duplicateBugId
                    : undefined,
                assignedTo: isAssign ? data.assignedTo : undefined,
              },
            });
          if (!drafts.persistent) send();
          else {
            sending.current = true;
            void drafts.flush(draftKey).then(() => {
              sending.current = false;
              if (drafts.id(draftKey) === draftId) send();
            });
          }
        }}
      >
        {/* Date and time are separate pickers: TDesign's combined date-time panel is about
            513 px wide and gets cut off in a sidebar of 300 to 400 px. */}
        {showStart ? (
          <div className="action-field-pair">
            <Form.FormItem label="实际开始日期" name="startDate">
              <DatePicker format="YYYY-MM-DD" valueType="YYYY-MM-DD" clearable={false} />
            </Form.FormItem>
            <Form.FormItem label="实际开始时间" name="startTime">
              <TimePicker format="HH:mm:ss" clearable={false} />
            </Form.FormItem>
          </div>
        ) : null}
        {action === "start-task" ? (
          <Form.FormItem
            label="预计剩余"
            name="left"
            help={
              remainingHours === 0 ? (
                <span role="status">预计剩余工时为 0, 提交后禅道可能直接将任务标为已完成.</span>
              ) : undefined
            }
          >
            <InputNumber theme="normal" min={0} suffix="小时" placeholder="请输入预计剩余工时" />
          </Form.FormItem>
        ) : null}
        {action === "finish-task" ? (
          <div className="action-field-pair">
            <Form.FormItem label="实际完成日期" name="finishDate">
              <DatePicker format="YYYY-MM-DD" valueType="YYYY-MM-DD" clearable={false} />
            </Form.FormItem>
            <Form.FormItem label="实际完成时间" name="finishTime">
              <TimePicker format="HH:mm:ss" clearable={false} />
            </Form.FormItem>
          </div>
        ) : null}
        {action === "finish-task" ? (
          <Form.FormItem label="本次消耗工时" name="currentConsumed">
            <InputNumber
              theme="normal"
              min={0}
              suffix="小时"
              placeholder="选填, 留空或填 0 不增加工时"
            />
          </Form.FormItem>
        ) : null}
        {action === "resolve-bug" ? (
          <>
            <Form.FormItem label="解决方案" name="resolution">
              <Select options={RESOLUTION_OPTIONS} placeholder="请选择解决方案" />
            </Form.FormItem>
            <Form.FormItem
              label="解决版本"
              name="resolvedBuild"
              help={
                resolveBuildList?.error ? (
                  <span>
                    {resolveBuildList.error}{" "}
                    <Button size="small" variant="text" onClick={loadResolveBuilds}>
                      重新加载
                    </Button>
                  </span>
                ) : (
                  "从项目版本中选择, 或直接输入版本 ID"
                )
              }
            >
              <Select
                options={resolvedBuildOptions}
                loading={Boolean(resolveBuildList?.loading)}
                clearable
                creatable
                filterable
                placeholder="主干 (trunk) 或版本 ID"
              />
            </Form.FormItem>
            {resolution === "duplicate" ? (
              <Form.FormItem label="重复 Bug ID" name="duplicateBugId">
                <InputNumber
                  theme="normal"
                  min={1}
                  decimalPlaces={0}
                  placeholder="输入重复 Bug ID"
                />
              </Form.FormItem>
            ) : null}
          </>
        ) : null}
        {isAssign ? (
          <Form.FormItem
            label="指派给"
            name="assignedTo"
            help={
              assigneeList?.error ? (
                <span>
                  {assigneeList.error}{" "}
                  <Button size="small" variant="text" onClick={loadAssignees}>
                    重新加载
                  </Button>
                </span>
              ) : detail.assignee ? (
                `当前指派给 ${detail.assignee}`
              ) : undefined
            }
          >
            <Select
              filterable
              loading={!assigneeList || assigneeList.loading}
              placeholder="搜索姓名, 账号, 全拼或拼音首字母"
              options={assigneeList?.members.map((member) => ({
                label: `${member.displayName} (${member.account})`,
                value: member.account,
              }))}
              filter={(word, option) =>
                (assigneeSearch.get("value" in option ? String(option.value) : "") ?? "").includes(
                  word.trim().toLowerCase(),
                )
              }
            />
          </Form.FormItem>
        ) : null}
        <Form.FormItem label={action === "comment" ? "回复内容" : "备注"} name="comment">
          <CommentInput
            initialDraft={
              saved.current && (saved.current.document || saved.current.images.length)
                ? {
                    document:
                      saved.current.document ??
                      restoreCommentDocument(saved.current.content, saved.current.images),
                    text: saved.current.values.comment,
                  }
                : undefined
            }
            onDocumentChange={(document) => save({ document })}
            onImagesChange={(next) => {
              setImages(next);
              save({ images: next });
            }}
            onContentChange={(next) => {
              setCommentContent(next);
              save({ content: next });
            }}
            disabled={disabled}
            onReadingChange={setReadingImages}
          />
        </Form.FormItem>
        {blocked ? <p role="status">{blocked}</p> : null}
        {error ? <ErrorBanner>{error}</ErrorBanner> : null}
        <div className="form-actions">
          {blocked || error ? refreshButton : null}
          <Button
            tag="button"
            variant="outline"
            disabled={disabled || readingImages}
            onClick={() => {
              drafts.delete(draftKey);
              saved.current = undefined;
              form.reset();
              setResolution("fixed");
              setImages([]);
              setCommentContent([]);
              setAction(undefined);
            }}
          >
            取消
          </Button>
          <Button
            tag="button"
            theme="primary"
            disabled={disabled || readingImages || Boolean(blocked)}
            onClick={() => form.submit()}
          >
            {action === "comment" ? "提交回复" : ACTION_LABELS[action]}
          </Button>
        </div>
      </Form>
    </section>
  );
}
