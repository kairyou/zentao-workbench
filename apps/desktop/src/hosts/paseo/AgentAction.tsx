import type { AgentHandoffAction, AgentWorkItem } from "@zentao-workbench/workbench/view-model";
import { createContext, useContext } from "react";
import { Action } from "./controls";
import type { Send } from "./use-panel";

export const AgentHandoffContext = createContext<AgentHandoffAction | undefined>(undefined);

export function AgentAction({
  item,
  send,
  disabled,
}: {
  item: AgentWorkItem;
  send: Send;
  disabled: boolean;
}) {
  const action = useContext(AgentHandoffContext);
  const ref: AgentWorkItem = { kind: item.kind, id: item.id };
  const copy = () => void send({ type: "workbench/copy-agent", ...ref });
  return (
    <>
      <Action
        label={action?.label ?? "复制给 Agent"}
        disabled={disabled || action?.busy}
        loading={action?.busy}
        onPress={() => (action ? action.run(ref) : copy())}
      />
      {action && <Action label="复制给 Agent" disabled={disabled} onPress={copy} />}
    </>
  );
}
