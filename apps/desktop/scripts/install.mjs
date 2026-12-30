import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import spawn from "cross-spawn";
import { installOpenCode } from "./install-opencode.mjs";

const [clientFlag, client, ...args] = process.argv.slice(2);
if (
  !["-c", "--client"].includes(clientFlag) ||
  !["orca", "paseo", "dsh", "opencode"].includes(client)
) {
  console.error(
    "Usage: pnpm install:zentao-workbench -c <orca|paseo|dsh|opencode> [--prebuilt] [installer options]",
  );
  process.exit(1);
}

if (args[0] === "--prebuilt") args.shift();
else await import("./build.mjs");
const orca = process.env.ORCA_CLI_COMMAND || (process.platform === "linux" ? "orca-ide" : "orca");
const output = fileURLToPath(new URL("../dist", import.meta.url));
if (client === "opencode") {
  const directory = fileURLToPath(new URL("../dist/opencode", import.meta.url));
  await access(fileURLToPath(new URL("../dist/opencode/gui-experimental.cjs", import.meta.url)));
  await installOpenCode(directory, args);
  process.exit(0);
}
const installers = {
  orca: [orca, "plugin", "install", output, "--environment", "local", ...args],
  paseo: ["paseo", "plugin", "install", output, ...args],
  dsh: ["dsh", "plugin", ...args, "add", `file:${output}`],
};
const [command, ...options] = installers[client];
const result = spawn.sync(command, options, { stdio: "inherit" });

if (result.error) console.error(`Could not run ${command}. ${result.error.message}`);
process.exitCode = result.status ?? 1;
