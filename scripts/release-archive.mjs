// Shared by the apps' release scripts: stage built files into a package folder and write
// .zip (Windows) and .tar.gz (Linux) archives of it, without external tools.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";

const mtime = new Date();

/** Files under the stage, as archive paths that start with the package folder. */
export function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const time =
    ((mtime.getHours() << 11) | (mtime.getMinutes() << 5) | (mtime.getSeconds() >> 1)) & 0xffff;
  const date =
    (((mtime.getFullYear() - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate()) &
    0xffff;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const nameBytes = Buffer.from(file.path, "utf8");
    const body = deflateRawSync(file.data);
    const crc = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the mode below applies
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(((0o100000 | file.mode) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function tarGz(files) {
  const blocks = [];
  for (const file of files) {
    const header = Buffer.alloc(512);
    let path = file.path;
    let prefix = "";
    if (Buffer.byteLength(path) > 100) {
      const cut = path.lastIndexOf("/");
      prefix = path.slice(0, cut);
      path = path.slice(cut + 1);
      if (Buffer.byteLength(path) > 100 || Buffer.byteLength(prefix) > 155)
        throw new Error(`Path too long: ${file.path}`);
    }
    const octal = (value, length) => `${value.toString(8).padStart(length - 1, "0")}\0`;
    header.write(path, 0, 100, "utf8");
    header.write(octal(file.mode, 8), 100, "ascii");
    header.write(octal(0, 8), 108, "ascii");
    header.write(octal(0, 8), 116, "ascii");
    header.write(octal(file.data.length, 12), 124, "ascii");
    header.write(octal(Math.floor(mtime.getTime() / 1000), 12), 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write("0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    header.write(prefix, 345, 155, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header, file.data, Buffer.alloc((512 - (file.data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/**
 * Copies `sources` ([from, to] relative to the app, files or folders) into
 * dist/release/<app>-<version>-<commit>/ and writes the requested archives next to it.
 */
export function writeReleasePackage({ appDir, app, sources, formats, flat = false, clean = true }) {
  const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
  let commit = "";
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: appDir,
      encoding: "utf8",
    }).trim();
  } catch {
    // Not a git checkout: the version alone names the package.
  }
  const name = commit ? `${app}-${pkg.version}-${commit}` : `${app}-${pkg.version}`;
  for (const [from] of sources) {
    if (!existsSync(join(appDir, from)))
      throw new Error(`Missing ${from}. Run pnpm -F ${app} release to build first.`);
  }
  const outDir = join(appDir, "dist", "release");
  const stage = join(outDir, name);
  if (clean) rmSync(outDir, { recursive: true, force: true });
  else rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  for (const [from, to] of sources) {
    const source = join(appDir, from);
    mkdirSync(join(stage, to, ".."), { recursive: true });
    if (statSync(source).isDirectory()) cpSync(source, join(stage, to), { recursive: true });
    else copyFileSync(source, join(stage, to));
  }
  const entries = listFiles(stage)
    .sort()
    .map((path) => ({
      path: `${flat ? "" : `${name}/`}${relative(stage, path).split(sep).join("/")}`,
      data: readFileSync(path),
      mode: path.endsWith(".sh") ? 0o755 : 0o644,
    }));
  const written = [];
  if (formats.includes("zip")) {
    writeFileSync(join(outDir, `${name}.zip`), zip(entries));
    written.push(`${name}.zip`);
  }
  if (formats.includes("tar.gz")) {
    writeFileSync(join(outDir, `${name}.tar.gz`), tarGz(entries));
    written.push(`${name}.tar.gz`);
  }
  console.log(`Install package: ${relative(process.cwd(), stage) || stage}`);
  console.log(`  ${written.join("   ")}   (${entries.length} files)`);
  return { name, stage, written };
}
