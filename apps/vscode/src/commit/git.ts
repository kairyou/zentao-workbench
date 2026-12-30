export { readStagedDiff } from "@zentao-workbench/workbench/commit-git";

export interface CommitRepository {
  rootUri: { fsPath: string; toString(): string };
  inputBox: { value: string };
  /** The checked-out branch; absent on a detached HEAD. */
  state?: { HEAD?: { name?: string } };
}
export function selectRepository<T extends CommitRepository>(
  repositories: readonly T[],
  target?: string,
): T | undefined {
  return target
    ? repositories.find((repository) => repository.rootUri.toString() === target)
    : repositories.length === 1
      ? repositories[0]
      : undefined;
}

export async function generateIntoInput(
  repository: CommitRepository,
  read: () => Promise<string>,
  generate: (diff: string) => Promise<string>,
  signal: AbortSignal,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const before = repository.inputBox.value;
  const diff = await read();
  signal.throwIfAborted();
  const message = await generate(diff);
  const current = await read();
  signal.throwIfAborted();
  if (!isCurrent()) throw new Error("生成配置或仓库状态已变化, 请重新生成");
  if (current !== diff) throw new Error("暂存内容在生成期间发生变化, 请重新生成");
  if (repository.inputBox.value !== before) throw new Error("提交输入框已被修改, 已保留你的内容");
  repository.inputBox.value = message;
}
