import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const build = z.number().int().positive();
const approvalCode = z.string().regex(/^ap1-[a-f0-9]{32}$/);
const stamp = { build, at: z.number() };
const statusSchema = z.discriminatedUnion("state", [
  z.object({ ...stamp, state: z.literal("installing") }),
  z.object({ ...stamp, state: z.literal("installed") }),
  z.object({ ...stamp, state: z.literal("failed"), reason: z.string() }),
  z.object({ ...stamp, state: z.literal("approval"), code: approvalCode, details: z.string() }),
]);

type StoredUpdate = z.infer<typeof statusSchema>;
export type UpdateStatus =
  | Exclude<StoredUpdate, { state: "approval" }>
  | Omit<Extract<StoredUpdate, { state: "approval" }>, "code">;
export const updateInstallInput = z.object({ build, approve: z.boolean().optional() });

export async function readUpdateStatus(directory: string): Promise<StoredUpdate | null> {
  try {
    const status = statusSchema.parse(
      JSON.parse(await readFile(join(directory, "status.json"), "utf8")),
    );
    // Allow the install deadline, startup retries and a rollback attempt.
    return status.state === "installing" && Date.now() - status.at > 14 * 60_000
      ? { ...status, state: "failed", reason: "install_timeout" }
      : status;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function writeUpdateStatus(directory: string, status: StoredUpdate): Promise<void> {
  const next = join(directory, "status.tmp");
  await writeFile(next, JSON.stringify(status), { mode: 0o600 });
  await rename(next, join(directory, "status.json"));
}

const cliErrorSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string().regex(/^[a-z_]{1,64}$/),
    message: z.string(),
    data: z.unknown(),
  }),
});
const approvalDetails = z.object({
  pluginKey: z.literal("local.zentao-workbench"),
  approvalFingerprint: approvalCode,
});

export function orcaInstallFailure(build: number, stdout: string): StoredUpdate {
  const stamp = { build, at: Date.now() };
  try {
    const { error } = cliErrorSchema.parse(JSON.parse(stdout));
    if (error.code === "approval_required" || error.code === "approval_stale") {
      const approval = approvalDetails.safeParse(error.data);
      if (approval.success) {
        return {
          ...stamp,
          state: "approval",
          code: approval.data.approvalFingerprint,
          details: error.message
            .split("\n")
            .filter((line) => !line.startsWith("Fingerprint:"))
            .join("\n"),
        };
      }
    }
    return { ...stamp, state: "failed", reason: error.code };
  } catch {
    return { ...stamp, state: "failed", reason: "install_failed" };
  }
}
