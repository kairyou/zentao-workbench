import type { WorkMember } from "@zentao-workbench/protocol";
import { Button } from "tdesign-react";
import { useWorkbenchBridge } from "./bridge";

export function MemberScopeButton({
  member,
  selfName = "我",
  disabled = false,
}: {
  member?: WorkMember;
  selfName?: string;
  disabled?: boolean;
}): React.JSX.Element {
  const { postMessage } = useWorkbenchBridge();
  const label = member ? member.displayName : selfName;
  const initial = Array.from(label.trim())[0] ?? "我";
  return (
    <Button
      className="member-scope"
      size="small"
      variant="text"
      disabled={disabled}
      aria-label="切换查看成员"
      title={
        member
          ? `正在查看 ${member.displayName} (${member.account}), 点击切换`
          : "查看我的工作项, 或选择其他成员"
      }
      onClick={() => postMessage({ type: "workbench/select-member" })}
    >
      <span className="member-scope-avatar" aria-hidden="true">
        {initial}
      </span>
      <span className="member-scope-name">{label}</span>
      <span className="member-scope-caret" aria-hidden="true">
        ▾
      </span>
    </Button>
  );
}
