import type { Protocol } from "@zentao-workbench/ai-gateway";

export const COMMIT_SOURCE_OPTIONS: { value: "api" | "cli"; label: string }[] = [
  { value: "api", label: "模型 API" },
  { value: "cli", label: "Agent CLI" },
];
export const COMMIT_API_PROTOCOLS: { value: Protocol; label: string }[] = [
  { value: "chat-completions", label: "OpenAI Chat Completions" },
  { value: "responses", label: "OpenAI Responses" },
  { value: "anthropic", label: "Anthropic Messages" },
];

export interface CommitApiSettings {
  baseUrl: string;
  model: string;
  protocol: Protocol;
  modelField?: string;
}

export interface CommitSettings {
  source?: "api" | "cli";
  /** CLI preferences are retained independently of the API configuration. */
  agent: string;
  model: string;
  api?: CommitApiSettings;
  prompt?: string;
  workItemPrompt?: string;
  maxInputKB?: number;
}

export interface CommitGenerationInput extends CommitSettings {
  repository: string;
  kind: "task" | "bug";
  id: number;
}

export interface CommitModel {
  id: string;
  label: string;
  description?: string;
}
export interface CommitCatalog {
  agents: { id: string; label: string; available?: boolean }[];
  models: CommitModel[];
  warning?: string;
}
