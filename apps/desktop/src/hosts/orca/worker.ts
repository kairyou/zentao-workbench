import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ZenTaoError } from "@zentao-workbench/client";
import { z } from "zod";
import { credentialsSchema } from "../../credentials";
import { localFolderExport } from "../../desktop-export";
import { draftDirectory, snapshotStorage } from "../../desktop-storage";
import { logWorkbench, panelOperation, panelTrace } from "../../logging";
import { PanelArchives } from "../../panel-archives";
import { PanelSession } from "../../panel-session";
import { orcaAgentHandoff } from "./agent-handoff";
import { ORCA_ARCHIVE_CHUNK_HANDLER, ORCA_SAVE_ARCHIVE_LIMIT } from "./archive";
import { type AssignmentHost, orcaAssignmentReminders } from "./assignment-reminders";
import { orcaCommitDirectory } from "./commit-context";
import { OrcaImageClipboard } from "./image-clipboard";
import { IMAGE_CLIPBOARD_HANDLER } from "./image-clipboard-protocol";
import { openWorkbenchPanel } from "./open-workbench";
import { PANEL_REPLY_CHUNK_HANDLER } from "./panel-reply";
import { PendingReplies } from "./pending-replies";
import { createOrcaUpdater } from "./updater";

interface OrcaWorker {
  host: AssignmentHost;
  grantedCapabilities: readonly string[];
  commands: {
    register(
      id: string,
      run: (args: unknown, context: { signal: AbortSignal }) => Promise<void>,
    ): unknown;
  };
  secrets: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
  };
  panels: {
    post(event: string, payload: unknown): void;
    handle(
      name: string,
      run: (
        input: unknown,
        context?: { signal: AbortSignal; panel?: { id: string } },
      ) => Promise<unknown>,
    ): unknown;
  };
}

const CREDENTIALS_KEY = "zentao.connection";
const DISMISSED_UPDATE_KEY = "zentao.update.dismissedBuild";
const savedCredentialsSchema = credentialsSchema.strip();
let reminders: ReturnType<typeof orcaAssignmentReminders> | undefined;
let activeArchives: PanelArchives | undefined;
let activePanel: PanelSession | undefined;
let activeImageClipboard: OrcaImageClipboard | undefined;
let activeReplies: PendingReplies | undefined;

export function deactivate(): Promise<void> | undefined {
  const stopping = reminders?.dispose();
  reminders = undefined;
  activeReplies?.dispose();
  activeReplies = undefined;
  activePanel?.dispose();
  activePanel = undefined;
  activeImageClipboard?.dispose();
  activeImageClipboard = undefined;
  const archives = activeArchives;
  activeArchives = undefined;
  return Promise.all([stopping, archives?.dispose()])
    .then(() => {})
    .catch(() => logWorkbench("error", "[shutdown] cleanup failed"));
}

export default function activate(orca: OrcaWorker): void {
  void deactivate();
  const imageClipboard = new OrcaImageClipboard();
  activeImageClipboard = imageClipboard;
  orca.panels.handle(IMAGE_CLIPBOARD_HANDLER, async (input, context) => {
    await imageClipboard.request(input, context?.panel?.id, context?.signal);
    return { ok: true };
  });
  orca.commands.register("zentao.openWorkbench", (_args, { signal }) => openWorkbenchPanel(signal));
  const storage = orca.grantedCapabilities.includes("storage:own") ? orca.host : undefined;
  const reminderHost = orca.grantedCapabilities.includes("notifications:show")
    ? storage
    : undefined;
  const secrets = orca.grantedCapabilities.includes("secrets:own") ? orca.secrets : undefined;
  const archives = new PanelArchives();
  activeArchives = archives;
  const replies = new PendingReplies();
  activeReplies = replies;
  const panel = new PanelSession({
    commitApiKeys: secrets
      ? {
          persistent: true,
          read: async (baseUrl) =>
            (await secrets.get(
              `zentao.commit.api.${createHash("sha256").update(baseUrl).digest("hex")}`,
            )) || undefined,
          write: (baseUrl, key) =>
            secrets.set(
              `zentao.commit.api.${createHash("sha256").update(baseUrl).digest("hex")}`,
              key ?? "",
            ),
        }
      : undefined,
    credentials: secrets
      ? {
          async read() {
            const saved = await secrets.get(CREDENTIALS_KEY);
            if (!saved) return null;
            let value: unknown;
            try {
              value = JSON.parse(saved);
            } catch {
              throw new ZenTaoError("config_error", "已保存的禅道配置无法读取, 请重新连接");
            }
            const parsed = savedCredentialsSchema.safeParse(value);
            if (!parsed.success)
              throw new ZenTaoError("config_error", "请输入禅道地址, 用户名和密码");
            return parsed.data;
          },
          write: (value) => secrets.set(CREDENTIALS_KEY, value ? JSON.stringify(value) : ""),
        }
      : undefined,
    storage: storage
      ? {
          read: async (key) => (await storage.call("storage.get", { key })).value,
          write: (key, value) => storage.call("storage.set", { key, value }),
        }
      : undefined,
    ...localFolderExport(),
    draftDirectory: draftDirectory("orca"),
    snapshotStorage: snapshotStorage("orca"),
    archives,
    archiveLimitBytes: ORCA_SAVE_ARCHIVE_LIMIT,
    chunkedActions: true,
    repositoryDirectory: orca.grantedCapabilities.includes("workspace:read")
      ? () =>
          orcaCommitDirectory({
            call: orca.host.call.bind(orca.host) as (
              method: string,
              params: object,
            ) => Promise<unknown>,
          })
      : undefined,
    backgroundListRefresh: Boolean(reminderHost),
  });
  const assignments = reminderHost
    ? orcaAssignmentReminders(panel, reminderHost, orca.panels)
    : undefined;
  activePanel = panel;
  const agentHandoff = orca.grantedCapabilities.includes("workspace:read")
    ? orcaAgentHandoff(
        {
          call: (method, input) =>
            (orca.host.call as (method: string, input: object) => Promise<unknown>)(method, input),
        },
        (token) => panel.consumeAgentContent(token),
      )
    : undefined;
  orca.panels.handle("zentao.agent.available", async () =>
    agentHandoff ? agentHandoff.available() : false,
  );
  orca.panels.handle("zentao.agent.list", async () => {
    try {
      return { targets: (await agentHandoff?.list()) ?? [] };
    } catch (error) {
      return { error: error instanceof Error ? error.message : "无法读取 Agent 会话" };
    }
  });
  orca.panels.handle("zentao.agent.current", async (input) => {
    if (typeof input !== "string" || !agentHandoff)
      return { ok: false, reason: "目标会话不可用, 请重新读取会话" };
    const result = await agentHandoff.checkCurrent(input).catch((error) => ({
      ok: false as const,
      reason: error instanceof Error ? error.message : "无法确认当前会话状态",
    }));
    if (!result.ok) logWorkbench("error", `[agent handoff] ${result.reason}`);
    return result;
  });
  orca.panels.handle("zentao.agent.send", async (input) => {
    const parsed = z.object({ target: z.string(), content: z.string() }).safeParse(input);
    if (!parsed.success || !agentHandoff) return { error: "无法发送给 Agent" };
    try {
      await agentHandoff.send(parsed.data.target, parsed.data.content);
      return { sent: true };
    } catch (error) {
      return { error: error instanceof Error ? error.message : "无法发送给 Agent" };
    }
  });
  reminders = assignments;
  const updater = createOrcaUpdater();
  let pluginVersion = "";
  try {
    const manifest = JSON.parse(
      readFileSync(new URL("./orca-plugin.json", import.meta.url), "utf8"),
    ) as { version?: unknown };
    if (typeof manifest.version === "string") pluginVersion = manifest.version;
  } catch {
    // Optional when running outside packaged dist/
  }
  orca.panels.handle("zentao.plugin.meta", async () => ({
    version: pluginVersion,
    updateEnabled: Boolean(updater),
  }));
  if (updater) {
    let dismissedBuild = 0;
    const readDismissedBuild = async () => {
      try {
        const stored = (await storage?.call("storage.get", { key: DISMISSED_UPDATE_KEY }))?.value;
        if (typeof stored === "number" && Number.isSafeInteger(stored)) {
          dismissedBuild = Math.max(dismissedBuild, stored);
        }
      } catch {
        logWorkbench("error", "[orca update] could not read dismissed build");
      }
      return dismissedBuild;
    };
    orca.panels.handle("zentao.update.check", async (input) => {
      const force = Boolean(
        input && typeof input === "object" && "force" in input && input.force === true,
      );
      const [update, dismissedBuild] = await Promise.all([
        updater.check(force),
        readDismissedBuild(),
      ]);
      return { ...update, dismissedBuild };
    });
    orca.panels.handle("zentao.update.dismiss", async (build) => {
      if (typeof build !== "number" || !Number.isSafeInteger(build) || build <= 0) return null;
      dismissedBuild = Math.max(await readDismissedBuild(), dismissedBuild, build);
      try {
        await storage?.call("storage.set", { key: DISMISSED_UPDATE_KEY, value: dismissedBuild });
      } catch {
        logWorkbench("error", "[orca update] could not save dismissed build");
      }
      return null;
    });
    orca.panels.handle("zentao.update.status", () => updater.status());
    orca.panels.handle("zentao.update.install", (input) => updater.install(input));
  }
  orca.panels.handle(ORCA_ARCHIVE_CHUNK_HANDLER, async (input) => {
    if (
      !input ||
      typeof input !== "object" ||
      !("id" in input) ||
      !("offset" in input) ||
      typeof input.id !== "string" ||
      typeof input.offset !== "number"
    )
      throw new Error("Invalid archive request");
    const chunk = await archives.read(input.id, input.offset);
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64");
  });
  orca.panels.handle(PANEL_REPLY_CHUNK_HANDLER, async (input, context) => {
    if (
      !input ||
      typeof input !== "object" ||
      !("transferId" in input) ||
      typeof input.transferId !== "string" ||
      !("offset" in input) ||
      typeof input.offset !== "number"
    )
      throw new Error("Invalid panel reply request");
    return replies.read(input.transferId, input.offset, context?.panel?.id);
  });
  orca.panels.handle("zentao.panel.snapshot", async (_input, context) =>
    replies.encode(await panel.snapshot(), context),
  );
  orca.panels.handle("zentao.panel", async (input, context) => {
    const trace =
      input && typeof input === "object" && "type" in input && "traceId" in input
        ? traceFor(input.type, input.traceId)
        : undefined;
    const events = assignments
      ? await assignments.request(input, trace, context?.signal)
      : await panel.request(input, trace, context?.signal);
    return replies.encode(events, context);
  });
  logWorkbench("info", "[orca worker] panel handler registered");
}

function traceFor(type: unknown, id: unknown) {
  const operation = panelOperation(type);
  if (operation && typeof id === "string" && /^[a-f0-9]{16}$/.test(id))
    return panelTrace(id, operation);
}
