const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { mkdir, readFile } = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const playwrightModule =
  process.env.SCREENSHOT_PLAYWRIGHT_PATH ||
  path.resolve(__dirname, "../../.scratch/readme-screenshots/node_modules/playwright");
const { chromium } = require(playwrightModule);

const root = path.resolve(__dirname, "../..");

const tasks = [
  {
    kind: "task",
    id: 101,
    title: "完善团队成员权限校验与角色切换",
    statusKey: "doing",
    status: "进行中",
    dueState: "today",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "1",
    startDate: "2026-09-06",
    deadline: "2026-09-08",
    estimateHours: 8,
    consumedHours: 5.5,
    remainingHours: 2.5,
    relations: ["assignedTo"],
    url: "https://zentao.example.test/task-view-101.html",
  },
  {
    kind: "task",
    id: 102,
    title: "补充版本发布检查清单与回滚说明",
    statusKey: "wait",
    status: "未开始",
    dueState: "overdue",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "2",
    startDate: "2026-09-05",
    deadline: "2026-09-07",
    estimateHours: 4,
    consumedHours: 0,
    remainingHours: 4,
    relations: ["assignedTo"],
    url: "https://zentao.example.test/task-view-102.html",
  },
  {
    kind: "task",
    id: 103,
    title: "增加任务列表的多状态筛选与工时汇总",
    statusKey: "doing",
    status: "进行中",
    dueState: "soon",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "2",
    startDate: "2026-09-07",
    deadline: "2026-09-10",
    estimateHours: 6,
    consumedHours: 2,
    remainingHours: 4,
    relations: ["assignedTo"],
    url: "https://zentao.example.test/task-view-103.html",
  },
  {
    kind: "task",
    id: 104,
    title: "整理跨版本 API 兼容矩阵与变更说明",
    statusKey: "pause",
    status: "已暂停",
    dueState: "soon",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "3",
    startDate: "2026-09-07",
    deadline: "2026-09-11",
    estimateHours: 3,
    consumedHours: 1,
    remainingHours: 2,
    relations: ["assignedTo"],
    url: "https://zentao.example.test/task-view-104.html",
  },
];

const bugs = [
  {
    kind: "bug",
    id: 201,
    title: "修复筛选条件切换后列表未及时刷新",
    statusKey: "active",
    status: "激活",
    dueState: "today",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "1",
    severity: "2",
    typeLabel: "代码错误",
    confirmed: true,
    deadline: "2026-09-08",
    relations: ["assignedTo"],
    url: "https://zentao.example.test/bug-view-201.html",
  },
  {
    kind: "bug",
    id: 202,
    title: "修复窄侧栏下长标题与标签换行错位",
    statusKey: "active",
    status: "激活",
    dueState: "soon",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "2",
    severity: "3",
    typeLabel: "界面优化",
    confirmed: false,
    deadline: "2026-09-10",
    relations: ["assignedTo"],
    url: "https://zentao.example.test/bug-view-202.html",
  },
  {
    kind: "bug",
    id: 203,
    title: "会话过期自动续期后保留当前表单草稿",
    statusKey: "active",
    status: "激活",
    dueState: "none",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "2",
    severity: "2",
    typeLabel: "功能缺陷",
    confirmed: true,
    relations: ["assignedTo"],
    url: "https://zentao.example.test/bug-view-203.html",
  },
];

const stories = [
  {
    kind: "story",
    id: 301,
    title: "支持将任务与 Bug 一键交接给桌面 Coding Agent",
    statusKey: "active",
    status: "激活",
    stageKey: "developing",
    stage: "研发中",
    product: "示例工作台",
    dueState: "none",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "1",
    relations: ["assignedTo"],
    url: "https://zentao.example.test/story-view-301.html",
  },
  {
    kind: "story",
    id: 302,
    title: "在个人列表卡片展示任务预计、已耗与剩余工时",
    statusKey: "active",
    status: "激活",
    stageKey: "testing",
    stage: "测试中",
    product: "示例工作台",
    dueState: "none",
    assignee: "示例张敏",
    assigneeAccount: "demo.zhang",
    terminal: false,
    priority: "2",
    relations: ["assignedTo"],
    url: "https://zentao.example.test/story-view-302.html",
  },
];

const selectedDetail = {
  ...tasks[0],
  project: "示例研发平台 2.0",
  execution: "Sprint 14 - 权限与体验优化",
  module: "用户权限",
  openedBy: "示例李明",
  openedAt: "2026-09-05 10:15",
  realStarted: "2026-09-06 09:30",
  story: { id: 301, title: "支持将任务与 Bug 一键交接给桌面 Coding Agent" },
  description:
    "1. 进入项目视图与成员切换前校验接口权限.\n2. 无权限时给出清晰的权限项提示, 不静默显示空列表.\n3. 切换账号或重新登录后自动清理旧会话缓存.",
  descriptionBlocks: [
    {
      type: "text",
      content:
        "1. 进入项目视图与成员切换前校验接口权限.\n2. 无权限时给出清晰的权限项提示, 不静默显示空列表.\n3. 切换账号或重新登录后自动清理旧会话缓存.",
    },
  ],
  images: [],
  efforts: [
    {
      id: 1,
      date: "2026-09-06",
      consumed: 3,
      left: 5,
      work: "梳理权限校验边界与单测",
      account: "示例张敏",
    },
    {
      id: 2,
      date: "2026-09-07",
      consumed: 2.5,
      left: 2.5,
      work: "补齐切换账号清理缓存逻辑",
      account: "示例张敏",
    },
  ],
  comments: [
    {
      id: "c-1",
      actor: "示例李明",
      date: "2026-09-06 16:40",
      content: "注意兼容禅道 18 与 21 的成员目录分页字段差异.",
      hasComment: true,
    },
    {
      id: "c-2",
      actor: "示例张敏",
      date: "2026-09-07 18:10",
      content: "已补充协议归一化单测, 剩余边界联调预计明天上午完成.",
      hasComment: true,
      editable: true,
    },
  ],
  availableActions: ["pause-task", "finish-task", "assign-task", "log-hours", "comment"],
};

const baseWorkbenchState = {
  connection: {
    status: "ready",
    profile: {
      baseUrl: "https://zentao.example.test",
      account: "demo.zhang",
      pollIntervalMinutes: 60,
      dueSoonDays: 3,
    },
    hasSavedPassword: true,
    showSettings: false,
    userDisplayName: "示例张敏",
  },
  workbench: {
    activeKind: "task",
    tasks,
    bugs,
    stories,
    storiesLoaded: true,
    browse: {
      task: { items: tasks, loaded: true, loading: false, updatedAt: "2026-09-08T01:00:00Z" },
      bug: { items: bugs, loaded: true, loading: false, updatedAt: "2026-09-08T01:00:00Z" },
      story: { items: stories, loaded: true, loading: false, updatedAt: "2026-09-08T01:00:00Z" },
    },
    loading: false,
    submitting: false,
    cached: false,
    lastUpdatedAt: "2026-09-08T01:00:00Z",
    commitEnabled: true,
  },
  handoffSettings: {
    includeComments: true,
    agentTemplate: "",
    defaultAgentTemplate:
      "请结合当前工作区代码分析并处理禅道工作项 {{reference}} ({{title}}), 不要自动修改禅道状态.",
  },
};

async function startServer() {
  const directory = path.join(root, "apps/vscode/dist/webview");
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        `<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/main.css"></head><body class="theme-light"><div id="root" ${url.searchParams.has("settings") ? 'data-page="commit-settings"' : ""}></div><script src="/main.js"></script></body></html>`,
      );
      return;
    }
    try {
      const file = path.resolve(directory, `.${url.pathname}`);
      assert(file.startsWith(`${directory}${path.sep}`));
      res.setHeader(
        "Content-Type",
        {
          ".html": "text/html; charset=utf-8",
          ".js": "text/javascript",
          ".css": "text/css",
          ".png": "image/png",
        }[path.extname(file)] ?? "application/octet-stream",
      );
      res.end(await readFile(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function capture() {
  const { DEFAULT_COMMIT_PROMPT, DEFAULT_WORK_ITEM_PROMPT } = await import(
    pathToFileURL(path.join(root, "packages/zentao-workbench/src/commit/prompt.ts")).href
  );
  await mkdir(__dirname, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.SCREENSHOT_CHROMIUM_PATH
      ? { executablePath: process.env.SCREENSHOT_CHROMIUM_PATH }
      : {}),
  });
  const server = await startServer();
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const errors = [];
    const context = await browser.newContext({
      viewport: { width: 520, height: 760 },
      deviceScaleFactor: 2,
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      reducedMotion: "reduce",
    });
    try {
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin !== origin) {
          errors.push(`Unexpected external request: ${route.request().url()}`);
          return route.abort();
        }
        return route.continue();
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("response", (response) => {
        if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
      });

      await page.addInitScript(
        ({ state, detail, prompt, workItemPrompt }) => {
          let current = structuredClone(state);
          const send = (data) =>
            setTimeout(() => window.dispatchEvent(new MessageEvent("message", { data })), 10);
          window.acquireVsCodeApi = () => ({
            getState() {},
            setState() {},
            postMessage(message) {
              if (message.type === "webview/ready") {
                send({ type: "theme/update", kind: "light" });
                send({ type: "state/update", state: current });
              }
              if (message.type === "workbench/select-item") {
                current = {
                  ...current,
                  workbench: {
                    ...current.workbench,
                    selected: detail,
                  },
                };
                send({ type: "state/update", state: current });
              }
              if (message.type === "settings/ready") {
                send({ type: "theme/update", kind: "light" });
                send({ type: "settings/version", version: "0.1.0", updatesEnabled: false });
                send({ type: "state/update", state: current });
                send({ type: "settings/section", section: "ai" });
              }
              if (message.type === "commit-settings/models") {
                send({
                  type: "commit-settings/result",
                  id: message.id,
                  fields: [
                    {
                      field: "id",
                      example: "demo-model",
                      models: [
                        { value: "demo-model", id: "demo-model" },
                        { value: "demo-fast", id: "demo-fast" },
                      ],
                      skipped: 0,
                    },
                  ],
                  models: [
                    { value: "demo-model", id: "demo-model" },
                    { value: "demo-fast", id: "demo-fast" },
                  ],
                });
              }
              if (message.type === "commit-settings/ready") {
                send({
                  type: "commit-settings/state",
                  data: {
                    source: "api",
                    agent: "codex",
                    agentModel: "",
                    agents: [
                      { id: "codex", label: "Codex", available: true },
                      { id: "claude", label: "Claude Code", available: true },
                      { id: "pi", label: "Pi CLI", available: true },
                    ],
                    baseUrl: "https://gateway.example.test/v1",
                    model: "demo-model",
                    modelField: "id",
                    protocol: "chat-completions",
                    maxInputKB: 180,
                    hasKey: true,
                    revision: 1,
                    prompt: "",
                    defaultPrompt: prompt,
                    useDefaultPrompt: true,
                    workItemPrompt: "",
                    defaultWorkItemPrompt: workItemPrompt,
                    useDefaultWorkItemPrompt: true,
                    modelApiDetails: false,
                  },
                });
              }
            },
          });
          document.addEventListener("DOMContentLoaded", () => {
            const tokens = {
              foreground: "#24292f",
              descriptionForeground: "#57606a",
              "editor-background": "#ffffff",
              "sideBar-background": "#f6f8fa",
              "input-background": "#ffffff",
              "input-border": "#d0d7de",
              "panel-border": "#d8dee4",
              "button-background": "#0969da",
              "button-hoverBackground": "#0550ae",
              "input-placeholderForeground": "#6e7781",
              disabledForeground: "#8c959f",
              "textLink-foreground": "#0969da",
              "list-hoverBackground": "#eaeef2",
              "font-family": "Segoe UI, Microsoft YaHei, sans-serif",
              "font-size": "13px",
            };
            for (const [key, value] of Object.entries(tokens))
              document.documentElement.style.setProperty(`--vscode-${key}`, value);
          });
        },
        {
          state: baseWorkbenchState,
          detail: selectedDetail,
          prompt: DEFAULT_COMMIT_PROMPT,
          workItemPrompt: DEFAULT_WORK_ITEM_PROMPT,
        },
      );

      const shot = async (name, fullPage = true) => {
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(150);
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `${name}: horizontal overflow`,
        );
        await page.screenshot({
          path: path.join(__dirname, `${name}.png`),
          fullPage,
          animations: "disabled",
        });
      };

      // 1. Workbench list view (compact height, no empty tail)
      await page.setViewportSize({ width: 520, height: 530 });
      await page.goto(origin);
      await page.getByText("完善团队成员权限校验与角色切换", { exact: false }).waitFor();
      await shot("workbench", true);

      // 2. Work-item detail view (tall enough so sticky action bar sits cleanly at the bottom)
      await page.setViewportSize({ width: 520, height: 980 });
      await page.getByText("完善团队成员权限校验与角色切换", { exact: false }).click();
      await page.getByText("已补充协议归一化单测", { exact: false }).waitFor();
      await shot("workbench-detail", false);

      // 3. Unified settings -> AI configuration
      await page.setViewportSize({ width: 920, height: 860 });
      await page.goto(`${origin}/?settings`);
      await page.getByRole("heading", { name: "AI 配置" }).waitFor();
      await page.getByText("保存模型配置", { exact: true }).waitFor();
      await shot("commit-settings", true);

      assert.deepEqual(errors, []);
      console.log("Captured workbench, workbench-detail, and commit-settings.");
    } finally {
      await context.close();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await browser.close();
  }
}

capture().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
