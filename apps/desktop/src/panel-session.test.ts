import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { NodeZenTaoTransport, ZenTaoError } from "@zentao-workbench/client";
import { type DraftRequest, projectWorkItems } from "@zentao-workbench/protocol";
import * as commitAgent from "@zentao-workbench/workbench/commit-generation";
import * as gitActions from "@zentao-workbench/workbench/commit-git-actions";
import {
  type AssignmentBaselines,
  assignmentIdentityKey,
  loggedZenTaoTransport,
  WorkbenchService,
} from "@zentao-workbench/workbench/service";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASSIGNMENT_INTERVAL_MS } from "./assignment-reminders";
import { DesktopCommitGeneration } from "./commit-generation";
import { sessionCommitApiKeys } from "./commit-secrets";
import * as desktopExport from "./desktop-export";
import * as desktopStorage from "./desktop-storage";
import { apply as applyDsh } from "./hosts/dsh/server";
import { openCodeAssignmentNotifications } from "./hosts/opencode/assignment-notifications";
import openCodePlugin from "./hosts/opencode/gui";
import { openCodePanelTransport } from "./hosts/opencode/panel-host";
import { ORCA_SAVE_ARCHIVE_LIMIT } from "./hosts/orca/archive";
import { ORCA_ASSIGNMENTS_CHANGED } from "./hosts/orca/assignment-events";
import type { AssignmentHost } from "./hosts/orca/assignment-reminders";
import { orcaCommitDirectory } from "./hosts/orca/commit-context";
import * as orcaWorkbench from "./hosts/orca/open-workbench";
import orcaManifest from "./hosts/orca/orca-plugin.json";
import { orcaWorkbenchHost } from "./hosts/orca/panel-host";
import * as orcaUpdateState from "./hosts/orca/update-state";
import activateOrca, { deactivate as deactivateOrca } from "./hosts/orca/worker";
import { archiveChunkRpc, panelRpc as paseoPanelRpc } from "./hosts/paseo/rpc";
import contributePaseo from "./hosts/paseo/server";
import { hostRequestFailure } from "./logging";
import { PanelImageLoader } from "./panel/image-loader";
import { readPanelImageDataUri } from "./panel/image-transfer";
import { nextListRefreshAt } from "./panel/list-refresh";
import {
  ARCHIVE_CHUNK_BYTES,
  IMAGE_CHUNK_BYTES,
  type PanelEvent,
  type PanelRequest,
  requestPanelDraft,
} from "./panel-protocol";
import { PanelSession } from "./panel-session";
import { createPanelStateClient } from "./panel-state";

const task = {
  kind: "task",
  id: 12,
  title: "Test task",
  status: "未开始",
  statusKey: "wait",
  assignee: "Tester",
  dueState: "none",
  terminal: false,
  url: "https://zentao.example.test/task-view-12.html",
  description: "Fixture",
  images: [],
  comments: [],
  availableActions: ["start-task"],
} as const;

function setup(exportRoot?: string, openExportDirectory?: (directory: string) => Promise<void>) {
  vi.spyOn(WorkbenchService.prototype, "connect").mockResolvedValue({
    user: { account: "test", displayName: "Tester" },
    capabilities: { apiVersion: "v1", routes: {} },
  });
  const browse = vi.spyOn(WorkbenchService.prototype, "browseItems").mockResolvedValue([]);
  vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue({
    tasks: [],
    bugs: [],
    updatedAt: new Date().toISOString(),
    live: true,
  });
  vi.spyOn(WorkbenchService.prototype, "detail").mockResolvedValue({
    ...task,
    images: [],
    comments: [],
    availableActions: ["start-task"],
    project: undefined,
  });
  const submit = vi.spyOn(WorkbenchService.prototype, "submitAction").mockResolvedValue(undefined);
  const panel = new PanelSession({
    credentials: {
      read: async () => ({
        baseUrl: "https://zentao.example.test/",
        account: "test",
        password: "fake",
      }),
      write: async () => {},
    },
    exportRoot,
    openExportDirectory,
  });
  return { panel, submit, browse };
}

function orcaPanel(
  read: () => Promise<string | null>,
  host?: AssignmentHost,
  grantedCapabilities = host
    ? ["secrets:own", "notifications:show", "storage:own"]
    : ["secrets:own"],
  saveAs: NonNullable<Parameters<typeof orcaWorkbenchHost>[0]["files"]>["saveAs"] = async () => ({
    status: "saved",
  }),
  post = vi.fn<(event: string, payload: unknown) => void>(),
) {
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  activateOrca({
    host: host ?? { call: vi.fn() },
    grantedCapabilities,
    commands: { register: vi.fn() },
    secrets: { get: read, set: async () => {} },
    panels: {
      post,
      handle: (name, handler) => {
        handlers.set(name, handler);
      },
    },
  });
  return Object.assign(
    orcaWorkbenchHost({
      plugin: { on: () => ({ dispose() {} }) },
      host: {
        async call(_method, { name, input }) {
          const handle = handlers.get(name);
          if (!handle) throw new Error(`Unknown fixture handler: ${name}`);
          if (Buffer.byteLength(JSON.stringify(input)) > 64 * 1024)
            throw new Error("Orca request exceeded 64 KiB");
          const output = await handle(input);
          if (Buffer.byteLength(JSON.stringify(output)) > 1024 * 1024)
            throw new Error("Orca reply exceeded 1 MiB");
          return { output };
        },
      },
      files: { saveAs },
      shell: { openExternal: async () => ({ opened: true }) },
    }),
    { posted: post },
  );
}

const hostCleanups: Array<() => void | Promise<void>> = [];

function paseoPanel(workspace?: (id: string) => Promise<{ workspaceDirectory: string } | null>) {
  type Request = Parameters<typeof paseoPanelRpc.input.parse>[0];
  type Context = {
    paseo: {
      workspaces: { ref(id: string): { refresh: () => ReturnType<NonNullable<typeof workspace>> } };
    };
  };
  let handlePanel: ((message: Request, context: Context) => Promise<PanelEvent[]>) | undefined;
  let handleChunk: ((message: { id: string; offset: number }) => Promise<Uint8Array>) | undefined;
  const notifications = vi.fn(
    async (_notice: Parameters<PluginServerContext["notifications"]["send"]>[0]) => ({
      status: "sent",
      notificationId: "fixture",
    }),
  );
  const dispose = contributePaseo({
    notifications: { send: notifications },
    handle(contract: { name: string }, run: unknown) {
      if (contract.name === paseoPanelRpc.name) handlePanel = run as typeof handlePanel;
      if (contract.name === archiveChunkRpc.name) handleChunk = run as typeof handleChunk;
    },
  } as unknown as PluginServerContext);
  hostCleanups.push(dispose);
  return {
    notifications,
    dispose,
    async request(input: PanelRequest & { workspaceId?: string }) {
      if (!handlePanel) throw new Error("Missing Paseo Panel RPC");
      const result = await handlePanel(
        paseoPanelRpc.input.parse(JSON.parse(JSON.stringify(input))),
        {
          paseo: {
            workspaces: {
              ref: (id) => ({ refresh: () => workspace?.(id) ?? Promise.resolve(null) }),
            },
          },
        },
      );
      const reply = paseoPanelRpc.output.parse(JSON.parse(JSON.stringify(result)));
      expect(reply).toStrictEqual(result);
      return reply;
    },
    async read(id: string, offset: number) {
      if (!handleChunk) throw new Error("Missing Paseo archive RPC");
      return archiveChunkRpc.output.parse(
        await handleChunk(archiveChunkRpc.input.parse({ id, offset })),
      );
    },
  };
}

async function openCodePanel(data = new Map<string, unknown>()) {
  if (!openCodePlugin.main) throw new Error("Missing OpenCode main entry");
  let handle:
    | ((input: { request: unknown; directory?: string }) => Promise<PanelEvent[]>)
    | undefined;
  let dispose: (() => void | Promise<void>) | undefined;
  const notifications = vi.fn();
  await openCodePlugin.main({
    onCleanup(callback: () => void | Promise<void>) {
      dispose = callback;
    },
    storage: {
      store(key: string) {
        return {
          value: data.get(key) ?? null,
          set: (value: unknown) => {
            data.set(key, JSON.parse(JSON.stringify(value)));
          },
        };
      },
    },
    provide(_rpc: unknown, handler: { panel: NonNullable<typeof handle> }) {
      handle = handler.panel;
      return { emit: notifications };
    },
  } as unknown as Parameters<NonNullable<typeof openCodePlugin.main>>[0]);
  if (!handle) throw new Error("Missing OpenCode panel handler");
  const handler = handle;
  hostCleanups.push(() => dispose?.());
  return {
    notifications,
    handle: handler,
    request: (request: PanelRequest, directory?: string) => handler({ request, directory }),
    dispose: () => dispose?.(),
  };
}

const paseoConnection = {
  type: "connection/save",
  profile: {
    baseUrl: "https://zentao.example.test/",
    account: "test",
    dueSoonDays: 3,
    pollIntervalMinutes: 15,
  },
  password: "paseo-fixture-password",
} as const;

function assignmentHost(delivered = true, notificationError = false) {
  const storage = new Map<string, unknown>();
  const show = vi.fn();
  const status = vi.fn();
  const call = async (method: string, params: { key: string; value?: unknown }) => {
    if (method === "storage.get") return { value: storage.get(params.key) ?? null };
    if (method === "storage.set") {
      storage.set(params.key, params.value);
      return { ok: true };
    }
    if (method === "notifications.show") {
      show(params);
      if (notificationError) throw new Error("Fixture notification failure");
      return { delivered };
    }
    if (method === "statusBar.update") {
      status(params);
      return { ok: true };
    }
    throw new Error("Unexpected Orca host method");
  };
  return { host: { call: call as AssignmentHost["call"] }, storage, show, status };
}

function selectedDetail(output: unknown) {
  const state = (output as PanelEvent[]).find((event) => event.type === "state/update")?.state;
  if (!state?.workbench.selected) throw new Error("Missing selected detail");
  return state.workbench.selected;
}

function fixtureImage(size: number): Buffer {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==",
    "base64",
  );
  const iend = png.length - 12;
  const text = Buffer.alloc(size - png.length - 8, 65);
  text.write("tEXtComment\0");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.length - 4);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(text));
  return Buffer.concat([png.subarray(0, iend), length, text, checksum, png.subarray(iend)]);
}

let paseoHome: string;
beforeEach(async () => {
  paseoHome = await mkdtemp(join(tmpdir(), "zentao-paseo-test-"));
  vi.stubEnv("PASEO_HOME", paseoHome);
  const snapshots = new Map<string, unknown>();
  vi.spyOn(desktopStorage, "snapshotStorage").mockReturnValue({
    read: async (key) => snapshots.get(key) ?? null,
    write: async (key, value) => {
      snapshots.set(key, value);
    },
  });
});

afterEach(async () => {
  for (const dispose of hostCleanups.splice(0)) await dispose();
  await deactivateOrca();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(paseoHome, { recursive: true, force: true });
});

describe("desktop shared workbench protocol", () => {
  it("persists one handoff override, validates before saving and resets to the current built-in prompt", async () => {
    const { panel } = setup();
    panel.dispose();
    const data = new Map<string, unknown>();
    const first = await openCodePanel(data);
    const type = "desktop/agent-template";
    const template = "Review {{reference}} in {{workspace}}: {{title}} ({{url}})";
    expect(await first.request({ type, template })).toMatchObject([
      { settings: { agentTemplate: template, persistent: true } },
    ]);
    for (const invalid of ["{{unknown}}", "字".repeat(11000)]) {
      expect(await first.request({ type, template: invalid })).toMatchObject([
        { error: expect.any(String) },
      ]);
    }
    const next = await openCodePanel(data);
    expect(await next.request({ type })).toMatchObject([{ settings: { agentTemplate: template } }]);
    await next.request(paseoConnection);
    const item = { kind: "task", id: 12 } as const;
    const [copy] = await next.request({ type: "workbench/copy-agent", ...item }, "/one");
    const [prepared] = await next.request({ type: "desktop/prepare-agent", ...item }, "/one");
    if (copy?.type !== "desktop/copy" || prepared?.type !== "desktop/agent-content")
      throw new Error("Missing template handoff");
    expect(copy.text).toBe(prepared.text);
    expect(copy.text).toContain(`Review task#12 in /one: Test task (${task.url})`);
    expect(copy.text).toContain("不要自动关闭");
    expect(copy.text).toContain("Fixture");
    expect(await next.request({ type: "desktop/prepare-agent", ...item }, "/two")).toMatchObject([
      { text: expect.stringContaining("in /two:") },
    ]);
    expect(await next.request({ type: "workbench/copy-summary", ...item })).toMatchObject([
      { text: expect.not.stringContaining("Review task#12") },
    ]);
    await next.request({ type, template: "" });
    expect(await next.request({ type: "workbench/copy-agent", ...item })).toMatchObject([
      { text: expect.stringContaining("先核实问题是否成立") },
    ]);
  });

  it("keeps the previous template when the preference store refuses an update", async () => {
    const panel = new PanelSession({
      storage: {
        read: async () => "Saved {{reference}}",
        write: async () => {
          throw new Error("private storage error");
        },
      },
    });
    try {
      const type = "desktop/agent-template";
      expect(await panel.request({ type, template: "New" })).toEqual([
        { type: "desktop/agent-template-result", error: "保存交接模板失败" },
      ]);
      expect(await panel.request({ type })).toMatchObject([
        { settings: { agentTemplate: "Saved {{reference}}" } },
      ]);
    } finally {
      panel.dispose();
    }
  });

  it("keeps session-only templates explicit and handles unavailable workspace context", async () => {
    const { panel } = setup();
    try {
      const saved = await panel.request({
        type: "desktop/agent-template",
        template: "Read {{workspace}}",
      });
      expect(saved).toMatchObject([{ settings: { persistent: false } }]);
      await panel.request({ type: "webview/ready" });
      expect(
        await panel.request({ type: "workbench/copy-agent", kind: "task", id: 12 }),
      ).toMatchObject([{ text: expect.stringContaining("Read 用户指定的项目") }]);
    } finally {
      panel.dispose();
    }
  });

  it("reuses full copy content for Agent delivery and consumes tokens only once for the signed-in account", async () => {
    const { panel, submit } = setup();
    try {
      await panel.request({ type: "webview/ready" });
      const copied = await panel.request({ type: "workbench/copy-agent", kind: "task", id: 12 });
      const prepared = await panel.request({ type: "desktop/prepare-agent", kind: "task", id: 12 });
      const copy = copied.find((event) => event.type === "desktop/copy");
      const content = prepared.find((event) => event.type === "desktop/agent-content");
      if (content?.type !== "desktop/agent-content" || copy?.type !== "desktop/copy")
        throw new Error("Missing handoff");
      expect(content.text).toBe(copy.text);
      expect(content.text).toContain("task#12");
      expect(content.text).toContain("Fixture");
      expect(panel.consumeAgentContent(content.token).text).toBe(content.text);
      expect(() => panel.consumeAgentContent(content.token)).toThrow("失效");
      const [next] = await panel.request({ type: "desktop/prepare-agent", kind: "task", id: 12 });
      if (next?.type !== "desktop/agent-content") throw new Error("Missing token");
      await panel.request({ type: "connection/sign-out" });
      expect(() => panel.consumeAgentContent(next.token)).toThrow("失效");
      expect(submit).not.toHaveBeenCalled();
    } finally {
      panel.dispose();
    }
  });

  it("expires prepared delivery tokens without resubmitting any work item", async () => {
    const { panel, submit } = setup();
    try {
      await panel.request({ type: "webview/ready" });
      const [content] = await panel.request({
        type: "desktop/prepare-agent",
        kind: "task",
        id: 12,
      });
      if (content?.type !== "desktop/agent-content") throw new Error("Missing content");
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
      expect(() => panel.consumeAgentContent(content.token)).toThrow("失效");
      expect(submit).not.toHaveBeenCalled();
    } finally {
      panel.dispose();
    }
  });
  it.each(["Orca", "Paseo"])(
    "restores text and a large screenshot after restarting %s",
    async (host) => {
      const { submit } = setup();
      vi.mocked(WorkbenchService.prototype.detail).mockResolvedValue({
        ...task,
        description: "",
        images: [],
        comments: [],
        availableActions: ["comment"],
      });
      const root = await mkdtemp(join(tmpdir(), "zentao-draft-restart-"));
      vi.stubEnv("PASEO_HOME", root);
      vi.spyOn(desktopStorage, "draftDirectory").mockReturnValue(root);
      const { baseUrl, account } = paseoConnection.profile;
      const start = async () => {
        if (host === "Orca") {
          const panel = orcaPanel(async () =>
            JSON.stringify({ baseUrl, account, password: "fixture" }),
          );
          await panel.request({ type: "webview/ready" });
          return { request: panel.request.bind(panel), dispose: deactivateOrca };
        }
        const panel = paseoPanel();
        await panel.request(paseoConnection);
        return panel;
      };
      const message = {
        type: "workbench/draft",
        scope: { baseUrl, account, kind: "task", id: task.id },
        requestId: "draft-test",
      } as const;
      const save: DraftRequest = {
        ...message,
        operation: "save",
        draft: {
          draftId: "1".repeat(32),
          action: "comment",
          values: { comment: "Unsent reply", resolution: "fixed" },
          images: [
            { dataUrl: `data:image/png;base64,${Buffer.alloc(900_000).toString("base64")}` },
          ],
          content: [{ type: "image", imageIndex: 0 }],
        },
      };
      let panel: Awaited<ReturnType<typeof start>> | undefined;
      try {
        panel = await start();
        expect(await requestPanelDraft(panel.request, save)).not.toHaveProperty("error");
        await panel.dispose();
        panel = await start();
        expect(
          await requestPanelDraft(panel.request, { ...message, operation: "read" }),
        ).toMatchObject({
          draft: save.draft,
        });
        await panel.request({ type: "workbench/select-item", kind: "task", id: task.id });
        const write = {
          type: "workbench/submit-action",
          payload: {
            kind: "task",
            id: task.id,
            action: "comment",
            draftId: save.draft.draftId,
            comment: "Unsent reply",
          },
        } as const;
        submit.mockRejectedValueOnce(new Error("Write failed"));
        await panel.request(write);
        expect(
          await requestPanelDraft(panel.request, { ...message, operation: "read" }),
        ).toHaveProperty("draft");
        await panel.request(write);
        expect(submit).toHaveBeenCalledTimes(2);
        expect(
          await requestPanelDraft(panel.request, { ...message, operation: "read" }),
        ).not.toHaveProperty("draft");
      } finally {
        await panel?.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it("cleans stale Agent images at startup and while no panel is open", async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), "zentao-image-maintenance-"));
    const expired = join(root, "expired.png");
    const current = join(root, "current.png");
    const hour = 60 * 60_000;
    let panel: PanelSession | undefined;
    try {
      await Promise.all(
        (
          [
            [expired, 25],
            [current, 23.5],
          ] as const
        ).map(async ([path, age]) => {
          const lastUsed = new Date(Date.now() - age * hour);
          await writeFile(path, "fixture");
          await utimes(path, lastUsed, lastUsed);
        }),
      );
      panel = new PanelSession({ agentImageCacheDirectory: root });
      await vi.waitFor(async () => expect(await readdir(root)).toEqual(["current.png"]));
      await vi.advanceTimersByTimeAsync(hour);
      await vi.waitFor(async () => expect(await readdir(root)).toEqual([]));
    } finally {
      panel?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shares Orca update checks across panels and remembers dismissals across worker restarts", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("__ORCA_UPDATE__", { base: "https://updates.example.test/", build: 258 });
    vi.spyOn(orcaUpdateState, "readUpdateStatus").mockResolvedValue(null);
    const { host } = assignmentHost();
    let build = 259;
    const fetch = vi.fn(async (_url: URL) =>
      Response.json({
        schemaVersion: 1,
        build,
        archive: `zentao-workbench-orca-build-${build}.tar.gz`,
        sha256: "0".repeat(64),
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const start = () => {
      const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
      activateOrca({
        host,
        grantedCapabilities: ["storage:own"],
        commands: { register: vi.fn() },
        secrets: { get: async () => null, set: async () => {} },
        panels: { post: vi.fn(), handle: (name, handler) => handlers.set(name, handler) },
      });
      return (action: string, input?: unknown) => {
        const handle = handlers.get(`zentao.update.${action}`);
        if (!handle) throw new Error(`Missing Orca update handler: ${action}`);
        return handle(input);
      };
    };
    const first = start();
    const fresh = { build: 259, dismissedBuild: 0, retryAfterMs: 30 * 60_000 };
    expect(await Promise.all([first("check"), first("check")])).toEqual([fresh, fresh]);
    expect(fetch).toHaveBeenCalledTimes(1);
    await first("dismiss", 259);
    const reopened = start();
    expect(await reopened("check")).toEqual({ ...fresh, dismissedBuild: 259 });
    build = 260;
    vi.advanceTimersByTime(30 * 60_000 - 10_000);
    expect(await reopened("check")).toEqual({
      ...fresh,
      dismissedBuild: 259,
      retryAfterMs: 10_000,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(10_000);
    expect(await reopened("check")).toEqual({ ...fresh, build: 260, dismissedBuild: 259 });
    build = 261;
    expect(await reopened("install", { build: 260 })).toMatchObject({
      state: "failed",
      reason: "release_changed",
    });
    expect(await reopened("check")).toEqual({ ...fresh, build: 261, dismissedBuild: 259 });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls.every(([url]) => url.pathname === "/latest.json")).toBe(true);

    vi.advanceTimersByTime(30 * 60_000);
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await reopened("check")).toEqual({
      build: null,
      failed: true,
      dismissedBuild: 259,
      retryAfterMs: 60_000,
    });
    expect(await reopened("check")).toEqual({
      build: null,
      failed: true,
      dismissedBuild: 259,
      retryAfterMs: 60_000,
    });
    expect(fetch).toHaveBeenCalledTimes(5);
    vi.advanceTimersByTime(60_000);
    expect(await reopened("check")).toEqual({ ...fresh, build: 261, dismissedBuild: 259 });
    expect(fetch).toHaveBeenCalledTimes(6);
    build = 262;
    expect(await reopened("check", { force: true })).toEqual({
      ...fresh,
      build: 262,
      dismissedBuild: 259,
    });
    expect(fetch).toHaveBeenCalledTimes(7);
  });
  it("serves Paseo project browsing and requires a one-use confirmation for task changes", async () => {
    const { submit } = setup();
    vi.mocked(WorkbenchService.prototype.detail).mockResolvedValue({
      ...task,
      images: [],
      comments: [],
      availableActions: ["start-task", "comment"],
    });
    vi.spyOn(WorkbenchService.prototype, "browsePrograms").mockResolvedValue([
      { id: 5, name: "Program" },
    ]);
    vi.spyOn(WorkbenchService.prototype, "browseProjects").mockResolvedValue([
      { id: 6, name: "Project", status: "doing", multiple: false },
    ]);
    const loadProjectTasks = vi
      .spyOn(WorkbenchService.prototype, "projectTasks")
      .mockResolvedValue([task]);
    const { request } = paseoPanel();

    await request({ type: "webview/ready" });
    const connected = await request(paseoConnection);
    expect(JSON.stringify(connected)).not.toContain("paseo-fixture-password");
    await request({ type: "workbench/select-view", mode: "project" });
    await request({ type: "workbench/select-programs", ids: [5] });
    const scoped = await request({ type: "workbench/select-projects", ids: [6] });
    const project = scoped.find((event) => event.type === "state/update")?.state.workbench
      .projectBrowse;
    if (!project) throw new Error("Missing Paseo project scope");
    expect(projectWorkItems(project)).toMatchObject([{ id: 12, projectId: 6 }]);
    expect(loadProjectTasks).toHaveBeenCalledWith(6);

    const filtered = await request({
      type: "workbench/project-filters",
      kind: "task",
      filters: { ...project.filters, search: "missing" },
    });
    const filteredProject = filtered.find((event) => event.type === "state/update")?.state.workbench
      .projectBrowse;
    if (!filteredProject) throw new Error("Missing filtered Paseo project");
    expect(projectWorkItems(filteredProject)).toEqual([]);

    await request({ type: "workbench/select-item", kind: "task", id: 12 });
    const start = {
      type: "workbench/submit-action",
      payload: { kind: "task", id: 12, action: "start-task", left: 0 },
    } as const;
    const confirm = async () => {
      const event = (await request(start)).find((item) => item.type === "desktop/confirmation");
      if (!event) throw new Error("Missing Paseo confirmation");
      return event;
    };
    const cancelled = await confirm();
    await request({ type: "desktop/confirm", token: cancelled.token, accepted: false });
    expect(submit).not.toHaveBeenCalled();
    const accepted = await confirm();
    expect(accepted.message).toContain("剩余工时为 0");
    const reply = { type: "desktop/confirm", token: accepted.token, accepted: true } as const;
    await request(reply);
    await request(reply);
    expect(submit.mock.calls.map(([payload]) => payload)).toMatchObject([
      { kind: "task", id: 12, action: "start-task", left: 0 },
    ]);

    const images = [{ dataUrl: `data:image/png;base64,${fixtureImage(512).toString("base64")}` }];
    const comment = { kind: "task", id: 12, action: "comment", images } as const;
    const posted = await request({
      type: "workbench/submit-action",
      payload: comment,
    });
    expect(posted).toContainEqual(
      expect.objectContaining({ type: "notification", level: "success" }),
    );
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining(comment), expect.any(Function));
  });

  it("routes the Orca status item command to its workbench panel opener", async () => {
    const openPanel = vi.spyOn(orcaWorkbench, "openWorkbenchPanel").mockResolvedValue();
    const register = vi.fn<Parameters<typeof activateOrca>[0]["commands"]["register"]>();
    activateOrca({
      host: { call: vi.fn() },
      grantedCapabilities: [],
      commands: { register },
      secrets: { get: async () => null, set: async () => {} },
      panels: { post: vi.fn(), handle: vi.fn() },
    });

    const item = orcaManifest.contributes.statusBarItems.find(({ id }) => id === "assignments");
    const command = register.mock.calls.find(([id]) => id === item?.command)?.[1];
    if (!command) throw new Error("Missing Orca status item command");
    const { signal } = new AbortController();
    await command(undefined, { signal });
    expect(openPanel).toHaveBeenCalledWith(signal);
  });

  it("submits multi-image Orca drafts within the host limit and waits for confirmation", async () => {
    const { submit } = setup();
    vi.mocked(WorkbenchService.prototype.detail).mockResolvedValue({
      ...task,
      images: [],
      comments: [],
      availableActions: ["finish-task"],
    });
    const orca = orcaPanel(async () =>
      JSON.stringify({
        baseUrl: "https://zentao.example.test/",
        account: "test",
        password: "fake",
      }),
    );
    await orca.request({ type: "webview/ready" });
    await orca.request({ type: "workbench/select-item", kind: "task", id: 12 });

    const comment = "中文备注".repeat(6000);
    const images = [128 * 1024, 96 * 1024].map((size) => ({
      dataUrl: `data:image/png;base64,${fixtureImage(size).toString("base64")}`,
    }));
    const request = async () => {
      const reply = (await orca.request({
        type: "workbench/submit-action",
        payload: { kind: "task", id: 12, action: "finish-task", comment, images },
      })) as PanelEvent[];
      const confirmation = reply.find((event) => event.type === "desktop/confirmation");
      if (!confirmation) throw new Error("Missing Orca confirmation");
      return confirmation;
    };
    const cancelled = await request();
    await orca.request({ type: "desktop/confirm", token: cancelled.token, accepted: false });
    expect(submit).not.toHaveBeenCalled();

    const accepted = await request();
    expect(submit).not.toHaveBeenCalled();
    await orca.request({ type: "desktop/confirm", token: accepted.token, accepted: true });
    expect(submit).toHaveBeenCalledTimes(1);
    const payload = submit.mock.calls[0]?.[0];
    expect(payload?.comment === comment).toBe(true);
    expect(
      payload?.images?.map((image, index) => image.dataUrl === images[index]?.dataUrl),
    ).toEqual([true, true]);
  });

  it("rejects incomplete and stale Orca action transfers without submitting a work item", async () => {
    const { submit } = setup();
    const orca = orcaPanel(async () =>
      JSON.stringify({
        baseUrl: "https://zentao.example.test/",
        account: "test",
        password: "fake",
      }),
    );
    await orca.request({ type: "webview/ready" });
    await orca.request({ type: "workbench/select-item", kind: "task", id: 12 });
    const id = "a".repeat(32);
    const payload = Buffer.from(
      JSON.stringify({ kind: "task", id: 12, action: "start-task", left: 2 }),
    );
    const put = (offset: number, bytes: Buffer) =>
      orca.request({ type: "desktop/stage-action", id, offset, data: bytes.toString("base64") });
    const finish = () =>
      orca.request({ type: "desktop/submit-staged-action", id, bytes: payload.length });
    const error = expect.objectContaining({ type: "notification", level: "error" });
    expect(await put(3, payload.subarray(3))).toEqual([error]);
    expect(await put(0, payload.subarray(0, 3))).toEqual([]);
    expect(await finish()).toContainEqual(error);

    expect(await put(0, payload)).toEqual([]);
    await orca.request({ type: "workbench/clear-selection" });
    await orca.request({ type: "workbench/select-item", kind: "task", id: 12 });
    expect(await finish()).toContainEqual(error);
    expect(submit).not.toHaveBeenCalled();
  });

  it("reports the available host capabilities when a panel connects", async () => {
    const { panel } = setup();
    expect(await panel.request({ type: "webview/ready" })).toMatchObject([
      {
        type: "state/update",
        capabilities: { canExport: false, backgroundListRefresh: false },
      },
    ]);

    const readSecrets = vi.fn();
    const unapproved = orcaPanel(readSecrets, undefined, []);
    expect(await unapproved.request({ type: "webview/ready" })).toMatchObject([
      {
        type: "state/update",
        capabilities: {
          canExport: true,
          persistentCredentials: false,
          backgroundListRefresh: false,
        },
        state: { connection: { status: "unconfigured" } },
      },
    ]);
    expect(readSecrets).not.toHaveBeenCalled();
  });

  it("schedules a visible list refresh from its last successful load and checks stale data on reopening", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    const openedAt = Date.now();
    const updatedAt = openedAt + 5_000;
    const { panel, browse } = setup();
    browse.mockImplementationOnce(async () => {
      vi.setSystemTime(updatedAt);
      return [];
    });
    await panel.request({ type: "webview/ready" });
    const configured = await panel.request({ type: "settings/list-refresh", minutes: 2 });
    const state = configured.find((event) => event.type === "state/update")?.state;
    if (!state) throw new Error("Missing workbench state");

    expect(nextListRefreshAt(state)).toBe(updatedAt + 120_000);
    vi.setSystemTime(openedAt + 120_000);
    await panel.request({ type: "desktop/refresh-visible" });
    expect(browse).toHaveBeenCalledTimes(1);
    vi.setSystemTime(nextListRefreshAt(state));
    await panel.request({ type: "desktop/refresh-visible" });
    expect(browse).toHaveBeenLastCalledWith("task", undefined, { full: false, allHistory: false });

    const disabled = await panel.request({ type: "settings/list-refresh", minutes: 0 });
    const disabledState = disabled.find((event) => event.type === "state/update")?.state;
    if (!disabledState) throw new Error("Missing workbench state");
    expect(nextListRefreshAt(disabledState)).toBe(Infinity);
    vi.setSystemTime(Date.now() + 121_000);
    await panel.request({ type: "desktop/refresh-visible" });
    expect(browse).toHaveBeenCalledTimes(2);
    await panel.request({ type: "webview/ready" });
    expect(browse).toHaveBeenCalledTimes(3);
    expect(browse).toHaveBeenLastCalledWith("task", undefined, { full: true, allHistory: false });
  });

  it("reuses a fresh personal list across view switches and only refreshes assignment once stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { panel, browse } = setup();
    vi.spyOn(WorkbenchService.prototype, "browsePrograms").mockResolvedValue([]);
    browse.mockResolvedValue([task]);
    await panel.request({ type: "webview/ready" });
    expect(browse).toHaveBeenCalledTimes(1);

    await panel.request({ type: "workbench/select-view", mode: "project" });
    const personal = { type: "workbench/select-view", mode: "personal" } as const;
    expect(await panel.request(personal)).toContainEqual(
      expect.objectContaining({
        type: "state/update",
        state: expect.objectContaining({
          workbench: expect.objectContaining({
            viewMode: "personal",
            browse: expect.objectContaining({
              task: expect.objectContaining({ items: [task] }),
            }),
          }),
        }),
      }),
    );
    expect(browse).toHaveBeenCalledTimes(1);

    await panel.request({ type: "workbench/select-view", mode: "project" });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await panel.request(personal);
    expect(browse).toHaveBeenCalledTimes(2);
    expect(browse).toHaveBeenLastCalledWith("task", undefined, { full: false, allHistory: false });
  });

  it("notifies Orca about new personal assignments and keeps its baseline across worker restarts", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(WorkbenchService.prototype, "connect").mockResolvedValue({
      user: { account: "test", displayName: "Tester" },
      capabilities: { apiVersion: "v1", routes: {} },
    });
    vi.spyOn(WorkbenchService.prototype, "browseItems").mockResolvedValue([]);
    vi.useFakeTimers();
    const existing = { ...task, assigneeAccount: "test" };
    const assigned = { ...existing, id: 13 };
    const bug = { ...assigned, kind: "bug" as const };
    const snapshot = {
      tasks: [existing],
      bugs: [],
      updatedAt: new Date().toISOString(),
      live: true,
    };
    const readAssignments = vi
      .spyOn(WorkbenchService.prototype, "refresh")
      .mockResolvedValue(snapshot);
    const { host, storage, show, status } = assignmentHost();
    const identity = {
      baseUrl: "https://zentao.example.test/",
      account: "test",
    };
    const read = async () => JSON.stringify({ ...identity, password: "fake" });
    orcaPanel(read, host);
    await vi.advanceTimersByTimeAsync(0);
    expect([...storage.values()]).toEqual([
      { version: 1, identities: { [assignmentIdentityKey(identity)]: ["task:12"] } },
    ] satisfies AssignmentBaselines[]);
    expect(show).not.toHaveBeenCalled();

    readAssignments.mockRejectedValueOnce(new Error("List download failed"));
    await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
    expect(show).not.toHaveBeenCalled();

    readAssignments.mockResolvedValue({
      ...snapshot,
      tasks: [existing, assigned, { ...assigned, id: 14, assigneeAccount: "other" }],
      bugs: [bug, bug, { ...bug, id: 15, terminal: true }],
    });
    await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
    expect(show).toHaveBeenCalledExactlyOnceWith({
      title: "禅道有新分配",
      body: "1 个任务, 1 个 Bug",
    });
    expect(status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        visible: true,
        text: "禅道 3 · 新 2",
        tooltip: "新分配: 1 个任务, 1 个 Bug. 待处理: 2 个任务, 1 个 Bug. 点击打开禅道工作台.",
      }),
    );

    readAssignments.mockResolvedValue({
      ...snapshot,
      bugs: [bug, { ...bug, id: 16 }],
    });
    await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
    expect(status).toHaveBeenLastCalledWith(
      expect.objectContaining({
        visible: true,
        text: "禅道 3 · 新 2",
        tooltip: "新分配: 2 个 Bug. 待处理: 1 个任务, 2 个 Bug. 点击打开禅道工作台.",
      }),
    );
    expect(show).toHaveBeenCalledTimes(2);

    const restored = orcaPanel(read, host);
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledTimes(2);
    const restoredEvents = await restored.request({ type: "webview/ready" });
    expect(restoredEvents).toContainEqual({
      type: "notification",
      level: "info",
      message: "禅道新分配给你: 2 个 Bug",
      assignmentToken: expect.any(String),
    });
    const token = (restoredEvents as PanelEvent[]).find(
      (event) => event.type === "notification",
    )?.assignmentToken;
    if (!token) throw new Error("Missing assignment notice receipt");
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ text: "禅道 3 · 新 2" }));
    await restored.request({ type: "desktop/ack-assignments", token });
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ text: "禅道 3" }));
    await restored.request({ type: "connection/sign-out" });
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false }));
  });

  it.each(["Paseo", "OpenCode"])(
    "checks both assignment kinds with a closed %s panel and keeps restart and account boundaries",
    async (host) => {
      setup();
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.useFakeTimers();
      const initial = { tasks: [], bugs: [], updatedAt: new Date().toISOString(), live: true };
      const refresh = vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue(initial);
      const data = new Map<string, unknown>();
      const start = () => (host === "Paseo" ? Promise.resolve(paseoPanel()) : openCodePanel(data));
      const panel = await start();
      await panel.request(paseoConnection);
      await panel.request({ type: "desktop/panel-foreground" });
      await vi.advanceTimersByTimeAsync(0);
      await panel.request({ type: "workbench/select-kind", kind: "bug" });
      await panel.request({ type: "settings/list-refresh", minutes: 0 });
      expect(panel.notifications).not.toHaveBeenCalled();

      const assigned = { ...task, assigneeAccount: "test" };
      refresh.mockResolvedValue({ ...initial, tasks: [assigned] });
      await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
      await panel.request({ type: "desktop/panel-foreground" });
      expect(panel.notifications).toHaveBeenCalledTimes(1);
      const notification =
        host === "Paseo"
          ? panel.notifications.mock.calls[0]?.[0]
          : panel.notifications.mock.calls[0]?.[1];
      expect(notification).toMatchObject({ title: "禅道有新分配", body: "任务 #12: Test task" });
      const target =
        host === "Paseo" ? JSON.parse(notification.open.params.assignment) : notification.target;
      expect(target).toEqual({
        identity: assignmentIdentityKey(paseoConnection.profile),
        kind: "task",
        id: 12,
      });
      expect(JSON.stringify(notification)).not.toContain(paseoConnection.password);
      if (host === "Paseo")
        expect(notification.open).toMatchObject({ type: "screen", screenId: "zentao" });
      expect(
        selectedDetail(await panel.request({ type: "desktop/open-assignment", target })).id,
      ).toBe(12);
      await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
      await panel.request({ type: "desktop/panel-foreground" });
      expect(panel.notifications).toHaveBeenCalledTimes(1);

      const unread = await panel.request({ type: "desktop/panel-foreground" });
      const notice = unread.find((event) => event.type === "notification");
      if (!notice?.assignmentToken) throw new Error("Missing durable assignment notice");
      await panel.request({ type: "desktop/ack-assignments", token: notice.assignmentToken });
      await panel.dispose();
      const restarted = await start();
      await restarted.request(paseoConnection);
      await restarted.request({ type: "desktop/panel-foreground" });
      await vi.advanceTimersByTimeAsync(0);
      expect(restarted.notifications).not.toHaveBeenCalled();

      // A failed read must not reset the baseline and turn existing assignments into new ones.
      refresh.mockRejectedValueOnce(new Error("fixture failure"));
      await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
      await restarted.request({ type: "desktop/panel-foreground" });
      expect(restarted.notifications).not.toHaveBeenCalled();
      refresh.mockResolvedValue({
        ...initial,
        tasks: [assigned],
        bugs: [{ ...assigned, kind: "bug" }],
      });
      await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
      await restarted.request({ type: "desktop/panel-foreground" });
      expect(restarted.notifications).toHaveBeenCalledTimes(1);
      await restarted.request({ type: "connection/sign-out" });
      const detail = vi.mocked(WorkbenchService.prototype.detail);
      detail.mockClear();
      expect(await restarted.request({ type: "desktop/open-assignment", target })).toContainEqual(
        expect.objectContaining({
          type: "notification",
          message: expect.stringContaining("账号已变化"),
        }),
      );
      expect(detail).not.toHaveBeenCalled();
      const reads = refresh.mock.calls.length;
      await restarted.dispose();
      await vi.advanceTimersByTimeAsync(2 * ASSIGNMENT_INTERVAL_MS);
      expect(refresh).toHaveBeenCalledTimes(reads);
    },
  );

  it.each([true, false])(
    "opens OpenCode assignment details from a toast with a mounted session: %s",
    async (mounted) => {
      let receive:
        | ((notice: import("./panel-protocol").AssignmentNotification) => void)
        | undefined;
      const release = vi.fn();
      const show = vi.fn();
      const attention = vi.fn(async () => ({ notification: false, sound: false }));
      const target = { identity: "a".repeat(64), kind: "bug" as const, id: 21 };
      const request = vi.fn(async () => []);
      const layout = vi.fn();
      const focusTab = vi.fn();
      let available = true;
      const session = { tab: "agent-tab", directory: "/workspace", server: { builtin: true } };
      const context = {
        id: "zentao-workbench",
        sessions: {
          current: () => (mounted && available ? session : undefined),
          list: () => (available ? [session] : []),
        },
        tabs: { focus: focusTab },
        main: () => ({
          panel: request,
          on: (_name: string, handler: typeof receive) => {
            receive = handler;
            return release;
          },
        }),
        toast: { show },
        attention: { notify: attention },
        layout: { open: layout },
      } as unknown as Parameters<typeof openCodePanelTransport>[0];
      const transport = openCodePanelTransport(context);
      const changed = vi.fn();
      const unsubscribe = transport.onDidChange?.(changed);
      const dispose = openCodeAssignmentNotifications(context, (value) =>
        transport.openAssignment(value),
      );
      if (!receive) throw new Error("Missing OpenCode host subscription");
      receive({ id: "assignment-event-1", title: "禅道有新分配", body: "Bug #21", target });
      expect(attention).toHaveBeenCalledWith({
        id: "assignment-event-1",
        title: "禅道有新分配",
        message: "Bug #21",
      });
      const action = show.mock.calls[0]?.[0].actions[0];
      action.run();
      await vi.waitFor(() =>
        expect(layout).toHaveBeenCalledWith("zentao-workbench:workbench", session),
      );
      expect(request).toHaveBeenCalledWith({
        request: { type: "desktop/open-assignment", target },
        directory: mounted ? "/workspace" : undefined,
      });
      if (mounted) expect(focusTab).not.toHaveBeenCalled();
      else expect(focusTab).toHaveBeenCalledWith("agent-tab");
      expect(changed).toHaveBeenCalledOnce();
      unsubscribe?.();
      dispose();
      expect(release).toHaveBeenCalledOnce();
      available = false;
      request.mockClear();
      await transport.openAssignment(target);
      expect(request).not.toHaveBeenCalled();
      expect(show).toHaveBeenLastCalledWith({ title: "请先打开一个工作区, 再查看禅道分配" });
    },
  );

  it("checks assignments every minute with the Orca sidebar closed and list refresh disabled", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    const { browse } = setup();
    const bug = { ...task, kind: "bug" as const, assigneeAccount: "test" };
    const snapshot = { tasks: [], bugs: [], updatedAt: new Date().toISOString(), live: true };
    const refresh = vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue(snapshot);
    const { host, show, status } = assignmentHost(false);
    const read = async () =>
      JSON.stringify({
        baseUrl: "https://zentao.example.test/",
        account: "test",
        password: "fake",
      });
    const panel = orcaPanel(read, host);
    await vi.advanceTimersByTimeAsync(0);
    await panel.request({ type: "settings/list-refresh", minutes: 0 });
    const listReads = browse.mock.calls.length;
    refresh.mockResolvedValue({ ...snapshot, bugs: [bug] });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(browse).toHaveBeenCalledTimes(listReads);
    expect(show).toHaveBeenCalledExactlyOnceWith({
      title: "禅道有新分配",
      body: "Bug #12: Test task",
    });
    expect(panel.posted).toHaveBeenCalledExactlyOnceWith(ORCA_ASSIGNMENTS_CHANGED, {});
    expect(status).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "禅道 1 · 新 1", tone: "accent" }),
    );

    const notice = {
      type: "notification",
      level: "info",
      message: "禅道新分配给你: 1 个 Bug",
      assignmentToken: expect.any(String),
    };
    const opened = await panel.request({ type: "webview/ready" });
    expect(opened).toContainEqual(notice);
    expect(await panel.request({ type: "webview/ready" })).toContainEqual(notice);
    const token = (opened as PanelEvent[]).find(
      (event) => event.type === "notification",
    )?.assignmentToken;
    if (!token) throw new Error("Missing assignment notice receipt");
    await panel.request({ type: "desktop/ack-assignments", token });
    expect(await panel.request({ type: "webview/ready" })).not.toContainEqual(notice);
    expect(show).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await panel.request({ type: "workbench/refresh" });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenLastCalledWith(true, expect.any(Number));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refresh).toHaveBeenCalledTimes(4);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("checks fresh assignments on Orca panel focus without reloading the current list", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    const { browse } = setup();
    const bug = { ...task, kind: "bug" as const, assigneeAccount: "test" };
    const snapshot = { tasks: [], bugs: [], updatedAt: new Date().toISOString(), live: true };
    const refresh = vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue(snapshot);
    const { host, show } = assignmentHost(false);
    const panel = orcaPanel(
      async () =>
        JSON.stringify({
          baseUrl: "https://zentao.example.test/",
          account: "test",
          password: "fake",
        }),
      host,
    );
    await vi.advanceTimersByTimeAsync(0);
    await panel.request({ type: "webview/ready" });
    const listReads = browse.mock.calls.length;
    const foreground = { type: "desktop/panel-foreground" } as const;

    refresh.mockResolvedValue({ ...snapshot, bugs: [bug] });
    expect(await panel.request(foreground)).toEqual([]);
    expect(refresh).toHaveBeenCalledTimes(1);

    // A foreground event can be processed before a timer after the machine wakes.
    vi.setSystemTime(Date.now() + ASSIGNMENT_INTERVAL_MS);
    const foregroundEvents = await panel.request(foreground);
    expect(foregroundEvents).toMatchObject([
      { type: "notification", level: "info", message: "禅道新分配给你: 1 个 Bug" },
    ]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenLastCalledWith(true, undefined);
    expect(show).toHaveBeenCalledTimes(1);
    const token = (foregroundEvents as PanelEvent[]).find(
      (event) => event.type === "notification",
    )?.assignmentToken;
    if (!token) throw new Error("Missing assignment notice receipt");
    await panel.request({ type: "desktop/ack-assignments", token });
    expect(await panel.request(foreground)).toEqual([]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(browse).toHaveBeenCalledTimes(listReads);
  });

  it("detects Tasks while viewing Bugs and keeps unseen assignments until a matching display receipt", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    setup();
    const snapshot = { tasks: [], bugs: [], updatedAt: new Date().toISOString(), live: true };
    const refresh = vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue(snapshot);
    const { host, show, status, storage } = assignmentHost(false);
    const panel = orcaPanel(
      async () =>
        JSON.stringify({
          baseUrl: "https://zentao.example.test/",
          account: "test",
          password: "fixture",
        }),
      host,
    );
    await vi.advanceTimersByTimeAsync(0);
    await panel.request({ type: "webview/ready" });
    await panel.request({ type: "workbench/select-kind", kind: "bug" });
    const assigned = { ...task, assigneeAccount: "test" };
    refresh.mockResolvedValue({ ...snapshot, tasks: [assigned] });
    await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
    expect(show).toHaveBeenLastCalledWith({ title: "禅道有新分配", body: "任务 #12: Test task" });
    const pending = (await panel.request({ type: "webview/ready" })) as PanelEvent[];
    const first = pending.find((event) => event.type === "notification");
    expect(first?.message).toBe("禅道新分配给你: 1 个任务");
    if (!first?.assignmentToken) throw new Error("Missing assignment notice receipt");
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ text: "禅道 1 · 新 1" }));
    refresh.mockResolvedValue({ ...snapshot, tasks: [assigned, { ...assigned, id: 13 }] });
    await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
    await panel.request({ type: "desktop/ack-assignments", token: first.assignmentToken });
    expect(status).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "禅道 2 · 新 2", tone: "accent" }),
    );
    const events = (await panel.request({ type: "desktop/panel-foreground" })) as PanelEvent[];
    const current = events.find((event) => event.type === "notification");
    expect(current?.message).toBe("禅道新分配给你: 2 个任务");
    if (!current?.assignmentToken) throw new Error("Missing assignment notice receipt");
    expect(current.assignmentToken).not.toBe(first.assignmentToken);
    await panel.request({ type: "desktop/ack-assignments", token: current.assignmentToken });
    expect(status).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "禅道 2", tone: "neutral" }),
    );
    expect(
      [...storage.values()].find((value) =>
        Boolean(value && typeof value === "object" && "identities" in value),
      ),
    ).not.toHaveProperty("unseen");
    expect(await panel.request({ type: "desktop/panel-foreground" })).toEqual([]);
  });

  it.each(["panel", "system"])(
    "keeps Orca unread highlighting and the other delivery when %s notification fails",
    async (failure) => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.useFakeTimers();
      setup();
      const snapshot = { tasks: [], bugs: [], updatedAt: new Date().toISOString(), live: true };
      const refresh = vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue(snapshot);
      const { host, show, status } = assignmentHost(false, failure === "system");
      const post = vi.fn<(event: string, payload: unknown) => void>(() => {
        if (failure === "panel") throw new Error("Fixture panel failure");
      });
      const read = async () =>
        JSON.stringify({
          baseUrl: "https://zentao.example.test/",
          account: "test",
          password: "fixture",
        });
      const panel = orcaPanel(read, host, undefined, undefined, post);
      await vi.advanceTimersByTimeAsync(0);
      expect(post).not.toHaveBeenCalled();
      refresh.mockResolvedValue({ ...snapshot, tasks: [{ ...task, assigneeAccount: "test" }] });
      await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
      expect(post).toHaveBeenCalledExactlyOnceWith(ORCA_ASSIGNMENTS_CHANGED, {});
      expect(show).toHaveBeenCalledOnce();
      expect(status).toHaveBeenLastCalledWith(
        expect.objectContaining({ tone: "accent", text: "禅道 1 · 新 1" }),
      );
      await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
      expect(post).toHaveBeenCalledOnce();
      expect(show).toHaveBeenCalledOnce();
      const restarted = orcaPanel(read, host);
      await vi.advanceTimersByTimeAsync(0);
      expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ tone: "accent" }));
      const events = (await restarted.request({
        type: "desktop/panel-foreground",
      })) as PanelEvent[];
      const notice = events.find((event) => event.type === "notification");
      if (!notice?.assignmentToken) throw new Error("Missing unread receipt");
      await restarted.request({ type: "desktop/ack-assignments", token: notice.assignmentToken });
      expect(status).toHaveBeenLastCalledWith(
        expect.objectContaining({ tone: "neutral", text: "禅道 1" }),
      );
      await restarted.request({ type: "webview/ready" });
      await restarted.request({ type: "connection/sign-out" });
      await vi.advanceTimersByTimeAsync(0);
      expect(status).toHaveBeenLastCalledWith(
        expect.objectContaining({ visible: false, tone: "neutral" }),
      );
      expect(show).toHaveBeenCalledOnce();
      expect(panel.posted).toHaveBeenCalledOnce();
    },
  );

  it("refreshes a closed Orca sidebar at the configured interval and uses its latest list on reopen", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    const { browse } = setup();
    const reminders = vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue({
      tasks: [],
      bugs: [],
      updatedAt: new Date().toISOString(),
      live: true,
    });
    const { host } = assignmentHost();
    const read = async () =>
      JSON.stringify({
        baseUrl: "https://zentao.example.test/",
        account: "test",
        password: "fake",
      });
    const panel = orcaPanel(read, host);
    await vi.advanceTimersByTimeAsync(0);
    expect(browse).toHaveBeenCalledTimes(1);

    await panel.request({ type: "settings/list-refresh", minutes: 2 });
    browse.mockResolvedValue([{ ...task, id: 13, title: "New task while closed" }]);
    await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
    expect(reminders).toHaveBeenCalledTimes(2);
    expect(browse).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
    expect(browse).toHaveBeenCalledTimes(2);
    expect(browse).toHaveBeenLastCalledWith("task", undefined, { full: false, allHistory: false });
    await panel.request({ type: "settings/list-refresh", minutes: 5 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(browse).toHaveBeenCalledTimes(2);
    expect(await panel.request({ type: "webview/ready" })).toMatchObject([
      { type: "state/update", state: { workbench: { browse: { task: { items: [{ id: 13 }] } } } } },
    ]);
    expect(browse).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(reminders).toHaveBeenCalledTimes(5);

    await panel.request({ type: "settings/list-refresh", minutes: 0 });
    orcaPanel(read, host);
    await vi.advanceTimersByTimeAsync(ASSIGNMENT_INTERVAL_MS);
    expect(browse).toHaveBeenCalledTimes(2);
    expect(reminders).toHaveBeenCalledTimes(7);
  });

  it("restores the profile and returns a JSON-compatible VSCode detail snapshot", async () => {
    const { panel } = setup();
    const ready = await panel.request({ type: "webview/ready" });
    expect(ready).toMatchObject([
      { type: "state/update", state: { connection: { status: "ready" } } },
    ]);
    expect(JSON.stringify(ready)).not.toContain("fake");

    const events = await panel.request({
      type: "workbench/open-id",
      kind: "task",
      id: 12,
      requestId: 1,
    });
    expect(events[0]).toStrictEqual({ type: "workbench/open-id-result", requestId: 1 });
    expect(events[1]).toMatchObject({
      type: "state/update",
      state: { workbench: { selected: { id: 12 } } },
    });
    expect(events).toStrictEqual(JSON.parse(JSON.stringify(events)));
  });

  it("remembers project scope and personal list choices across Orca worker restarts per account", async () => {
    setup();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue({
      tasks: [],
      bugs: [],
      updatedAt: new Date().toISOString(),
    });
    vi.spyOn(WorkbenchService.prototype, "browsePrograms").mockResolvedValue([
      { id: 5, name: "Program" },
    ]);
    vi.spyOn(WorkbenchService.prototype, "browseProjects").mockResolvedValue([
      { id: 6, name: "Project", status: "doing" },
    ]);
    vi.spyOn(WorkbenchService.prototype, "projectExecutions").mockResolvedValue([
      { id: 7, projectId: 6, name: "Execution", status: "done" },
    ]);
    vi.spyOn(WorkbenchService.prototype, "projectTasks").mockResolvedValue([]);
    const scopeItems = vi
      .spyOn(WorkbenchService.prototype, "projectScopeItems")
      .mockResolvedValue([]);
    const { host, storage } = assignmentHost();
    const readFor = (account: string) => async () =>
      JSON.stringify({ baseUrl: "https://zentao.example.test/", account, password: "fixture" });
    const read = readFor("test");
    const panel = orcaPanel(read, host);
    await panel.request({ type: "webview/ready" });
    await panel.request({ type: "workbench/select-kind", kind: "bug" });
    await panel.request({ type: "workbench/select-statuses", statuses: ["resolved"] });
    await panel.request({ type: "workbench/select-view", mode: "project" });
    await panel.request({ type: "workbench/select-projects", ids: [6] });
    await panel.request({ type: "workbench/execution-statuses", statuses: ["done"] });
    await panel.request({ type: "workbench/select-scopes", ids: [7] });
    await panel.request({ type: "workbench/project-kind", kind: "story" });
    expect(JSON.stringify([...storage.values()])).not.toContain("fixture");

    const other = orcaPanel(readFor("another-account"), host);
    expect(await other.request({ type: "webview/ready" })).toMatchObject([
      { type: "state/update", state: { workbench: { activeKind: "task" } } },
    ]);
    scopeItems.mockClear();
    const restarted = orcaPanel(read, host);
    expect(await restarted.request({ type: "webview/ready" })).toMatchObject([
      {
        type: "state/update",
        state: {
          workbench: {
            viewMode: "project",
            projectBrowse: {
              programIds: [5],
              projectIds: [6],
              scopeIds: [7],
              executionStatuses: ["done"],
              kind: "story",
              storiesLoaded: true,
            },
          },
        },
      },
    ]);
    expect(scopeItems).toHaveBeenCalledWith("story", expect.objectContaining({ id: 7 }));
    expect(
      await restarted.request({ type: "workbench/select-view", mode: "personal" }),
    ).toMatchObject([
      {
        type: "state/update",
        state: {
          workbench: {
            activeKind: "bug",
            browse: { bug: { loaded: true, statuses: ["resolved"] } },
          },
        },
      },
    ]);
  });

  it.each(["DSH", "DataElement Desktop", "OpenCode Desktop", "Paseo"])(
    "restores browsing preferences after a %s restart and keeps visible refresh",
    async (host) => {
      const { browse } = setup();
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.useFakeTimers();
      vi.spyOn(WorkbenchService.prototype, "browsePrograms").mockResolvedValue([
        { id: 5, name: "Program" },
      ]);
      vi.spyOn(WorkbenchService.prototype, "browseProjects").mockResolvedValue([
        { id: 6, name: "Project", status: "doing", multiple: false },
      ]);
      vi.spyOn(WorkbenchService.prototype, "projectTasks").mockResolvedValue([]);
      const profileDir =
        host === "OpenCode Desktop"
          ? undefined
          : await mkdtemp(join(tmpdir(), "zentao-dsh-profile-"));
      const profileName = "desktop-fixture";
      vi.stubEnv("DSH_DESKTOP_PROFILE", host === "DataElement Desktop" ? profileName : undefined);
      const dispose: Array<() => Promise<void>> = [];
      const data = new Map<string, unknown>();
      const start = async () => {
        if (host === "Paseo") {
          if (!profileDir) throw new Error("Missing Paseo profile fixture");
          vi.stubEnv("PASEO_HOME", profileDir);
          const panel = paseoPanel();
          dispose.push(panel.dispose);
          return panel.request;
        }
        if (profileDir) {
          const ctx = new Context();
          ctx.provide("profileContext", { dir: profileDir, name: profileName });
          ctx.provide("typert", { register: () => () => {} });
          const fiber = ctx.plugin(applyDsh);
          dispose.push(fiber.dispose);
          await fiber;
          const service: { panel(input: PanelRequest): Promise<PanelEvent[]> } =
            ctx.get("zentaoWorkbench");
          return service.panel.bind(service);
        }
        const panel = await openCodePanel(data);
        dispose.push(async () => panel.dispose());
        return panel.request;
      };
      const connect: PanelRequest = {
        type: "connection/save",
        profile: {
          baseUrl: "https://zentao.example.test/",
          account: "test",
          dueSoonDays: 3,
          pollIntervalMinutes: 15,
        },
        password: "fixture-password",
      };
      try {
        const first = await start();
        expect(await first({ type: "webview/ready" })).toMatchObject([
          { type: "state/update", capabilities: { canExport: host !== "DSH" } },
        ]);
        await first(connect);
        await first({ type: "settings/list-refresh", minutes: 10 });
        await first({ type: "workbench/select-kind", kind: "bug" });
        await first({ type: "workbench/select-statuses", statuses: ["resolved"] });
        await first({ type: "workbench/select-view", mode: "project" });
        await first({ type: "workbench/select-projects", ids: [6] });

        for (const stop of dispose.splice(0)) await stop();
        const restarted = await start();
        expect(await restarted({ type: "webview/ready" })).toMatchObject([
          { type: "state/update", state: { connection: { status: "unconfigured" } } },
        ]);
        expect(await restarted(connect)).toMatchObject([
          {
            type: "state/update",
            state: {
              listRefreshMinutes: 10,
              workbench: {
                viewMode: "project",
                projectBrowse: { programIds: [5], projectIds: [6], tasksLoaded: true },
              },
            },
          },
        ]);
        expect(await restarted({ type: "workbench/select-view", mode: "personal" })).toMatchObject([
          {
            type: "state/update",
            state: {
              workbench: { activeKind: "bug", browse: { bug: { statuses: ["resolved"] } } },
            },
          },
        ]);

        browse.mockClear();
        vi.setSystemTime(Date.now() + 121_000);
        await restarted({ type: "webview/ready" });
        const background = host === "Paseo" || host === "OpenCode Desktop";
        if (background) {
          expect(browse).not.toHaveBeenCalled();
          vi.setSystemTime(Date.now() + 10 * 60_000);
          await restarted({ type: "desktop/refresh-visible" });
        }
        expect(browse).toHaveBeenCalledExactlyOnceWith("bug", undefined, {
          full: !background,
          allHistory: false,
        });
        if (profileDir) {
          const directory = join(
            profileDir,
            "zentao-workbench",
            ...(host === "Paseo" ? ["preferences"] : []),
          );
          const files = await readdir(directory);
          expect(files).toHaveLength(host === "Paseo" ? 3 : 2);
          expect(files.every((file) => file.endsWith(".json"))).toBe(true);
          const saved = await Promise.all(
            files.map((file) => readFile(join(directory, file), "utf8")),
          );
          expect(saved.join("\n")).not.toContain(connect.password);
        } else {
          expect(JSON.stringify([...data.values()])).not.toContain(connect.password);
        }
      } finally {
        try {
          for (const stop of dispose) await stop();
        } finally {
          if (profileDir) await rm(profileDir, { recursive: true, force: true });
        }
      }
    },
  );

  it("exports equivalent folders and desktop ZIPs with original images and missing image counts", async () => {
    const root = await mkdtemp(join(tmpdir(), "zentao-detail-export-"));
    const openDirectory = vi.fn(async (_directory: string) => {});
    const { panel, browse } = setup(root, openDirectory);
    const paseo = paseoPanel();
    const saveAs = vi
      .fn<NonNullable<Parameters<typeof orcaWorkbenchHost>[0]["files"]>["saveAs"]>()
      .mockResolvedValue({ status: "saved" });
    const orca = orcaPanel(
      async () =>
        JSON.stringify({
          baseUrl: paseoConnection.profile.baseUrl,
          account: paseoConnection.profile.account,
          password: paseoConnection.password,
        }),
      undefined,
      undefined,
      saveAs,
    );
    let orcaArchiveId: string | undefined;
    browse.mockResolvedValue([task]);
    const detail = vi.mocked(WorkbenchService.prototype.detail);
    const screenshot = { imageId: "fixture-image", alt: "Screenshot" };
    const missing = { imageId: "missing-image", alt: "Interrupted image" };
    const bytes = Buffer.alloc(5 * 1024 * 1024 + 3, 42);
    detail.mockResolvedValue({
      ...task,
      snapshotAt: "2026-12-02T00:00:00Z",
      images: [screenshot, missing],
      descriptionBlocks: [
        { type: "text", content: "Fixture detail" },
        { type: "image", image: screenshot },
      ],
      comments: [
        {
          id: "1",
          actor: "Tester",
          content: "Fixture comment",
          blocks: [
            { type: "text", content: "Fixture comment" },
            { type: "image", image: screenshot },
            { type: "image", image: missing },
          ],
        },
      ],
      availableActions: [],
    });
    const load = vi
      .spyOn(WorkbenchService.prototype, "loadDetailImage")
      .mockImplementation(async (_detail, imageId) => ({
        mime: "image/png",
        stream: {
          async *[Symbol.asyncIterator]() {
            yield bytes.subarray(0, 256 * 1024);
            if (imageId === missing.imageId)
              throw new ZenTaoError("network_error", "Interrupted fixture");
            for (let offset = 256 * 1024; offset < bytes.length; offset += 256 * 1024)
              yield bytes.subarray(offset, offset + 256 * 1024);
          },
        },
      }));
    try {
      await panel.request({ type: "webview/ready" });
      const item = { kind: "task", id: task.id } as const;
      const directory = join(root, "task-12");
      expect(await panel.request({ type: "workbench/export-item", ...item })).toEqual([
        { type: "desktop/export", directory, name: "task-12", missing: 1, canOpenDirectory: true },
      ]);
      const markdown = await readFile(join(directory, "README.md"), "utf8");
      expect(markdown).toContain("# Task #12: Test task");
      expect(markdown).toContain("Fixture detail");
      expect(markdown).toContain("Fixture comment");
      expect(markdown.match(/attachments\/image-001\.png/g)).toHaveLength(2);
      expect(markdown).toContain("未包含的图片: 1");
      expect(markdown).not.toContain(root);
      expect(await readdir(join(directory, "attachments"))).toEqual(["image-001.png"]);
      expect((await readFile(join(directory, "attachments", "image-001.png"))).equals(bytes)).toBe(
        true,
      );
      expect(load.mock.calls.map(([, imageId]) => imageId)).toEqual([
        screenshot.imageId,
        missing.imageId,
      ]);
      expect(await panel.request({ type: "workbench/export-detail" })).toEqual([]);
      await panel.request({ type: "workbench/select-item", ...item });
      detail.mockClear();
      expect(await panel.request({ type: "workbench/export-detail" })).toEqual([
        {
          type: "desktop/export",
          directory: `${directory}-2`,
          name: "task-12-2",
          missing: 1,
          canOpenDirectory: true,
        },
      ]);
      expect(detail).not.toHaveBeenCalled();
      expect(await readFile(join(directory, "README.md"), "utf8")).toBe(markdown);
      const open = (name: string) => panel.request({ type: "desktop/open-export-directory", name });
      expect(await open("task-12-2")).toEqual([
        { type: "desktop/export-directory-opened", name: "task-12-2" },
      ]);
      expect(openDirectory).toHaveBeenCalledExactlyOnceWith(`${directory}-2`);
      await open(directory);
      await open("../task-12");
      await symlink(directory, join(root, "task-13"), "junction");
      expect(await open("task-13")).toMatchObject([{ type: "notification", level: "error" }]);
      expect(await open("task-14")).toMatchObject([{ type: "notification", level: "error" }]);
      expect(openDirectory).toHaveBeenCalledTimes(1);

      expect(await paseo.request({ type: "webview/ready" })).toContainEqual(
        expect.objectContaining({ capabilities: expect.objectContaining({ canExport: true }) }),
      );
      await paseo.request(paseoConnection);
      await paseo.request({ type: "workbench/select-item", ...item });
      const [archive] = await paseo.request({ type: "workbench/export-detail" });
      expect(archive).toMatchObject({
        type: "desktop/export-archive",
        name: "task-12.zip",
        missing: 1,
      });
      if (archive?.type !== "desktop/export-archive") throw new Error("Missing archive");
      expect(archive).not.toHaveProperty("directory");
      const chunks = [];
      for (let offset = 0; offset < archive.bytes; offset += ARCHIVE_CHUNK_BYTES) {
        const chunk = await paseo.read(archive.id, offset);
        expect(chunk.byteLength).toBe(Math.min(ARCHIVE_CHUNK_BYTES, archive.bytes - offset));
        chunks.push(chunk);
      }
      const files = unzipSync(Buffer.concat(chunks, archive.bytes));
      expect(Object.keys(files).sort()).toEqual([
        "task-12/README.md",
        "task-12/attachments/image-001.png",
      ]);
      expect(strFromU8(files["task-12/README.md"] ?? new Uint8Array())).toBe(markdown);
      expect(bytes.equals(files["task-12/attachments/image-001.png"] ?? new Uint8Array())).toBe(
        true,
      );
      await paseo.request({ type: "desktop/release-export", id: archive.id });
      await expect(paseo.read(archive.id, 0)).rejects.toThrow(
        "Archive transfer no longer available",
      );

      await orca.request({ type: "webview/ready" });
      const [orcaArchive] = (await orca.request({
        type: "workbench/export-item",
        ...item,
      })) as PanelEvent[];
      if (orcaArchive?.type !== "desktop/export-archive") throw new Error("Missing Orca archive");
      orcaArchiveId = orcaArchive.id;
      expect(orcaArchive).toMatchObject({ name: "task-12.zip", missing: 1 });
      const signal = new AbortController().signal;
      const save = await orca.prepareArchive?.(orcaArchive, signal);
      expect(saveAs).not.toHaveBeenCalled();
      await orca.request({ type: "desktop/release-export", id: orcaArchive.id });
      expect(await save?.()).toBe(true);
      const [saved] = saveAs.mock.calls[0] ?? [];
      expect(saved).toMatchObject({ suggestedName: "task-12.zip", mimeType: "application/zip" });
      if (!saved) throw new Error("Missing Save As payload");
      const orcaFiles = unzipSync(new Uint8Array(saved.data));
      expect(Object.keys(orcaFiles).sort()).toEqual(Object.keys(files).sort());
      expect(strFromU8(orcaFiles["task-12/README.md"] ?? new Uint8Array())).toBe(markdown);
      expect(bytes.equals(orcaFiles["task-12/attachments/image-001.png"] ?? new Uint8Array())).toBe(
        true,
      );
      await expect(orca.prepareArchive?.(orcaArchive, signal)).rejects.toThrow(
        "Archive transfer no longer available",
      );
    } finally {
      if (orcaArchiveId) await orca.request({ type: "desktop/release-export", id: orcaArchiveId });
      await paseo.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reassembles a large Orca state and reuses unchanged lists on later requests", async () => {
    const { browse } = setup();
    const items = Array.from({ length: 2000 }, (_, index) => ({
      ...task,
      id: index + 1,
      title: `${"中文标题".repeat(48)} ${index}`,
    }));
    browse.mockResolvedValue(items);
    const orca = orcaPanel(async () =>
      JSON.stringify({
        baseUrl: "https://zentao.example.test",
        account: "test",
        password: "fake",
      }),
    );
    const revisions = vi.fn(orca.request);
    const request = createPanelStateClient(revisions);
    const ready = (await request({ type: "webview/ready" })) as PanelEvent[];
    const original = ready.find((event) => event.type === "state/update")?.state.workbench.browse
      ?.task?.items;
    expect(original).toEqual(items);
    const refresh = (await request({ type: "settings/list-refresh", minutes: 2 })) as PanelEvent[];
    expect(
      refresh.find((event) => event.type === "state/update")?.state.workbench.browse?.task?.items,
    ).toBe(original);
    expect(browse).toHaveBeenCalledTimes(1);
  });

  it("exports an Orca ZIP over 64 MiB as a numbered folder without downloading its image twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "zentao-oversize-export-"));
    const { browse } = setup();
    browse.mockResolvedValue([task]);
    const image = { imageId: "large-fixture-image", alt: "Screenshot" };
    vi.mocked(WorkbenchService.prototype.detail).mockResolvedValue({
      ...task,
      images: [image],
      descriptionBlocks: [{ type: "image", image }],
      comments: [],
      availableActions: [],
    });
    const chunk = Buffer.alloc(256 * 1024, 42);
    const load = vi.spyOn(WorkbenchService.prototype, "loadDetailImage").mockResolvedValue({
      mime: "image/png",
      stream: {
        async *[Symbol.asyncIterator]() {
          // ZIP headers and README bring the archive over the cap even with a 64 MiB image.
          for (let offset = 0; offset < ORCA_SAVE_ARCHIVE_LIMIT; offset += chunk.length)
            yield chunk;
        },
      },
    });
    const openExportDirectory = vi.fn(async (_path: string) => {});
    vi.spyOn(desktopExport, "localFolderExport").mockReturnValue({
      exportRoot: root,
      agentImageCacheDirectory: join(root, "image-cache"),
      openExportDirectory,
    });
    const panel = orcaPanel(async () =>
      JSON.stringify({
        baseUrl: "https://zentao.example.test/",
        account: "test",
        password: "fake",
      }),
    );
    try {
      const existing = join(root, "task-12");
      await mkdir(existing);
      await writeFile(join(existing, "README.md"), "Previous export", "utf8");
      await panel.request({ type: "webview/ready" });
      const name = "task-12-2";
      const directory = join(root, name);
      expect(await panel.request({ type: "workbench/export-item", kind: "task", id: 12 })).toEqual([
        {
          type: "desktop/export",
          name,
          directory,
          missing: 0,
          canOpenDirectory: true,
          archiveTooLarge: true,
        },
      ]);
      expect(load).toHaveBeenCalledOnce();
      expect(await readFile(join(existing, "README.md"), "utf8")).toBe("Previous export");
      expect(await readFile(join(directory, "README.md"), "utf8")).toContain(
        "attachments/image-001.png",
      );
      expect((await stat(join(directory, "attachments", "image-001.png"))).size).toBe(
        ORCA_SAVE_ARCHIVE_LIMIT,
      );
      expect(await readdir(root)).toEqual(["task-12", name]);
      await panel.request({ type: "desktop/open-export-directory", name });
      expect(openExportDirectory).toHaveBeenCalledExactlyOnceWith(directory);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("correlates Orca initialization and detail stages and omits response content and image URLs", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(WorkbenchService.prototype, "browseItems").mockResolvedValue([]);
    vi.spyOn(NodeZenTaoTransport.prototype, "request").mockImplementation(async ({ url }) => {
      const pathname = url.pathname;
      if (pathname.endsWith("/tokens")) {
        return { status: 200, headers: {}, body: '{"token":"secret-token"}' };
      }
      if (pathname.endsWith("/user")) {
        return { status: 200, headers: {}, body: '{"id":7,"account":"secret-account"}' };
      }
      if (pathname.endsWith("/bugs/12")) {
        return { status: 200, headers: {}, body: "secret-upstream-response" };
      }
      if (pathname.endsWith("/bugs/13")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            id: 13,
            title: "secret-title",
            status: "active",
            steps: '<img src="api.php/v1/bugs/14?token=secret-image-token">',
          }),
        };
      }
      return { status: 404, headers: {}, body: "{}" };
    });
    vi.spyOn(NodeZenTaoTransport.prototype, "requestStream").mockResolvedValue({
      status: 200,
      headers: { "content-type": "image/png" },
      stream: (async function* () {
        yield Buffer.from("secret-image-body");
      })(),
      close() {},
    });
    const panel = orcaPanel(async () =>
      JSON.stringify({
        baseUrl: "https://zentao.example.test/secret-prefix/",
        account: "secret-account",
        password: "secret-password",
      }),
    );
    await panel.request({ type: "webview/ready" }, "0000000000000001");
    const events = await panel.request(
      { type: "workbench/open-id", kind: "bug", id: 12, requestId: 1 },
      "0000000000000002",
    );
    expect(events).toMatchObject([
      {
        type: "workbench/open-id-result",
        error: expect.any(String),
      },
      { type: "state/update" },
    ]);
    const detail = selectedDetail(
      await panel.request(
        { type: "workbench/select-item", kind: "bug", id: 13 },
        "0000000000000003",
      ),
    );
    const imageId = detail.images[0]?.imageId;
    if (!imageId) throw new Error("Missing image reference");
    expect(JSON.stringify(detail)).not.toContain("secret-image-token");
    const loader = new PanelImageLoader(panel);
    loader.retain(detail.images);
    const image = resolveObjectURL(await loader.load(imageId));
    expect(await image?.text()).toBe("secret-image-body");
    loader.retain([]);
    const output = info.mock.calls.flat().join("\n");
    const match =
      /\[request (\d+)\] GET https:\/\/zentao\.example\.test\/\.\.\.\/api\.php\/v1\/bugs\/12/.exec(
        output,
      );
    expect(match?.[1]).toBeDefined();
    expect(output).toMatch(new RegExp(`\\[request ${match?.[1]}\\] HTTP 200, \\d+ ms, \\d+ bytes`));
    expect(output).toContain("[panel 0000000000000001 initialize] read saved connection: ok");
    expect(output).toContain("[panel 0000000000000001 initialize] connect ZenTao: ok");
    expect(output).toContain("[panel 0000000000000001 initialize] load initial list: ok");
    expect(output).toMatch(
      /\[panel 0000000000000002 detail\] worker reply: encoded \d+ JSON bytes, \d+ ms/,
    );
    expect(output).toMatch(/GET \[file download\]\n[^\n]*HTTP 200, \d+ ms, 17 bytes/);
    expect(output).not.toContain("/bugs/14");
    const failures = error.mock.calls.flat().join("\n");
    expect(failures).toContain(
      "[panel 0000000000000002 detail] load detail: invalid JSON (HTTP 200)",
    );
    expect(`${output}\n${failures}`).not.toContain("secret-");
  });

  it("starts a new detail immediately while four cancelled reads are still pending", async () => {
    const reads: string[] = [];
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const loader = new PanelImageLoader({
      request: async (input) => {
        if (input.type !== "desktop/read-image") return [];
        reads.push(input.imageId);
        if (input.imageId !== "new") return slow;
        return [
          { type: "desktop/image-chunk", index: 0, mime: "image/png", data: "YQ==", done: true },
        ];
      },
    });
    const ids = ["a", "b", "c", "d", "queued"];
    loader.retain(ids.map((imageId) => ({ imageId })));
    const old = Promise.allSettled(ids.map((id) => loader.load(id)));
    loader.retain([{ imageId: "new" }]);
    const current = loader.load("new");
    try {
      await vi.waitFor(() => expect(reads).toEqual(["a", "b", "c", "d", "new"]));
      expect(await current).toMatch(/^blob:/);
    } finally {
      finish();
      loader.retain([]);
    }
    expect((await old).every((result) => result.status === "rejected")).toBe(true);
  });

  it("streams images past 4 MiB through Orca and releases failed or cancelled transfers", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(WorkbenchService.prototype, "browseItems").mockResolvedValue([]);
    const images = new Map(
      ["1", "2", "3", "4", "large", "retry", "cancel"].map((name) => [
        `file-${name}.png`,
        fixtureImage(
          name === "large" ? 5 * 1024 * 1024 : Number(name) ? 126 * 1024 : IMAGE_CHUNK_BYTES * 2,
        ),
      ]),
    );
    const original = [...images.values()].slice(0, 4).map((bytes) => bytes.toString("base64"));
    expect(
      Buffer.byteLength(JSON.stringify({ images: original, descriptionBlocks: original })),
    ).toBeGreaterThan(1024 * 1024);
    const downloads: string[] = [];
    const streaming = new Map<string, ServerResponse>();
    const server = createServer((request, response) => {
      const name = new URL(request.url ?? "/", "http://fixture").pathname.split("/").at(-1) ?? "";
      if (name === "tokens") {
        response.end('{"token":"fixture"}');
      } else if (name === "user") {
        response.end('{"id":7,"account":"test"}');
      } else if (name === "34799") {
        const steps = [...images.keys()]
          .map((file) => `<img src="${file}" alt="${file}">`)
          .join("");
        response.end(JSON.stringify({ id: 34799, title: "Bug fixture", steps }));
      } else if (name === "oversize") {
        response.writeHead(503, { "Content-Type": "text/html; charset=fixture-private-header" });
        response.end(images.get("file-large.png"));
      } else {
        const bytes = images.get(name);
        if (bytes) {
          const first = !downloads.includes(name);
          downloads.push(name);
          response.setHeader("Content-Type", "image/png");
          if (first && ["file-large.png", "file-retry.png", "file-cancel.png"].includes(name)) {
            streaming.set(name, response);
            response.write(bytes.subarray(0, IMAGE_CHUNK_BYTES));
          } else {
            response.end(bytes);
          }
        } else {
          response.writeHead(404).end("{}");
        }
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server address");
    const baseUrl = `http://127.0.0.1:${address.port}/`;
    const temp = await mkdtemp(join(tmpdir(), "zentao-agent-images-"));
    const cache = join(temp, "images");
    vi.spyOn(desktopExport, "localFolderExport").mockReturnValue({
      exportRoot: join(temp, "downloads"),
      agentImageCacheDirectory: cache,
      openExportDirectory: undefined,
    });
    const panel = orcaPanel(async () =>
      JSON.stringify({ baseUrl, account: "test", password: "fixture" }),
    );
    const loader = new PanelImageLoader(panel);
    try {
      await panel.request({ type: "webview/ready" });
      const output = await panel.request({ type: "workbench/select-item", kind: "bug", id: 34799 });
      expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(16 * 1024);
      expect(downloads).toEqual([]);
      const detail = selectedDetail(output);
      expect(detail.images).toHaveLength(images.size);
      expect(detail.descriptionBlocks?.[0]?.image?.imageId).toBe(detail.images[0]?.imageId);
      expect(detail.images.every(({ imageId, webviewUri }) => !!imageId && !webviewUri)).toBe(true);
      loader.retain(detail.images);

      const received = new Set<string>();
      const request = panel.request.bind(panel);
      vi.spyOn(panel, "request").mockImplementation(async (input, traceId) => {
        const output = await request(input, traceId);
        if (
          input.type === "desktop/read-image" &&
          input.index === 0 &&
          (output as PanelEvent[])[0]?.type === "desktop/image-chunk"
        )
          received.add(input.imageId);
        return output;
      });
      const large = detail.images.find(({ alt }) => alt === "file-large.png")?.imageId;
      if (!large) throw new Error("Missing large image reference");
      const loadingLarge = loader.load(large);
      await vi.waitFor(() => expect(received.has(large)).toBe(true));
      // Withhold the rest of the HTTP body until the panel has received the first RPC reply.
      const response = streaming.get("file-large.png");
      expect(response?.writableEnded).toBe(false);
      expect(selectedDetail(await panel.request({ type: "connection/hide-settings" })).id).toBe(
        34799,
      );
      response?.end(images.get("file-large.png")?.subarray(IMAGE_CHUNK_BYTES));
      const largeUrl = await loadingLarge;

      for (const { alt, imageId } of detail.images) {
        if (!imageId || !alt) throw new Error("Missing image metadata");
        if (alt === "file-cancel.png") continue;
        if (alt === "file-retry.png") {
          const failed = expect(loader.load(imageId)).rejects.toThrow();
          await vi.waitFor(() => expect(received.has(imageId)).toBe(true));
          streaming.get(alt)?.destroy();
          await failed;
        }
        const url = await loader.load(imageId);
        const blob = resolveObjectURL(url);
        const original = images.get(alt);
        if (!blob || !original) throw new Error("Missing expected image");
        expect(blob.type).toBe("image/png");
        expect(Buffer.from(await blob.arrayBuffer()).equals(original)).toBe(true);
      }
      expect(downloads.filter((name) => name === "file-large.png")).toHaveLength(1);
      expect(downloads.filter((name) => name === "file-retry.png")).toHaveLength(2);
      const nativeUri = await readPanelImageDataUri(
        (message) => panel.request(message),
        large,
        new AbortController().signal,
      );
      expect(nativeUri.startsWith("data:image/png;base64,")).toBe(true);
      const source = images.get("file-large.png");
      if (!source) throw new Error("Missing native preview fixture");
      expect(
        Buffer.from(nativeUri.slice(nativeUri.indexOf(",") + 1), "base64").equals(source),
      ).toBe(true);

      const cancel = detail.images.find(({ alt }) => alt === "file-cancel.png")?.imageId;
      if (!cancel) throw new Error("Missing image reference for cancellation");
      const cancelled = expect(loader.load(cancel)).rejects.toThrow();
      await vi.waitFor(() => expect(received.has(cancel)).toBe(true));
      const pendingResponse = streaming.get("file-cancel.png");
      if (!pendingResponse) throw new Error("Missing open image response");
      const connectionClosed = new Promise<void>((resolve) =>
        pendingResponse.once("close", resolve),
      );
      loader.retain([]);
      await cancelled;
      await connectionClosed;
      expect(resolveObjectURL(largeUrl)).toBeUndefined();
      const handoff = { type: "workbench/copy-agent", kind: "bug", id: 34799 } as const;
      const [copied] = (await panel.request(handoff)) as PanelEvent[];
      expect(copied).toMatchObject({ type: "desktop/copy", missing: 0 });
      if (copied?.type !== "desktop/copy") throw new Error("Missing Agent copy");
      const cachedFiles = await readdir(cache);
      expect(cachedFiles).toHaveLength(images.size);
      for (const name of cachedFiles) {
        expect(copied.text).toContain(join(cache, name).replaceAll("\\", "/"));
      }
      const cachedImages = await Promise.all(
        cachedFiles.map((name) => readFile(join(cache, name))),
      );
      expect(cachedImages.some((bytes) => bytes.equals(source))).toBe(true);
      const downloadsBeforeRepeat = downloads.length;
      expect(await panel.request(handoff)).toEqual([copied]);
      expect(downloads).toHaveLength(downloadsBeforeRepeat);
      expect(await readdir(temp)).toEqual(["images"]);
      await panel.request({ type: "workbench/clear-selection" });
      await expect(
        panel.request({
          type: "desktop/read-image",
          imageId: large,
          transferId: "stale",
          index: 0,
        }),
      ).resolves.toEqual([{ type: "desktop/image-error" }]);

      const diagnostics: string[] = [];
      await expect(
        loggedZenTaoTransport((_level, line) => diagnostics.push(line)).request({
          url: new URL("oversize?token=fixture-private-token", baseUrl),
          method: "GET",
          headers: {},
          tlsMode: "strict",
          timeoutMs: 2000,
        }),
      ).rejects.toMatchObject({
        code: "response_error",
        status: 503,
        message: "禅道响应内容过大 (上限 4 MiB)",
      });
      expect(diagnostics.at(-1)).toMatch(
        /response too large \(HTTP 503\), declared format: html, received at least \d+ bytes, limit 4194304 bytes/,
      );
      expect(diagnostics.join("\n")).not.toContain("fixture-private");
    } finally {
      loader.retain([]);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("records a corrupt saved connection at the initialization stage without logging its contents", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = orcaPanel(async () => "secret-corrupt-credentials");
    await expect(
      panel.request({ type: "webview/ready" }, "0000000000000001"),
    ).resolves.toMatchObject([
      { type: "notification", level: "error", message: "已保存的禅道配置无法读取, 请重新连接" },
      { type: "state/update", state: { connection: { status: "unconfigured" } } },
    ]);
    expect(error.mock.calls.flat().join("\n")).toContain(
      "[panel 0000000000000001 initialize] read saved connection: config_error",
    );
    expect(info.mock.calls.flat().join("\n")).not.toContain("connect ZenTao");
    expect(JSON.stringify([...info.mock.calls, ...error.mock.calls])).not.toContain("secret-");
  });

  it("reports Orca's size limit and unavailable worker by code without echoing host details", () => {
    const failure = new Error("private payload", { cause: "private cause" });
    expect(hostRequestFailure(Object.assign(failure, { code: "too_large" }))).toBe(
      "host payload exceeded size limit (too_large)",
    );
    expect(hostRequestFailure(Object.assign(failure, { code: "unavailable" }))).toBe(
      "host request rejected (unavailable)",
    );
    expect(hostRequestFailure(Object.assign(failure, { code: "private code" }))).toBe(
      "host request rejected",
    );
  });

  it("requires an unused confirmation token before starting a task with no remaining hours", async () => {
    const { panel, submit } = setup();
    await panel.request({ type: "webview/ready" });
    await panel.request({ type: "workbench/select-item", kind: "task", id: 12 });
    const request = {
      type: "workbench/submit-action",
      payload: {
        kind: "task",
        id: 12,
        action: "start-task",
        left: 0,
        finishTask: true,
      },
    };
    const confirmation = (await panel.request(request)).find(
      (event) => event.type === "desktop/confirmation",
    );
    expect(confirmation?.message).toContain("剩余工时为 0");
    expect(submit).not.toHaveBeenCalled();
    await panel.request({ type: "desktop/confirm", token: "wrong", accepted: true });
    expect(submit).not.toHaveBeenCalled();
    const reply = { type: "desktop/confirm", token: confirmation?.token, accepted: true };
    await panel.request(reply);
    await panel.request(reply);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      action: "start-task",
      left: 0,
      finishTask: undefined,
    });
  });
});

import { resolveObjectURL } from "node:buffer";
import { createServer, type ServerResponse } from "node:http";
import { crc32 } from "node:zlib";

describe("desktop commit generation", () => {
  it("binds Git actions to the generated detail and retries a failed push without another commit", async () => {
    const settings = { agent: "codex", model: "" };
    const context = {
      repository: process.cwd(),
      branch: "main",
      head: "old-head",
      diff: "snapshot",
      author: "Fixture <fixture@example.test>",
      committer: "Fixture <fixture@example.test>",
      remote: "origin",
      remoteUrl: "https://user:fixture-private@example.test/project.git",
      remoteRef: "refs/heads/main",
    };
    vi.spyOn(commitAgent, "readCommitSettings").mockResolvedValue(settings);
    vi.spyOn(commitAgent, "generateCommit").mockResolvedValue({
      message: "fix: task#12 generated",
      repository: process.cwd(),
      commitContext: context,
    });
    const commit = vi.spyOn(gitActions, "commitStaged").mockResolvedValue("saved-commit");
    const push = vi
      .spyOn(gitActions, "pushCommit")
      .mockRejectedValueOnce(new Error("Fixture push failed"))
      .mockResolvedValue();
    const generation = new DesktopCommitGeneration();
    const detail = { ...task, images: [], comments: [], availableActions: [] };
    try {
      const generated = await generation.request(
        {
          type: "desktop/commit-generate",
          operationId: "fixture",
          input: { kind: "task", id: 12, repository: process.cwd() },
        },
        detail,
      );
      expect(JSON.stringify(generated)).not.toContain("fixture-private");
      expect(generated).not.toHaveProperty("commitContext");
      const token = generated.commitAction?.token ?? "missing";
      const request = {
        type: "desktop/commit-execute",
        token,
        message: "fix: task#12 manually edited",
        push: true,
      } as const;
      expect(await generation.request({ ...request, token: "other" }, detail)).toHaveProperty(
        "error",
      );
      expect(await generation.request(request, { ...detail, id: 13 })).toHaveProperty("error");
      expect(commit).not.toHaveBeenCalled();
      const pendingCommit = generation.request(request, detail);
      expect(await generation.request(request, detail)).toHaveProperty("error");
      expect(await pendingCommit).toMatchObject({
        committed: "saved-commit",
        pushed: false,
        error: "Fixture push failed",
      });
      expect(commit).toHaveBeenCalledWith(context, request.message);
      expect(
        await generation.request({ type: "desktop/commit-push", token }, detail),
      ).toMatchObject({ committed: "saved-commit", pushed: true });
      expect(await generation.request(request, detail)).toMatchObject({
        committed: "saved-commit",
        pushed: true,
      });
      expect(commit).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledTimes(2);
      await generation.request({ type: "desktop/commit-release", token }, detail);
      expect(await generation.request(request, detail)).toHaveProperty("error");
    } finally {
      generation.shutdown();
    }
  });
  it.each(["OpenCode", "Paseo"])(
    "keeps %s repository context per request and rejects a changed or unavailable workspace",
    async (host) => {
      setup();
      vi.spyOn(commitAgent, "readCommitSettings").mockResolvedValue({
        source: "cli",
        agent: "codex",
        model: "",
        repository: "/old-workspace",
      });
      const pending = new Map<string, (directory: string) => void>();
      const root = vi.spyOn(commitAgent, "repositoryRoot").mockImplementation(
        (directory) =>
          new Promise((resolve) => {
            pending.set(directory, resolve);
          }),
      );
      const generate = vi.spyOn(commitAgent, "generateCommit");
      const openCode = host === "OpenCode" ? await openCodePanel() : undefined;
      const paseo =
        host === "Paseo" ? paseoPanel(async (id) => ({ workspaceDirectory: id })) : undefined;
      let current:
        | { directory: string; server: { builtin: boolean; local: boolean; password: string } }
        | undefined;
      const forwarded = vi.fn(openCode?.handle ?? (async () => []));
      const transport = openCodePanelTransport({
        sessions: { current: () => current },
        main: () => ({ panel: forwarded }),
      } as unknown as Parameters<typeof openCodePanelTransport>[0]);
      const request = (message: PanelRequest, directory?: string, builtin = true) => {
        if (paseo) return paseo.request({ ...message, workspaceId: directory });
        current = directory
          ? { directory, server: { builtin, local: true, password: "never-serialize" } }
          : undefined;
        return transport.request(message) as Promise<PanelEvent[]>;
      };
      try {
        await request(paseoConnection);
        await request({ type: "workbench/select-item", kind: "task", id: 12 });
        const first = request({ type: "desktop/commit-prepare" }, "/workspace-a");
        const second = request({ type: "desktop/commit-prepare" }, "/workspace-b");
        await vi.waitFor(() => expect(pending.size).toBe(2));
        pending.get("/workspace-b")?.("/root-b");
        pending.get("/workspace-a")?.("/root-a");
        expect(await first).toMatchObject([{ repository: "/root-a", repositorySource: "host" }]);
        expect(await second).toMatchObject([{ repository: "/root-b", repositorySource: "host" }]);
        const unavailable = await request({ type: "desktop/commit-prepare" });
        expect(unavailable).toMatchObject([{ repositorySource: "manual" }]);
        expect(unavailable[0]).not.toHaveProperty("repository");
        if (openCode) {
          // A loopback/remote server may be `local` without belonging to Electron main.
          const remote = await request({ type: "desktop/commit-prepare" }, "/remote-path", false);
          expect(remote).toMatchObject([{ repositorySource: "manual" }]);
          expect(remote[0]).not.toHaveProperty("repository");
          expect(JSON.stringify(forwarded.mock.calls)).not.toContain("never-serialize");
          expect(JSON.stringify(forwarded.mock.calls)).not.toContain("/remote-path");
        }
        root.mockImplementation(async (directory) => directory);
        expect(
          await request(
            {
              type: "desktop/commit-generate",
              operationId: "changed-workspace",
              input: { kind: "task", id: 12, repository: "/root-a", useWorkspaceRepository: true },
            },
            "/workspace-b",
          ),
        ).toMatchObject([{ error: expect.stringContaining("仓库已变化") }]);
        expect(generate).not.toHaveBeenCalled();
      } finally {
        openCode?.dispose();
        await paseo?.dispose();
      }
    },
  );

  it("uses saved API settings instead of an older dialog's CLI fields without saving them back", async () => {
    const settings = {
      source: "api",
      agent: "codex",
      model: "",
      api: {
        baseUrl: "https://api.example.test/v1",
        model: "saved-api-model",
        protocol: "responses",
      },
    } as const;
    vi.spyOn(commitAgent, "readCommitSettings").mockResolvedValue(settings);
    const save = vi.spyOn(commitAgent, "saveCommitSettings").mockResolvedValue();
    const generate = vi
      .spyOn(commitAgent, "generateCommit")
      .mockResolvedValue({ message: "fix: task#12 repair login", repository: process.cwd() });
    const keys = sessionCommitApiKeys();
    await keys.write(settings.api.baseUrl, "fixture-api-key");
    const generation = new DesktopCommitGeneration(undefined, keys);
    try {
      const old = {
        agent: "claude",
        model: "old-cli-model",
        source: "cli",
        kind: "task",
        id: 12,
        repository: process.cwd(),
      } as const;
      const result = await generation.request(
        { type: "desktop/commit-generate", operationId: "old-dialog", input: old },
        { ...task, images: [], comments: [], availableActions: [] },
      );
      expect(result).toMatchObject({ settings, message: "fix: task#12 repair login" });
      expect(generate).toHaveBeenCalledWith(
        settings,
        process.cwd(),
        expect.any(AbortSignal),
        expect.objectContaining({ id: 12 }),
        expect.objectContaining({ apiKey: "fixture-api-key" }),
      );
      expect(save).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain("fixture-api-key");
    } finally {
      generation.shutdown();
    }
  });

  it("detects the current Git root without replacing AI settings or falling back to another workspace", async () => {
    const settings = {
      source: "api",
      agent: "codex",
      model: "",
      api: {
        baseUrl: "https://api.example.test/v1",
        model: "saved-api-model",
        protocol: "responses",
      },
      repository: "D:/previous-project",
    } as const;
    vi.spyOn(commitAgent, "readCommitSettings").mockResolvedValue(settings);
    const root = vi.spyOn(commitAgent, "repositoryRoot").mockResolvedValue("D:/current-root");
    const directory = vi.fn(async (): Promise<string | undefined> => "D:/current-root/subfolder");
    const generation = new DesktopCommitGeneration(directory);
    try {
      expect(await generation.request({ type: "desktop/commit-prepare" }, undefined)).toMatchObject(
        { settings, repository: "D:/current-root", repositorySource: "host" },
      );
      expect(root).toHaveBeenCalledWith("D:/current-root/subfolder", expect.any(AbortSignal));
      directory.mockResolvedValue(undefined);
      expect(await generation.request({ type: "desktop/commit-prepare" }, undefined)).toMatchObject(
        { settings, repository: undefined, repositorySource: "manual" },
      );
      expect(root).toHaveBeenCalledTimes(1);
      const generate = vi.spyOn(commitAgent, "generateCommit");
      const changed = await generation.request(
        {
          type: "desktop/commit-generate",
          operationId: "changed-workspace",
          input: {
            kind: "task",
            id: 12,
            repository: "D:/current-root",
            useWorkspaceRepository: true,
          },
        },
        { ...task, images: [], comments: [], availableActions: [] },
      );
      expect(changed.error).toContain("仓库已变化");
      expect(generate).not.toHaveBeenCalled();
    } finally {
      generation.shutdown();
    }
  });
  it("binds API credentials to normalized URLs and never sends stored keys back to the panel", async () => {
    const keys = sessionCommitApiKeys();
    const generation = new DesktopCommitGeneration(undefined, keys);
    const settings = {
      source: "api",
      agent: "codex",
      model: "",
      maxInputKB: 512,
      api: {
        baseUrl: "https://api.example.test/v1",
        protocol: "chat-completions",
        model: "fixture-model",
      },
    } as const;
    vi.spyOn(commitAgent, "readCommitSettings").mockImplementation(async () => ({
      ...settings,
      prompt: "Stored rule",
    }));
    const save = vi.spyOn(commitAgent, "saveCommitSettings").mockResolvedValue();
    const fetch = vi.fn(async () => Response.json({ data: [{ id: "fixture-model" }] }));
    vi.stubGlobal("fetch", fetch);
    try {
      const saved = await generation.request(
        { type: "desktop/commit-save-settings", settings, apiKey: "fixture-private-key" },
        undefined,
      );
      expect(saved).toMatchObject({ hasApiKey: true, persistentApiKey: false });
      expect(saved.settings?.maxInputKB).toBe(512);
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ maxInputKB: 512, prompt: "Stored rule" }),
        undefined,
      );
      const rules = await generation.request(
        { type: "desktop/commit-save-rules", rules: { workItemPrompt: "  Link work item  " } },
        undefined,
      );
      expect(rules.settings).toEqual({ ...settings, workItemPrompt: "Link work item" });
      expect(save).toHaveBeenLastCalledWith(rules.settings, undefined);
      expect(JSON.stringify(saved)).not.toContain("fixture-private-key");
      expect(JSON.stringify(save.mock.calls)).not.toContain("fixture-private-key");
      expect(await keys.read(settings.api.baseUrl)).toBe("fixture-private-key");
      await generation.request(
        {
          type: "desktop/commit-api-models",
          config: { ...settings.api, baseUrl: `${settings.api.baseUrl}/` },
        },
        undefined,
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({
        Authorization: "Bearer fixture-private-key",
      });
      expect(
        await generation.request(
          {
            type: "desktop/commit-api-models",
            config: { ...settings.api, baseUrl: "https://other.example.test/v1" },
          },
          undefined,
        ),
      ).toMatchObject({ error: expect.stringContaining("API Key") });
      expect(fetch).toHaveBeenCalledTimes(1);
      const removed = await generation.request(
        { type: "desktop/commit-save-settings", settings, removeApiKey: true },
        undefined,
      );
      expect(removed.hasApiKey).toBe(false);
      expect(await keys.read(settings.api.baseUrl)).toBeUndefined();
    } finally {
      generation.shutdown();
    }
  });
  it("uses the selected detail, validates requests and cancels only its own operation", async () => {
    const { panel, submit } = setup();
    const settings = { agent: "claude", model: "fixture-model" } as const;
    vi.spyOn(commitAgent, "readCommitSettings").mockResolvedValue(settings);
    const save = vi.spyOn(commitAgent, "saveCommitSettings").mockResolvedValue();
    let running: AbortSignal | undefined;
    const generate = vi
      .spyOn(commitAgent, "generateCommit")
      .mockImplementation(async (_settings, _repository, signal) => {
        running = signal;
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("已取消")), { once: true }),
        );
      });
    try {
      const events = await panel.request({ type: "webview/ready" });
      expect(events.find((event) => event.type === "state/update")).toMatchObject({
        state: { workbench: { commitMessageEnabled: true } },
      });
      const request = {
        type: "desktop/commit-generate",
        operationId: "owner-1",
        input: { ...settings, kind: "task", id: 12, repository: process.cwd() },
      } as const;
      expect(await panel.request(request)).toMatchObject([
        { type: "desktop/commit-result", error: expect.any(String) },
      ]);
      expect(generate).not.toHaveBeenCalled();
      await panel.request({ type: "workbench/select-item", kind: "task", id: 12 });
      expect(await panel.request({ ...request, input: undefined })).toMatchObject([
        { error: expect.any(String) },
      ]);
      const pending = panel.request(request);
      await vi.waitFor(() => expect(running).toBeDefined());
      expect(save).not.toHaveBeenCalled();
      expect(generate).toHaveBeenCalledWith(
        settings,
        process.cwd(),
        expect.any(AbortSignal),
        {
          kind: "task",
          id: 12,
          title: task.title,
          description: task.description,
        },
        expect.objectContaining({ diagnostics: expect.any(Object) }),
      );
      expect(await panel.request({ ...request, operationId: "owner-2" })).toMatchObject([
        { error: expect.stringContaining("正在生成") },
      ]);
      await panel.request({ type: "desktop/commit-cancel", operationId: "owner-2" });
      expect(running?.aborted).toBe(false);
      await panel.request({ type: "desktop/commit-cancel", operationId: "owner-1" });
      expect(await pending).toMatchObject([{ error: "已取消" }]);
      expect(submit).not.toHaveBeenCalled();
    } finally {
      panel.dispose();
    }
  });

  it("resolves Orca's focused local workspace and preserves settings when remote context is unavailable", async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({ workspaceId: "selected" })
      .mockResolvedValueOnce({
        workspaces: [
          { id: "other", path: "/other", hostId: "local" },
          { id: "selected", path: "/chosen", hostId: null },
        ],
      })
      .mockResolvedValueOnce({ workspaceId: "selected" });
    expect(await orcaCommitDirectory({ call })).toBe("/chosen");
    call
      .mockResolvedValueOnce({ workspaceId: "selected" })
      .mockResolvedValueOnce({ workspaces: [{ id: "selected", path: "/chosen", hostId: null }] })
      .mockResolvedValueOnce({ workspaceId: "another" });
    await expect(orcaCommitDirectory({ call })).rejects.toThrow("工作区已变化");
    const settings = { agent: "claude", model: "fixture-model", repository: "/previous" } as const;
    vi.spyOn(commitAgent, "readCommitSettings").mockResolvedValue(settings);
    call.mockResolvedValueOnce({ workspaceId: "selected" }).mockResolvedValueOnce({
      workspaces: [{ id: "selected", path: "/remote", hostId: "ssh-fixture" }],
    });
    const generation = new DesktopCommitGeneration(() => orcaCommitDirectory({ call }));
    expect(await generation.request({ type: "desktop/commit-prepare" }, undefined)).toMatchObject({
      settings,
      error: expect.stringContaining("远程主机"),
    });
  });

  it("returns warm and cold-start snapshots without blocking on pending network refreshes and clears on sign-out", async () => {
    vi.spyOn(WorkbenchService.prototype, "connect").mockResolvedValue({
      user: { account: "test", displayName: "Tester" },
      capabilities: { apiVersion: "v1", routes: {} },
    });
    const listItem = {
      kind: "task" as const,
      id: 12,
      title: "Fast boot task",
      status: "未开始",
      statusKey: "wait",
      assignee: "Tester",
      dueState: "none" as const,
      terminal: false,
      url: "https://zentao.example.test/task-view-12.html",
    };
    let releaseSlowRefresh: (() => void) | undefined;
    let slowNext = false;
    vi.spyOn(WorkbenchService.prototype, "browseItems").mockImplementation(async () => {
      if (slowNext) {
        await new Promise<void>((resolve) => {
          releaseSlowRefresh = resolve;
        });
      }
      return [listItem];
    });
    vi.spyOn(WorkbenchService.prototype, "refresh").mockResolvedValue({
      tasks: [listItem],
      bugs: [],
      updatedAt: new Date().toISOString(),
      live: true,
    });
    const savedMap = new Map<string, unknown>();
    const snapshotStore = {
      read: async (key: string) => savedMap.get(key) ?? null,
      write: async (key: string, value: unknown) => {
        savedMap.set(key, value);
      },
    };
    const credentials = {
      read: async () => ({
        baseUrl: "https://zentao.example.test/",
        account: "test",
        password: "secret-password-never-cached",
      }),
      write: async () => {},
    };

    const warm = new PanelSession({ credentials, snapshotStorage: snapshotStore });
    try {
      await warm.request({ type: "webview/ready" });
      await vi.waitFor(() => expect(savedMap.size).toBe(1));
      expect(JSON.stringify([...savedMap.values()])).not.toContain("secret-password-never-cached");

      // Warm snapshot must bypass an in-flight slow webview/ready refresh.
      slowNext = true;
      const slowReady = warm.request({ type: "workbench/refresh" });
      await vi.waitFor(() => expect(releaseSlowRefresh).toBeDefined());
      const warmReply = await warm.snapshot();
      expect(warmReply[0]).toMatchObject({
        type: "state/update",
        state: {
          connection: { status: "ready" },
          workbench: { browse: { task: { items: [{ id: 12, title: "Fast boot task" }] } } },
        },
      });
      releaseSlowRefresh?.();
      await slowReady;
      slowNext = false;
    } finally {
      warm.dispose();
    }

    // Cold-start session reads the persisted snapshot immediately before connecting.
    const cold = new PanelSession({ credentials, snapshotStorage: snapshotStore });
    try {
      const coldReply = await cold.snapshot();
      expect(coldReply[0]).toMatchObject({
        type: "state/update",
        state: {
          connection: { status: "connecting", profile: { account: "test" } },
          workbench: {
            cached: true,
            refreshing: true,
            browse: { task: { cached: true, items: [{ id: 12, title: "Fast boot task" }] } },
          },
        },
      });
      await cold.request({ type: "connection/sign-out" });
      expect(await cold.snapshot()).toEqual([]);
    } finally {
      cold.dispose();
    }
  });
});
