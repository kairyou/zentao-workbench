import { useBrowserPageFind } from "@zentao-workbench/workbench/browser-page-find";
import {
  clipboardImageFiles,
  screenshotAccept,
} from "@zentao-workbench/workbench/browser-screenshots";
import { useEffect, useRef } from "react";
import { Platform, type View } from "react-native";
import { archiveChunks, validateArchive } from "../../../panel/archive-transfer";
import type { ExportArchive } from "../../../panel-protocol";

export function canDownloadArchive(): boolean {
  return Platform.OS === "web" && typeof URL.createObjectURL === "function";
}

export async function prepareArchiveDownload(
  archive: ExportArchive,
  read: (offset: number) => Promise<Uint8Array<ArrayBuffer>>,
  signal: AbortSignal,
) {
  if (!canDownloadArchive()) return;
  validateArchive(archive);
  const { name, missing } = archive;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for await (const { chunk } of archiveChunks(archive, read, signal)) chunks.push(chunk);
  signal.throwIfAborted();
  const blob = new Blob(chunks, { type: "application/zip" });
  return {
    name,
    missing,
    download() {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.hidden = true;
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        // The browser starts the local download asynchronously.
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    },
  };
}

export function useWebPageFind(accent: string, accentForeground: string) {
  const scope = useRef<View>(null);
  const content = useRef<View>(null);
  const toolbar = useRef<View>(null);
  const available = Platform.OS === "web";
  const find = useBrowserPageFind({ scope, content, toolbar, enabled: available });

  useEffect(() => {
    const root = scope.current;
    if (Platform.OS !== "web" || !find.open || !(root instanceof HTMLElement)) return;
    root.style.setProperty("--zentao-find-accent", accent);
    root.style.setProperty("--zentao-find-text", accentForeground);
    const style = document.createElement("style");
    style.textContent = `
      ::highlight(page-find) {
        background-color: color-mix(in srgb, var(--zentao-find-accent) 35%, transparent);
      }
      ::highlight(page-find-active) {
        background-color: var(--zentao-find-accent);
        color: var(--zentao-find-text);
      }
    `;
    document.head.append(style);
    return () => {
      style.remove();
      root.style.removeProperty("--zentao-find-accent");
      root.style.removeProperty("--zentao-find-text");
    };
  }, [find.open, accent, accentForeground]);

  return { ...find, available, scope, content, toolbar };
}

export function listenForScreenshotPaste(target: unknown, onFiles: (files: File[]) => void) {
  if (Platform.OS !== "web" || !(target instanceof HTMLTextAreaElement)) return;

  const paste = (event: ClipboardEvent) => {
    const files = clipboardImageFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    onFiles(files);
  };
  target.addEventListener("paste", paste);
  return () => target.removeEventListener("paste", paste);
}

export function pickScreenshotFiles(onFiles: (files: File[]) => void) {
  if (Platform.OS !== "web") return;

  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = screenshotAccept;
  picker.multiple = true;
  picker.hidden = true;
  const dispose = () => {
    picker.onchange = null;
    picker.oncancel = null;
    picker.remove();
  };
  picker.oncancel = dispose;
  picker.onchange = () => {
    const files = Array.from(picker.files ?? []);
    dispose();
    if (files.length) onFiles(files);
  };
  document.body.append(picker);
  picker.click();
  return dispose;
}
