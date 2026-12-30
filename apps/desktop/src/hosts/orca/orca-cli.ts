import { join } from "node:path";

export function bundledOrcaCli(): string {
  const resources = "resourcesPath" in process ? process.resourcesPath : undefined;
  if (typeof resources !== "string") throw new Error("Missing Orca resources path");
  const executable =
    process.platform === "win32" ? "orca.exe" : process.platform === "linux" ? "orca-ide" : "orca";
  return join(resources, "bin", executable);
}
