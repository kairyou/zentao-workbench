import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { installOrcaUpdate } from "./update-install";
import { readUpdateStatus } from "./update-state";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => {
  const execFile = Object.assign(() => {}, {
    [Symbol.for("nodejs.util.promisify.custom")]: execute,
  });
  return { execFile };
});

it.each(["running", "errored"])(
  "keeps the previous Orca build until the new worker reports %s",
  async (status) => {
    const directory = await mkdtemp(join(tmpdir(), "zentao-upgrade-test-"));
    const source = join(directory, "source");
    const staging = join(directory, "stage");
    const manifest = async (root: string) =>
      JSON.parse(await readFile(join(root, "orca-plugin.json"), "utf8")).version;
    execute.mockReset();
    execute.mockImplementation(async (command, args) => {
      if (command === "tar") {
        const plugin = join(staging, "plugin");
        await mkdir(join(plugin, "panel"));
        await writeFile(join(plugin, "orca-plugin.json"), '{"version":"0.1.264"}');
        await writeFile(join(plugin, "worker.mjs"), "");
        await writeFile(join(plugin, "panel", "index.html"), "");
      } else if (args[1] === "list") {
        const version = await manifest(source);
        if (version === "0.1.264")
          expect(await manifest(join(staging, "previous"))).toBe("0.1.263");
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              plugins: [
                {
                  pluginKey: "local.zentao-workbench",
                  version,
                  status: version === "0.1.264" ? status : "running",
                  isDev: false,
                },
              ],
            },
          }),
        };
      }
      return { stdout: "" };
    });
    try {
      await mkdir(staging);
      await mkdir(source);
      await writeFile(join(source, "orca-plugin.json"), '{"version":"0.1.263"}');
      await installOrcaUpdate(directory, staging, "orca", 264);
      expect(await readUpdateStatus(directory)).toMatchObject(
        status === "running"
          ? { state: "installed", build: 264 }
          : { state: "failed", build: 264, reason: "worker_start_rolled_back" },
      );
      expect(await manifest(source)).toBe(status === "running" ? "0.1.264" : "0.1.263");
      expect(execute.mock.calls.filter(([, args]) => args[1] === "install")).toHaveLength(
        status === "running" ? 1 : 2,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
