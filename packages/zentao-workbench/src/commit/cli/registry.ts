import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import { piAdapter } from "./pi";
import type { CommitCliAdapter } from "./types";

export const commitCliAdapters: readonly CommitCliAdapter[] = [
  codexAdapter,
  claudeAdapter,
  piAdapter,
];
const adaptersById = new Map(commitCliAdapters.map((adapter) => [adapter.id, adapter]));

export function commitCliAdapter(id: string): CommitCliAdapter {
  const adapter = adaptersById.get(id);
  if (!adapter) throw new Error("未接入此 CLI 的提交生成能力, 请重新选择");
  return adapter;
}

export const commitCliChoices = () => commitCliAdapters.map(({ id, label }) => ({ id, label }));
