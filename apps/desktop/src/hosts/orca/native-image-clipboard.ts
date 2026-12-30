import { spawn } from "node:child_process";
import { join } from "node:path";

const WINDOWS_COPY = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$stream = New-Object System.IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($stream)
$stream.Position = 0
$image = [System.Drawing.Image]::FromStream($stream)
try { [System.Windows.Forms.Clipboard]::SetImage($image) }
finally { $image.Dispose(); $stream.Dispose() }
`;
const MAC_COPY = `
ObjC.import('AppKit'); ObjC.import('Foundation');
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const image = $.NSImage.alloc.initWithData(data);
if (!image) throw new Error('Invalid image');
const clipboard = $.NSPasteboard.generalPasteboard;
clipboard.clearContents;
clipboard.declareTypesOwner([$.NSPasteboardTypePNG], null);
if (!clipboard.setDataForType(data, $.NSPasteboardTypePNG)) throw new Error('Clipboard write failed');
`;

function run(command: string, args: string[], png: Buffer, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 15_000,
      signal,
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("Image clipboard write failed"));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(png);
  });
}

export async function writeNativeImageClipboard(png: Buffer, signal?: AbortSignal): Promise<void> {
  if (process.platform === "win32") {
    const command = join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    return run(
      command,
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_COPY],
      png,
      signal,
    );
  }
  if (process.platform === "darwin")
    return run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_COPY], png, signal);
  if (process.platform === "linux") {
    if (process.env.WAYLAND_DISPLAY || process.env.WAYLAND_SOCKET) {
      try {
        return await run("wl-copy", ["--type", "image/png"], png, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT" || !process.env.DISPLAY)
          throw error;
      }
    }
    if (process.env.DISPLAY)
      return run("xclip", ["-selection", "clipboard", "-t", "image/png", "-i"], png, signal);
  }
  throw new Error("Image clipboard is unavailable on this platform");
}
