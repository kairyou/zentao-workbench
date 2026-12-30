import { copyFile, mkdir } from "node:fs/promises";

const output = new URL("../dist/", import.meta.url);
await mkdir(output, { recursive: true });
await copyFile(
  new URL(import.meta.resolve("@zentao-workbench/workbench/zentao.svg")),
  new URL("zentao.svg", output),
);
