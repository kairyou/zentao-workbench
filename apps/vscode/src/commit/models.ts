import * as shared from "@zentao-workbench/workbench/commit-api-models";
import { commitApiDiagnostics, type GatewayConfig } from "./gateway";

export { normalizeModelField } from "@zentao-workbench/workbench/commit-api-models";
export function listModels(
  config: GatewayConfig,
  key: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  return shared.listModels(config, key, signal, request, commitApiDiagnostics);
}
