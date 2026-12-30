#!/usr/bin/env node
import { formatHelp, installClient, parseCliArgs } from "./index.js";

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.command === "help") {
    console.log(formatHelp());
    return;
  }
  await installClient(parsed.options);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
