import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDistributionConfig, resolveUpdateFeed } from "./distribution";
import { defaultConnectionProfile } from "./ZenTaoConnectionController";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("distribution.json overrides", () => {
  it("loads valid updateManifestUrl and defaultZenTaoUrl when distribution.json exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zentao-vscode-dist-"));
    tempDirs.push(dir);
    await writeFile(
      join(dir, "distribution.json"),
      JSON.stringify({
        updateManifestUrl: "https://updates.example.com/vscode/latest.json",
        defaultZenTaoUrl: "https://zentao.example.com/zentao",
      }),
    );

    expect(loadDistributionConfig(dir)).toEqual({
      updateManifestUrl: "https://updates.example.com/vscode/latest.json",
      defaultZenTaoUrl: "https://zentao.example.com/zentao",
    });
    expect(resolveUpdateFeed(dir)).toBe("https://updates.example.com/vscode/latest.json");
    expect(defaultConnectionProfile(dir).baseUrl).toBe("https://zentao.example.com/zentao");
  });

  it("ignores missing files, invalid JSON, and unsafe URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zentao-vscode-dist-"));
    tempDirs.push(dir);
    expect(loadDistributionConfig(dir)).toEqual({});

    await writeFile(
      join(dir, "distribution.json"),
      JSON.stringify({
        updateManifestUrl: "https://user:pass@updates.example.com/latest.json",
        defaultZenTaoUrl: "ftp://zentao.example.com",
      }),
    );
    expect(loadDistributionConfig(dir)).toEqual({});

    await writeFile(join(dir, "distribution.json"), "{broken");
    expect(loadDistributionConfig(dir)).toEqual({});
  });
});
