# ZenTao Workbench (禅道工作台)

Modern ZenTao PMS workbench for **VS Code** (plus Cursor / Windsurf / Open VSX IDEs) and **desktop AI coding agents** (**Orca**, **Paseo**, **DSH**, **OpenCode**), powered by a cross-version ZenTao API client (`@zentao-workbench/client`).

## Highlights

- **Cross-version ZenTao compatibility**: Tested across ZenTao 12 ~ 22 (REST API v2 / v1 with automatic classic JSON fallback), normalized tasks, bugs, stories, work-hour efforts, comments, and authenticated image/attachment streams.
- **One workbench across IDE & coding agents**: Shared React UI and host-isolated session backend (`PanelSession`) running inside VS Code, Orca, Paseo, DSH, and OpenCode.
- **AI coding agent handoff**: Send a task or bug directly to an agent conversation with sanitized Markdown context and locally cached original screenshots/attachments, or copy a tool-neutral handoff (`bug#<id>` / `task#<id>`).
- **AI commit message generation & post-commit Bug resolution**: Analyze staged Git diffs via OpenAI Chat Completions, Responses, Anthropic Messages, or local CLI agents (Codex, Claude Code, Pi CLI), then optionally open a pre-filled Bug resolution form with explicit confirmation.
- **Safe by default**: Credentials stay in the host / SecretStorage (never in Webviews, logs, or settings). Lifecycle mutations (finish, resolve, close, assign) always require explicit confirmation.

## Repository Structure

```text
apps/
  vscode/                   VS Code extension (Extension Host + Webview UI)
  desktop/                  Desktop coding-agent plugins (Orca, Paseo, DSH, OpenCode)
packages/
  zentao-client/            @zentao-workbench/client (publishable npm SDK)
  reminder-core/            @zentao-workbench/reminder-core (publishable due/reminder rules)
  zentao-workbench/         Shared workbench UI, services, offline/image caches, commit generator
  vscode-zentao-protocol/   Host <-> Webview protocol types
  vscode-core/              Shared VS Code webview utilities
  ai-gateway/               Multi-protocol model API client
  net-kit/                  TLS-aware fetch and bounded response reader
```

## Quick Start

Requires **Node.js >= 24** and **pnpm >= 11**.

```bash
pnpm install
pnpm check
pnpm typecheck
pnpm test
```

### VS Code Extension

```bash
pnpm package:vscode
# Output: apps/vscode/dist/zentao-workbench.vsix
code --install-extension apps/vscode/dist/zentao-workbench.vsix
```

See [apps/vscode/README.md](apps/vscode/README.md) and [docs/guides/vscode-extension.md](docs/guides/vscode-extension.md) for full details.

### Desktop Coding-Agent Plugins

```bash
pnpm install:desktop -c orca
pnpm install:desktop -c paseo
pnpm install:desktop -c dsh --profile desktop
pnpm install:desktop -c opencode
```

See [apps/desktop/README.md](apps/desktop/README.md) for host version requirements and release packages.

### Standalone ZenTao Client SDK

```bash
pnpm add @zentao-workbench/client
```

See [packages/zentao-client/README.md](packages/zentao-client/README.md).

## License

[MIT](LICENSE)
