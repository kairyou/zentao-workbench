import type { CommitModel } from "../types";

export interface CommitCliAdapter {
  id: string;
  label: string;
  command: string;
  generate(model: string, prompt: string, directory: string, signal: AbortSignal): Promise<string>;
  models(directory: string, signal: AbortSignal): Promise<CommitModel[]>;
  parse(stdout: string): string;
}

export function jsonRecord(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {}
  throw new Error("Agent CLI 返回格式无效, 请检查 CLI 版本和模型配置");
}
