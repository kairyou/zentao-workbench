#!/usr/bin/env node
import { formatHelp, installClient, parseCliArgs, repackClients } from "./index.js";

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.command === "help") {
    console.log(formatHelp());
    return;
  }
  if (parsed.command === "repack") {
    await repackClients(parsed.options);
    return;
  }
  await installClient(parsed.options);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
