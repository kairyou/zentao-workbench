import type { WorkItemKind } from "@zentao-workbench/protocol";

export interface AgentWorkItem {
  kind: WorkItemKind;
  id: number;
}

export interface AgentHandoffContent extends AgentWorkItem {
  token: string;
  title: string;
  text: string;
  imageCount: number;
  missingImages: number;
}

export interface AgentHandoffAction {
  label: "添加到当前对话" | "发送给 Agent";
  busy: boolean;
  run(item: AgentWorkItem): void;
}
