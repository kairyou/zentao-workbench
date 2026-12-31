import { installOrcaUpdate } from "./update-install";

const [directory, staging, cli, build, approval] = process.argv.slice(2);
if (!directory || !staging || !cli || !build) throw new Error("Missing upgrade process arguments");
await installOrcaUpdate(directory, staging, cli, Number(build), approval);
