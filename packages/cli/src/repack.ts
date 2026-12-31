import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createTarGz, parseTarGz, type TarEntry } from "./tar.js";
import { createZip, parseZip, type ZipEntry } from "./zip.js";

export type DesktopClientTarget = "orca" | "paseo" | "dsh" | "opencode";
export type RepackTarget = "vscode" | DesktopClientTarget;

export interface RepackOptions {
  targets: RepackTarget[];
  out: string;
  /** Remote release tag when repackaging from GitHub Releases instead of bundled assets. */
  version?: string;
  /** Remote mirror base URL when repackaging from a custom mirror instead of bundled assets. */
  baseUrl?: string;
  /** Internal override for unit tests. */
  bundledDir?: string;
  /** Update feed directory URL (or VS Code latest.json URL). */
  updateUrl?: string;
  /** Monotonic positive integer replacing patch version (x.y.<build>). */
  build?: number;
  /** VS Code extension publisher.name override (also derives <name>.vsix). */
  id?: string;
  /** Default ZenTao URL pre-filled in VS Code extension. */
  zentaoUrl?: string;
  /** Default AI commit gateway URL pre-filled in VS Code package.json. */
  gatewayUrl?: string;
  /** Default model field name pre-filled in VS Code package.json. */
  modelField?: string;
}

export interface RepackResult {
  outDir: string;
  written: string[];
}

export interface DesktopPackageEntry {
  version: string;
  archive: string;
  sha256: string;
  build?: number;
  latestArchive?: string;
}

export interface DesktopUpdateManifest {
  schemaVersion: 1;
  version: string;
  build?: number;
  archive?: string;
  sha256?: string;
  packages: Partial<Record<"orca" | "paseo" | "dsh" | "opencode", DesktopPackageEntry>>;
}

const VSCODE_ID_RE = /^([a-z0-9][a-z0-9-]*)\.([a-z0-9][a-z0-9-]*)$/i;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validateHttpUrl(
  value: string,
  label: string,
  options: { allowSearch?: boolean } = {},
): URL {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error(`Invalid ${label}: must be HTTP(S) without credentials or fragment`);
  }
  if (!options.allowSearch && url.search) {
    throw new Error(`Invalid ${label}: query parameters are not allowed`);
  }
  return url;
}

function resolveVsCodeFeedUrl(raw: string): string {
  const url = validateHttpUrl(raw, "--update-url", { allowSearch: true });
  if (url.pathname.endsWith(".json")) return url.href;
  const base = url.pathname.endsWith("/") ? url.href : `${url.origin}${url.pathname}/`;
  return new URL("latest.json", base).href;
}

function resolveDesktopUpdateBase(raw: string): string {
  const url = validateHttpUrl(raw, "--update-url");
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }
  return url.href;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function patchVsixManifestXml(
  xml: string,
  updates: { id?: string; publisher?: string; version?: string },
): string {
  return xml.replace(/<Identity\b([^>]*?)(\/?)>/, (_full, attrs: string, selfClose: string) => {
    let next = attrs;
    if (updates.id) {
      next = next.replace(/\bId="[^"]*"/, `Id="${escapeXmlAttr(updates.id)}"`);
    }
    if (updates.publisher) {
      next = next.replace(/\bPublisher="[^"]*"/, `Publisher="${escapeXmlAttr(updates.publisher)}"`);
    }
    if (updates.version) {
      next = next.replace(/\bVersion="[^"]*"/, `Version="${escapeXmlAttr(updates.version)}"`);
    }
    return `<Identity${next}${selfClose}>`;
  });
}

function upsertZipEntry(entries: ZipEntry[], path: string, data: Uint8Array): void {
  const existing = entries.find((entry) => entry.path === path);
  if (existing) {
    existing.data = data;
  } else {
    entries.push({ path, data, mode: 0o644 });
  }
}

function upsertTarEntry(entries: TarEntry[], path: string, data: Uint8Array): void {
  const existing = entries.find((entry) => entry.path === path && entry.type === "file");
  if (existing) {
    existing.data = data;
  } else {
    entries.push({ path, type: "file", data, mode: 0o644 });
  }
}

function readArchiveVersion(archiveBytes: Uint8Array, manifestFile: string): string | undefined {
  try {
    const entries = parseTarGz(archiveBytes);
    const entry = entries.find((item) => item.type === "file" && item.path === manifestFile);
    if (!entry) return undefined;
    const parsed = JSON.parse(Buffer.from(entry.data).toString("utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function applyBuildToVersion(version: string, build: number): string {
  if (!Number.isSafeInteger(build) || build <= 0) {
    throw new Error(`Invalid --build "${String(build)}". Expected a positive integer.`);
  }
  if (!/\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Cannot apply --build to non-semver version "${version}".`);
  }
  return version.replace(/\.\d+(?:-[0-9A-Za-z.-]+)?$/, `.${build}`);
}

export function repackVsixBytes(
  vsixBytes: Uint8Array,
  options: Pick<
    RepackOptions,
    "updateUrl" | "build" | "id" | "zentaoUrl" | "gatewayUrl" | "modelField"
  >,
): { vsixBytes: Uint8Array; filename: string; manifestJson: string } {
  const updateManifestUrl = options.updateUrl ? resolveVsCodeFeedUrl(options.updateUrl) : undefined;
  const defaultZenTaoUrl = options.zentaoUrl
    ? validateHttpUrl(options.zentaoUrl, "--zentao-url").href.replace(/\/+$/, "")
    : undefined;
  const defaultGatewayUrl = options.gatewayUrl
    ? validateHttpUrl(options.gatewayUrl, "--gateway-url").href.replace(/\/+$/, "")
    : undefined;
  const defaultModelField = options.modelField?.trim();
  if (
    defaultModelField &&
    (defaultModelField.length > 128 ||
      [...defaultModelField].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))
  ) {
    throw new Error("Invalid --model-field value.");
  }

  let publisherOverride: string | undefined;
  let nameOverride: string | undefined;
  if (options.id) {
    const match = VSCODE_ID_RE.exec(options.id.trim());
    if (!match) {
      throw new Error(`Invalid --id "${options.id}". Expected "<publisher>.<name>".`);
    }
    publisherOverride = match[1];
    nameOverride = match[2];
  }

  const entries = parseZip(vsixBytes);
  const pkgEntry = entries.find((entry) => entry.path === "extension/package.json");
  if (!pkgEntry) {
    throw new Error("Invalid VSIX archive: missing extension/package.json");
  }
  const pkg = JSON.parse(Buffer.from(pkgEntry.data).toString("utf8")) as {
    publisher?: string;
    name?: string;
    version?: string;
    engines?: { vscode?: string };
    contributes?: {
      configuration?: {
        properties?: Record<string, { default?: unknown }>;
      };
    };
  };

  let pkgChanged = false;
  if (publisherOverride && pkg.publisher !== publisherOverride) {
    pkg.publisher = publisherOverride;
    pkgChanged = true;
  }
  if (nameOverride && pkg.name !== nameOverride) {
    pkg.name = nameOverride;
    pkgChanged = true;
  }
  let nextVersion: string | undefined;
  if (options.build !== undefined) {
    if (!pkg.version) throw new Error("Invalid VSIX package.json: missing version");
    nextVersion = applyBuildToVersion(pkg.version, options.build);
    pkg.version = nextVersion;
    pkgChanged = true;
  }

  const props = pkg.contributes?.configuration?.properties;
  if (defaultGatewayUrl !== undefined && props?.["devToolkit.commitMessage.baseUrl"]) {
    props["devToolkit.commitMessage.baseUrl"].default = defaultGatewayUrl;
    pkgChanged = true;
  }
  if (defaultModelField !== undefined && props?.["devToolkit.commitMessage.modelField"]) {
    props["devToolkit.commitMessage.modelField"].default = defaultModelField || "id";
    pkgChanged = true;
  }

  if (pkgChanged) {
    pkgEntry.data = new Uint8Array(Buffer.from(`${JSON.stringify(pkg, null, 2)}\n`, "utf8"));
  }

  if (publisherOverride || nameOverride || nextVersion) {
    const xmlEntry = entries.find((entry) => entry.path === "extension.vsixmanifest");
    if (xmlEntry) {
      const updatedXml = patchVsixManifestXml(Buffer.from(xmlEntry.data).toString("utf8"), {
        id: nameOverride,
        publisher: publisherOverride,
        version: nextVersion,
      });
      xmlEntry.data = new Uint8Array(Buffer.from(updatedXml, "utf8"));
    }
  }

  if (updateManifestUrl || defaultZenTaoUrl) {
    const distribution = {
      ...(updateManifestUrl ? { updateManifestUrl } : {}),
      ...(defaultZenTaoUrl ? { defaultZenTaoUrl } : {}),
    };
    upsertZipEntry(
      entries,
      "extension/dist/distribution.json",
      new Uint8Array(Buffer.from(`${JSON.stringify(distribution, null, 2)}\n`, "utf8")),
    );
  }

  if (!pkg.publisher || !pkg.name || !pkg.version || !pkg.engines?.vscode) {
    throw new Error("Invalid VSIX package.json metadata");
  }

  const filename = `${pkg.name}.vsix`;
  const repacked = createZip(entries);
  const manifest = {
    schemaVersion: 1,
    extensionId: `${pkg.publisher}.${pkg.name}`,
    version: pkg.version,
    engines: { vscode: pkg.engines.vscode },
    url: `./${filename}`,
    sha256: sha256Hex(repacked),
  };

  return {
    vsixBytes: repacked,
    filename,
    manifestJson: `${JSON.stringify(manifest, null, 2)}\n`,
  };
}

export function repackOrcaArchiveBytes(
  archiveBytes: Uint8Array,
  options: Pick<RepackOptions, "updateUrl" | "build">,
): {
  archiveBytes: Uint8Array;
  sourceVersion: string;
  orcaVersion: string;
  sha256: string;
  versionedFilename?: string;
  manifest?: DesktopUpdateManifest;
  manifestJson?: string;
} {
  const updateBase = options.updateUrl ? resolveDesktopUpdateBase(options.updateUrl) : undefined;
  const build = options.build;
  if (updateBase && (build === undefined || !Number.isSafeInteger(build) || build <= 0)) {
    throw new Error("--build <positive-integer> is required when --update-url is set for desktop.");
  }
  if (build !== undefined && (!Number.isSafeInteger(build) || build <= 0)) {
    throw new Error(`Invalid --build "${String(build)}". Expected a positive integer.`);
  }

  const entries = parseTarGz(archiveBytes);
  const manifestEntry = entries.find(
    (entry) => entry.type === "file" && entry.path === "orca-plugin.json",
  );
  if (!manifestEntry) {
    throw new Error("Invalid Orca archive: missing orca-plugin.json");
  }

  const parsedManifest = JSON.parse(Buffer.from(manifestEntry.data).toString("utf8")) as {
    version?: string;
  };
  const sourceVersion =
    typeof parsedManifest.version === "string" && parsedManifest.version.trim()
      ? parsedManifest.version.trim()
      : "0.0.0";
  let orcaVersion = sourceVersion;

  if (build !== undefined && typeof parsedManifest.version === "string") {
    orcaVersion = applyBuildToVersion(parsedManifest.version, build);
    parsedManifest.version = orcaVersion;
    manifestEntry.data = new Uint8Array(
      Buffer.from(`${JSON.stringify(parsedManifest, null, 2)}\n`, "utf8"),
    );
  }

  if (updateBase && build !== undefined) {
    upsertTarEntry(
      entries,
      "distribution.json",
      new Uint8Array(Buffer.from(`${JSON.stringify({ updateBase, build }, null, 2)}\n`, "utf8")),
    );
  }

  const repacked = createTarGz(entries);
  const sha256 = sha256Hex(repacked);
  if (!updateBase || build === undefined) {
    return { archiveBytes: repacked, sourceVersion, orcaVersion, sha256 };
  }

  const versionedFilename = `zentao-workbench-orca-build-${build}.tar.gz`;
  const manifest: DesktopUpdateManifest = {
    schemaVersion: 1,
    version: sourceVersion,
    build,
    archive: versionedFilename,
    sha256,
    packages: {
      orca: {
        version: orcaVersion,
        build,
        archive: versionedFilename,
        latestArchive: "zentao-workbench-orca.tar.gz",
        sha256,
      },
    },
  };

  return {
    archiveBytes: repacked,
    sourceVersion,
    orcaVersion,
    sha256,
    versionedFilename,
    manifest,
    manifestJson: `${JSON.stringify(manifest, null, 2)}\n`,
  };
}

export async function runRepack(
  options: RepackOptions,
  loadClientBytes: (
    client: "vscode" | "orca" | "paseo" | "dsh" | "opencode",
  ) => Promise<Uint8Array>,
  log: (line: string) => void = console.log,
): Promise<RepackResult> {
  const uniqueTargets = [...new Set(options.targets)];
  if (uniqueTargets.length === 0) {
    throw new Error("Specify at least one client to repack: vscode, orca, paseo, dsh, opencode.");
  }
  const hasVsCode = uniqueTargets.includes("vscode");
  if (hasVsCode && uniqueTargets.length > 1) {
    throw new Error(
      'Cannot mix "vscode" and desktop clients in one --out directory (their latest.json formats differ). Run two repack commands with separate --out directories.',
    );
  }

  const outDir = resolve(options.out);
  await mkdir(outDir, { recursive: true });
  const written: string[] = [];

  if (hasVsCode) {
    const raw = await loadClientBytes("vscode");
    const result = repackVsixBytes(raw, options);
    const vsixPath = join(outDir, result.filename);
    const manifestPath = join(outDir, "latest.json");
    await writeFile(vsixPath, result.vsixBytes);
    await writeFile(manifestPath, result.manifestJson, "utf8");
    written.push(vsixPath, manifestPath);
    log(`Repacked VS Code extension -> ${vsixPath}`);
    log(`Wrote VS Code update manifest -> ${manifestPath}`);
    return { outDir, written };
  }

  const desktopClients = uniqueTargets as DesktopClientTarget[];

  let orcaResult: ReturnType<typeof repackOrcaArchiveBytes> | undefined;
  const packages: DesktopUpdateManifest["packages"] = {};

  if (desktopClients.includes("orca")) {
    const orcaRaw = await loadClientBytes("orca");
    orcaResult = repackOrcaArchiveBytes(orcaRaw, options);
    const orcaLatest = join(outDir, "zentao-workbench-orca.tar.gz");
    await writeFile(orcaLatest, orcaResult.archiveBytes);
    written.push(orcaLatest);
    if (orcaResult.versionedFilename) {
      const versionedPath = join(outDir, orcaResult.versionedFilename);
      await writeFile(versionedPath, orcaResult.archiveBytes);
      written.push(versionedPath);
      log(`Repacked Orca plugin -> ${versionedPath}`);
    } else {
      log(`Exported Orca plugin -> ${orcaLatest}`);
    }
    if (orcaResult.manifest?.packages.orca) {
      packages.orca = orcaResult.manifest.packages.orca;
    } else {
      packages.orca = {
        version: orcaResult.orcaVersion,
        archive: "zentao-workbench-orca.tar.gz",
        sha256: orcaResult.sha256,
      };
    }
  }

  let fallbackVersion = orcaResult?.sourceVersion;
  for (const client of desktopClients) {
    if (client === "orca") continue;
    const raw = await loadClientBytes(client);
    const filename = `zentao-workbench-${client}.tar.gz`;
    const dest = join(outDir, filename);
    await writeFile(dest, raw);
    written.push(dest);
    log(`Exported ${client} plugin -> ${dest}`);
    const pkgVersion =
      client === "paseo"
        ? (fallbackVersion ?? "0.0.0")
        : (readArchiveVersion(raw, "package.json") ?? fallbackVersion ?? "0.0.0");
    if (!fallbackVersion && pkgVersion !== "0.0.0") fallbackVersion = pkgVersion;
    packages[client] = {
      version: pkgVersion,
      archive: filename,
      sha256: sha256Hex(raw),
    };
  }

  if (orcaResult?.manifest) {
    const unified: DesktopUpdateManifest = {
      ...orcaResult.manifest,
      packages,
    };
    const manifestPath = join(outDir, "latest.json");
    await writeFile(manifestPath, `${JSON.stringify(unified, null, 2)}\n`, "utf8");
    written.push(manifestPath);
    log(`Wrote desktop update manifest -> ${manifestPath}`);
  } else if (options.updateUrl) {
    // Single non-Orca desktop client with --update-url: emit packages-only manifest.
    resolveDesktopUpdateBase(options.updateUrl);
    const manifest: DesktopUpdateManifest = {
      schemaVersion: 1,
      version: fallbackVersion ?? "0.0.0",
      ...(options.build !== undefined ? { build: options.build } : {}),
      packages,
    };
    const manifestPath = join(outDir, "latest.json");
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    written.push(manifestPath);
    log(`Wrote desktop update manifest -> ${manifestPath}`);
  }

  return { outDir, written };
}
