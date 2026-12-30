import * as shared from "@zentao-workbench/workbench/commit-api-gateway";
import { apiLog, beginModelCapture, traceHttp } from "../diagnostics";

export {
  CommitMessageReasoningOnlyError,
  CommitMessageTooLongError,
  type GatewayConfig,
  gatewayRequest,
  normalizeBaseUrl,
  type Protocol,
  RetryableCommitMessageError,
} from "@zentao-workbench/workbench/commit-api-gateway";
export const commitApiDiagnostics: shared.CommitApiDiagnostics = {
  log: (level, message) => apiLog("Model API", level, message),
  trace: (url, method, run, signal) => traceHttp("Model API", url, method, run, signal),
  capture: beginModelCapture,
};
export function extractMessage(protocol: shared.Protocol, data: unknown): string {
  return shared.extractMessage(protocol, data, commitApiDiagnostics);
}
export function generateMessage(
  config: shared.GatewayConfig,
  key: string,
  prompt: string,
  input: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<string> {
  return shared.generateMessage(config, key, prompt, input, signal, request, commitApiDiagnostics);
}
