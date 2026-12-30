import { hasControlCharacters } from "@zentao-workbench/ai-gateway";

export function validateCommitOutput(message: string): string {
  if (!message || [...message].length > 4096)
    throw new Error("生成结果为空或超过 4096 字符, 请调整规则后重试");
  if (hasControlCharacters(message)) throw new Error("生成的提交信息包含无效控制字符");
  return message;
}
