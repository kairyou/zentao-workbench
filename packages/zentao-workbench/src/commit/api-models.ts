import {
  listModels as listGatewayModels,
  ModelListError,
  normalizeModelField as normalizeGatewayModelField,
} from "@zentao-workbench/ai-gateway";
import type { ModelFieldOptions } from "@zentao-workbench/protocol";
import { type CommitApiDiagnostics, type GatewayConfig, gatewayRequest } from "./api-gateway";

/** Shared model discovery policy with host-owned diagnostics. */
export function normalizeModelField(value: unknown): string {
  try {
    return normalizeGatewayModelField(value);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
}

export async function listModels(
  config: GatewayConfig,
  key: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  diagnostics?: CommitApiDiagnostics,
): Promise<{
  models: Array<{ value: string; id?: string }>;
  skipped: number;
  fields: ModelFieldOptions[];
}> {
  const apiLog = (_channel: string, level: "info" | "error", message: string) =>
    diagnostics?.log?.(level, message);
  const traceHttp = <T extends { status: number }>(
    _channel: string,
    url: string,
    method: string,
    run: () => Promise<T>,
    signal?: AbortSignal,
  ) => (diagnostics?.trace ? diagnostics.trace(url, method, run, signal) : run());
  const field = normalizeModelField(config.modelField);
  // Validate before any network request, including a list request without a selected model.
  gatewayRequest({ ...config, model: config.model || "models" }, key, "", "");
  try {
    const result = await listGatewayModels(
      { protocol: config.protocol, baseUrl: config.baseUrl, apiKey: key },
      {
        field,
        signal,
        request: (url, init) =>
          traceHttp(
            "Model API",
            String(url),
            "GET",
            () => request(url, init),
            init?.signal ?? undefined,
          ),
      },
    );
    apiLog(
      "Model API",
      "info",
      `[models] count=${result.models.length}, skipped=${result.skipped}`,
    );
    return result;
  } catch (error) {
    const reason = error instanceof ModelListError ? error.reason : "failed";
    apiLog(
      "Model API",
      "error",
      reason === "cancelled"
        ? "Model listing cancelled"
        : reason === "timeout"
          ? "Model listing timed out"
          : "Model listing failed: HTTP error or invalid response/fields",
    );
    throw new Error(
      error instanceof ModelListError
        ? error.message
        : "无法获取模型列表, 网关可能不支持此接口; 可以手动填写模型名称",
    );
  }
}
