import { createHash } from "node:crypto";
import { z } from "zod";

const releaseSchema = z.object({
  schemaVersion: z.literal(1),
  build: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  archive: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function parseUpdate(json: unknown, currentBuild: number) {
  const release = releaseSchema.parse(json);
  if (release.archive !== `zentao-workbench-orca-build-${release.build}.tar.gz`) {
    throw new Error("Invalid workbench update archive name");
  }
  return release.build > currentBuild ? release : undefined;
}

export function verifyUpdateArchive(bytes: Uint8Array, sha256: string): void {
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("Invalid workbench update archive checksum");
  }
}
