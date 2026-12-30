# @zentao-workbench/mcp

面向 AI Coding Agent 的禅道 (ZenTao 12 ~ 22) **Model Context Protocol (MCP)** 服务端, 让 Claude Code, Cursor, Windsurf, Codex, OpenCode 等任何兼容 MCP 的客户端直接查询与协同处理禅道任务, Bug, 需求与工时.

> Model Context Protocol (MCP) server for ZenTao PMS (ZenTao 12 ~ 22), built on `@zentao-workbench/client`.

## 安全策略

- **开箱即用 + 分级注解**: 默认提供只读查询与写操作工具 (备注, 报工时, 状态流转), 所有工具均声明标准 MCP `annotations` (`readOnlyHint` / `destructiveHint`), 便于宿主客户端自动审批提示.
- **终态操作强制确认**: 完成任务 (`finish`), 解决/关闭 Bug (`resolve` / `close`), 以及将剩余工时设为 `0` (`left=0`) 均要求显式传入确认参数 (`confirm=true` / `finishTask=true`), 防止 Agent 误改终态.
- **可选只读模式**: 如需严格只读环境, 设置 `ZENTAO_READ_ONLY=1` (或传入 `--read-only`), 写工具将完全不暴露.
- **凭据隔离与跨服防泄漏**: 支持 `login` 一次登录保存到本机 `~/.zentao-workbench/mcp.json` (`0600` 权限), 客户端 `mcp.json` 无需写明文密码; 环境变量切换不同禅道地址或账号时, 绝不复用旧服务器的本地密码.

## 快速配置

需要 **Node.js >= 20**.

### 方式一: 本地登录 (推荐, 客户端配置无需明文密码)

1. 终端执行一次交互式登录 (密码输入不回显, 验证连通后自动写入 `~/.zentao-workbench/mcp.json`):

```bash
npx -y @zentao-workbench/mcp login
```

2. 在 Claude Code / Cursor / Windsurf / OpenCode 中添加配置 (多客户端共用同一份登录态):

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

或使用 Claude Code CLI 一行添加:

```bash
claude mcp add zentao -- npx -y @zentao-workbench/mcp
```

如需清除本地凭据, 运行 `npx -y @zentao-workbench/mcp logout`.

### 方式二: 环境变量 (适合多实例切换 / CI)

环境变量优先级高于本地保存的登录配置:

```json
{
  "mcpServers": {
    "zentao": {
      "command": "npx",
      "args": ["-y", "@zentao-workbench/mcp"],
      "env": {
        "ZENTAO_URL": "https://zentao.example.com/zentao",
        "ZENTAO_ACCOUNT": "your-account",
        "ZENTAO_PASSWORD": "your-password"
      }
    }
  }
}
```

### 连接自检

```bash
npx -y @zentao-workbench/mcp --check
```

## 环境变量与 CLI 参数

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `ZENTAO_URL` | 禅道服务地址 (如 `https://zentao.example.com/zentao`) | 回退读本地登录 |
| `ZENTAO_ACCOUNT` | 禅道登录账号 | 回退读本地登录 |
| `ZENTAO_PASSWORD` | 禅道登录密码 | 回退读本地登录 |
| `ZENTAO_MCP_CONFIG` | 自定义本地凭据文件路径 | `~/.zentao-workbench/mcp.json` |
| `ZENTAO_READ_ONLY` | 设为 `1` / `true` 关闭所有写工具 (等价于 `--read-only`) | `0` |
| `ZENTAO_TLS_MODE` | TLS 校验模式: `auto` (兼容自签名证书) / `strict` / `insecure` | `auto` |
| `ZENTAO_TIMEOUT_MS` | 单次请求超时时间 (毫秒) | `15000` |
| `ZENTAO_DUE_SOON_DAYS` | "即将到期" 判定提前天数 (`0` ~ `60`) | `3` |

## 提供的能力

### 只读工具

| 工具名 | 说明 |
| --- | --- |
| `zentao_whoami` | 校验连接并返回当前用户, 禅道 API 版本 (`v1`/`v2`) 与读写模式 |
| `zentao_list_my_items` | 查询个人或指定成员的任务 / Bug / 需求, 支持状态, 到期 (`overdue`/`due-today`/`due-soon`/`attention`) 与关键字筛选 |
| `zentao_get_item` | 获取任务 / Bug / 需求完整详情 (归一化 Markdown, 含验收标准, 关联项, 工时, 附件列表与最近评论) |
| `zentao_get_item_images` | 拉取任务 / Bug / 需求的鉴权内联截图与图片附件, 返回 MCP 标准 `image` 内容块供多模态 Agent 直接看图 (自动校验魔数与大小上限) |
| `zentao_list_programs` | 列出可访问的项目集 |
| `zentao_list_projects` | 列出指定项目集下的项目 |
| `zentao_list_executions` | 列出指定项目下的执行 / 迭代 |
| `zentao_list_scope_items` | 按项目或执行范围查询任务 / Bug / 需求, 支持状态, 指派人与关键字筛选 |
| `zentao_list_task_efforts` | 查看任务的历史工时记录 |
| `zentao_list_members` | 查询组织成员 (`id`, `account`, `displayName`) |
| `zentao_get_item_options` | 获取任务/Bug 的合法指派人列表及 Bug 的解决版本 (`resolvedBuild`) 选项 |

### 写工具 (默认启用, `ZENTAO_READ_ONLY=1` 可关闭)

| 工具名 | 说明 | 安全保护 |
| --- | --- | --- |
| `zentao_add_comment` | 为任务 / Bug / 需求添加评论备注 | - |
| `zentao_log_task_effort` | 记录任务消耗工时与剩余工时 | `left=0` 时必须传 `finishTask=true` |
| `zentao_update_task_effort` | 修改已有工时记录 (按 `effortId` 局部更新, 未传字段保持原值) | `left=0` 时必须传 `finishTask=true` |
| `zentao_transition_task` | 任务状态流转 (`start` / `pause` / `resume` / `finish` / `assign`) | `finish` 必须传 `confirm=true` |
| `zentao_transition_bug` | Bug 状态流转 (`confirm` / `resolve` / `activate` / `close` / `assign`) | `resolve` / `close` 必须传 `confirm=true` |

### MCP Resource 与 Prompt

- **Resource 模板**: `zentao://{kind}/{id}` (支持 `task`, `bug`, `story`), 可在支持资源引用的客户端中直接挂载上下文.
- **Prompt 模板**:
  - `zentao-fix-bug` (`bugId`): 拉取 Bug 详情, 引导查截图/关联需求并生成定位修复提示词 (约定 `bug#<id>` 提交与 `Cause / Fix / Commit` 回写模板).
  - `zentao-implement-task` (`taskId`): 拉取任务详情, 引导查关联需求验收标准并生成实现提示词 (约定 `task#<id>` 提交与 `Completed / Commit` 回写模板).

## 开源协议

[MIT](LICENSE)
