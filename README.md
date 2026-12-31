# ZenTao Workbench (禅道工作台)

<p align="center">
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/kairyou/zentao-workbench/actions/workflows/ci.yml"><img src="https://github.com/kairyou/zentao-workbench/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=kairyou.zentao-workbench"><img src="https://img.shields.io/visual-studio-marketplace/v/kairyou.zentao-workbench?label=VS%20Code%20Marketplace" alt="VS Code Marketplace"></a>
  <a href="https://open-vsx.org/extension/kairyou/zentao-workbench"><img src="https://img.shields.io/open-vsx/v/kairyou/zentao-workbench?label=Open%20VSX" alt="Open VSX"></a>
  <a href="https://github.com/kairyou/zentao-workbench/releases"><img src="https://img.shields.io/github/v/release/kairyou/zentao-workbench" alt="GitHub Release"></a>
  <a href="https://www.npmjs.com/package/@zentao-workbench/cli"><img src="https://img.shields.io/npm/v/@zentao-workbench/cli?label=%40zentao-workbench%2Fcli" alt="npm @zentao-workbench/cli"></a>
  <a href="https://www.npmjs.com/package/@zentao-workbench/mcp"><img src="https://img.shields.io/npm/v/@zentao-workbench/mcp?label=%40zentao-workbench%2Fmcp" alt="npm @zentao-workbench/mcp"></a>
  <a href="https://www.npmjs.com/package/@zentao-workbench/client"><img src="https://img.shields.io/npm/v/@zentao-workbench/client?label=%40zentao-workbench%2Fclient" alt="npm @zentao-workbench/client"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

面向 **VS Code** (以及 Cursor / Windsurf 等基于 VS Code 的编辑器) 与**桌面 AI Coding Agent 客户端** (**Orca**, **Paseo**, **DSH**, **OpenCode**) 的现代化禅道工作台, 底层基于跨版本禅道客户端 SDK (`@zentao-workbench/client`).

## 界面预览

<p align="center">
  <img src="docs/screenshots/workbench.png" alt="禅道工作台列表: 个人/项目视图切换, 任务/Bug/需求标签, 多状态筛选与任务工时" width="420">
  &nbsp;&nbsp;
  <img src="docs/screenshots/workbench-detail.png" alt="工作项详情: 元数据, 关联需求, 工时概览, 评论历史与状态操作" width="420">
</p>

<p align="center"><em>工作台列表与详情页预览 (示例数据).</em></p>

<details>
<summary>查看 AI 提交信息网关与提示词配置界面</summary>

<p align="center">
  <img src="docs/screenshots/commit-settings.png" alt="AI 提交信息模型网关, Agent CLI 与提示词配置" width="660">
</p>

</details>

## 核心特性

- **跨版本禅道兼容**: 适配禅道 12 ~ 22 (REST API v2 / v1 并自动降级兼容经典 JSON 接口), 统一归一化任务, Bug, 需求, 工时消耗, 评论历史与鉴权图片/附件流.
- **IDE 与桌面 Agent 一套工作台**: 复用同一套 React 工作台界面与宿主隔离会话层 (`PanelSession`), 支持 VS Code, Orca, Paseo, DSH 和 OpenCode.
- **AI Agent 上下文交接**: 一键将任务或 Bug 发送到当前 Agent 对话 (自动附带脱敏 Markdown 上下文和本地缓存的原始截图/附件), 或复制工具无关的引用 (`bug#<id>` / `task#<id>`).
- **AI 提交信息生成与提交后闭环**: 读取暂存区 Git diff, 支持 OpenAI Chat Completions, Responses, Anthropic Messages 接口或本地 Agent CLI (Codex, Claude Code, Pi CLI) 生成提交信息; 提交含 `bug#<id>` 后可按需弹出预填的解决 Bug 表单 (需人工确认).
- **默认安全**: 凭据仅存于宿主安全存储 / SecretStorage (不进入 Webview, 日志或配置文件); 完成任务, 解决/关闭/指派 Bug 等状态变更始终要求显式确认.

## 安装使用

### 扩展商店安装 (VS Code / Cursor / Windsurf)

在编辑器扩展视图搜索 **`ZenTao Workbench`** (`kairyou.zentao-workbench`) 直接安装:

- [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=kairyou.zentao-workbench)
- [Open VSX Registry](https://open-vsx.org/extension/kairyou/zentao-workbench) (Cursor / Windsurf / Trae 等)

### 一键安装 (桌面 Agent 客户端 & 离线/国内源)

需要 **Node.js >= 20**. `@zentao-workbench/cli` 已内置全部 5 个客户端的预构建安装包 (~5 MB), 通过 npm (支持国内 `npmmirror` 镜像) 即可一键安装:

```bash
# 桌面 AI Coding Agent 客户端
npx @zentao-workbench/cli install orca
npx @zentao-workbench/cli install paseo
npx @zentao-workbench/cli install dsh --profile desktop
npx @zentao-workbench/cli install opencode

# 命令行安装 VS Code / Cursor / Windsurf 扩展
npx @zentao-workbench/cli install vscode
```

常用参数: `--approve <授权码>` 确认 Orca 首次安装权限, `--editor cursor` 指定编辑器 (`cursor` / `windsurf`), 更多参数见 [@zentao-workbench/cli](packages/cli/README.md).

详细配置与客户端能力差异见 [VS Code 扩展指南](docs/guides/vscode-extension.md) 与 [桌面 Agent 插件说明](apps/desktop/README.md).

### 手动下载预构建包 (GitHub Releases)

也可以直接前往 [GitHub Releases](https://github.com/kairyou/zentao-workbench/releases) 下载对应客户端的安装包:

| 客户端 | 发布产物 | 安装方式 |
| --- | --- | --- |
| **VS Code / Cursor / Windsurf** | `zentao-workbench.vsix` | 运行 `code --install-extension zentao-workbench.vsix`, 或在编辑器执行 `Extensions: Install from VSIX...` |
| **Orca** (>= 1.4.274) | `zentao-workbench-orca.tar.gz` | 解压到目录后运行 `orca plugin install <目录> --environment local`, 按提示确认权限 |
| **Paseo** (>= 0.18.2) | `zentao-workbench-paseo.tar.gz` | 解压到目录后运行 `paseo plugin install <目录>` |
| **DSH / DataElement Desktop** | `zentao-workbench-dsh.tar.gz` | 解压到目录后运行 `dsh plugin --profile desktop add file:<目录>`, 或在桌面插件页导入该目录 |
| **OpenCode Desktop** (v2.4.3) | `zentao-workbench-opencode.tar.gz` | 解压到目录后将其 `file://` URL 加入全局 `opencode.json` / `opencode.jsonc` 的 `plugins` 数组 |

### MCP Server (Claude Code / Cursor / Codex / OpenCode)

不想安装桌面插件, 也可以直接通过标准 MCP 协议把禅道接入任意 AI Coding Agent (支持任务/Bug/需求查询, 评论备注, 报工时与需确认的状态流转; 如需只读模式可传 `--read-only` 或 `ZENTAO_READ_ONLY=1`):

```bash
# 1. 本地登录一次 (保存至 ~/.zentao-workbench/mcp.json, 客户端配置无需明文密码)
npx -y @zentao-workbench/mcp login
```

```json
{
  "mcpServers": {
    "zentao": {
      "command": "npx",
      "args": ["-y", "@zentao-workbench/mcp"]
    }
  }
}
```

也支持通过 `ZENTAO_URL` / `ZENTAO_ACCOUNT` / `ZENTAO_PASSWORD` 环境变量覆盖配置, 完整工具列表与安全策略见 [@zentao-workbench/mcp](packages/mcp/README.md).

### 单独使用 npm SDK

如果你的服务端工具或脚本只需要调用禅道接口或到期提醒规则, 可以直接安装独立发布的 npm 包:

```bash
pnpm add @zentao-workbench/client
pnpm add @zentao-workbench/reminder-core
```

使用说明见 [packages/zentao-client/README.md](packages/zentao-client/README.md) 与 [packages/reminder-core/README.md](packages/reminder-core/README.md).

## 目录结构

```text
apps/
  vscode/                   VS Code 扩展 (Extension Host + Webview UI)
  desktop/                  桌面 Coding Agent 插件 (Orca, Paseo, DSH, OpenCode)
packages/
  cli/                      @zentao-workbench/cli (零依赖 npx 一键安装器)
  mcp/                      @zentao-workbench/mcp (标准 MCP Server, 读写+终态确认保护)
  zentao-client/            @zentao-workbench/client (独立发布的禅道 API SDK)
  reminder-core/            @zentao-workbench/reminder-core (独立发布的到期提醒规则库)
  zentao-workbench/         跨端复用的工作台 UI, 服务层, 离线/图片缓存与提交生成器
  protocol/                 Host <-> Webview 通信协议类型与共享规则
  vscode-core/              VS Code Webview 公共工具
  ai-gateway/               多协议模型 API 客户端
  net-kit/                  支持自定义 TLS 的安全请求与有界读取工具
```

## 开发与贡献

本地开发, 测试与构建说明见 [CONTRIBUTING.md](CONTRIBUTING.md).

## 开源协议

[MIT](LICENSE)
