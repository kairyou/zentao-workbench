import { ZenTaoError } from "./errors.js";
import type { ZenTaoConnection } from "./types.js";

export interface ConnectionCheckStep {
  label: string;
  /** warn: the read worked but came back empty, which usually means a missing permission. */
  level: "ok" | "warn" | "fail" | "skipped";
  detail: string;
  /** The raw ZenTao reply of a failed read, when it could not be parsed. */
  upstream?: string;
}

export interface ConnectionCheck {
  ok: boolean;
  steps: ConnectionCheckStep[];
}

/** One list a service needs after login, with what an empty result leaves unusable. */
export interface ConnectionCheckRead {
  label: string;
  emptyEffect: string;
  read: () => Promise<readonly unknown[]>;
}

/**
 * "测试连接": logs in, then makes each read the service depends on, so a missing
 * permission shows up while setting up rather than later in a team or group.
 * A failed read does not stop the others; a failed login skips them.
 */
export async function checkConnection(
  connect: () => Promise<ZenTaoConnection>,
  reads: readonly ConnectionCheckRead[],
  describe: (error: unknown) => { detail: string; upstream?: string },
): Promise<ConnectionCheck> {
  const failed = (label: string, error: unknown): ConnectionCheckStep => ({
    label,
    level: "fail",
    ...describe(error),
  });
  const steps: ConnectionCheckStep[] = [];
  try {
    const { user, capabilities } = await connect();
    steps.push({
      label: "登录",
      level: "ok",
      detail: `${user.displayName || user.account} (${user.account}), 禅道接口 ${capabilities.apiVersion}`,
    });
  } catch (error) {
    steps.push(failed("登录", error));
    for (const { label } of reads)
      steps.push({ label, level: "skipped", detail: "登录失败, 未检查" });
    return { ok: false, steps };
  }
  for (const { label, emptyEffect, read } of reads) {
    try {
      const count = (await read()).length;
      steps.push(
        count > 0
          ? { label, level: "ok", detail: `读到 ${count} 个` }
          : { label, level: "warn", detail: `读到 0 个: ${emptyEffect}, 检查账号在禅道的权限` },
      );
    } catch (error) {
      steps.push(failed(label, error));
    }
  }
  return { ok: steps.every((step) => step.level === "ok"), steps };
}

/**
 * The full ZenTao reply kept on an unparseable-response error, with the given
 * secrets masked; redirects and page text stay as they are, for diagnosis.
 */
export function errorBody(
  error: unknown,
  secrets: readonly string[] = [],
  max = 8000,
): string | undefined {
  if (!(error instanceof ZenTaoError) || !error.body) return undefined;
  let body = error.body;
  for (const secret of [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length))
    body = body.replaceAll(secret, "***").replaceAll(encodeURIComponent(secret), "***");
  return body.slice(0, max);
}
