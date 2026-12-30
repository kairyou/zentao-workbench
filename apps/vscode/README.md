# ZenTao Workbench (禅道工作台)

在 **VS Code / Cursor / Windsurf** 侧栏中直接跟进禅道任务, Bug 与软件需求, 支持到期提醒, 工时记录, AI Agent 上下文交接以及 AI 提交信息生成.

> Modern ZenTao PMS workbench (ZenTao 12 ~ 22) for VS Code, Cursor, and Windsurf, with due reminders, work-hour tracking, AI agent handoff, and AI commit message generation.

## 界面预览

<p align="center">
  <img src="https://raw.githubusercontent.com/kairyou/zentao-workbench/main/docs/screenshots/workbench.png" alt="禅道工作台列表" width="380">
  &nbsp;&nbsp;
  <img src="https://raw.githubusercontent.com/kairyou/zentao-workbench/main/docs/screenshots/workbench-detail.png" alt="工作项详情与工时概览" width="380">
</p>

## 核心功能

- **任务 / Bug / 需求全覆盖**: 支持个人与项目/执行双视角, 成员切换, 按 ID 快速打开, 多状态与截止日期筛选, 以及任务工时概览与记录.
- **跨版本禅道兼容**: 适配禅道 12 ~ 22 (REST API v2 / v1 并自动降级兼容经典 JSON 接口), 兼容自签名 HTTPS 证书.
- **图文回复与安全状态流转**: 支持在编辑器内直接粘贴截图回复, 开始/暂停/完成/指派任务, 确认/解决/关闭/指派 Bug; 所有状态变更均需人工确认.
- **到期与新分配提醒**: 状态栏展示今日到期, 已逾期与即将到期提醒, 后台静默检测新分配任务/Bug 并通知.
- **离线缓存与一键导出**: 断网可浏览个人缓存并自动重连; 支持将详情与原图导出为独立 Markdown 文件夹.
- **AI Agent 交接**: 一键将任务/Bug 复制为脱敏 Markdown 上下文 (含本地缓存截图路径与自定义提示词), 直接交给 Copilot / Claude Code / Codex / Cursor 等 Agent.
- **AI 提交信息生成 (可独立使用)**: 在 Git SCM 标题栏或工作项详情一键生成 Conventional Commits 提交信息, 支持 OpenAI Chat Completions, Responses, Anthropic Messages 接口或本地 Agent CLI (Codex, Claude Code, Pi CLI); 提交含 `bug#ID` 后可按需弹出预填的解决 Bug 表单.

## 快速上手

1. 点击左侧活动栏的 **禅道 (ZenTao)** 图标, 填写禅道地址, 账号与密码完成连接.
2. 密码与 AI API Key 仅存储在 VS Code `SecretStorage` 中, 不写入配置文件或日志.
3. 如仅使用 **AI 提交信息生成**, 可直接在源代码管理 (SCM) 标题栏点击火花图标打开 AI 配置页, 无需配置禅道连接.

## 模块开关

可在 VS Code 设置中搜索 `devToolkit.features` 按需独立开关两大模块 (均默认开启, 即时生效):

| 设置项 | 说明 |
| --- | --- |
| `devToolkit.features.zentao` | 启用/关闭禅道工作台侧栏, 轮询与提醒 |
| `devToolkit.features.commitMessage` | 启用/关闭 SCM 提交信息生成功能 |

## 桌面 Agent 插件与完整文档

- 同套工作台也支持 **Orca**, **Paseo**, **DSH** 与 **OpenCode Desktop**, 可通过 `npx @zentao-workbench/cli install <client>` 一键安装.
- 详细配置, 快捷键, 离线策略与常见问题排查见 [完整使用指南](https://github.com/kairyou/zentao-workbench/blob/main/docs/guides/vscode-extension.md) 与 [GitHub 仓库](https://github.com/kairyou/zentao-workbench).
