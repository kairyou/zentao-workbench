# API Output 诊断

## 问题与行为

用户无法区分网关报错与插件对 HTTP 成功响应的本地校验失败. 新增两个原生 LogOutputChannel: Dev Toolkit - Model API 和 Dev Toolkit - ZenTao API. Output 下拉框及各自的命令面板入口可查看, 请求时不抢焦点.

## 边界

模型列表, 模型生成/验证及禅道传输边界记录编号, 方法, 脱敏目标, HTTP 状态和耗时. 模型解析另外记录响应字节数, 正文长度, 各协议推理字段的长度/数量, 本地校验失败原因. HTTP 200 与本地验证失败分别保留. 不记录头, 查询参数, 任意路径段, 密码, Key, Cookie, 请求/响应正文, 提示词或 diff. 任意底层错误仅映射到允许的错误码, 不打印原始错误堆栈. 日志故障不能改变请求结果.

复用 Extension Host 生命周期与 ZenTaoTransport 注入点, 不修改共享客户端协议.

配置页使用"记录调用详情"开关, 保存到 application 范围的 devToolkit.diagnostics.modelApiDetails, 默认关闭. 立即生效且跨重启保留, 与模型/提示词表单独立, 不增加生成配置版本或取消生成. 开启期间持续记录生成/连接验证, 关闭后停止, 已在途响应也不记录正文. 原单次命令兼容保留但从命令面板隐藏. 请求记录实际模型与提示词, 用户输入替换为字符数, 不记录请求头. 响应 JSON 在本地校验前记录, 保留 1 MiB 读取限制. 脱敏当前 Key, 常见凭据字段和 Bearer 文本, 上限 131072 字符并标注截断. 原文可能包含代码, 由用户主动开启并检查后分享.

普通日志补充当前提示词来源和协议结束原因, 用于区分自定义覆盖, 模型输出超长及网关结束标记异常. 内置提示词保留单行且不超过 74 字符约束, 精简决策规则, 明确 scope 不确定时省略, 不穷举多个候选. 不声称提示词能修复网关正文映射, 不强制发送特定供应商的思考参数.

配置页模型区域提供"查看 API 日志"按钮和"记录调用详情"开关, 切换不保存模型/提示词草稿, 也不发送模型请求. 原生 Settings 修改开关时同步页面状态.

Responses 最终正文与推理内容完全相同时, 提示网关映射异常并保留重试入口. 推理与不同的合法最终正文同时存在时正常返回.

三种模型协议均记录网关 usage 中报告的输入/输出/总 token 数, 缺失或非非负安全整数时显示 not provided, 不估算或自行相加. 输出 tokens 可能包含推理, 与正文字符长度分开记录; 超长原生警告可附带已报告的输出 token 数.

## 验证

单测覆盖两个通道的 HTTP 记录, 凭据和正文不泄漏, HTTP 200 后本地超长拒绝, 底层错误脱敏与日志故障隔离. Extension Host 验证通道初始化及命令注册.

## ZenTao refresh diagnostics

Recognized ZenTao REST and legacy route suffixes may include numeric work-item IDs so list/detail requests can be distinguished. Omit userinfo, query strings, fragments, arbitrary prefixes and unknown arguments. Record refresh dispatch, view, skipped/in-flight requests, network/cache choice, result counts and failure fallback, without titles, comments, credentials or raw error messages. Diagnostics do not change refresh behavior or hold request guards while notifications remain open.

The desktop workbench uses the same ZenTao HTTP tracing with the host log as its sink. HTTP replies include body size when available. File downloads log a fixed label for the target. Operation failures record the client error classification, including invalid JSON after an HTTP 200.

Orca correlates initialization and detail calls by a panel-generated ID. Worker logs identify saved connection lookup, ZenTao login, initial list or detail loading, and JSON reply size. Frame failures include elapsed time and recognized host error codes, such as an unavailable worker, timeout or rejected payload size. Diagnostics omit payloads, credentials, image URLs and raw host errors.
