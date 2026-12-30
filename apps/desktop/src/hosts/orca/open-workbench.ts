import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logWorkbench } from "../../logging";
import { bundledOrcaCli } from "./orca-cli";

const execute = promisify(execFile);

export async function openWorkbenchPanel(signal: AbortSignal): Promise<void> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    // Orca's worker is forked from Electron, and its API has no panel opener.
    // The workbench installer supplies a local folder, which Orca installs as local.<id>.
    await execute(
      bundledOrcaCli(),
      [
        "plugin",
        "open",
        "local.zentao-workbench",
        "--panel",
        "zentao",
        "--environment",
        "local",
        "--json",
      ],
      { env, signal, timeout: 10_000, windowsHide: true },
    );
  } catch (error) {
    if (!signal.aborted) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      logWorkbench("error", `[orca worker] opening the panel failed (${code ?? "unknown"})`);
    }
    throw new Error("无法打开禅道工作台. 请从 Orca 右侧栏打开.", { cause: error });
  }
}
