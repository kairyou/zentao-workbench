# VSCode 提交信息生成入口与网关

核对日期: 2026-09-08.

- [VSCode 菜单注册源码](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/services/actions/common/menusExtensionPoint.ts): scm/inputBox 标记为 contribSourceControlInputBoxMenu proposed API. 正常发布采用稳定的 scm/title 入口, 不申请实验 API 或调用 Copilot 私有命令.
- [Git 扩展公开 API](https://github.com/microsoft/vscode/blob/main/extensions/git/src/api/git.d.ts): getAPI(1) 提供 repositories, rootUri, inputBox.value 和 git.path. 通过仓库 URI 对应按钮上下文, 用 Git 路径只读暂存 diff.
- [OpenAI Node SDK 示例](https://github.com/openai/openai-node): Chat Completions 使用 model/messages, Responses 使用 model/instructions/input. 应用显式选择协议, 不自动重试其他协议.
- [Anthropic SDK](https://github.com/anthropics/anthropic-sdk-typescript): Messages 使用 system/messages/max_tokens, x-api-key 和 anthropic-version: 2023-06-01. 响应只提取 text 内容, 不提取 thinking.
- [agent-tools at-commit](https://github.com/kairyou/agent-tools): 公开 Skill 的生成规则可以作为默认 prompt 的基线, 不复用其执行命令或提交流程. 当前功能内置规则快照, 不读取 agent-tools 内部实现, 安装文件或凭据.
