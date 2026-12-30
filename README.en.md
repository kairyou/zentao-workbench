# ZenTao Workbench (禅道工作台)

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/kairyou/zentao-workbench/actions/workflows/ci.yml"><img src="https://github.com/kairyou/zentao-workbench/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/kairyou/zentao-workbench/releases"><img src="https://img.shields.io/github/v/release/kairyou/zentao-workbench" alt="GitHub Release"></a>
  <a href="https://www.npmjs.com/package/@zentao-workbench/client"><img src="https://img.shields.io/npm/v/@zentao-workbench/client?label=%40zentao-workbench%2Fclient" alt="npm @zentao-workbench/client"></a>
  <a href="https://www.npmjs.com/package/@zentao-workbench/reminder-core"><img src="https://img.shields.io/npm/v/@zentao-workbench/reminder-core?label=%40zentao-workbench%2Freminder-core" alt="npm @zentao-workbench/reminder-core"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

Modern ZenTao PMS workbench for **VS Code** (plus Cursor / Windsurf / Open VSX IDEs) and **desktop AI coding agents** (**Orca**, **Paseo**, **DSH**, **OpenCode**), powered by a cross-version ZenTao API client (`@zentao-workbench/client`).

## Preview

<p align="center">
  <img src="docs/screenshots/workbench.png" alt="ZenTao Workbench list: personal/project views, tasks/bugs/stories tabs, status filters, and task hours" width="420">
  &nbsp;&nbsp;
  <img src="docs/screenshots/workbench-detail.png" alt="Work-item detail: metadata, linked story, work-hour progress, history, and lifecycle actions" width="420">
</p>

<p align="center"><em>Workbench sidebar &amp; detail view (rendered from the current UI with synthetic data): tasks, bugs, stories, work hours, due reminders, inline replies, and Agent handoff.</em></p>

<details>
<summary>View AI Commit Message gateway &amp; prompt settings</summary>

<p align="center">
  <img src="docs/screenshots/commit-settings.png" alt="AI Commit Message gateway, Agent CLI, and prompt configuration" width="660">
</p>

</details>

## Highlights

- **Cross-version ZenTao compatibility**: Tested across ZenTao 12 ~ 22 (REST API v2 / v1 with automatic classic JSON fallback), normalized tasks, bugs, stories, work-hour efforts, comments, and authenticated image/attachment streams.
- **One workbench across IDE & coding agents**: Shared React UI and host-isolated session backend (`PanelSession`) running inside VS Code, Orca, Paseo, DSH, and OpenCode.
- **AI coding agent handoff**: Send a task or bug directly to an agent conversation with sanitized Markdown context and locally cached original screenshots/attachments, or copy a tool-neutral handoff (`bug#<id>` / `task#<id>`).
- **AI commit message generation & post-commit Bug resolution**: Analyze staged Git diffs via OpenAI Chat Completions, Responses, Anthropic Messages, or local CLI agents (Codex, Claude Code, Pi CLI), then optionally open a pre-filled Bug resolution form with explicit confirmation.
- **Safe by default**: Credentials stay in the host / SecretStorage (never in Webviews, logs, or settings). Lifecycle mutations (finish, resolve, close, assign) always require explicit confirmation.

## Installation

### One-Command Install (Recommended, No Repo Clone or GitHub Download Needed)

Requires **Node.js >= 20**. `@zentao-workbench/cli` bundles all 5 prebuilt plugin packages (~5 MB total) directly in npm (works seamlessly via npm mirrors too):

```bash
# VS Code (also supports --editor cursor / windsurf)
npx @zentao-workbench/cli install vscode

# Desktop AI Coding Agents
npx @zentao-workbench/cli install orca
npx @zentao-workbench/cli install paseo
npx @zentao-workbench/cli install dsh --profile desktop
npx @zentao-workbench/cli install opencode
```

Useful flags: `--version v0.1.0` to pin a version, `--from <local-file>` for offline install, `--base-url <mirror>` for custom mirrors, `--dry-run` to preview.

### Manual Download (GitHub Releases)

Or download the prebuilt asset directly from [GitHub Releases](https://github.com/kairyou/zentao-workbench/releases):

| Client | Release Asset | Install |
| --- | --- | --- |
| **VS Code / Cursor / Windsurf** | `zentao-workbench.vsix` | Run `code --install-extension zentao-workbench.vsix`, or use `Extensions: Install from VSIX...` |
| **Orca** (>= 1.4.274) | `zentao-workbench-orca.tar.gz` | Extract, run `orca plugin install <dir> --environment local`, and approve permissions |
| **Paseo** (>= 0.18.2) | `zentao-workbench-paseo.tar.gz` | Extract and run `paseo plugin install <dir>` |
| **DSH / DataElement Desktop** | `zentao-workbench-dsh.tar.gz` | Extract and run `dsh plugin --profile desktop add file:<dir>`, or import in the desktop UI |
| **OpenCode Desktop** (v2.4.3) | `zentao-workbench-opencode.tar.gz` | Extract and add its `file://` URL to `plugins` in global `opencode.json` / `opencode.jsonc` |

### Standalone npm SDKs

```bash
pnpm add @zentao-workbench/client
pnpm add @zentao-workbench/reminder-core
```

See [packages/zentao-client/README.md](packages/zentao-client/README.md) and [packages/reminder-core/README.md](packages/reminder-core/README.md).

## Build & Install from Source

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

See [apps/desktop/README.md](apps/desktop/README.md) for host version requirements and client capability matrix.

## Repository Structure

```text
apps/
  vscode/                   VS Code extension (Extension Host + Webview UI)
  desktop/                  Desktop coding-agent plugins (Orca, Paseo, DSH, OpenCode)
packages/
  cli/                      @zentao-workbench/cli (zero-dependency npx installer CLI)
  zentao-client/            @zentao-workbench/client (publishable npm SDK)
  reminder-core/            @zentao-workbench/reminder-core (publishable due/reminder rules)
  zentao-workbench/         Shared workbench UI, services, offline/image caches, commit generator
  protocol/                 Host <-> Webview protocol types and shared rules
  vscode-core/              Shared VS Code webview utilities
  ai-gateway/               Multi-protocol model API client
  net-kit/                  TLS-aware fetch and bounded response reader
```

## License

[MIT](LICENSE)
