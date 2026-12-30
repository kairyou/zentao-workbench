import type { WorkItemKind } from "@zentao-workbench/protocol";
import { useContext, useEffect, useRef, useState } from "react";
import { HashtagIcon } from "tdesign-icons-react";
import { Button, Input, type InputRef, Popup, Radio } from "tdesign-react";
import { useWorkbenchBridge } from "./bridge";
import { ErrorBanner } from "./ErrorBanner";
import { OpenIdRequest } from "./open-id-request";

let nextRequestId = 0;

export function OpenByIdButton({
  kind,
  disabled,
  iconOnly = false,
}: {
  kind: WorkItemKind;
  disabled: boolean;
  iconOnly?: boolean;
}) {
  const { postMessage, subscribe } = useWorkbenchBridge();
  const [visible, setVisible] = useState(false);
  const [target, setTarget] = useState(kind);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const request = useRef<number>(undefined);
  const inputRef = useRef<InputRef>(null);
  const openIdRequest = useContext(OpenIdRequest);
  useEffect(() => {
    if (!openIdRequest?.requested) return;
    openIdRequest.acknowledge(false);
    if (!visible) {
      setTarget(kind);
      setValue("");
      setVisible(true);
    } else {
      inputRef.current?.focus();
    }
  }, [openIdRequest, visible, kind]);
  useEffect(() => {
    if (!visible) return;
    // The popup portal attaches after Input mounts, so native autofocus can be lost.
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [visible]);
  useEffect(
    () =>
      subscribe((data) => {
        if (data.type !== "workbench/open-id-result" || data.requestId !== request.current) return;
        request.current = undefined;
        setPending(false);
        setError(data.error);
        if (!data.error) setVisible(false);
        else requestAnimationFrame(() => inputRef.current?.focus());
      }),
    [subscribe],
  );
  const id = Number(value);
  const valid = Number.isSafeInteger(id) && id > 0;
  const open = () => {
    if (!valid || disabled || request.current !== undefined) return;
    const requestId = ++nextRequestId;
    request.current = requestId;
    setPending(true);
    setError(undefined);
    postMessage({ type: "workbench/open-id", kind: target, id, requestId });
  };
  const changeVisibility = (next: boolean) => {
    request.current = undefined;
    setPending(false);
    setError(undefined);
    setVisible(next);
    if (next) {
      setTarget(kind);
      setValue("");
    }
  };
  return (
    <Popup
      trigger="click"
      placement="bottom-right"
      visible={visible}
      onVisibleChange={(next, context) => {
        if (
          !next &&
          context.trigger === "document" &&
          context.e instanceof Event &&
          context.e
            .composedPath()
            .some((node) => node instanceof Element && node.classList.contains("open-id-popover"))
        )
          return;
        changeVisibility(next);
      }}
      destroyOnClose
      content={
        <div
          className="open-id-popover"
          role="dialog"
          aria-label="按 ID 打开工作项"
          onKeyDown={(event) => {
            if (event.key === "Escape") changeVisibility(false);
          }}
        >
          <div role="radiogroup" aria-label="工作项类型">
            <Radio.Group
              className="workbench-segments"
              size="small"
              theme="button"
              variant="default-filled"
              value={target}
              disabled={pending}
              options={[
                { label: "任务", value: "task" },
                { label: "Bug", value: "bug" },
                { label: "需求", value: "story" },
              ]}
              onChange={(value) => {
                setTarget(value as WorkItemKind);
                setError(undefined);
              }}
            />
          </div>
          <div className="open-id-input">
            <Input
              ref={inputRef}
              autofocus
              value={value}
              placeholder="输入 ID"
              readonly={pending}
              status={error ? "error" : undefined}
              onChange={(next) => {
                setValue(next.trim().replace(/\D/g, ""));
                setError(undefined);
              }}
              onEnter={open}
            />
            <Button theme="primary" disabled={!valid || disabled} loading={pending} onClick={open}>
              打开
            </Button>
          </div>
          {error || (value && !valid) ? (
            <ErrorBanner>{error || "请输入有效的正整数 ID"}</ErrorBanner>
          ) : null}
        </div>
      }
    >
      <Button
        className={iconOnly ? "open-by-id open-by-id-icon" : "open-by-id"}
        size="small"
        variant="text"
        shape={iconOnly ? "square" : undefined}
        disabled={disabled && !visible}
        icon={<HashtagIcon />}
        aria-label="按 ID 打开"
        title="按 ID 打开"
      >
        {iconOnly ? null : <span className="open-by-id-label">按 ID 打开</span>}
      </Button>
    </Popup>
  );
}
