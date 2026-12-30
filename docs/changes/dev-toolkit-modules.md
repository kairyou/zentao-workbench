# Dev Toolkit 与独立模块开关

## 问题

扩展已包含禅道工作台和通用提交信息生成, 名称和启动流程不应继续把全部功能绑定在禅道上.

## 决策与用户行为

- 展示名称为 ZenTao Workbench, 应用目录为 apps/vscode, 扩展 ID 为 kairyou.zentao-workbench, 安装包为 zentao-workbench.vsix.
- 通用命令和配置使用 devToolkit.*, 禅道专属命令和配置使用 zentao.*. Webview 包为 @zentao-workbench/vscode-webview, 禅道客户端与协议包保留领域名称.
- 用户级开关 devToolkit.features.zentao 和 devToolkit.features.commitMessage 默认 true, 即时生效. 关闭不删除配置.
- 禅道关闭时销毁轮询和状态栏, 隐藏视图及命令, 阻止旧确认和迟到结果触发新操作. 已发送的写请求不撤回.
- 提交生成关闭时隐藏 SCM/命令入口并取消请求, 不回填旧结果.
- 模块独立启动. 禅道初始化失败或尚未完成不阻塞提交生成; 切换过程中的旧初始化结果必须销毁.
- 调试路径, 锁文件 importer 和构建命令使用 apps/vscode. 打包入口为 package:vscode.

扩展列表图标使用 PNG, 活动栏使用单色 SVG, 两者使用相同图形. 列表页面统一标题为"工作项", 当前查看成员由成员切换入口明确展示, 不将他人的任务标为"我的".

## 设置页

统一设置包含禅道连接, 提醒与同步, 离线与存储, 详情导出和 AI 配置. 列表自动刷新未配置时显示 5 分钟, 修改即时保存并回填, 不被连接表单字段覆盖.

已保存的禅道密码不发给 Webview, 表单只显示 "已保存" 占位, 留空时 Host 使用 SecretStorage 中的密码. 修改服务器或账号时清空密码草稿, 要求重新填写. 保存同步设置使用独立消息, Host 仅合并同步字段到当前已保存连接, 不提交连接地址, 账号或密码草稿. API Key 继续不回显.

## 验证

单元测试覆盖模块开关, 初始化竞态, 旧提醒/人工确认/提交生成结果, 配置保留. Extension Host 验证实际开关重启与兼容身份. 构建并检查新的 zentao-workbench.vsix 不包含源码, 缓存和测试工具.
