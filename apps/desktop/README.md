# 禅道工作台 (桌面 Agent 插件)

在桌面 Agent 客户端的工作台查看个人和项目工作项, 按 ID 打开详情, 提交禅道操作或一键交给 Agent.

## 从源码安装

安装仓库依赖后, 在仓库根目录运行:

```sh
pnpm install:desktop -c orca
pnpm install:desktop -c paseo
pnpm install:desktop -c dsh --profile desktop
pnpm install:desktop -c opencode
```

所有客户端共用一套构建, 产物都在 `apps/desktop/dist`. 单独构建可运行 `pnpm -F @zentao-workbench/desktop build`. 要复用已有产物, 在 `-c <客户端>` 后加 `--prebuilt`.

- Orca 1.4.274 或更新版本. 首次安装按 Orca 提示确认权限, 然后在右侧栏打开 "禅道".
- Paseo 客户端和 daemon 均需 0.18.2 或更新版本. 安装后在工作区或 Explorer 打开 "禅道".
- DSH 0.2.2-rc.5 和 0.2.2-rc.1, 分别对应 DataElement Desktop v0.14.1 和 v0.14.0. 安装到桌面正在使用的 CLI profile. 如果桌面单独管理 profile, 可以从其插件页安装已构建的 `dist` 目录, 然后在会话右侧栏添加 "禅道".
- OpenCode Desktop v2.4.3. 安装命令将本地插件加入全局 `opencode.json` 或 `opencode.jsonc` 的 `plugins`. 可用 `--config <文件>` 指定桌面客户端使用的配置. 进入会话后, 从侧栏的 `+` 菜单打开 "禅道".

打开工作台后填写禅道地址和账号. 可按 ID 打开详情, 也可点 "复制给 Agent" 将工作项粘贴到会话. 本地桌面客户端会在 Markdown 中引用临时缓存的原图, 同一台机器上的 Agent 可以读取. 需要再次点击时, 面板会显示 "复制" 按钮.

支持的客户端可直接交给 Agent, 无需安装禅道 skill. "添加到当前对话" 将详情加入原生输入框, 由你确认后发送; "发送给 Agent" 先选择会话再发送. 不能确定目标或能力不支持时保留 "复制给 Agent", 详情的更多菜单也提供复制. 图片无法完整交接时会提示, 可改用导出详情.

Paseo 桌面和 Web 支持在回复或备注里粘贴截图, 也可以点击 "插入图片" 选择文件. 图片在提交时上传.

任务和 Bug 详情可点 "生成提交", 分析暂存改动并复制结果. 设置页可选择 "模型 API" 或 "Agent CLI", 也可自定义提交规则. API 支持 OpenAI Chat Completions, Responses 和 Anthropic Messages, 地址可用公共服务或自定义网关. CLI 支持 Codex, Claude Code 和 Pi CLI (1.5.2+). 默认规则带上当前 `task#ID` 或 `bug#ID`.

在 "AI 配置" 选择来源和模型, 点击 "保存模型配置" 后生成弹窗会使用该配置. 下方的 "提交信息生成规则" 和 Agent 提示词可分别展开和保存. 可以先保存规则, 首次生成前再配置模型. 支持工作区识别的客户端自动选择当前 Git 仓库, 也可手动填写目录. Orca 将 API Key 存入宿主安全存储, 其他客户端的 Key 仅在后台会话内有效.

Orca 原生生成按钮也可复用该命令. 在 `Settings > Git & Source Control > Action recipes > Commit message` 选择 `Custom command`, 命令填写 `node "<插件来源目录>/commit-cli.mjs"`. 使用自定义更新源安装时, 来源目录是 `~/.zentao-workbench/updates/source`, Windows 填写完整绝对路径. 原生入口根据分支名关联工作项, 例如 `fix/bug-123`, 沿用工作台的生成设置. API 模式下, 独立命令从环境变量 `ZENTAO_COMMIT_API_KEY` 获取 Key.

在工作台按 Ctrl+F (macOS 用 Cmd+F) 可查找列表, 详情和设置页上的文字. 列表的 ID 或标题筛选可独立使用.

### 发送给 Agent 时的提示词

在禅道设置的 "AI 配置" 下展开 "发送给 Agent 时的提示词". 面板会根据当前可用操作显示 "复制给 Agent 时的提示词" 或 "添加到当前对话时的提示词". 选择 "自定义提示词" 并保存后, 复制, 发送和添加到当前对话都会使用同一模板. 切回 "内置提示词" 并保存即可恢复默认. 各宿主单独保存. 如按钮显示 "临时应用", 自定义提示词会在插件重启后恢复为内置内容.

支持 `{{reference}}` (如 `bug#123`), `{{title}}`, `{{url}}` 和 `{{workspace}}`. 无法识别目录时, 工作区变量显示为 "用户指定的项目". 工作项内容, 图片引用及禁止自动修改禅道状态的说明始终附加. 模板上限为 32 KiB, 不影响 Markdown 摘要和详情导出.

## 客户端差异

| 客户端 | 交给 Agent | 详情导出 | 个人列表刷新与提醒 | 提交仓库识别 |
| --- | --- | --- | --- | --- |
| Orca | CLI 支持时选择本机聊天会话后发送 | 原生另存为 ZIP. 超过 64 MiB 时直接导出到目录 | 后台刷新和新分配通知 | 当前本机工作区 |
| OpenCode Desktop | 添加到当前对话, 远程会话暂不支持带图交接 | 可导出并打开目录 | 后台刷新, 新分配显示应用提示和失焦时的系统通知 | 内置服务器的当前工作区 |
| DeepSeek Harness (DSH) | 复制给 Agent | 本地 DataElement Desktop 可导出目录, Windows 和 macOS 可直接打开. Web 和远程 Host 暂不支持导出 | 面板可见时刷新, 暂无新分配通知 | 手动填写 Host 上的目录 |
| Paseo | 能识别聚焦会话时添加到当前对话 | 桌面和 Web 可下载含原图的 ZIP | 后台刷新和新分配通知, 点击打开工作台 | 当前 daemon 的工作区 |

导出包含 `README.md` 和原图. Orca 准备好压缩包后, 点「另存为 ZIP」选择位置. 直接导出的目录保存在 `Downloads/ZenTao`, 可复制目录路径. ZIP 解压后得到同样的目录. 图片下载失败时会提示缺少的数量.

Orca 使用插件加密存储. 其他客户端在后台进程内保留本次登录, 进程重启后需要重新连接.

刷新间隔和浏览偏好会在重启后恢复, 按禅道地址和账号区分浏览选择.

Orca 右下角状态项显示待处理数量, 有未读分配时高亮, 点击打开工作台. 工作台可见时立即显示新分配提示, 隐藏时保留到下次查看.

支持提醒的客户端在登录后每分钟检查任务和 Bug, 与当前页面和列表刷新设置无关. 首次登录不提醒已有分配. Paseo 通知可打开详情, OpenCode 应用提示里的按钮可打开详情; 多条分配时打开个人列表. 系统通知是否显示取决于宿主和系统设置.

配置自定义更新源的构建版本可在设置页点 "检查更新", 立即检查并在底部提示结果.

更多行为细节见[功能说明](../../docs/changes/zentao-workbench.md).

## 排查报错

在 Orca 中复现后运行 `orca plugin logs local.zentao-workbench --json`. 查找 `[ZenTao Workbench]` 和同编号的 `[panel ... initialize]` 或 `[panel ... detail]`, 可看到失败阶段, 耗时和响应大小. 日志省略正文, 凭据和图片 URL.
