import { RobotIcon } from "tdesign-icons-react";
import { Button } from "tdesign-react";
import type { AgentWorkItem } from "../../view-model/agent-handoff";
import { useWorkbenchBridge } from "./bridge";

export function AgentAction({
  item,
  square,
  showLabel = false,
}: {
  item: AgentWorkItem;
  square?: boolean;
  showLabel?: boolean;
}) {
  const { agentHandoff, postMessage } = useWorkbenchBridge();
  const label = agentHandoff?.label ?? "复制给 Agent";
  return (
    <Button
      size="small"
      variant={showLabel ? "outline" : "text"}
      shape={!showLabel && square ? "square" : undefined}
      icon={<RobotIcon />}
      title={label}
      aria-label={label}
      disabled={agentHandoff?.busy}
      loading={agentHandoff?.busy}
      onClick={() =>
        agentHandoff
          ? agentHandoff.run({ kind: item.kind, id: item.id })
          : postMessage({ type: "workbench/copy-agent", kind: item.kind, id: item.id })
      }
    >
      {showLabel ? label : null}
    </Button>
  );
}
