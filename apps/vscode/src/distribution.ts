import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface VsCodeDistributionConfig {
  updateManifestUrl?: string;
  defaultZenTaoUrl?: string;
}

function validHttpUrl(value: unknown, allowSearch: boolean): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
      return undefined;
    }
    if (!allowSearch && url.search) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

declare const __DEV_TOOLKIT_UPDATE_MANIFEST_URL__: string;

/**
 * Loads optional distribution overrides bundled alongside dist/extension.cjs.
 * Public Marketplace / Open VSX builds omit distribution.json and stay silent.
 */
export function loadDistributionConfig(baseDir = __dirname): VsCodeDistributionConfig {
  try {
    const raw = readFileSync(join(baseDir, "distribution.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const updateManifestUrl = validHttpUrl(parsed.updateManifestUrl, true);
    const defaultZenTaoUrl = validHttpUrl(parsed.defaultZenTaoUrl, false);
    return {
      ...(updateManifestUrl ? { updateManifestUrl } : {}),
      ...(defaultZenTaoUrl ? { defaultZenTaoUrl } : {}),
    };
  } catch {
    return {};
  }
}

export function resolveUpdateFeed(baseDir?: string): string {
  const fromDistribution = loadDistributionConfig(baseDir).updateManifestUrl;
  if (fromDistribution) return fromDistribution;
  return typeof __DEV_TOOLKIT_UPDATE_MANIFEST_URL__ === "string"
    ? __DEV_TOOLKIT_UPDATE_MANIFEST_URL__
    : "";
}
