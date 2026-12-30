import type {
  TaskEffortView,
  WorkbenchViewState,
  WorkItemDetailView,
} from "@zentao-workbench/protocol";
import { useRef, useState } from "react";
import {
  Button,
  DatePicker,
  Form,
  type FormInstanceFunctions,
  InputNumber,
  Textarea,
} from "tdesign-react";
import { formatHours, localToday } from "../../view-model/presentation";
import { useWorkbenchBridge } from "./bridge";
import { ErrorBanner } from "./ErrorBanner";
import { useAfterSubmit } from "./useAfterSubmit";

type EffortFormState = { mode: "log" } | { mode: "edit"; effort: TaskEffortView };

export function EffortSection({
  detail,
  submitting,
  actionError,
}: {
  detail: WorkItemDetailView;
  submitting: boolean;
  actionError?: WorkbenchViewState["actionError"];
}): React.JSX.Element | null {
  const [listOpen, setListOpen] = useState(false);
  const [form, setForm] = useState<EffortFormState>();
  useAfterSubmit(submitting, actionError?.message, () => setForm(undefined));
  const canLog = detail.availableActions.includes("log-hours");
  const estimate = detail.estimateHours;
  const consumed = detail.consumedHours ?? 0;
  const remaining = detail.remainingHours ?? 0;
  const efforts = detail.efforts;
  if (!canLog && estimate === undefined && consumed === 0 && remaining === 0 && !efforts?.length) {
    return null;
  }
  const total = Math.max(consumed + remaining, estimate ?? 0, 0.1);
  const percent = Math.round(Math.min(consumed / total, 1) * 100);
  const warn = remaining <= 0 || (estimate !== undefined && consumed > estimate);
  const expanded = listOpen || form?.mode === "edit";
  return (
    <section className="detail-section detail-section-card effort-section">
      <div className="effort-heading">
        <h2>工时概览</h2>
        {canLog && !form ? (
          <Button
            size="small"
            variant="outline"
            disabled={submitting}
            onClick={() => setForm({ mode: "log" })}
          >
            记录工时
          </Button>
        ) : null}
      </div>
      <dl className="effort-summary">
        <div>
          <dt>预计</dt>
          <dd>{formatHours(estimate)}</dd>
        </div>
        <div>
          <dt>已消耗</dt>
          <dd className={warn ? "effort-warn" : undefined}>{formatHours(consumed)}</dd>
        </div>
        <div>
          <dt>剩余</dt>
          <dd className={warn ? "effort-warn" : remaining > 0 ? "effort-remaining" : undefined}>
            {formatHours(remaining)}
          </dd>
        </div>
      </dl>
      <div
        className={`effort-bar${warn ? " effort-bar-warn" : ""}`}
        role="progressbar"
        aria-label="已消耗工时占比"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
      {form?.mode === "log" ? (
        <EffortForm
          key="log"
          detail={detail}
          mode="log"
          disabled={submitting}
          error={actionError?.action === "log-hours" ? actionError.message : undefined}
          onCancel={() => setForm(undefined)}
        />
      ) : null}
      {efforts === undefined ? (
        <p className="muted">当前禅道不支持读取工时记录</p>
      ) : efforts.length === 0 ? (
        <p className="muted">暂无工时记录</p>
      ) : (
        <>
          <Button size="small" variant="text" onClick={() => setListOpen(!expanded)}>
            {expanded ? "收起工时记录" : `工时记录 (${efforts.length})`}
          </Button>
          {expanded ? (
            <ul className="effort-list">
              {efforts.map((effort) => {
                const editing = form?.mode === "edit" && form.effort.id === effort.id;
                return (
                  <li key={effort.id} className={editing ? "effort-editing" : undefined}>
                    <div className="effort-list-head">
                      <span>{effort.date ?? "-"}</span>
                      <span>
                        消耗 {formatHours(effort.consumed)} · 剩余 {formatHours(effort.left)}
                      </span>
                      {editing ? null : (
                        <Button
                          size="small"
                          variant="text"
                          disabled={submitting || detail.offline}
                          aria-label={`修改工时记录 ${effort.id}`}
                          tag="button"
                          onClick={() => setForm({ mode: "edit", effort })}
                        >
                          修改
                        </Button>
                      )}
                    </div>
                    {editing ? (
                      <EffortForm
                        key={`edit-${effort.id}`}
                        detail={detail}
                        mode="edit"
                        effort={effort}
                        disabled={submitting}
                        error={
                          actionError?.action === "edit-hours" && actionError.effortId === effort.id
                            ? actionError.message
                            : undefined
                        }
                        onCancel={() => setForm(undefined)}
                      />
                    ) : effort.work ? (
                      <p>{effort.work}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </>
      )}
    </section>
  );
}

const DATE_RULE = { pattern: /^\d{4}-\d{2}-\d{2}$/, message: "请选择工时日期" };
const POSITIVE_HOURS_RULE = {
  validator: (value: unknown) => typeof value === "number" && value > 0,
  message: "请输入大于 0 的本次消耗工时",
};

interface EffortFormData {
  date: string;
  consumed?: number;
  left?: number;
  work: string;
}

/** Inline form for logging a new work-hour record or editing an existing one. */
function EffortForm({
  detail,
  mode,
  effort,
  disabled,
  error,
  onCancel,
}: {
  detail: WorkItemDetailView;
  mode: "log" | "edit";
  effort?: TaskEffortView;
  disabled: boolean;
  error?: string;
  onCancel: () => void;
}): React.JSX.Element {
  const { postMessage } = useWorkbenchBridge();
  const [form] = Form.useForm() as [FormInstanceFunctions];
  // Until the user edits the remaining hours themselves, they follow the
  // current remaining minus this entry.
  const leftTouched = useRef(mode === "edit");
  const remaining = detail.remainingHours ?? 0;
  const [leftValue, setLeftValue] = useState<number | undefined>(effort?.left ?? remaining);
  const initialData: EffortFormData = {
    date: effort?.date ?? localToday(),
    consumed: effort?.consumed,
    left: effort?.left ?? remaining,
    work: effort?.work ?? "",
  };
  const leftRule = {
    validator: (value: unknown) => typeof value === "number" && value >= 0,
    message: "请填写剩余工时",
  };
  // Remaining 0 is a normal way to wrap up: ZenTao then finishes the task, which the Host confirms first.
  const finishes = leftValue === 0 && (mode === "log" || effort?.left !== 0);

  return (
    <Form
      form={form}
      className="effort-form"
      labelAlign="top"
      initialData={initialData}
      rules={{
        date: [DATE_RULE],
        consumed: [POSITIVE_HOURS_RULE],
        left: [leftRule],
        // Only paid ZenTao editions require it; their own error is shown when it is missing.
        work: [],
      }}
      onValuesChange={(changed) => {
        if ("left" in changed) {
          leftTouched.current = true;
          setLeftValue(typeof changed.left === "number" ? changed.left : undefined);
        }
        if ("consumed" in changed && !leftTouched.current) {
          const consumed = typeof changed.consumed === "number" ? changed.consumed : 0;
          const left = remainingAfterEffort(remaining, consumed);
          form.setFieldsValue({ left });
          setLeftValue(left);
        }
      }}
      onSubmit={({ validateResult, fields }) => {
        if (validateResult !== true) return;
        const data = fields as EffortFormData;
        postMessage({
          type: "workbench/submit-action",
          payload: {
            kind: detail.kind,
            id: detail.id,
            action: mode === "log" ? "log-hours" : "edit-hours",
            effortId: mode === "edit" ? effort?.id : undefined,
            date: data.date,
            currentConsumed: data.consumed,
            left: data.left,
            work: data.work.trim(),
          },
        });
      }}
    >
      <p className="muted effort-hint">
        {mode === "log" ? "记录工时" : "修改工时"} · 已消耗 {formatHours(detail.consumedHours)} ·
        剩余 {formatHours(detail.remainingHours)}
        {detail.estimateHours !== undefined ? ` · 预计 ${formatHours(detail.estimateHours)}` : ""}
      </p>
      <Form.FormItem label="日期" name="date">
        <DatePicker clearable={false} />
      </Form.FormItem>
      <div className="action-field-pair">
        <Form.FormItem label="本次消耗工时" name="consumed">
          <InputNumber min={0.1} decimalPlaces={1} />
        </Form.FormItem>
        <Form.FormItem
          label="剩余工时"
          name="left"
          help={
            finishes
              ? "剩余为 0 会同时完成任务, 提交前会确认"
              : mode === "log"
                ? "按当前剩余减去本次消耗自动计算, 可手动修改"
                : undefined
          }
        >
          <InputNumber min={0} decimalPlaces={1} />
        </Form.FormItem>
      </div>
      <Form.FormItem
        label="工作内容"
        name="work"
        help={
          mode === "edit"
            ? "可清空. 保存后禅道会在历史记录中追加一条修改记录, 无需重复保存"
            : "选填, 部分禅道版本要求填写"
        }
      >
        <Textarea autosize={{ minRows: 2, maxRows: 6 }} />
      </Form.FormItem>
      {error ? <ErrorBanner>{error}</ErrorBanner> : null}
      <div className="form-actions">
        <Button variant="outline" disabled={disabled} onClick={onCancel}>
          取消
        </Button>
        <Button theme="primary" disabled={disabled} onClick={() => form.submit()}>
          {mode === "log" ? "提交工时" : "保存修改"}
        </Button>
      </div>
    </Form>
  );
}

import { remainingAfterEffort } from "../../view-model/action-forms";
