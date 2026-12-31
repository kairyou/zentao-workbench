import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createTarGz, parseTarGz, type TarEntry } from "./tar.js";
import { createZip, parseZip, type ZipEntry } from "./zip.js";

export type RepackTarget = "all" | "vscode" | "orca" | "desktop";

export interface RepackOptions {
  out: string;
  only?: RepackTarget;
  version?: string;
  baseUrl?: string;
  bundledDir?: string;
  vscodeFeedUrl?: string;
  vscodeFilename?: string;
  vscodeId?: string;
  vscodeVersion?: string;
  defaultZenTaoUrl?: string;
  defaultGatewayUrl?: string;
  defaultModelField?: string;
  orcaUpdateBase?: string;
  build?: number;
}

export interface RepackResult {
  outDir: string;
  written: string[];
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const VSCODE_ID_RE = /^([a-z0-9][a-z0-9-]*)\.([a-z0-9][a-z0-9-]*)$/i;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+\.vsix$/;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validateHttpUrl(
  value: string,
  label: string,
  options: { allowSearch?: boolean; trailingSlash?: boolean } = {},
): string {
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
  if (options.trailingSlash && !url.pathname.endsWith("/")) {
    throw new Error(`Invalid ${label}: URL must end with "/"`);
  }
  return options.trailingSlash ? url.href : trimmed;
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

export function repackVsixBytes(
  vsixBytes: Uint8Array,
  options: Pick<
    RepackOptions,
    | "vscodeFeedUrl"
    | "vscodeFilename"
    | "vscodeId"
    | "vscodeVersion"
    | "defaultZenTaoUrl"
    | "defaultGatewayUrl"
    | "defaultModelField"
  >,
): { vsixBytes: Uint8Array; filename: string; manifestJson: string } {
  const filename = options.vscodeFilename?.trim() || "zentao-workbench.vsix";
  if (!SAFE_FILENAME_RE.test(filename)) {
    throw new Error(`Invalid --vscode-filename "${filename}". Expected a .vsix filename.`);
  }

  const updateManifestUrl = options.vscodeFeedUrl
    ? validateHttpUrl(options.vscodeFeedUrl, "--vscode-feed-url", { allowSearch: true })
    : undefined;
  const defaultZenTaoUrl = options.defaultZenTaoUrl
    ? validateHttpUrl(options.defaultZenTaoUrl, "--default-zentao-url")
    : undefined;
  const defaultGatewayUrl = options.defaultGatewayUrl
    ? validateHttpUrl(options.defaultGatewayUrl, "--default-gateway-url")
    : undefined;
  const defaultModelField = options.defaultModelField?.trim();
  if (
    defaultModelField &&
    (defaultModelField.length > 128 ||
      [...defaultModelField].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))
  ) {
    throw new Error("Invalid --default-model-field value.");
  }

  let publisherOverride: string | undefined;
  let nameOverride: string | undefined;
  if (options.vscodeId) {
    const match = VSCODE_ID_RE.exec(options.vscodeId.trim());
    if (!match) {
      throw new Error(`Invalid --vscode-id "${options.vscodeId}". Expected "<publisher>.<name>".`);
    }
    publisherOverride = match[1];
    nameOverride = match[2];
  }
  if (options.vscodeVersion && !SEMVER_RE.test(options.vscodeVersion.trim())) {
    throw new Error(
      `Invalid --vscode-version "${options.vscodeVersion}". Expected semver e.g. 0.1.42.`,
    );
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
  if (options.vscodeVersion) {
    pkg.version = options.vscodeVersion.trim();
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

  if (publisherOverride || nameOverride || options.vscodeVersion) {
    const xmlEntry = entries.find((entry) => entry.path === "extension.vsixmanifest");
    if (xmlEntry) {
      const updatedXml = patchVsixManifestXml(Buffer.from(xmlEntry.data).toString("utf8"), {
        id: nameOverride,
        publisher: publisherOverride,
        version: options.vscodeVersion?.trim(),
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
  build: number;
  archive: string;
  sha256: string;
  packages: Partial<Record<"orca" | "paseo" | "dsh" | "opencode", DesktopPackageEntry>>;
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

export function repackOrcaArchiveBytes(
  archiveBytes: Uint8Array,
  options: Pick<RepackOptions, "orcaUpdateBase" | "build">,
): {
  archiveBytes: Uint8Array;
  sourceVersion: string;
  orcaVersion: string;
  sha256: string;
  versionedFilename?: string;
  manifest?: DesktopUpdateManifest;
  manifestJson?: string;
} {
  const updateBase = options.orcaUpdateBase
    ? validateHttpUrl(options.orcaUpdateBase, "--orca-update-base", { trailingSlash: true })
    : undefined;
  const build = options.build;
  if (updateBase && (build === undefined || !Number.isSafeInteger(build) || build <= 0)) {
    throw new Error("--build <positive-integer> is required when --orca-update-base is set.");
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

  if (build !== undefined) {
    if (typeof parsedManifest.version === "string" && /\.\d+$/.test(parsedManifest.version)) {
      orcaVersion = parsedManifest.version.replace(/\.\d+$/, `.${build}`);
      parsedManifest.version = orcaVersion;
      manifestEntry.data = new Uint8Array(
        Buffer.from(`${JSON.stringify(parsedManifest, null, 2)}\n`, "utf8"),
      );
    }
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
  const outDir = resolve(options.out);
  const only = options.only ?? "all";
  const written: string[] = [];

  if (only === "all" || only === "vscode") {
    const raw = await loadClientBytes("vscode");
    const result = repackVsixBytes(raw, options);
    const vscodeDir = join(outDir, "vscode");
    await mkdir(vscodeDir, { recursive: true });
    const vsixPath = join(vscodeDir, result.filename);
    const manifestPath = join(vscodeDir, "latest.json");
    await writeFile(vsixPath, result.vsixBytes);
    await writeFile(manifestPath, result.manifestJson, "utf8");
    written.push(vsixPath, manifestPath);
    log(`Repacked VS Code extension -> ${vsixPath}`);
    log(`Wrote VS Code update manifest -> ${manifestPath}`);
  }

  if (only === "orca") {
    const raw = await loadClientBytes("orca");
    const result = repackOrcaArchiveBytes(raw, options);
    const orcaDir = join(outDir, "orca");
    await mkdir(orcaDir, { recursive: true });
    const latestArchive = join(orcaDir, "zentao-workbench-orca.tar.gz");
    await writeFile(latestArchive, result.archiveBytes);
    written.push(latestArchive);
    if (result.versionedFilename && result.manifestJson) {
      const versionedPath = join(orcaDir, result.versionedFilename);
      const manifestPath = join(orcaDir, "latest.json");
      await writeFile(versionedPath, result.archiveBytes);
      await writeFile(manifestPath, result.manifestJson, "utf8");
      written.push(versionedPath, manifestPath);
      log(`Repacked Orca plugin -> ${versionedPath}`);
      log(`Wrote Orca update manifest -> ${manifestPath}`);
    } else {
      log(`Exported Orca plugin -> ${latestArchive}`);
    }
  }

  if (only === "all" || only === "desktop") {
    const desktopDir = join(outDir, "desktop");
    await mkdir(desktopDir, { recursive: true });

    const orcaRaw = await loadClientBytes("orca");
    const orcaResult = repackOrcaArchiveBytes(orcaRaw, options);
    const orcaLatest = join(desktopDir, "zentao-workbench-orca.tar.gz");
    await writeFile(orcaLatest, orcaResult.archiveBytes);
    written.push(orcaLatest);
    if (orcaResult.versionedFilename) {
      const versionedPath = join(desktopDir, orcaResult.versionedFilename);
      await writeFile(versionedPath, orcaResult.archiveBytes);
      written.push(versionedPath);
      log(`Repacked Orca plugin -> ${versionedPath}`);
    } else {
      log(`Exported Orca plugin -> ${orcaLatest}`);
    }

    const packages: DesktopUpdateManifest["packages"] = {
      ...(orcaResult.manifest?.packages ?? {}),
    };
    for (const client of ["paseo", "dsh", "opencode"] as const) {
      const raw = await loadClientBytes(client);
      const filename = `zentao-workbench-${client}.tar.gz`;
      const dest = join(desktopDir, filename);
      await writeFile(dest, raw);
      written.push(dest);
      log(`Exported ${client} plugin -> ${dest}`);
      const pkgVersion =
        client === "paseo"
          ? orcaResult.sourceVersion
          : (readArchiveVersion(raw, "package.json") ?? orcaResult.sourceVersion);
      packages[client] = {
        version: pkgVersion,
        archive: filename,
        sha256: sha256Hex(raw),
      };
    }

    if (orcaResult.manifest) {
      const unified: DesktopUpdateManifest = {
        ...orcaResult.manifest,
        packages,
      };
      const manifestPath = join(desktopDir, "latest.json");
      await writeFile(manifestPath, `${JSON.stringify(unified, null, 2)}\n`, "utf8");
      written.push(manifestPath);
      log(`Wrote desktop update manifest -> ${manifestPath}`);
    }
  }

  return { outDir, written };
}
